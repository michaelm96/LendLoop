import type { OperatorFn, Row } from "./matrix";

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

export function renderAuthzDoc(rows: Row[], operator: OperatorFn[]): string {
  return [
    "# Authorization matrix",
    "",
    "<!-- Generated from tests/authz/matrix.ts. Do not edit by hand. Regenerate with: UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts -->",
    "",
    "Every cell below is asserted by `tests/convex/authz-matrix.test.ts` (ASVS 8.1.1, 8.1.2). Enforcement lives in the wrappers in `convex/lib/functions.ts` and the helpers in `convex/lib/authz.ts`.",
    "",
    "- **Anonymous**: no identity. **Owner**: a signed-in user who owns the object or is the relevant party. **Other user**: a signed-in user who is not. **Admin**: `role: \"admin\"` in the `users` table.",
    "- Roles and suspension are read from the `users` table on every call, never from token claims (ASVS 8.3.2).",
    "- Every `userQuery`, `userMutation`, `adminQuery` and `adminMutation` also denies an identity with no `users` row or an anonymized one (`NOT_PROVISIONED`: the client must call `users.ensure`, which reactivates the account and audits it) and a suspended caller (`ACCOUNT_SUSPENDED`). Only `users.ensure` works without a row and while suspended.",
    "- Mutations return `{ ok: false, code }` on deny and write an audit row when the caller has a `users` row (`UNAUTHENTICATED` and `NOT_PROVISIONED` are logged only, which bounds audit-table growth). Queries throw `ConvexError({ code })` and log the decision. Callers only ever see the code.",
    "",
    "| Function | Kind | Rule | Anonymous | Owner | Other user | Admin |",
    "|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| \`${r.fn}\` | ${r.kind} | ${cell(r.rule)} | ${r.anonymous} | ${r.owner} | ${r.other} | ${r.admin} |`),
    "",
    "## Operator-only functions",
    "",
    "Internal mutations built by `operatorMutation`. They are not in the client `api`, so no browser or session token can call them; only `npx convex run internal/admin:<fn> '<json>'` with the deployment admin key reaches them. An allow writes an audit row with `actor: \"operator\"` and no `actorId`. A deny throws `ConvexError({ code })` so the command fails loudly; the throw rolls the transaction back, so the deny is recorded in the log only.",
    "",
    "| Function | Rule |",
    "|---|---|",
    ...operator.map((o) => `| \`${o.fn}\` | ${cell(o.rule)} |`),
    "",
  ].join("\n");
}
