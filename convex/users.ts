import type { UserIdentity } from "convex/server";
import { writeAudit } from "./lib/audit";
import { OPEN_SESSIONS_MAX } from "./lib/cascade";
import { LIMITS } from "./lib/domain";
import { toMe } from "./lib/dto";
import { isRecipientAddress } from "./lib/email";
import { log } from "./lib/log";
import { AppError } from "./lib/errors";
import { Denied, identityMutation, userQuery } from "./lib/functions";
import { cleanText, hasLink } from "./lib/validation";
import type { DatabaseWriter } from "./_generated/server";
import type { Id } from "./_generated/dataModel";

const sessionRow = (db: DatabaseWriter, sid: string) => db.query("sessions").withIndex("by_sid", (q) => q.eq("sid", sid)).unique();

// Provisioning must never fail on a claim: anything unusable becomes "Neighbor", a name with a link included (R45: the
// name is mailed from LendLoop's own sender).
function displayNameFrom(raw: unknown): string {
  if (typeof raw !== "string") return "Neighbor";
  const cut = [...raw.normalize("NFC").trim()].slice(0, LIMITS.displayNameMax).join("");
  try {
    const name = cleanText(cut, { min: 1, max: LIMITS.displayNameMax, multiline: false });
    return hasLink(name) ? "Neighbor" : name;
  } catch (e) {
    if (e instanceof AppError) return "Neighbor";
    throw e;
  }
}

// The email later becomes an n8n recipient, so even a signed claim must pass n8n's own rule (R36); anything else is
// stored as no email.
function emailFrom(raw: unknown): string | undefined {
  return isRecipientAddress(raw) ? raw : undefined;
}

export const ensure = identityMutation({
  action: "users.ensure",
  args: {},
  handler: async ({ db, identity, sid, now, requestId }) => {
    const userId = await upsertUser(db, identity, now, requestId);
    if (userId instanceof Denied) return userId;
    // The caller's session row (identityMutation has refused an ended sid, so this never reopens one).
    const row = await sessionRow(db, sid);
    if (row !== null) {
      await db.patch(row._id, { lastActiveAt: now });
      return null;
    }
    // A new sid: at the cap (lib/cascade.ts#OPEN_SESSIONS_MAX), end the user's least recently active open row, the
    // oldest on a tie. Only Convex ends it: that device's Clerk session stays signed in (Layer 4 PR 2).
    const open = await db
      .query("sessions")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("endedAt", undefined))
      .take(OPEN_SESSIONS_MAX);
    if (open.length === OPEN_SESSIONS_MAX) {
      const idlest = open.reduce((a, b) => (b.lastActiveAt < a.lastActiveAt ? b : a));
      await db.patch(idlest._id, { endedAt: now });
      log("warn", "session.evicted", { requestId, subject: identity.subject, sid: idlest.sid });
    }
    await db.insert("sessions", { sid, userId, firstSeenAt: now, lastActiveAt: now });
    return null;
  },
});

async function upsertUser(db: DatabaseWriter, identity: UserIdentity, now: number, requestId: string): Promise<Id<"users"> | Denied> {
  // Only these fields come from the token. role, trustedLender and suspension never do.
  const profile = { displayName: displayNameFrom(identity.name), email: emailFrom(identity.email), lastSeenAt: now };
  const existing = await db
    .query("users")
    .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
    .unique();
  if (existing === null) {
    const id = await db.insert("users", {
      ...profile,
      tokenIdentifier: identity.tokenIdentifier,
      clerkUserId: identity.subject,
      role: "user",
      trustedLender: false,
      createdAt: now,
    });
    await writeAudit(db, { requestId, actorId: id, actor: "user", action: "user.first_seen", targetType: "users", targetId: id, decision: "allow" });
    return id;
  }
  // An operator's erasure (or a legacy row with no anonymizedBy) is final: refuse, change nothing, audit the deny.
  if (existing.anonymizedAt !== undefined && existing.anonymizedBy !== "retention") {
    await writeAudit(db, { requestId, actorId: existing._id, actor: "user", action: "users.ensure", targetType: "users", targetId: existing._id, decision: "deny", reason: "operator_erased" });
    return new Denied("NOT_PROVISIONED", "operator_erased");
  }
  // Re-sync from the current identity (undefined email clears it). A user retention anonymized who signs in again
  // is reactivated with fresh data; old loans and audit rows are untouched.
  await db.patch(existing._id, { ...profile, anonymizedAt: undefined, anonymizedBy: undefined });
  if (existing.anonymizedAt !== undefined) {
    await writeAudit(db, {
      requestId,
      actorId: existing._id,
      actor: "user",
      action: "user.reactivated",
      targetType: "users",
      targetId: existing._id,
      decision: "allow",
    });
  }
  return existing._id;
}

// Sign-out (components/SignOut.tsx): ends the caller's sid, so its tokens are refused at once (ASVS 7.4.1), not only
// once Clerk stops minting them. Idempotent: an ended sid stays ended at its first endedAt. A sid ensure never saw gets
// a row, already ended. With no users row there is nothing to attach one to: that sid stays off the list, and its
// tokens keep reaching ensure until exp (up to 60 s, as before the list). EnsureUser runs ensure first, so the app's own
// sign-out always finds a row.
export const endSession = identityMutation({
  action: "users.endSession",
  args: {},
  endedOk: true,
  handler: async ({ db, identity, sid, now }) => {
    const row = await sessionRow(db, sid);
    if (row !== null) {
      if (row.endedAt === undefined) await db.patch(row._id, { endedAt: now });
      return null;
    }
    const user = await db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", identity.tokenIdentifier))
      .unique();
    if (user !== null) await db.insert("sessions", { sid, userId: user._id, firstSeenAt: now, lastActiveAt: now, endedAt: now });
    return null;
  },
});

export const me = userQuery({
  args: {},
  handler: async ({ user, today }) => toMe(user, today),
});
