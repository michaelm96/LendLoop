# Logging inventory

What each layer of LendLoop's stack logs, in what format, where it goes, what it is used for, who can read it and how long it is kept (ASVS 16.1.1). Each requirement's classification is in `docs/security/asvs-matrix.md`; the data levels named here are defined in `docs/security/data-classification.md`.

Evidence is cited as `path#needle`. What was read off the running stack is in [Observed on the running stack](#observed-on-the-running-stack-2026-12-03) at the end.

## Summary

| Layer | What | Format | Where | Used for | Who can read it | Kept |
|---|---|---|---|---|---|---|
| Next.js server | LendLoop's refusal lines from `proxy.ts` and the admin server action's lines; Next.js's own request and error output | One JSON object per line from LendLoop; Next.js's text lines | The output of the process running `next dev` or `next start` | The operator investigates refused requests (405, 429) by `requestId` or client tag, and a failed Clerk ban by the Convex user id; developers debug server errors | Whoever runs the process | Not stored |
| Convex function logs | LendLoop's decision, error and job lines; Convex's own function errors | One JSON object per line from LendLoop; Convex's text for its own errors | The backend's log stream (`npx convex logs`, the dashboard's Logs page) | The operator investigates a decision or failure by `requestId` (below) | The operator (admin key) | A bounded window: about 3.8 hours on 2026-12-03 |
| Convex `auditEvents` table | Every audited decision and change | A Convex document | The Convex database | The operator's record of who changed what and when: investigating an account's or an admin's actions, and checking each retention run's counts | The operator (admin key) | 365 days |
| Convex backend container output | HTTP access log with client IP addresses (Personal), admin-key use, backend warnings | Text lines | Docker's `local` log driver on the host | The operator traces a request to its source address, joined to the function logs by time alone, and checks admin-key use | The host's Docker users | 100 MB per container |
| n8n run data | Each failed run's node inputs and outputs | n8n's JSON | `execution_data` in n8n's Postgres | The n8n owner debugs a failed notification or reminder run in n8n's editor | The n8n owner; Postgres password holders | Up to about 169 hours (168 hours, plus up to an hour to n8n's next prune pass and a minute to the next hard delete; no hard-delete buffer); successful runs gone within about a minute, and editor runs too (inferred, not observed) |
| n8n event log | Workflow, node and runner events | JSON lines | `n8nEventLog*.log` in n8n's data volume | Following a run's steps when the run data is gone; nothing reads it routinely | The host's Docker users | Rotated by size: about 4.7 hours on 2026-12-03 |
| n8n, runner, Postgres, Mailpit, dashboard and proxy output (Mailpit's and n8n's Caddy proxies, which keep no access log: their Caddyfiles set no `log`) | Each service's own logger | Text lines | Docker's `local` log driver | Debugging a service that fails to start or misbehaves | The host's Docker users | 100 MB per container |
| Clerk | Application Logs: sign-ins and sign-ups and how each ended, with failures and their reason (`sign_in.failed`, `sign_in.password.failed`, `sign_in.attempt_second_factor.failed` with the factor's strategy), lockouts (`user.locked`, `sign_in.user_locked`), sessions created, ended and revoked, and user changes. Email Logs: the emails Clerk sends. No Admin Logs (dashboard setting changes): they need the Business plan. From Clerk's docs, not read off the dashboard: [Clerk: Application Logs](https://clerk.com/docs/guides/dashboard/logs/application-logs), [Clerk: Dashboard Logs](https://clerk.com/docs/guides/dashboard/logs/overview) | Clerk's events, grouped per sign-in or sign-up in the dashboard; through the Backend API, JSON (inferred: no Clerk page states the API's format) | Clerk's systems: the dashboard's Logs pages, and the Backend API's `GET /v1/logs` | The operator investigates sign-in failures, lockouts and MFA resets (`docs/security/sessions.md#MFA reset by the operator`) | Members of the Clerk application's dashboard (Clerk's pages don't say which roles); anyone holding `CLERK_SECRET_KEY`, through the Backend API | 1 day on the Hobby plan this instance is on (7 on Pro, 30 on Business), for development and production instances alike |
| Clerk telemetry (development instances) | SDK events and SDK log entries | JSON | `https://clerk-telemetry.com` | Clerk's, about its SDK; LendLoop doesn't read it | Clerk | Clerk's |
| Browser console | Nothing from LendLoop's code, but only because `REDACT_LOGS_TO_CLIENT` is set (carry 1 below); Clerk prints development warnings | Text | The user's browser | A developer debugging in the browser; no LendLoop process reads it | The user | The tab's lifetime |

No layer ships its logs anywhere else: no log stream, collector or error tracker is configured, Convex's beacon is off (`docker-compose.yml#DISABLE_BEACON: "true"`) and so are n8n's diagnostics (`docker-compose.yml#N8N_DIAGNOSTICS_ENABLED: "false"`).

## Next.js

- **LendLoop's lines** go through the single encoder below, as one JSON object per line with `at` (UTC), `level` and `event`:
  - `proxy.ts` writes `proxy.method_refused` for each `405`, `proxy.rate_limited` for each `429` from the `/` limit and `proxy.action_unauthenticated` for each `401` to a signed-out server action on a protected path, with `requestId` (minted per request, never read from the client), `path`, `method` and `client`. `client` names the client, never its address (`proxy.ts#never its address`): 16 hex digits of an HMAC-SHA-256 of the limiter's key, the first `x-forwarded-for` hop, under a key made per process and never stored. One client's lines link up until the process restarts. Next fills `x-forwarded-for` from the socket when a request has none, and a client can set it itself, as for the `/` limit (README §8). Tested in `tests/unit/proxy.test.ts#a 405 writes one line: requestId, event, path, method, client; never the address`.
  - The admin server action writes `clerk.ban.done` and `clerk.unban.done` on success, `clerk.ban.failed` when Clerk refuses a ban or unban, and `admin.action.failed` when the Convex call throws something other than a decision, or minting its assertion fails (an unset `ADMIN_ASSERTION_KEY`). Each carries `op` (`ban`, `unban`, `trust` or `remove`), the target's Convex id (`userId`; a tool's id for `remove`) and the acting admin's Clerk user id (`subject`, the key Convex's own lines use for the caller), and no personal data (`app/(signed-in)/admin/actions.ts#No PII in the line`). The admin is named by Clerk id because `admin.action.failed` is written when the Convex call threw, so there is no Convex answer to read a Convex id from. Tested in `tests/app/admin-actions.test.ts#Clerk ban throws: clerk 'failed', the Convex suspension stands, and one PII-free log line names the failure`.
- **Next.js's own output.** `next dev` prints each request and every server-side error with its stack to the terminal; `next start` prints server-side errors. Clerk's middleware prints its own errors (for example a failed handshake). The output is not captured or kept anywhere.
- **The error boundaries** (`app/error.tsx#never error.message`, `app/global-error.tsx`) show a fixed message and log nothing, so an error in the browser leaves no record.
- **Not logged:** a request refused for its file extension (a `404` from `proxy.ts`), a `TRACE` (Next answers `500` before `proxy.ts` runs, and prints the error), and any client-side error.

## Convex function logs

**LendLoop's lines.** Every one goes through `log()` (`convex/lib/log.ts#export function log`): one JSON object per call, the fields first, then `at` (an ISO 8601 UTC time from `new Date().toISOString()`), `level` and `event`, which go last so a field can't spoof them. Events are named `<area>.<verb>` (`convex/lib/audit.ts#Naming convention for audit`).

| Event | Level | Written when | Fields beyond `at`, `level`, `event` |
|---|---|---|---|
| `authz.allow` | info | Every allowed user or admin query that runs (cached ones excepted, carry 2 below) and every allowed `users.ensure`; other allowed mutations write an audit row instead | `requestId`, `fn`, `actorId` or Clerk `subject`, `decision` |
| `authz.deny` | warn | Every denied call, n8n's included | `requestId`, `fn`, `actorId` or `subject` or `actor`, `eventId` (n8n), `decision`, `code`, `reason` (categorical) |
| `n8n.reject` | warn, or error for a 500 | Any `/n8n/*` request refused before or after its mutation | `requestId`, `route`, `status`, `reason` (categorical) |
| `n8n.replay` | warn | A reused nonce | `requestId`, `fn`, `eventId` |
| `n8n.config_missing` | error | A signing key or key ID is unset | `requestId`, `route` |
| `admin.assertion_key_missing` | error | An admin mutation runs while `ADMIN_ASSERTION_KEY` is unset in Convex; the call is then refused (`assertion_bad_signature`) | `requestId`, `fn` |
| `wrapper.unexpected_error`, `wrapper.foreign_convex_error` | error | Any throw that is not a decision | `requestId`, `fn`, `errorName`, `dataKeys`: names only, never a message or value |
| `outbox.attempt_failed`, `outbox.settle_ignored`, `outbox.left_to_n8n` | warn or error, info | A delivery attempt fails, a stale settle is ignored, or n8n holds the claim | `requestId`, `outboxId`, `attempt`, an error category, status |
| `retention.step`, `retention.backlog`, `retention.cursor_reset`, `retention.step_failed`, `retention.purge_nonces` | info, warn, error | Each retention pass, a backlog after pass 200, a refused cursor, a failed step, the nonce purge (`count` for n8n nonces, `adminCount` for admin assertion nonces) | `requestId`, step, counts, cursor name (never its value) |
| `jobs.escalation_scan_capped` | warn | The daily job's escalation scan hits its read ceiling | `requestId`, `scanned`, `limit` |
| `session.evicted` | warn | `users.ensure` sees a new sid for a user with 50 open session rows and ends the least recently active one at Convex (`convex/users.ts#session.evicted`); its Clerk session stays signed in | `requestId` (shared with the call's `authz.allow` line), Clerk `subject`, the evicted `sid` |

- **Used for:** investigating a decision or failure by `requestId`, which the deny line shares with its audit row (`tests/convex/wrappers.test.ts#deny log line carries the same requestId as the audit row`) and an `/n8n/*` request shares across its route, mutation and audit row.
- **Never logged:** a request body or payload, a key, signature or nonce (`convex/lib/functions.ts#never a body, payload, key, signature or nonce`), an email or display name (`tests/convex/outbox.test.ts#success, failure, skip, 502, timeout and config paths never log an email or a display name`), an error's message, or a signer-supplied field name (`tests/convex/wrappers.test.ts#an unknown field's name is signer-supplied, so the reject reason is just unknown_field and the name is never logged`). Ids and the Clerk subject are logged; both are Internal.
- **No source IP.** Function logs carry no client address; only the container's access log does.

**Convex's own lines.** The backend adds lines LendLoop's code does not write: a call its argument validator refuses is logged as `ArgumentValidationError` with the refused arguments echoed (`Object: {...}`), outside LendLoop's encoder. A function that throws is logged with the error.

**Where and how long.** The lines exist only in the backend's log stream, read with `npx convex logs` or on the dashboard's Logs page. None reach the container's output. The window is bounded: on 2026-12-03 it held 272 entries reaching back about 3.8 hours, from a backend up for about 7.4 hours. Where the buffer lives, and whether it survives a restart, was not checked.

**Who can read them:** whoever holds the Convex admin key.

## The Convex `auditEvents` table

- **What:** one row per audited decision. Every user, admin, operator and n8n mutation writes an allow row; a denied mutation from a caller with a `users` row writes a deny row (rate-limit denials and calls with no row are logged only). Cascades write one row per closed loan or removed listing, and every retention run one `retention.run` row with counts.
- **Fields:** `at` (server time, epoch milliseconds, which is UTC), `requestId`, `actorId` or `actor` (`user`, `operator`, `system`, `n8n`), `action`, `targetType`, `targetId`, `decision`, `reason`.
- **Append-only to code:** no function updates or deletes a row except the retention job (`convex/schema.ts#Append-only: nothing but the retention job may update or delete rows.`). This is read from the code; no test or lint rule enforces it. The admin key is not bound by that: the dashboard and `npx convex import` can edit or delete any row.
- **Read by:** the operator only. No function returns audit rows.
- **Kept:** 365 days.
- **Old action names** (carry 18). Layer 2 renamed `loans.notReturned` to `loans.not_returned`, and rows written before keep the old name until they age out (`tasks/todo.md#older audit rows keep the old name`). A search for not-returned loans must match both.
- **Growth bound** (carry 23, R54). `humanTiming` runs before every other check, so a suspended or abusive account is limited to 60 calls a minute after a burst of 10, and rate-limited calls write no audit row. That bounds deny rows to about 3,600 an hour per account (`tasks/todo.md#audit growth is bounded to about 3,600 rows per hour per abusive account`), and retention's 200 passes of 500 cover a day of it. Deduplicating repeated identical denials per actor per minute is an optional Layer 4 item (`tasks/todo.md#deduplicate repeated identical denials per actor per minute (R54)`).
- **Free text** (carry 8): an admin's suspension or removal reason is stored as written. See `docs/security/data-classification.md#What erasure leaves`.

## The single encoder

`convex/lib/log.ts#encodeLogValue` is the only way a value reaches a LendLoop log line (ASVS 16.4.1). It escapes every C0 control character (tab and newline included), DEL, C1, bidi, zero-width and other format characters, the line and paragraph separators and the BOM as `\uXXXX`, and doubles the backslash, so an escaped character can't be forged. It truncates strings to 500 code points without splitting a pair, cuts nesting at depth 5, and never throws, so a logging failure can't roll back a deny's audit row. Tested in `tests/convex/wrappers.test.ts#escapes the backslash, so the encoding round-trips unambiguously` and the cases beside it.

It does not cover Convex's own error lines (above), n8n's loggers or Next.js's output.

## Generic errors to clients (carry 1)

`REDACT_LOGS_TO_CLIENT` is load-bearing (`docker-compose.yml#REDACT_LOGS_TO_CLIENT: "true"`). LendLoop's wrappers turn every decision into a bare code and replace any foreign `ConvexError` with a plain error (`convex/lib/functions.ts#Convex never redacts a ConvexError's data.`), but they let every other error through on the strength of the backend redacting it (`convex/lib/functions.ts#Other errors pass through unchanged (Convex redacts their message)`). With the flag off, a thrown error's message and Convex's argument echo would reach the browser. So would every function's log lines: the backend forwards them to the client that made the call ([`config.rs` at `4133a70`](https://github.com/get-convex/convex-backend/blob/4133a70fbe1fb3565c51e806a362d3c11a4afed4/crates/local_backend/src/config.rs): "If set, logs will be redacted from clients"). Every `authz.*` line would then reach the caller's browser console. The same flag is why a failed `npx convex run` prints only "Server Error" (`README.md#prints only "Server Error". Read the real error code with`).

## Cached queries leave no allow line (carry 2)

When Convex can answer a query from its cache, it does not run the function, so no `authz.allow` line is written for that read. This is a platform limit: the log of reads is incomplete, which keeps matrix 16.3.2 a gap at its Level 3 wording ("all authorization decisions").

## Security events

What counts as a security event, and where it is recorded:

- **Authorization decisions:** `authz.deny` lines for every denial; `authz.allow` lines for queries and `users.ensure`; audit rows for mutations, allowed and denied.
- **Authentication at Convex:** a missing, invalid or pending token is an `authz.deny` with `UNAUTHENTICATED`, and so is a token with no `sid` (reason `no_sid`) or from a session ended by sign-out (reason `session_ended`, `convex/lib/authz.ts#checkSession`); each names the token's `subject` and writes no audit row. A sign-out is an `authz.allow` line for `users.endSession`. A first sign-in is the audit row `user.first_seen`, a reactivated account `user.reactivated`. Sign-in itself happens at Clerk.
- **Admin assertions (7.4.2):** an admin mutation without a valid server-minted assertion is an `authz.deny` with `FORBIDDEN` and a deny row, with reason `assertion_malformed` (missing or not an assertion), `assertion_bad_signature` (not signed with `ADMIN_ASSERTION_KEY`, or the key is unset), `assertion_expired`, `assertion_mismatch` (minted for another action, other args or another admin) or `assertion_replayed` (its nonce already spent); neither the token nor the key is ever in a line or a row (`tests/convex/wrappers.test.ts#Neither the token nor the key reaches an audit row or a log line`).
- **Suspension ends sessions:** the target's later calls on a session the suspension ended are `authz.deny` with `UNAUTHENTICATED` and reason `session_ended`.
- **The open-session cap:** a session ended to make room for a user's 51st is a `session.evicted` line, with no audit row; its later calls are `authz.deny` with reason `session_ended`.
- **Input validation and business rules:** a refusal by LendLoop's checks is an `authz.deny` (with `INVALID_INPUT`, `CONFLICT`, `NOT_FOUND` or `FORBIDDEN`) and, for a mutation, a deny row; a refusal by Convex's argument validator is Convex's own `ArgumentValidationError` line.
- **Anti-automation:** a rate-limited call is an `authz.deny` with `RATE_LIMITED`, with no audit row. A `429` from the `/` limit is a `proxy.rate_limited` line.
- **HTTP methods:** a method outside a page's allow-list (GET, HEAD, OPTIONS, and POST only as a server action) is a `proxy.method_refused` line.
- **Suspension at Clerk:** a ban or unban Clerk refuses is a `clerk.ban.failed` line; the Convex suspension, and its audit row, stand.
- **The n8n routes:** every refusal is an `n8n.reject` with a categorical reason; a burst of refusals before the signature is checked also writes one `n8n_auth_failures` automation event per minute (R47).
- **Operator commands:** an allow is an audit row with actor `operator`; a deny is an `authz.deny` line only. The backend's container output records each admin-key use.
- **Automation failures:** dead notifications, failed reminders and n8n's error reports are automation events, shown in the admin "Automation health" view.
- **Retention:** each pass is a `retention.step` line, each run a `retention.run` audit row, and a failure a `retention.step_failed` line.

## Clocks and time zones

Every timestamp LendLoop writes is UTC: ISO 8601 with `Z` in log lines, epoch milliseconds in audit rows and documents. n8n runs with `docker-compose.yml#GENERIC_TIMEZONE: UTC`. The containers take their clock from the Docker host, and the Next.js server runs on the host; keeping that clock synchronized is the host's job, not checked here.

## Gaps

- **No separate log system** (ASVS 16.4.3, a known gap in spec §7). Every log stays on the host or inside the backend. The production note names Convex log streams to Datadog (`docs/superpowers/specs/2026-12-01-lendloop-design.md#The production note names Convex log streams → Datadog.`).
- **Anyone with the admin key or Docker access can edit or delete logs**, audit rows included.
- **Next.js's own output** (its request lines and server errors) is not in LendLoop's format and isn't encoded, and browser-side errors are reported nowhere.

## Observed on the running stack (2026-12-03)

Read-only reads against the local compose stack. Log contents were summarized by event name and field name; no log value with an address in it was printed.

- **Container logging.** All six containers use Docker's `local` driver with no options set, the daemon's default on this host. Docker documents that driver as keeping 100 MB per container by default (five files of 20 MB, compressed): [Docker: local file logging driver](https://docs.docker.com/engine/logging/drivers/local/).
- **The Convex backend's container output** (about 45,000 lines since 2026-12-01) holds the HTTP access log (UTC time, client address and port, method, path, status, referrer, user agent, content type, duration), `keybroker` lines recording each accepted admin key, and backend warnings. It held no `authz.` line and no email address. The only query strings in the access log were Convex's own import upload (`uploadToken`, `partNumber`).
- **Convex function logs.** `npx convex logs --history` returned 272 entries, the oldest from 03:55 UTC; the backend had been up since 00:20 UTC. A call to `tools:create` with an unknown argument produced Convex's `ArgumentValidationError` line, which repeats the arguments sent.
- **n8n's event log.** Four files, `n8nEventLog.log` and three rotated ones of about 0.5 MB each, held 2,873 events from 03:01 UTC on: workflow and node starts and finishes, runner tasks, and audit events for workflow runs and instance start. Payload fields are ids, workflow and node names, mode and success; `projectName` is the n8n owner's personal project, named with the owner's name and email.
- **Other containers' output.** n8n (about 1,100 lines), the runners (about 1,800), Postgres (about 450) and Mailpit (34) held no email address.
