// Operator commands (spec §4.8, §4.9, §6.8). Internal, so no client can call them; the operator runs them with the
// deployment admin key, for example:
//   npx convex run internal/admin:setRole '{"email":"ada@example.com","role":"admin"}'
// Users are addressed by email, which is not unique (by_email is a plain index), so any ambiguity fails loudly.
import { v } from "convex/values";
import type { DatabaseReader } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { closeOpenActivity, suspendAccount, unsuspendAccount } from "../lib/cascade";
import { AppError } from "../lib/errors";
import { operatorMutation } from "../lib/functions";
import { transition } from "../lib/notify";
import { cleanReason } from "../lib/validation";

// Anonymized rows never count, even if a stale email lingers on one. The reasons name no email (it is PII).
async function liveUserByEmail(db: DatabaseReader, email: string): Promise<Doc<"users">> {
  const rows = await db
    .query("users")
    .withIndex("by_email", (q) => q.eq("email", email))
    .filter((q) => q.eq(q.field("anonymizedAt"), undefined))
    .take(2);
  if (rows.length === 0) throw new AppError("NOT_FOUND", "no live user has that email");
  if (rows.length > 1) throw new AppError("CONFLICT", "several live users share that email");
  return rows[0];
}

// Takes effect on the user's next call: roles are read from this table every time (ASVS 8.3.2).
export const setRole = operatorMutation({
  action: "operator.users.setRole",
  args: { email: v.string(), role: v.union(v.literal("user"), v.literal("admin")) },
  check: async ({ db }, { email, role }) => {
    const u = await liveUserByEmail(db, email);
    return { audit: { targetType: "users", targetId: u._id, reason: `role ${u.role} -> ${role}` }, userId: u._id };
  },
  run: async ({ db }, { role }, { userId }) => {
    await db.patch(userId, { role });
    return { userId };
  },
});

// May target an admin, unlike admin.suspendUser. The Clerk ban is a manual step (README).
export const suspendUser = operatorMutation({
  action: "operator.users.suspend",
  args: { email: v.string(), reason: v.string() },
  check: async ({ db }, { email, reason }) => {
    const target = await liveUserByEmail(db, email);
    if (target.suspendedAt !== undefined) throw new AppError("CONFLICT", `user ${target._id} already suspended`);
    const clean = cleanReason(reason);
    return { audit: { targetType: "users", targetId: target._id, reason: clean }, target, reason: clean };
  },
  run: async ({ db, now, today, requestId }, _args, { target, reason }) => {
    await suspendAccount(db, target, reason, { now, today, requestId, actor: "operator" });
    return { userId: target._id, clerkUserId: target.clerkUserId };
  },
});

// Lifts any suspension, an admin's included (admin.unsuspendUser refuses admins). The Clerk unban is a manual step.
export const unsuspendUser = operatorMutation({
  action: "operator.users.unsuspend",
  args: { email: v.string() },
  check: async ({ db }, { email }) => {
    const target = await liveUserByEmail(db, email);
    if (target.suspendedAt === undefined) throw new AppError("CONFLICT", `user ${target._id} is not suspended`);
    return { audit: { targetType: "users", targetId: target._id }, target };
  },
  run: async ({ db }, _args, { target }) => {
    await unsuspendAccount(db, target._id);
    return { userId: target._id, clerkUserId: target.clerkUserId };
  },
});

// Spec §6.8: close open activity, soft-remove listings, then wipe the personal fields. Loans and audit rows keep only
// the id, so the user shows as "deleted user". Privileges drop too (least privilege, ASVS 8.2): signing in again
// reactivates the row through users.ensure as a plain, untrusted user.
export const anonymizeUser = operatorMutation({
  action: "operator.users.anonymize",
  args: { userId: v.id("users") },
  check: async ({ db, today }, { userId }) => {
    const u = await db.get(userId);
    if (u === null) throw new AppError("NOT_FOUND", `user ${userId} not found`);
    if (u.anonymizedAt !== undefined) throw new AppError("CONFLICT", `user ${userId} already anonymized`);
    // Only the lender closes a loan in progress, and an anonymized lender can't call in, so it would stay open
    // forever. Loans they borrow don't block: their lender still closes those.
    const lending = await db
      .query("loans")
      .withIndex("by_lender", (q) => q.eq("lenderId", userId))
      .collect();
    const open = lending.filter((l) => l.status === "approved" && l.startDate <= today).map((l) => l._id);
    if (open.length > 0) throw new AppError("CONFLICT", `user ${userId} lends loans in progress, close them with closeLoan first: ${open.join(", ")}`);
    return { audit: { targetType: "users", targetId: userId, reason: `role ${u.role} -> user, trustedLender ${u.trustedLender} -> false` } };
  },
  run: async ({ db, now, today, requestId }, { userId }) => {
    const out = await closeOpenActivity(db, userId, { mode: "anonymize", now, today, requestId, actor: "operator" });
    // suspendedAt and suspendedBy stay, so a reactivated row is still suspended; the reason is free text and goes.
    await db.patch(userId, { email: undefined, displayName: undefined, suspensionReason: undefined, anonymizedAt: now, role: "user", trustedLender: false });
    return out;
  },
});

// Closes a loan in progress that its lender can't: a suspended lender, or one about to be anonymized (spec §6.8).
// The same rules as loans.markReturned and loans.markNotReturned, and like them it notifies nobody.
export const closeLoan = operatorMutation({
  action: "loans.operator_close",
  args: { loanId: v.id("loans"), outcome: v.union(v.literal("returned"), v.literal("notReturned")) },
  check: async ({ db, today }, { loanId, outcome }) => {
    const loan = await db.get(loanId);
    if (loan === null) throw new AppError("NOT_FOUND", `loan ${loanId} not found`);
    const conflict = (why: string): never => {
      throw new AppError("CONFLICT", `loan ${loanId}: ${why}`);
    };
    if (loan.status !== "approved") conflict(`cannot close a ${loan.status} loan`);
    if (loan.startDate > today) conflict("loan has not started");
    if (outcome === "notReturned" && loan.endDate >= today) conflict("loan is not overdue");
    return { audit: { targetType: "loans", targetId: loanId, reason: `approved -> ${outcome}` }, loan };
  },
  run: async ({ db, now }, { outcome }, { loan }) => {
    await transition(db, loan, outcome === "returned" ? { status: "returned", returnedAt: now } : { status: "notReturned" }, now);
    return { loanId: loan._id, status: outcome };
  },
});
