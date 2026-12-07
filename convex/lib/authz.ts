// The only place that resolves the caller (spec §6.3). Role and suspension come from the users table on
// every call, never from token claims (ASVS 8.3.2).
import type { Auth, UserIdentity } from "convex/server";
import type { DatabaseReader } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { AppError } from "./errors";

// Carries the suspended row's id so the deny audit row can name the actor. Callers still see only the code.
export class SuspendedCallerError extends AppError {
  actorId: Id<"users">;
  constructor(actorId: Id<"users">) {
    super("ACCOUNT_SUSPENDED", "account suspended");
    this.actorId = actorId;
  }
}

// A refused session (UNAUTHENTICATED). Carries the token's subject so the deny log can say who tried. Callers still see
// only the code.
export class SessionError extends AppError {
  subject: string;
  constructor(subject: string, reason: "session_pending" | "no_sid" | "session_ended") {
    super("UNAUTHENTICATED", reason);
    this.subject = subject;
  }
}

// Clerk also issues tokens to a pending session (MFA not set up yet), with claim sts "pending". Only "active" is a
// completed sign-in, so anything else (missing included) is denied: MFA is enforced here, not only in the UI.
export const isActiveSession = (identity: UserIdentity) => identity.sts === "active";

// The session checks every entry point runs, in this order, before any users row is read: a completed sign-in, the
// Clerk session id (sid; every Clerk session token carries one, C1 probe), and that sid not on the ended-session list
// (ASVS 7.4.1). A sid with no row passes: its first token may arrive before users.ensure writes the row. endedOk is for
// users.endSession only, so ending an ended session stays a no-op. Returns the sid.
export async function checkSession(db: DatabaseReader, identity: UserIdentity, endedOk = false): Promise<string> {
  if (!isActiveSession(identity)) throw new SessionError(identity.subject, "session_pending");
  const sid = identity.sid;
  if (typeof sid !== "string") throw new SessionError(identity.subject, "no_sid");
  if (!endedOk) {
    const row = await db.query("sessions").withIndex("by_sid", (q) => q.eq("sid", sid)).unique();
    if (row?.endedAt !== undefined) throw new SessionError(identity.subject, "session_ended");
  }
  return sid;
}

// getCaller without the suspension check: mutations charge humanTiming to the resolved row first, then check
// suspension (assertNotSuspended), so a suspended caller's denies are rate-limited too (R50).
export async function resolveCaller(ctx: { auth: Auth; db: DatabaseReader }): Promise<Doc<"users">> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new AppError("UNAUTHENTICATED", "no identity");
  await checkSession(ctx.db, identity);
  const user = await ctx.db
    .query("users")
    .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
    .unique();
  if (user === null) throw new AppError("NOT_PROVISIONED", "identity has no users row");
  // An anonymized row is no account until users.ensure reactivates it, which audits the return (spec §6.8).
  if (user.anonymizedAt !== undefined) throw new AppError("NOT_PROVISIONED", `users row ${user._id} is anonymized`);
  return user;
}

export function assertNotSuspended(u: Doc<"users">): void {
  if (u.suspendedAt !== undefined) throw new SuspendedCallerError(u._id);
}

export async function getCaller(ctx: { auth: Auth; db: DatabaseReader }): Promise<Doc<"users">> {
  const user = await resolveCaller(ctx);
  assertNotSuspended(user);
  return user;
}

export function assertAdmin(u: Doc<"users">): void {
  if (u.role !== "admin") throw new AppError("FORBIDDEN", "admin role required");
}

// NOT_FOUND (not FORBIDDEN) so a caller can't tell someone else's tool from a missing one.
export function assertToolOwner(u: Doc<"users">, t: Doc<"tools"> | null): asserts t is Doc<"tools"> {
  if (t === null || t.removedAt !== undefined || t.ownerId !== u._id) {
    throw new AppError("NOT_FOUND", t === null ? "tool not found" : `tool ${t._id} removed or not owned by caller`);
  }
}

export function assertLoanParty(u: Doc<"users">, l: Doc<"loans"> | null): asserts l is Doc<"loans"> {
  if (l === null || (l.lenderId !== u._id && l.borrowerId !== u._id)) {
    throw new AppError("NOT_FOUND", l === null ? "loan not found" : `caller is not a party to loan ${l._id}`);
  }
}

// Spec §4.8: a suspended owner's tools are hidden everywhere, so they read as missing.
export async function ownerActive(db: DatabaseReader, t: Doc<"tools">): Promise<boolean> {
  const o = await db.get(t.ownerId);
  return o !== null && o.suspendedAt === undefined;
}
