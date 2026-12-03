import type { DatabaseWriter } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { NotificationKind } from "../schema";
import { TERMINAL_STATUSES } from "./domain";

// Transactional outbox (spec §6.6): written in the same mutation as the loan transition. References only; the PII
// payload is built at delivery time (§6.7). Layer 1 only enqueues; Layer 2 delivers.
// eventKey is unique per (loan version, recipient), so a replayed enqueue is a no-op (lookup-then-insert, §6.2).
export async function enqueueNotification(
  db: DatabaseWriter,
  n: { loanId: Id<"loans">; version: number; kind: NotificationKind; recipientId: Id<"users">; now: number },
): Promise<void> {
  // Escalation has its own key (`${loanId}:escalation`, once per loan, not per version): a versioned key here would
  // let a second escalation row slip in after any later transition.
  if (n.kind === "overdue_escalation") throw new Error("overdue_escalation must use enqueueEscalation");
  const eventKey = `${n.loanId}:v${n.version}:${n.recipientId}`;
  const existing = await db
    .query("outbox")
    .withIndex("by_eventKey", (q) => q.eq("eventKey", eventKey))
    .first();
  if (existing !== null) return;
  await db.insert("outbox", {
    eventKey,
    kind: n.kind,
    loanId: n.loanId,
    recipientId: n.recipientId,
    status: "pending",
    attempts: 0,
    nextAttemptAt: n.now,
  });
}

// The one escalation email per loan (spec §6.6). The loan's escalatedAt is the marker, stamped in the same transaction
// (R64): the outbox row is deleted by retention after 30 or 90 days while the loan may still be approved, so the row
// alone can't keep it to one. A row from before the marker backfills it with the row's own creation time (when the
// escalation really happened). An inactive lender gets a `skipped` row instead of an email: nextAttemptAt is the settle
// time retention reads. Never throws for an inactive lender. Stamping the marker is not a transition: no version bump.
export async function enqueueEscalation(
  db: DatabaseWriter,
  l: Doc<"loans">,
  now: number,
  lenderActive: boolean,
): Promise<"queued" | "skipped" | "exists"> {
  if (l.escalatedAt !== undefined) return "exists";
  const eventKey = `${l._id}:escalation`;
  const existing = await db.query("outbox").withIndex("by_eventKey", (q) => q.eq("eventKey", eventKey)).first();
  await db.patch(l._id, { escalatedAt: existing?._creationTime ?? now });
  if (existing !== null) return "exists";
  const row = { eventKey, kind: "overdue_escalation" as const, loanId: l._id, recipientId: l.lenderId, attempts: 0, nextAttemptAt: now };
  if (!lenderActive) {
    await db.insert("outbox", { ...row, status: "skipped", lastError: "lender_inactive" });
    await db.insert("automationEvents", { loanId: l._id, kind: "escalation_skipped", source: "convex", detail: "lender_inactive", at: now });
    return "skipped";
  }
  await db.insert("outbox", { ...row, status: "pending" });
  return "queued";
}

export type Notify = { kind: NotificationKind; recipientId: Id<"users"> };

// Every loan transition goes through here: it bumps version, which keys the outbox rows it enqueues (spec §6.2).
// Several recipients share one version; their eventKeys differ by recipient.
export async function transition(db: DatabaseWriter, loan: Doc<"loans">, patch: Partial<Doc<"loans">>, now: number, ...notify: Notify[]) {
  const version = loan.version + 1;
  const closed = patch.status !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(patch.status);
  await db.patch(loan._id, { ...patch, ...(closed ? { closedAt: now } : {}), version });
  for (const n of notify) await enqueueNotification(db, { loanId: loan._id, version, now, ...n });
}
