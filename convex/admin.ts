// Admin moderation (spec §4 roles, §4.5, §4.8). Every function is admin-only: the wrappers read the role from the users
// table on every call, before any target is read (ASVS 8.3.2). Step-up (spec §6.4) is added in Layer 4.
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { v } from "convex/values";
import type { DatabaseReader } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { closeToolLoans, suspendAccount, unsuspendAccount } from "./lib/cascade";
import { clampPage, vLoanStatus } from "./lib/domain";
import {
  HEALTH_COUNT_CAP,
  HEALTH_KINDS,
  HEALTH_RECENT,
  toAdminLoan,
  toAdminUser,
  toHealthEvent,
  type AdminLoanDto,
  type AdminUserDto,
  type AutomationHealthDto,
} from "./lib/dto";
import { AppError } from "./lib/errors";
import { adminMutation, adminQuery } from "./lib/functions";
import { cleanReason } from "./lib/validation";

// An anonymized row is no account until its owner signs in again (spec §6.8), so admins can't act on it.
async function targetUser(db: DatabaseReader, userId: Id<"users">): Promise<Doc<"users">> {
  const u = await db.get(userId);
  if (u === null) throw new AppError("NOT_FOUND", `user ${userId} not found`);
  if (u.anonymizedAt !== undefined) throw new AppError("CONFLICT", `user ${userId} is anonymized`);
  return u;
}

// Only the operator suspends or unsuspends an admin (spec §4.8), so admins can't lock each other out.
function assertNotAdmin(u: Doc<"users">): void {
  if (u.role !== "user") throw new AppError("FORBIDDEN", `target ${u._id} is an admin`);
}

const userAudit = (userId: Id<"users">, reason?: string) => ({ targetType: "users", targetId: userId, reason });

export const removeListing = adminMutation({
  action: "admin.tools.remove",
  args: { toolId: v.id("tools"), reason: v.string() },
  check: async ({ db }, { toolId, reason }) => {
    const tool = await db.get(toolId);
    if (tool === null) throw new AppError("NOT_FOUND", `tool ${toolId} not found`);
    if (tool.removedAt !== undefined) throw new AppError("CONFLICT", `tool ${toolId} already removed`);
    const clean = cleanReason(reason);
    return { audit: { targetType: "tools", targetId: toolId, reason: clean }, reason: clean };
  },
  run: async ({ db, user, now, today, requestId }, { toolId }, { reason }) => {
    await db.patch(toolId, { removedAt: now, removedBy: user._id, removalReason: reason });
    return closeToolLoans(db, toolId, { now, today, requestId, actor: user._id });
  },
});

export const listLoans = adminQuery({
  action: "admin.loans.list",
  args: { status: v.optional(vLoanStatus), paginationOpts: paginationOptsValidator },
  handler: async ({ db, today }, { status, paginationOpts }): Promise<PaginationResult<AdminLoanDto>> => {
    const q = status === undefined ? db.query("loans") : db.query("loans").withIndex("by_status_end", (x) => x.eq("status", status));
    const res = await q.order("desc").paginate(clampPage(paginationOpts));
    return { ...res, page: await Promise.all(res.page.map((l) => toAdminLoan(db, l, today))) };
  },
});

export const listUsers = adminQuery({
  action: "admin.users.list",
  args: { paginationOpts: paginationOptsValidator },
  handler: async ({ db }, { paginationOpts }): Promise<PaginationResult<AdminUserDto>> => {
    const res = await db.query("users").order("desc").paginate(clampPage(paginationOpts));
    return { ...res, page: res.page.map(toAdminUser) };
  },
});

export const setTrustedLender = adminMutation({
  action: "admin.users.setTrusted",
  args: { userId: v.id("users"), trusted: v.boolean() },
  check: async ({ db }, { userId, trusted }) => {
    await targetUser(db, userId);
    return { audit: userAudit(userId, `trustedLender ${trusted}`) };
  },
  run: async ({ db }, { userId, trusted }) => {
    await db.patch(userId, { trustedLender: trusted });
    return null;
  },
});

export const suspendUser = adminMutation({
  action: "admin.users.suspend",
  args: { userId: v.id("users"), reason: v.string() },
  check: async ({ db, user }, { userId, reason }) => {
    const target = await targetUser(db, userId);
    if (target._id === user._id) throw new AppError("FORBIDDEN", "caller cannot suspend their own account");
    assertNotAdmin(target);
    if (target.suspendedAt !== undefined) throw new AppError("CONFLICT", `user ${userId} already suspended`);
    const clean = cleanReason(reason);
    return { audit: userAudit(userId, clean), target, reason: clean };
  },
  // Convex first (authoritative and immediate); the caller then bans clerkUserId in Clerk (spec §4.8, Task 9).
  run: async ({ db, user, now, today, requestId }, _args, { target, reason }) => {
    const { declined, cancelled } = await suspendAccount(db, target, reason, { now, today, requestId, actor: user._id });
    return { clerkUserId: target.clerkUserId, declined, cancelled };
  },
});

export const unsuspendUser = adminMutation({
  action: "admin.users.unsuspend",
  args: { userId: v.id("users") },
  check: async ({ db }, { userId }) => {
    const target = await targetUser(db, userId);
    assertNotAdmin(target);
    if (target.suspendedAt === undefined) throw new AppError("CONFLICT", `user ${userId} is not suspended`);
    // Only the operator lifts its own suspensions, so an admin can't undo an operator's action.
    if (target.suspendedBy === "operator") throw new AppError("FORBIDDEN", `user ${userId} was suspended by the operator`);
    return { audit: userAudit(userId), clerkUserId: target.clerkUserId };
  },
  run: async ({ db }, { userId }, { clerkUserId }) => {
    await unsuspendAccount(db, userId);
    return { clerkUserId };
  },
});

// F-13: outbox backlog and the newest failure and ops events. Every read is bounded: each count reads at most
// HEALTH_COUNT_CAP + 1 rows, and recent reads the newest HEALTH_RECENT of each kind on by_kind_at before merging, so party
// activity can't crowd failures out. Outbox rows are counted, never listed (R37).
export const automationHealth = adminQuery({
  action: "admin.automation_health",
  args: {},
  handler: async ({ db }): Promise<AutomationHealthDto> => {
    const count = async (status: "pending" | "dead") =>
      (await db.query("outbox").withIndex("by_status_next", (q) => q.eq("status", status)).take(HEALTH_COUNT_CAP + 1)).length;
    const perKind = await Promise.all(
      HEALTH_KINDS.map(async (kind) =>
        (await db.query("automationEvents").withIndex("by_kind_at", (q) => q.eq("kind", kind)).order("desc").take(HEALTH_RECENT)).map((e) => ({ kind, e })),
      ),
    );
    const recent = perKind
      .flat()
      .sort((a, b) => b.e.at - a.e.at || b.e._creationTime - a.e._creationTime) // same instant: the later-written first
      .slice(0, HEALTH_RECENT)
      .map(({ kind, e }) => toHealthEvent(kind, e));
    const [pending, dead] = await Promise.all([count("pending"), count("dead")]);
    return { pending, dead, recent };
  },
});

// Read before a Clerk ban retry, so the retry never bans someone an admin has since unsuspended.
export const confirmSuspended = adminQuery({
  action: "admin.users.confirmSuspended",
  args: { userId: v.id("users") },
  handler: async ({ db }, { userId }) => {
    const u = await targetUser(db, userId);
    assertNotAdmin(u); // admins never ban admins (spec §4.8), so they never retry a ban on one either
    return { clerkUserId: u.clerkUserId, suspended: u.suspendedAt !== undefined };
  },
});
