# Authorization matrix

<!-- Generated from tests/authz/matrix.ts. Do not edit by hand. Regenerate with: UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts -->

Every cell below is asserted by `tests/convex/authz-matrix.test.ts` (ASVS 8.1.1, 8.1.2). Enforcement lives in the wrappers in `convex/lib/functions.ts` and the helpers in `convex/lib/authz.ts`.

- **Anonymous**: no identity. **Owner**: a signed-in user who owns the object or is the relevant party. **Other user**: a signed-in user who is not. **Admin**: `role: "admin"` in the `users` table.
- Roles and suspension are read from the `users` table on every call, never from token claims (ASVS 8.3.2).
- Every `userQuery`, `userMutation`, `adminQuery` and `adminMutation` also denies an identity with no `users` row (`NOT_PROVISIONED`) and a suspended caller (`ACCOUNT_SUSPENDED`). Only `users.ensure` works without a row and while suspended.
- Mutations return `{ ok: false, code }` on deny and write an audit row when the caller has a `users` row (`UNAUTHENTICATED` and `NOT_PROVISIONED` are logged only, which bounds audit-table growth). Queries throw `ConvexError({ code })` and log the decision. Callers only ever see the code.

| Function | Kind | Rule | Anonymous | Owner | Other user | Admin |
|---|---|---|---|---|---|---|
| `users.ensure` | mutation | Any verified identity. Upserts only the caller's own row (by tokenIdentifier) from token claims: displayName, email, lastSeenAt. Never sets role, trustedLender or suspension fields. Works while suspended. Returns null. | deny:UNAUTHENTICATED | allow | allow | allow |
| `users.me` | query | Provisioned, non-suspended caller. Reads only the caller's own row. Returns displayName, role, trustedLender, todayUtc (never email). | deny:UNAUTHENTICATED | allow | allow | allow |
| `tools.listPublic` | query | Anyone, including anonymous. Returns only name and category of non-removed, currently available tools whose owner is not suspended (newest first, max 100). | allow | allow | allow | allow |
| `tools.browse` | query | Provisioned, non-suspended caller. Non-removed tools of non-suspended owners as cards (never email); page size clamped to 50. | deny:UNAUTHENTICATED | allow | allow | allow |
| `tools.mine` | query | Provisioned, non-suspended caller. Returns only the caller's own non-removed tools (newest 100). | deny:UNAUTHENTICATED | allow | allow | allow |
| `tools.create` | mutation | Provisioned, non-suspended caller. Creates a tool owned by the caller; name, category, condition and description are validated and normalized. | deny:UNAUTHENTICATED | allow | allow | allow |
| `tools.update` | mutation | The tool's owner only, while the tool is not removed. Anyone else, an admin included, gets NOT_FOUND so tool existence is not revealed. | deny:UNAUTHENTICATED | allow | deny:NOT_FOUND | deny:NOT_FOUND |
| `tools.remove` | mutation | The tool's owner only (soft delete), refused with CONFLICT while a requested or approved loan exists. Anyone else, an admin included, gets NOT_FOUND; admins remove listings only through the admin function. | deny:UNAUTHENTICATED | allow | deny:NOT_FOUND | deny:NOT_FOUND |
