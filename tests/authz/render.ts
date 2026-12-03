import { MAX_BODY_BYTES, WINDOW_MS } from "../../convex/lib/signing";
import type { HttpRoute, OperatorFn, Row, SystemFn } from "./matrix";

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

const orNone = (lines: string[], header: string[]) => (lines.length === 0 ? ["None yet."] : [...header, ...lines]);

export function renderAuthzDoc(rows: Row[], operator: OperatorFn[], system: SystemFn[], routes: HttpRoute[]): string {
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
    "## System functions",
    "",
    "Internal functions with no caller, so they are not in the client `api` either. `systemMutation`, `systemQuery` and `systemAction` serve crons and the outbox: they make no access decision of their own, and the trigger says what runs each one. `serviceMutation` is n8n's write-back: in production it is reached through an n8n HTTP route after the signature check, and, like every internal function, by `npx convex run` with the deployment admin key. It consumes the request nonce in the same transaction as its effect, so a replayed request is refused; an allow writes an audit row with `actor: \"n8n\"` and no `actorId`, a deny is recorded in the log only. Run with the deployment admin key (`npx convex run`), a `serviceMutation` skips the HMAC and freshness checks, takes any nonce, eventId and requestId strings, and is still audited as actor `n8n`, so the audit trail cannot tell an operator from n8n.",
    "",
    ...orNone(
      system.map((s) => `| \`${s.fn}\` | ${s.kind} | ${cell(s.trigger)} | ${cell(s.rule)} |`),
      ["| Function | Kind | Trigger | Rule |", "|---|---|---|---|"],
    ),
    "",
    "## n8n HTTP routes",
    "",
    `Built by \`n8nRoute\` and registered \`POST\` only in \`convex/http.ts\`; any other method the router takes, on these paths or another under \`/n8n/\`, gets the \`n8nNotFound\` catch-all's static 404, and a method it can't take (TRACE and the like) the backend's own 405 (both bodies hold no data). Each request is checked in this order: a body over ${MAX_BODY_BYTES} bytes is 400, refused unread when its \`content-length\` says so (or is not a plain non-negative integer) and otherwise cut off once the stream passes the cap; an unset key or key ID (server configuration) is 500; an HMAC-SHA256 signature over the raw body that does not verify is 401; a body that is not UTF-8 is 400; a body that is not a JSON object (\`bad_json\`), or an envelope with the wrong version, key ID, nonce or eventId, a malformed \`issuedAt\`, or an \`issuedAt\` more than ${WINDOW_MS / 1000} s from server time, is 401; a payload field outside the route's allow-list, missing or failing its check is 400; then the service mutation runs (replay 401, deny 400, an unexpected error 500). Every reply of a route or the catch-all, whatever its status, is \`application/json\` with \`X-Content-Type-Options: nosniff\`, \`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox\`, \`Strict-Transport-Security: max-age=31536000; includeSubDomains\`, \`Cross-Origin-Resource-Policy: same-origin\` and \`Cache-Control: no-store\`, and a refused caller only ever gets \`{"error":"bad_request"}\`, \`{"error":"unauthorized"}\`, \`{"error":"not_found"}\` or \`{"error":"server_error"}\`; the reason goes to the log. A request refused at the size or signature step (before it is authenticated) is also counted by \`n8n.authProbe\` for the n8n_auth_failures alarm; nothing is limited.`,
    "",
    ...orNone(
      routes.map((r) => `| ${r.method} \`${r.path}\` | ${cell(r.rule)} |`),
      ["| Route | Rule |", "|---|---|"],
    ),
    "",
  ].join("\n");
}
