import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays, todayUtc } from "../../convex/lib/dates";
import type { LoanStatus } from "../../convex/lib/domain";
import type { ErrorCode } from "../../convex/lib/errors";
import { IDENTITIES, caller, minted, type T, type Users } from "../convex/setup";

export type Role = "anonymous" | "owner" | "other" | "admin";
export type Outcome = "allow" | `deny:${ErrorCode}`;
export type Fixtures = { users: Users };
export type Row = {
  fn: string;
  kind: "query" | "mutation";
  rule: string;
  anonymous: Outcome;
  owner: Outcome;
  other: Outcome;
  admin: Outcome;
  // Admin mutations only: the admin calling with no assertion, as a browser calling Convex directly would (7.4.2).
  adminNoAssertion?: Outcome;
  // assert: false sends an admin mutation without its assertion (the adminNoAssertion column).
  invoke: (t: T, who: Role, fx: Fixtures, assert?: boolean) => Promise<unknown>;
};

const toolInput = { name: "Drill", category: "power_tools", condition: "good", description: "Cordless drill" } as const;
const BROWSE = { paginationOpts: { numItems: 10, cursor: null } };
const toolOf = (t: T, ownerId: Id<"users">): Promise<Id<"tools">> =>
  t.run((ctx) => ctx.db.insert("tools", { ...toolInput, ownerId, createdAt: 1, updatedAt: 1 }));
// A live tool owned by the "owner" fixture user.
const ownedTool = (t: T, fx: Fixtures) => toolOf(t, fx.users.owner);

// The matrix runs on the real clock: loan dates sit days away from any boundary, so a run near midnight can't flake.
const day = (n: number) => addDays(todayUtc(Date.now()), n);
// A loan whose other party is a user outside the fixtures, so "other" and "admin" are non-parties.
// `party` says which side the "owner" fixture user is on.
async function loanWith(t: T, fx: Fixtures, party: "lender" | "borrower", status: LoanStatus, start: number, end: number): Promise<Id<"loans">> {
  const outsider = await t.run((ctx) =>
    ctx.db.insert("users", { tokenIdentifier: "matrix|outsider", clerkUserId: "outsider", role: "user", trustedLender: false, createdAt: 1, lastSeenAt: 1 }),
  );
  const [lenderId, borrowerId] = party === "lender" ? [fx.users.owner, outsider] : [outsider, fx.users.owner];
  const toolId = await toolOf(t, lenderId);
  return t.run((ctx) =>
    ctx.db.insert("loans", { toolId, lenderId, borrowerId, status, startDate: day(start), endDate: day(end), version: 1 }),
  );
}
const LOAN_NON_PARTY = "Non-parties, an admin included, get NOT_FOUND so the loan's existence is not revealed.";
// A user outside the fixtures with an admin-imposed suspension in place: the target an admin may unsuspend (an
// operator-imposed one is FORBIDDEN to admins, see admin.test.ts).
const suspendedOutsider = (t: T, by: Id<"users">) =>
  t.run((ctx) =>
    ctx.db.insert("users", {
      tokenIdentifier: "matrix|suspended",
      clerkUserId: "suspended",
      role: "user",
      trustedLender: false,
      createdAt: 1,
      lastSeenAt: 1,
      suspendedAt: 1,
      suspendedBy: by,
      suspensionReason: "matrix fixture",
    }),
  );
// Admin mutations take a server-minted assertion (convex/lib/assertion.ts): every caller gets a valid one for itself, as
// the Next server would mint it, so the role decides; assert false sends none.
const adminArgs = async <A extends Record<string, unknown>>(who: Role, action: string, args: A, assert = true) =>
  assert && who !== "anonymous" ? minted(IDENTITIES[who].subject, action, args) : args;
const ASSERTED =
  "Called only through the admin page's server actions: the call carries a single-use assertion the Next server minted (HMAC-SHA256 with ADMIN_ASSERTION_KEY) for this admin, this action and exactly these args, valid 60 s; it is checked after the role and adminAction, before the target is read, and without a valid one the call is FORBIDDEN and audited (reason assertion_malformed, _bad_signature, _expired, _mismatch or _replayed; 7.4.2).";
const ADMIN_ONLY = "Admin only (role read from the users table on every call); every other caller gets FORBIDDEN before the target is read.";
const USER_CASCADE =
  "their own requested loans are cancelled (lender notified), requested loans on their tools are declined (borrower notified), approved loans with today < startDate on either side are cancelled (counterparty notified), loans in progress are untouched";

export const MATRIX: Row[] = [
  {
    fn: "users.ensure",
    kind: "mutation",
    rule:
      "Any verified identity. Upserts only the caller's own row (by tokenIdentifier) from token claims: displayName (\"Neighbor\" if unusable or holding a link, R45), email, lastSeenAt. Creates every new row with role user (trustedLender false) and never changes an existing row's role, trustedLender or suspension fields. Also upserts the caller's own session row (the token's sid: firstSeenAt on insert, lastActiveAt every call); an ended sid is refused UNAUTHENTICATED (session_ended), so ensure never reopens one. Works while suspended. Returns null.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).mutation(api.users.ensure, {}),
  },
  {
    fn: "users.endSession",
    kind: "mutation",
    rule:
      "Any verified identity with a sid (no users row needed, works while suspended; limited by its own endSession bucket, keyed by the sid, so a spent ensure bucket or another session of the same user cannot stop a sign-out). Sign-out (components/SignOut.tsx): sets endedAt on the caller's own session row only (by the token's sid), inserting it already ended if missing (when the caller has a users row), so every later call with that sid is refused UNAUTHENTICATED (session_ended, ASVS 7.4.1). Idempotent: an ended sid is let through and keeps its first endedAt. Returns null.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).mutation(api.users.endSession, {}),
  },
  {
    fn: "users.me",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Reads only the caller's own row. Returns displayName, role, trustedLender, todayUtc (never email).",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.users.me, {}),
  },
  {
    fn: "tools.listPublic",
    kind: "query",
    rule: "Anyone, including anonymous. Returns only name and category of non-removed, currently available tools whose owner is not suspended (newest first, max 100), reading at most 2,000 non-removed tools and about 1,000 owner and availability reads (each owner once), so the list can come up short.",
    anonymous: "allow",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.tools.listPublic, {}),
  },
  {
    fn: "tools.browse",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Non-removed tools of non-suspended owners as cards (never email); page size clamped to 50.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.tools.browse, BROWSE),
  },
  {
    fn: "tools.mine",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Returns only the caller's own non-removed tools (newest 100).",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.tools.mine, {}),
  },
  {
    fn: "tools.create",
    kind: "mutation",
    rule: "Provisioned, non-suspended caller. Creates a tool owned by the caller; name, category, condition and description are validated and normalized. A name with a link (a URL scheme, www., @, a bare domain or a dotted IPv4 address, matched after NFKC with invisible default-ignorable characters removed; R45, R58) is INVALID_INPUT.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).mutation(api.tools.create, toolInput),
  },
  {
    fn: "tools.update",
    kind: "mutation",
    rule: "The tool's owner only, while the tool is not removed. Anyone else, an admin included, gets NOT_FOUND so tool existence is not revealed. Fields are validated as on create, so a name with a link is INVALID_INPUT (R45).",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) => caller(t, who).mutation(api.tools.update, { toolId: await ownedTool(t, fx), ...toolInput }),
  },
  {
    fn: "tools.remove",
    kind: "mutation",
    rule: "The tool's owner only (soft delete), refused with CONFLICT while a requested or approved loan exists. Anyone else, an admin included, gets NOT_FOUND; admins remove listings only through the admin function.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) => caller(t, who).mutation(api.tools.remove, { toolId: await ownedTool(t, fx) }),
  },
  {
    fn: "loans.request",
    kind: "mutation",
    rule:
      "Provisioned, non-suspended caller, on a live tool whose owner is not suspended (otherwise NOT_FOUND). Owner column: the tool's owner, who may not borrow their own tool (FORBIDDEN). Dates are validated (start today to 90 days ahead, at most 30 days); an overlapping requested loan by the same borrower on the tool is CONFLICT, and so is any overlap (inclusive) with an approved loan on the tool, whoever borrows it, because those dates are booked. Creates a requested loan and notifies the lender.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "allow",
    admin: "allow",
    invoke: async (t, who, fx) =>
      caller(t, who).mutation(api.loans.request, { toolId: await ownedTool(t, fx), startDate: day(3), endDate: day(5) }),
  },
  {
    fn: "loans.cancel",
    kind: "mutation",
    rule: `Owner column: the borrower. The borrower may cancel a requested loan (the lender gets FORBIDDEN and declines instead). Either party may cancel an approved loan while today < startDate; otherwise CONFLICT. The other party is notified. ${LOAN_NON_PARTY}`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) => caller(t, who).mutation(api.loans.cancel, { loanId: await loanWith(t, fx, "borrower", "requested", 3, 5) }),
  },
  {
    fn: "loans.approve",
    kind: "mutation",
    rule: `Owner column: the lender. Lender only (the borrower gets FORBIDDEN), while requested and startDate >= today, with no overlapping approved loan and no overdue approved loan on the tool (otherwise CONFLICT), all checked in the same transaction. Also CONFLICT if the tool is removed, its owner is suspended, or the borrower is suspended or anonymized (re-checked at decision time). Overlapping requested loans are auto-declined in that transaction; each one is audited as loans.auto_decline and its borrower notified. ${LOAN_NON_PARTY}`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) => caller(t, who).mutation(api.loans.approve, { loanId: await loanWith(t, fx, "lender", "requested", 3, 5) }),
  },
  {
    fn: "loans.decline",
    kind: "mutation",
    rule: `Owner column: the lender. Lender only (the borrower gets FORBIDDEN), while requested (otherwise CONFLICT). The borrower is notified. ${LOAN_NON_PARTY}`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) => caller(t, who).mutation(api.loans.decline, { loanId: await loanWith(t, fx, "lender", "requested", 3, 5) }),
  },
  {
    fn: "loans.markReturned",
    kind: "mutation",
    rule: `Owner column: the lender. Lender only (the borrower gets FORBIDDEN), while approved and startDate <= today (otherwise CONFLICT). Nobody is notified. ${LOAN_NON_PARTY}`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) =>
      caller(t, who).mutation(api.loans.markReturned, { loanId: await loanWith(t, fx, "lender", "approved", -3, 3) }),
  },
  {
    fn: "loans.markNotReturned",
    kind: "mutation",
    rule: `Owner column: the lender. Lender only (the borrower gets FORBIDDEN), while approved and overdue, endDate < today (otherwise CONFLICT). Terminal. Nobody is notified. ${LOAN_NON_PARTY}`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "deny:NOT_FOUND",
    admin: "deny:NOT_FOUND",
    invoke: async (t, who, fx) =>
      caller(t, who).mutation(api.loans.markNotReturned, { loanId: await loanWith(t, fx, "lender", "approved", -10, -3) }),
  },
  {
    fn: "loans.myRequests",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Only loans where the caller is the borrower, newest first, with the lender as counterparty (display name and trustedLender, never email); page size clamped to 1-50. Each loan carries its automation activity: up to 5 of its newest lender_notified, borrower_notified and reminder_sent events (an allow-list), kind and time only, never a failure kind or an event's detail.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.loans.myRequests, BROWSE),
  },
  {
    fn: "loans.incoming",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Only loans where the caller is the lender, newest first, with the borrower as counterparty (display name and trustedLender, never email); page size clamped to 1-50. Each loan carries the same automation activity as in loans.myRequests.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.loans.incoming, BROWSE),
  },
  {
    fn: "admin.removeListing",
    kind: "mutation",
    rule: `${ADMIN_ONLY} ${ASSERTED} Soft-removes any live tool (missing NOT_FOUND, already removed CONFLICT) with a reason of 1-200 characters, cleaned (else INVALID_INPUT), recording removedAt, removedBy and removalReason. In the same transaction: requested loans on the tool are declined (borrower notified), approved loans with today < startDate are cancelled (both parties notified), loans in progress are untouched; one loans.cascade_tool_removed audit row per closed loan. Returns the declined and cancelled counts.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    adminNoAssertion: "deny:FORBIDDEN",
    invoke: async (t, who, fx, assert) => caller(t, who).mutation(api.admin.removeListing, await adminArgs(who, "admin.tools.remove", { toolId: await ownedTool(t, fx), reason: "spam" }, assert)),
  },
  {
    fn: "admin.listLoans",
    kind: "query",
    rule: `${ADMIN_ONLY} All loans, newest first; with a status filter, only that status, latest end date first. Page size clamped to 1-50. Each row: tool name, lender and borrower display names ("deleted user" once anonymized), dates, status and phase. Never email.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.admin.listLoans, BROWSE),
  },
  {
    fn: "admin.listUsers",
    kind: "query",
    rule: `${ADMIN_ONLY} All users, newest first; page size clamped to 1-50. Each row: display name ("deleted user" once anonymized), role, trustedLender, anonymized, suspended, suspendedByOperator. Never email.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.admin.listUsers, BROWSE),
  },
  {
    fn: "admin.setTrustedLender",
    kind: "mutation",
    rule: `${ADMIN_ONLY} ${ASSERTED} Sets or clears a user's trustedLender flag (missing user NOT_FOUND, anonymized user CONFLICT). The flag is a badge only and grants no permission.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    adminNoAssertion: "deny:FORBIDDEN",
    invoke: async (t, who, fx, assert) => caller(t, who).mutation(api.admin.setTrustedLender, await adminArgs(who, "admin.users.setTrusted", { userId: fx.users.owner, trusted: true }, assert)),
  },
  {
    fn: "admin.suspendUser",
    kind: "mutation",
    rule: `${ADMIN_ONLY} ${ASSERTED} The target must exist (NOT_FOUND) and not be anonymized (CONFLICT), must not be the caller and must have role user (FORBIDDEN: only the operator suspends an admin), and must not already be suspended (CONFLICT); reason 1-200 characters, cleaned (INVALID_INPUT). Sets suspendedAt, suspendedBy and suspensionReason and ends every open session of the target (ASVS 7.4.2), so a token they already hold is refused UNAUTHENTICATED (session_ended) and a new sign-in is denied ACCOUNT_SUSPENDED. In the same transaction ${USER_CASCADE}; their listings are hidden by the owner filter, not removed; one loans.cascade_suspend audit row per closed loan. Returns clerkUserId (for the Clerk ban) and the counts.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    adminNoAssertion: "deny:FORBIDDEN",
    invoke: async (t, who, fx, assert) => caller(t, who).mutation(api.admin.suspendUser, await adminArgs(who, "admin.users.suspend", { userId: fx.users.owner, reason: "spam" }, assert)),
  },
  {
    fn: "admin.unsuspendUser",
    kind: "mutation",
    rule: `${ADMIN_ONLY} ${ASSERTED} The target must exist (NOT_FOUND), not be anonymized (CONFLICT), have role user (FORBIDDEN: an admin's suspension is lifted by the operator), be suspended (CONFLICT) and not have been suspended by the operator (FORBIDDEN: only the operator lifts its own suspensions). Clears the suspension: access and listings come back; loans closed by the suspension stay closed. Returns clerkUserId (for the Clerk unban).`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    adminNoAssertion: "deny:FORBIDDEN",
    invoke: async (t, who, fx, assert) => caller(t, who).mutation(api.admin.unsuspendUser, await adminArgs(who, "admin.users.unsuspend", { userId: await suspendedOutsider(t, fx.users.admin) }, assert)),
  },
  {
    fn: "admin.confirmSuspended",
    kind: "query",
    rule: `${ADMIN_ONLY} Returns the target's clerkUserId and whether Convex has them suspended (missing user NOT_FOUND, anonymized user CONFLICT, admin target FORBIDDEN), so a Clerk ban retry only bans a user who is still suspended.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    invoke: (t, who, fx) => caller(t, who).query(api.admin.confirmSuspended, { userId: fx.users.owner }),
  },
  {
    fn: "admin.automationHealth",
    kind: "query",
    rule: `${ADMIN_ONLY} No arguments. Counts outbox rows pending and dead, each reading at most 1001 rows (the UI shows 1000+), and lists the 20 newest automation events of the failure and ops kinds (notification_dead, notification_skipped, reminder_failed, escalation_skipped, n8n_error, overdue_capped, n8n_auth_failures): kind, time, loan id if any, and the event's non-PII detail. Outbox rows are counted, never listed, so no row's lastError is shown. Never email or a name.`,
    anonymous: "deny:UNAUTHENTICATED",
    owner: "deny:FORBIDDEN",
    other: "deny:FORBIDDEN",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.admin.automationHealth, {}),
  },
];

// Internal functions: not in the generated client `api`, so no browser or token can call them. Only `npx convex run`
// with the deployment admin key reaches them. authz-matrix.test.ts pins that this list is exactly the internal
// functions, each built by operatorMutation; admin.test.ts covers their behaviour.
export type OperatorFn = { fn: string; rule: string };
export const OPERATOR_FUNCTIONS: OperatorFn[] = [
  {
    fn: "internal.admin.setRole",
    rule: "Sets role user or admin for the one non-anonymized user with exactly that email: no match NOT_FOUND, several CONFLICT. Takes effect on that user's next call (ASVS 8.3.2). Audited with the role change as the reason.",
  },
  {
    fn: "internal.admin.suspendUser",
    rule: `Suspends the one non-anonymized user with exactly that email (NOT_FOUND or CONFLICT as for setRole), admins included. Already suspended CONFLICT; reason 1-200 characters, cleaned (INVALID_INPUT). Ends every open session of the target, as the admin path does. In the same transaction ${USER_CASCADE}; their listings are hidden. One loans.cascade_suspend audit row per closed loan. Returns userId and clerkUserId; the Clerk ban is a manual step.`,
  },
  {
    fn: "internal.admin.unsuspendUser",
    rule: "Lifts the suspension of the one non-anonymized user with exactly that email (NOT_FOUND or CONFLICT as for setRole), admins included; not suspended CONFLICT. Access and listings come back; loans the suspension closed stay closed. Returns userId and clerkUserId; the Clerk unban is a manual step.",
  },
  {
    fn: "internal.admin.anonymizeUser",
    rule: `Missing user NOT_FOUND, already anonymized CONFLICT. Also CONFLICT while the user is the lender on an approved loan with startDate <= today (in progress or overdue), because only the lender can close it; the log reason lists those loan ids, and the operator closes them with closeLoan first. Loans the user borrows don't block. In one transaction ${USER_CASCADE}; their live listings are soft-removed with reason account_anonymized; then email, displayName and suspensionReason are cleared (a suspension itself stays), role is reset to user and trustedLender to false (least privilege: a reactivated row comes back unprivileged), and anonymizedAt is set; the allow row records the privilege change. One audit row per closed loan (loans.cascade_anonymize) and per removed listing (tools.cascade_anonymize). The user's next call is NOT_PROVISIONED until users.ensure reactivates them.`,
  },
  {
    fn: "internal.admin.closeLoan",
    rule: "Closes an approved loan whose startDate <= today as returned (sets returnedAt), or as notReturned once overdue (endDate < today); any other state CONFLICT, missing loan NOT_FOUND. The same rules as loans.markReturned and loans.markNotReturned, for a lender who can't act (suspended, or about to be anonymized). Goes through the loan transition (version bump) and notifies nobody. Audited as loans.operator_close with reason approved -> <outcome>. Returns loanId and the new status.",
  },
];

// Layer 2 internal functions with no caller: crons, the outbox and n8n's service mutations. authz-matrix.test.ts pins
// that OPERATOR_FUNCTIONS and this list together are exactly the internal functions, each with its wrapper kind.
export type SystemFn = { fn: string; kind: "systemMutation" | "systemQuery" | "systemAction" | "serviceMutation"; trigger: string; rule: string };
export const SYSTEM_FUNCTIONS: SystemFn[] = [
  {
    fn: "jobs.daily",
    kind: "systemMutation",
    trigger: "Cron loan-jobs, daily at 00:15 UTC.",
    rule: "One transaction per run. Escalation: approved loans with endDate <= today - 8 (day 8 of being overdue, after the day 1-7 reminders), scanned newest first (so a newly overdue loan is never hidden behind the escalated backlog), until 200 are newly handled (the rest wait for the next run) or 1000 loans are scanned (a jobs.escalation_scan_capped warning is logged). Each gets one `overdue_escalation` outbox row for the lender, keyed `<loanId>:escalation`, and escalatedAt stamped on the loan in the same transaction (no version bump); the scan reads only approved loans with no escalatedAt, so a loan is escalated once ever, even after retention deletes its outbox row (R64). A loan with an escalation row but no escalatedAt (escalated before the marker) is backfilled with the row's creation time and nothing is enqueued. A lender whose row is missing, suspended or anonymized gets a `skipped` row (lastError lender_inactive) and an escalation_skipped event instead. Expiry: `requested` loans with startDate < today, at most 200 per run (the rest wait for the next run): declined through the loan transition (decidedAt and closedAt set, version bump) with a request_expired notification for the borrower, whatever the borrower's state. One loans.expire audit row per loan (actor system, reason start date passed) and one jobs.daily row per run with the counts (escalated, skipped, expired), written even when all are 0. Outbox rows hold references only (ASVS 14.2.6).",
  },
  {
    fn: "outbox.sweep",
    kind: "systemMutation",
    trigger: "Cron outbox-sweep, every minute.",
    rule: "At most 25 outbox rows per run, in index order. First `sending` rows whose 600 s n8n send lease has expired: back to `pending` with lastError send_unconfirmed and backoff, or `dead` on attempt 6 or a malformed attempts value. Then due `pending` rows: attempts already 6 (attempt 6's lease expired unsettled) or a malformed attempts value (not an integer 0-5) → `dead` with lastError timeout; otherwise attempts + 1, a 120 s lease, and outbox.deliver scheduled for that attempt. A dead row writes a notification_dead automation event.",
  },
  {
    fn: "outbox.payload",
    kind: "systemQuery",
    trigger: "Called by outbox.deliver.",
    rule: "Stale unless the row exists, is `pending` and is on that attempt. Skip reasons, checked in order: loan_missing, tool_missing, recipient_missing, recipient_anonymized, no_email, then for an `overdue_escalation` only (re-checked at delivery, ASVS 2.3.1) loan_not_overdue (the loan is no longer `approved`) and recipient_suspended (the lender was suspended after enqueue); every other kind still reaches a suspended recipient. Otherwise the eventId (the row's eventKey) and exactly kind, recipientEmail, recipientDisplayName, counterpartyDisplayName, toolName, startDate, endDate, status and attempt (ASVS 14.2.6): the recipient's email is the only email and no internal id is among the payload fields (the envelope eventId embeds the loan id and, but for an escalation, the recipient's user id); an anonymized or missing counterparty is \"deleted user\", a missing display name \"Neighbor\". A stored name with a link (R45) is sent as \"Neighbor\" (recipient or counterparty) or \"(name hidden)\" (tool name, R56); the row still sends.",
  },
  {
    fn: "outbox.settle",
    kind: "systemMutation",
    trigger: "Called by outbox.deliver.",
    rule: "delivered applies to a `pending` or `sending` row whatever its attempt and writes lender_notified or borrower_notified (none if the loan is gone); a row already final is a no-op. skipped and failed apply only to a `pending` row on the same attempt: skipped writes notification_skipped; failed backs off 1 m, 5 m, 30 m, 2 h, 6 h (±10 %), and attempt 6 goes `dead` with notification_dead. Anything else (an older or newer attempt, or n8n holding the claim) is ignored and logged.",
  },
  {
    fn: "outbox.deliver",
    kind: "systemAction",
    trigger: "Scheduled by outbox.sweep, once per claimed attempt.",
    rule: "Runs outbox.payload: stale stops, skip settles skipped. Fetches only N8N_WEBHOOK_BASE_URL + /lendloop-notify, validated on every delivery (http, host n8n, no credentials, query or fragment; ASVS 13.2.4, 13.2.5); an invalid URL or a missing or empty key or key ID settles failed with config before signing. Signs the body with key C2N and a fresh nonce, POSTs with redirect manual, and gives up after 60 s (abort and timer). 2xx → delivered; 502 → no settle (n8n already reported send_failed; a lost report is recovered by the send lease); 409 (n8n's claim was refused, or n8n could not claim) → re-runs outbox.payload to classify the refusal: a skip reason settles skipped with that reason (the row stopped being deliverable since payload ran), anything else http_409. This is a classification step, not an atomic one: the skip is decided in that query and applied by settle, which re-checks state and attempt only, so a row that changes in between fails closed (no email; a stale re-run's settle is ignored). The send itself is gated atomically at n8n's claim (ASVS 15.4.2); any other status → http_<status>; abort or timer → timeout; any other throw → network. The response body is never read or logged.",
  },
  {
    fn: "n8n.notificationStep",
    kind: "serviceMutation",
    trigger: "POST /n8n/notifications (n8n's request-notification workflow).",
    rule: "Claim and confirm for one outbox email; the envelope eventId is the row's eventKey (no row NOT_FOUND). claim is granted ({send: true}) only while the row is `pending` on that attempt, no claim of that attempt was granted before (claimedAttempt), and outbox.payload would still send it: the same skip reasons, re-checked at the claim in the same transaction that takes the row (ASVS 15.4.2, 2.3.1, 14.2.4, 14.2.7), so an escalation whose loan closed or whose lender was suspended since, or any email whose recipient was erased since, is refused. The claim re-checks the recipient's current state, but n8n mails the address outbox.payload gave it earlier, so an email re-synced at sign-in between the two can be mailed to the old address once (accepted). A granted claim goes `sending` with a 600 s send lease and records claimedAttempt. Any other claim gets {send: false} and writes nothing, a second claim of an attempt after its failed step included, so each attempt sends at most one email; a first claim after Convex's own failed settle on that attempt is still granted while the row is deliverable. A claim refused for a skip reason writes nothing: if Convex's outbox.deliver is still waiting on n8n, n8n answers it 409 and deliver re-runs outbox.payload and settles the row `skipped` with that reason; otherwise (a late claim) the row stays `pending` and the next sweep's outbox.payload skips it. sent and failed never re-check: once n8n holds a claim the email may be out. sent: a `pending` or `sending` row goes `delivered` with lender_notified or borrower_notified, whatever the attempt; otherwise a no-op. failed: only a `sending` row on that attempt backs off with lastError send_failed (`dead` with notification_dead on attempt 6); otherwise a no-op. Audited as `n8n.notification_<step>` on the outbox row, reason `attempt=<n> granted=<bool>` (claim; a refusal for a skip reason adds ` skip=<reason>`) or `applied=<bool>`.",
  },
  {
    fn: "n8n.overdue",
    kind: "serviceMutation",
    trigger: "POST /n8n/overdue (n8n's daily overdue-reminder workflow).",
    rule: "Approved loans with endDate in [today−7, today−1], oldest first, at most 200 listed. Leaves out a loan whose borrower is missing, anonymized or has no email, one whose tool row is missing (it can't be described; it takes no slot of the 200), and one with a reminder for today that is `sent` or `sending` for under 600 s. Returns forDate (today) and, per loan, exactly loanId, borrowerEmail, borrowerDisplayName (\"Neighbor\" if unset or holding a link, R45), toolName (\"(name hidden)\" if it holds a link, R56) and endDate: the borrower's own email is the only email, and no lender data (ASVS 14.2.6). At most 1,000 loans are read per list, skipped ones included; past that the list stops with what it has and logs n8n.overdue_scan_capped (the call's requestId, scanned and limit). Writes nothing else but the nonce and its audit row (n8n.list_overdue, reason `count=<n>`), except when the list is full: 200 listed means newer overdue loans wait behind the same oldest 200, so one overdue_capped automation event (source convex, detail `count=200 forDate=<today>`) is written, at most once per forDate (ASVS 16.5.2).",
  },
  {
    fn: "n8n.reminderStep",
    kind: "serviceMutation",
    trigger: "POST /n8n/reminders (n8n's daily overdue-reminder workflow).",
    rule: "loanId that is not a loans id INVALID_INPUT; forDate other than today or yesterday (a run that crossed UTC midnight) INVALID_INPUT; missing loan NOT_FOUND. A claim only: a loan that is requested, declined or cancelled, or not 1-7 days past its endDate on forDate, CONFLICT (sent and failed are recorded even if the loan closed after the claim). On the (loanId, forDate) reminder: claim is granted ({send: true}; the row goes `sending` with recordedAt now and the caller's executionId) when there is no row, it `failed`, or its `sending` claim is 600 s old or more; otherwise {send: false}. A claim the row allows also re-checks the loan, then the borrower with the overdue list's own rule, in the same transaction (M5): a loan returned or closed (notReturned) since the list, a borrower whose row is gone, who is anonymized, or whose address is missing or one n8n refuses gets {send: false} with nothing written and ` skip=loan_state`, ` skip=borrower_missing`, ` skip=borrower_anonymized` or ` skip=no_email` on the audit reason; never a 400, which would fail the n8n run into its error workflow. The claim re-checks the borrower's current state, but n8n mails the address the overdue list gave it earlier, so an email re-synced at sign-in between the two can be mailed to the old address once (accepted). sent: any state but `sent` (no row included) → `sent` with a reminder_sent event. failed: only a `sending` row claimed by the same executionId → `failed` with a reminder_failed event, so a late failed from an execution whose claim expired can't free a live re-claim; anything else is a no-op. Audited as `n8n.reminder_<step>`, target `<loanId>:<forDate>`, reason `granted=<bool>` (claim, with any skip) or `applied=<bool>`.",
  },
  {
    fn: "n8n.authProbe",
    kind: "systemMutation",
    trigger: "Called by n8nRoute for each POST /n8n/* request it refuses before the signature verifies (body_too_large or bad_signature).",
    rule: "The n8n_auth_failures alarm (R47): detection on top of the reject line every probe already logs (ASVS 16.3.1, 16.3.3). Takes one token from n8nAuthProbe, a global fixed-window bucket of 10 a minute with windows aligned to 0. It is no limit: nothing on the valid path consults it, so n8n is never blocked, and a refusal after the signature verified (envelope, field or business) is not counted. The first probe past the bucket in a window writes one n8n_auth_failures automation event (source convex, no loan, detail exactly `threshold=10 window=60s`: nothing from the request), found again by a point read on (kind, at), so a window holds at most one. Writes no audit row. A failure here is logged and never changes the route's reply. Accepted cost: each probe costs one mutation.",
  },
  {
    fn: "n8n.recordError",
    kind: "serviceMutation",
    trigger: "POST /n8n/automation-errors (n8n's error workflow).",
    rule: "Records one n8n_error automation event whose detail is exactly the workflow, node, error class and execution ID, each cleaned to 1-100 characters (else INVALID_INPUT); never a payload or PII. Linked to a loan when the envelope eventId's prefix before the first `:` is a loans id; `err-<executionId>` links nothing. Each report is its own occurrence, so a second report records a second event; n8n's retry of the same request reuses its nonce and is refused as a replay. Audited as n8n.record_error.",
  },
  {
    fn: "retention.run",
    kind: "systemMutation",
    trigger: "Cron retention, daily at 03:00 UTC.",
    rule: "Starts one retention run (spec §6.8, ASVS 14.2.7): runs the loans step itself and schedules retention.step for the rest, one transaction per step (R61), in the order loans, tools, outbox, reminders, automationEvents, auditEvents, sessions, users. Every cutoff is measured from this call's time, and \"older than\" is strictly before the cutoff. Loans step: closed loans (declined, cancelled, returned, notReturned) closed more than 180 days ago, by closedAt, or by _creationTime when closedAt is unset (rows closed before Layer 2), at most 500 per pass across the four statuses (a full pass runs again, R75). Requested and approved loans are never deleted. Its requestId names the whole run.",
  },
  {
    fn: "retention.step",
    kind: "systemMutation",
    trigger: "Scheduled by retention.run, and by each step for the next one.",
    rule: "One pass of one retention step per call, carrying the run's start time, requestId, the counts so far (their sessions count optional, so a step scheduled before the sessions step existed still validates) and the pass number (optional, missing means 1, so a step scheduled before R75 still validates); the start time is never taken later than the step's own clock. tools: removed tools whose removedAt is more than 30 days old and that no loan references (any status), at most 500 per pass; live tools are never deleted. outbox: delivered or skipped rows settled more than 30 days ago and dead rows more than 90 days ago (by nextAttemptAt, the settle time), at most 500 per pass; pending and sending rows are never deleted. reminders (by recordedAt) and automationEvents (by at): more than 90 days old, at most 500 each per pass. auditEvents: more than 365 days old (by at), at most 500 per pass; nothing else deletes audit rows. sessions: rows ended more than 8 days ago (by endedAt; open rows never match) and rows whose lastActiveAt is more than 8 days old (Clerk's 7-day session lifetime plus a day), at most 500 per pass across both. A pass of one of these delete steps (loans, tools, outbox, reminders, automationEvents, auditEvents, sessions) that reaches 500 runs the same step again as a new pass in the same run, with the counts summed, up to 200 passes (R75); a full 200th pass logs retention.backlog (the run's requestId, the step and passes) and the chain moves on. users: non-anonymized users last seen more than 365 days ago with no requested or approved loan on either side and no live listing are anonymized through the operator's cascade (email, displayName and suspensionReason cleared, role user, trustedLender false, anonymizedAt set; actor system), at most 100 per run (one pass); anonymized users are never read again. A suspended owner's listings are hidden, not live, so they don't block (R65): the cascade soft-removes them (removalReason account_anonymized, one tools.cascade_anonymize row each, actor system); the step stops once a run's anonymizations have removed 100 listings. The tools and users scans read a page (500 tools, 300 users) from a cursor kept in retentionCursors and wrap to the start at the cutoff or the end, so blocked rows can't starve the rows behind them; a stored cursor the backend refuses is reset to the start in the same run and logged as retention.cursor_reset with the cursor name. Each pass logs retention.step with its count; a failing pass also logs retention.step_failed with its own requestId and the run's. The users step, last, writes the run's one audit row: action retention.run, actor system, targetType retention, reason `loans=<n> reminders=<n> automationEvents=<n> outbox=<n> tools=<n> auditEvents=<n> sessions=<n> anonymized=<n>`, written even when all are 0. A failing pass stops the chain: earlier passes stay committed and no run row is written.",
  },
  {
    fn: "retention.purgeNonces",
    kind: "systemMutation",
    trigger: "Cron nonce-purge, hourly at :30.",
    rule: "Deletes usedNonces whose expiresAt is strictly before now, and adminNonces (spent admin assertions) whose exp is strictly before now, at most 1000 of each per run (the rest wait for the next run). A nonce whose expiry equals now is kept: an n8n envelope may still be fresh then, and an admin assertion still verifies at its exp. Logs retention.purge_nonces with both counts; writes no audit row.",
  },
];

// n8n -> Convex routes in convex/http.ts. authz-matrix.test.ts pins this list to http.getRoutes(): each exact route built
// by n8nRoute, the "/*" prefix by httpNotFound. "*" is every method Convex's router takes.
export type HttpRoute = { method: "POST" | "*"; path: string; rule: string };
export const HTTP_ROUTES: HttpRoute[] = [
  {
    method: "POST",
    path: "/n8n/notifications",
    rule: "Payload exactly {step: claim, sent or failed; attempt: an integer 1-6}; the envelope eventId is the outbox eventKey. Runs n8n.notificationStep: 200 with {send} for a claim, {} otherwise; no such row 400.",
  },
  {
    method: "POST",
    path: "/n8n/overdue",
    rule: "Payload exactly {} (any field 400). Runs n8n.overdue: 200 with {forDate, loans}.",
  },
  {
    method: "POST",
    path: "/n8n/reminders",
    rule: "Payload exactly {loanId: 1-64 of [a-z0-9]; forDate: YYYY-MM-DD; step: claim, sent or failed; executionId: 1-100 of [A-Za-z0-9_-]}. Runs n8n.reminderStep: 200 with {send} for a claim ({send: false} too for a loan returned or closed since the list), {} otherwise; a bad loan id or date, a missing loan, or a claim on a requested, declined or cancelled loan or outside the 1-7 day window 400.",
  },
  {
    method: "POST",
    path: "/n8n/automation-errors",
    rule: "Payload exactly {workflow, executionId, node, errorClass}, each 1-100 characters with none of the characters stored text may not hold and no lone surrogate (a tab passes). Runs n8n.recordError, which cleans each to one line: 200 with {}.",
  },
  {
    method: "*",
    path: "/*",
    rule: "The catch-all, built by httpNotFound: any method the router takes (GET and HEAD, POST, PUT, DELETE, OPTIONS, PATCH) on any path of the HTTP-actions origin that no route above matches (bare /n8n, /n8n/<other>, /other, /), including a non-POST method on one of their paths. 404 with {\"error\":\"not_found\"} and the same headers as every route reply; reads nothing from the request, runs nothing and is not counted as a probe. Methods the router can't take (TRACE, PROPFIND and others) get the backend's own 405, with none of these headers.",
  },
];
