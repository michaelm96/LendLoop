// Closes a tool's or a user's open activity inside the caller's transaction (spec §4.5, §4.8, §6.8). Runs from a
// wrapper's `run`, so it only writes and never throws AppError. Every closed loan goes through transition() (version
// bump + outbox) and gets its own audit row, like loans.auto_decline (ASVS 16.2.1, 16.3.3). Loans in progress are
// never touched. A suspended lender's in-progress loans stay open until they are unsuspended or an operator closeLoan
// runs; anonymizeUser refuses a user who still lends one (internal/admin.ts).
import type { DatabaseWriter } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { writeAudit } from "./audit";
import { transition, type Notify } from "./notify";

// Who triggered the cascade: an admin's users row, or the operator (no row). Same shape as users.suspendedBy.
export type Actor = Id<"users"> | "operator";
type Ctx = { now: number; today: string; requestId: string; actor: Actor };

// The same rule loans.cancel applies: an approved loan can be cancelled only while today < startDate.
const isFuture = (l: Doc<"loans">, today: string) => l.status === "approved" && today < l.startDate;

async function audit(db: DatabaseWriter, c: Ctx, action: string, targetType: "loans" | "tools", targetId: string, reason: string) {
  const who = c.actor === "operator" ? { actor: "operator" as const } : { actor: "user" as const, actorId: c.actor };
  await writeAudit(db, { requestId: c.requestId, ...who, action, targetType, targetId, decision: "allow", reason });
}

async function close(db: DatabaseWriter, c: Ctx, l: Doc<"loans">, status: "declined" | "cancelled", action: string, reason: string, ...notify: Notify[]) {
  await transition(db, l, status === "declined" ? { status, decidedAt: c.now } : { status }, c.now, ...notify);
  await audit(db, c, action, "loans", l._id, reason);
}

// Admin removal of one listing (spec §4.5).
export async function closeToolLoans(db: DatabaseWriter, toolId: Id<"tools">, c: Ctx): Promise<{ declined: number; cancelled: number }> {
  const [action, reason] = ["loans.cascade_tool_removed", `tool ${toolId} removed`];
  const on = (status: "requested" | "approved") =>
    db
      .query("loans")
      .withIndex("by_tool_status_end", (q) => q.eq("toolId", toolId).eq("status", status))
      .collect();
  const requested = await on("requested");
  for (const l of requested) await close(db, c, l, "declined", action, reason, { kind: "request_auto_declined", recipientId: l.borrowerId });
  const future = (await on("approved")).filter((l) => isFuture(l, c.today));
  for (const l of future) {
    const kind = "loan_cancelled_by_admin";
    await close(db, c, l, "cancelled", action, reason, { kind, recipientId: l.borrowerId }, { kind, recipientId: l.lenderId });
  }
  return { declined: requested.length, cancelled: future.length };
}

// Suspension and anonymization (spec §4.8, §6.8) close the same activity and notify only the counterparty. Suspended
// listings are hidden by the owner filter (ownerActive), so unsuspending restores them; anonymized ones are removed.
export async function closeOpenActivity(
  db: DatabaseWriter,
  userId: Id<"users">,
  o: Ctx & { mode: "suspend" | "anonymize" },
): Promise<{ declined: number; cancelled: number; removedTools: number }> {
  const action = `loans.cascade_${o.mode}`;
  const reason = `user ${userId} ${o.mode === "suspend" ? "suspended" : "anonymized"}`;
  let declined = 0;
  let cancelled = 0;
  // shortcut: reads all of the user's loans (no status index); bounded by the 180-day loan retention (spec §6.8).
  const borrowing = await db
    .query("loans")
    .withIndex("by_borrower", (q) => q.eq("borrowerId", userId))
    .collect();
  for (const l of borrowing) {
    const kind = l.status === "requested" ? "request_cancelled" : isFuture(l, o.today) ? "loan_cancelled" : undefined;
    if (kind === undefined) continue;
    await close(db, o, l, "cancelled", action, reason, { kind, recipientId: l.lenderId });
    cancelled++;
  }
  const lending = await db
    .query("loans")
    .withIndex("by_lender", (q) => q.eq("lenderId", userId))
    .collect();
  for (const l of lending) {
    const recipientId = l.borrowerId;
    if (l.status === "requested") {
      await close(db, o, l, "declined", action, reason, { kind: "request_declined", recipientId });
      declined++;
    } else if (isFuture(l, o.today)) {
      await close(db, o, l, "cancelled", action, reason, { kind: "loan_cancelled", recipientId });
      cancelled++;
    }
  }
  if (o.mode === "suspend") return { declined, cancelled, removedTools: 0 };
  const live = await db
    .query("tools")
    .withIndex("by_owner", (q) => q.eq("ownerId", userId))
    .filter((q) => q.eq(q.field("removedAt"), undefined))
    .collect();
  for (const t of live) {
    // removedBy names a users row, so it stays unset when the operator acts.
    await db.patch(t._id, { removedAt: o.now, removalReason: "account_anonymized", ...(o.actor === "operator" ? {} : { removedBy: o.actor }) });
    await audit(db, o, "tools.cascade_anonymize", "tools", t._id, reason);
  }
  return { declined, cancelled, removedTools: live.length };
}

// Both unsuspend paths (admin and operator). Loans the suspension closed stay closed (spec §4.8); listings come back
// through the owner filter.
export async function unsuspendAccount(db: DatabaseWriter, userId: Id<"users">) {
  await db.patch(userId, { suspendedAt: undefined, suspendedBy: undefined, suspensionReason: undefined });
}

// Both suspend paths (admin and operator). The caller's check has already refused admins (admin path only),
// self-targets and a second suspension.
export async function suspendAccount(db: DatabaseWriter, u: Doc<"users">, reason: string, c: Ctx) {
  await db.patch(u._id, { suspendedAt: c.now, suspendedBy: c.actor, suspensionReason: reason });
  return closeOpenActivity(db, u._id, { ...c, mode: "suspend" });
}
