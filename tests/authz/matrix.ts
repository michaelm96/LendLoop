import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays, todayUtc } from "../../convex/lib/dates";
import type { LoanStatus } from "../../convex/lib/domain";
import type { ErrorCode } from "../../convex/lib/errors";
import { caller, type T, type Users } from "../convex/setup";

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
  invoke: (t: T, who: Role, fx: Fixtures) => Promise<unknown>;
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

export const MATRIX: Row[] = [
  {
    fn: "users.ensure",
    kind: "mutation",
    rule:
      "Any verified identity. Upserts only the caller's own row (by tokenIdentifier) from token claims: displayName, email, lastSeenAt. Never sets role, trustedLender or suspension fields. Works while suspended. Returns null.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).mutation(api.users.ensure, {}),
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
    rule: "Anyone, including anonymous. Returns only name and category of non-removed, currently available tools whose owner is not suspended (newest first, max 100).",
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
    rule: "Provisioned, non-suspended caller. Creates a tool owned by the caller; name, category, condition and description are validated and normalized.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).mutation(api.tools.create, toolInput),
  },
  {
    fn: "tools.update",
    kind: "mutation",
    rule: "The tool's owner only, while the tool is not removed. Anyone else, an admin included, gets NOT_FOUND so tool existence is not revealed.",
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
      "Provisioned, non-suspended caller, on a live tool whose owner is not suspended (otherwise NOT_FOUND). Owner column: the tool's owner, who may not borrow their own tool (FORBIDDEN). Dates are validated (start today to 90 days ahead, at most 30 days); an overlapping requested loan by the same borrower on the tool is CONFLICT. Creates a requested loan and notifies the lender.",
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
    rule: "Provisioned, non-suspended caller. Only loans where the caller is the borrower, newest first, with the lender as counterparty (display name and trustedLender, never email); page size clamped to 1-50.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.loans.myRequests, BROWSE),
  },
  {
    fn: "loans.incoming",
    kind: "query",
    rule: "Provisioned, non-suspended caller. Only loans where the caller is the lender, newest first, with the borrower as counterparty (display name and trustedLender, never email); page size clamped to 1-50.",
    anonymous: "deny:UNAUTHENTICATED",
    owner: "allow",
    other: "allow",
    admin: "allow",
    invoke: (t, who) => caller(t, who).query(api.loans.incoming, BROWSE),
  },
];
