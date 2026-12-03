import { writeAudit } from "./lib/audit";
import { LIMITS } from "./lib/domain";
import { toMe } from "./lib/dto";
import { isRecipientAddress } from "./lib/email";
import { AppError } from "./lib/errors";
import { identityMutation, userQuery } from "./lib/functions";
import { cleanText, hasLink } from "./lib/validation";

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
  handler: async ({ db, identity, now, requestId }) => {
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
      return null;
    }
    // Re-sync from the current identity (undefined email clears it). An anonymized user who signs in again
    // is reactivated with fresh data; old loans and audit rows are untouched.
    await db.patch(existing._id, { ...profile, anonymizedAt: undefined });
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
    return null;
  },
});

export const me = userQuery({
  args: {},
  handler: async ({ user, today }) => toMe(user, today),
});
