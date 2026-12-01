import { api } from "../../convex/_generated/api";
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
];
