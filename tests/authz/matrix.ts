import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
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
// A live tool owned by the "owner" fixture user.
const ownedTool = (t: T, fx: Fixtures): Promise<Id<"tools">> =>
  t.run((ctx) => ctx.db.insert("tools", { ...toolInput, ownerId: fx.users.owner, createdAt: 1, updatedAt: 1 }));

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
];
