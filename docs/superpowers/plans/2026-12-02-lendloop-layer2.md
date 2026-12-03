# LendLoop Layer 2 (n8n Automation, Anti-automation, Retention) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the posting's two n8n workflows: request notifications and daily overdue reminders. Sign them in both directions, retry them, report their errors, and make them visible. Then add rate limits and data retention.

**Architecture:**
- **Convex → n8n.** Loan mutations already write outbox rows (Layer 1). A 1-minute cron claims due rows, and a system action builds the minimal payload, signs it with HMAC and POSTs it to an n8n webhook. Failures back off and end `dead`.
- **n8n → Convex.** n8n calls three narrow Convex HTTP routes. Each request is signed and replay-protected, and its write-back is idempotent. An n8n error workflow reports failures to Convex.
- **Wrappers.** Every new function is built by a new wrapper in `convex/lib/functions.ts`, so the deny-by-default scan and the authorization doc keep covering everything.

**Tech Stack:**
- Same as Layers 0–1, plus `@convex-dev/rate-limiter` 0.4.3 (spike P4)
- n8n 3.4.1 workflows are committed as JSON, then imported and published by a script

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md` (approved 2026-12-01). Read §4.1 item 6, §6.2, §6.5–§6.8, §6.11 and §8 first. Also read `docs/spike/layer0-results.md` (P1–P4, P10–P16, Findings 3–6). Spec deviations are listed under "Decisions for the owner" below. Task 1 writes them into the spec once they're approved.

**Scope and order:** Tasks 1–8 deliver everything the posting requires from n8n. **Cut line after Task 8: Layer 3 (docs) can start there.** Tasks 9–11 are the bonus activity view, rate limits and retention. Task 12 closes the layer.

**Merging (owner decision, 2026-12-02):**
- At the cut line, run a whole-branch review of Tasks 1–8, plus the Task 8 integration tests.
- When both are clean, merge PR #1 (`Michael/layer2-automation` → `master`) with a merge commit, which keeps the per-task commits.
- Tasks 9–12 then go on a new branch that tracks its own remote ref, and land through a second PR.

## Decisions for the owner (review these first)

Each decision says what it is, why, and what it costs if it's wrong.

1. **A 1-minute cron delivers notifications, instead of `runAfter(0)` from each mutation** (spec §6.6).
   - **Why:** every Layer 1 mutation and cascade stays unchanged. Otherwise the scheduler would have to be threaded through `transition`, `enqueueNotification` and ~10 call sites.
   - **Cost:** a notification can take up to about a minute to send.
2. **One email per notification: Convex keeps the record, and n8n claims and confirms** (owner chose option B, 2026-12-02; replaces spec §6.5's Remove Duplicates step).
   - **Why not n8n dedup:** checked on the live stack on 2026-12-02. Remove Duplicates records an event ID even when the email after it fails, so a retry is silently dropped and the email never arrives.
   - **How:**
     - Right before sending, n8n makes a signed `claim` call. Convex grants it once per attempt, and only while the row is still `pending`.
     - After sending, n8n makes a signed `sent` call, retried 5 times, which marks the row `delivered`. A failed send calls `failed` instead, and Convex schedules a normal retry.
     - Reminders use the same claim, sent and failed steps.
   - **What this protects against:** retries, replays, lost replies, timeouts and two attempts overlapping all end with exactly one email.
   - **The remaining case:** n8n dies in the milliseconds after the mail server accepts an email and before the `sent` call lands. A row stuck in `sending` is retried after 10 minutes, which can send a second copy. Roughly one in tens of thousands of n8n restarts at 100 emails a day (an estimate, not a measurement). The owner chose a possible duplicate (B) over a possibly missing email (A).
3. **New `request_expired` email.**
   - **What:** a daily job declines requested loans whose start date passed without a decision, and emails the borrower. §4.1 item 6 doesn't list this notification.
   - **Alternative:** decline them silently.
4. **No escalation email to an inactive lender.** When the lender is suspended or anonymized, the escalation isn't sent. It's recorded once as `escalation_skipped` in the admin "Automation health" view, so the operator can run `closeLoan`.
5. **`"n8n"` becomes an audit actor** (service subject, ASVS 8.3.3).
   - Accepted n8n write-backs get audit rows.
   - Rejected n8n calls are log-only, like unauthenticated users, which bounds table growth.
6. **`closedAt` and tool purging.**
   - Loans gain `closedAt`, set on every terminal transition, for the 180-day retention. Rows closed before Layer 2 fall back to `_creationTime`.
   - Removed tools are purged 30 days after removal, and only once **no loan references them**. (The spec says "once all their loans are closed".) This keeps "removed tool" holes out of loan history.
7. **Fixed key IDs `c2n-1` and `n2c-1`.** Verifiers accept the current key only. Accepting the previous key during a rotation stays in Layer 4, as `tasks/todo.md` already says.
8. **Per-run caps:**
   - outbox sweep: 25 rows a minute
   - overdue list: 200 loans per run
   - request expiry: 200 a day
   - retention: 500 deletions per table a day, and 100 anonymizations a day *(Amended 2026-12-03, ruling R75. Originally: "retention: 500 deletions per table a day, and 100 anonymizations a day" Now: each table step deletes at most 500 rows per transaction. A step that returns a full batch re-runs in the same run (same cutoffs, counts summed), up to 200 passes (`RETENTION.maxPasses`). If pass 200 is still full, the run logs warn `retention.backlog` and the rest waits for the next run. That allows up to 100,000 rows per table per run. Removed tools are the exception: a pass that meets a tool a loan still references is not followed by another pass, and the rest wait for the next run. The users step stays single-pass (100 anonymizations, and it stops once about 100 listings have been removed).)*

   Anything over a cap is picked up on a later run.
9. **The cut line.** Stopping after Task 8 leaves ASVS 2.4.1 (rate limits) and 14.2.7 (retention) as gaps at submission. That reverses the 2026-12-01 decision to move them ahead of the submit point. It's your call, not something that should happen by accident.

## Verified while planning (2026-12-02, on the running stack)

- **Dedup on failure.** A Remove Duplicates (event ID) → Send Email workflow, run with Mailpit stopped, returned 500. The same event ID with Mailpit up then returned 500 `No item to return was found`, and 0 emails were sent. A new event ID sent normally. The probe workflow and credential were deleted afterwards, and n8n is back to 0 workflows and 0 credentials.
- **Re-import by ID.** `n8n import:workflow` of the same ID twice leaves one workflow, so re-running setup overwrites.
- **SMTP credential import shape.** `[{"id":"…","name":"…","type":"smtp","data":{"user":"","password":"","host":"mailpit","port":1025,"secure":false}}]` imported, and the workflow sent mail with it.
- **Convex routes.** `HttpRouter.getRoutes()` exists in convex 1.51 and returns `[path, method, handler]` tuples.
- **Secrets on stdin.** `npx convex env set NAME` with no value reads it from stdin, so secrets stay out of argv.

Still unverified, so each has a probe step and a named fallback:
- `n8n execute --id` on a scheduled workflow (Task 8)
- seeding rows with `npx convex import --append` (Task 8)
- the fetch options `redirect: "manual"` and `AbortSignal` on the real Convex runtime (Task 4, proven in Task 8)

## Global Constraints

- **Layer 0–1 constraints still bind.** See `docs/superpowers/plans/2026-12-01-lendloop-layer0-1.md`, "Global Constraints":
  - exact versions, images pinned by digest, and ports bound to `127.0.0.1`
  - secrets only in ignored files, Convex env vars or n8n credentials
  - ASVS 5.0 IDs only, and UTC `YYYY-MM-DD` dates
  - the same error codes, and only callers ever see the code
  - no raw builders outside `convex/lib/functions.ts`, and `dangerouslySetInnerHTML`/`eval` banned
- **New dependency:** `@convex-dev/rate-limiter` **0.4.3**, exact. No other runtime dependency.
- **Signing protocol (ASVS 4.1.5, 13.2.1, 11.x):**
  - **Header:** `X-LendLoop-Signature: v1=<64 lowercase hex>`. The value is HMAC-SHA256 of the exact raw body bytes. The key is the UTF-8 bytes of the configured secret string, which matches n8n's Crypto `hmacSecret` and `openssl dgst -sha256 -hmac`.
  - **The body is a JSON object** whose envelope fields are:
    - `v`: the number `1`
    - `keyId`: `c2n-1` or `n2c-1`
    - `issuedAt`: `YYYY-MM-DDTHH:mm:ss.sssZ`
    - `nonce`: 32 lowercase hex characters (128-bit CSPRNG)
    - `eventId`: 1–200 characters, none of them FORBIDDEN

    Payload fields sit beside the envelope fields. Unknown fields are rejected.
  - **Time window:** `|now − issuedAt| ≤ 300 000 ms`, inclusive. Maximum body size is **16 384 bytes**.
  - **Replay:** a Convex inbound nonce is stored for 600 000 ms. On the n8n side a replay is harmless: n8n sends only after Convex grants the `claim`, which happens once per attempt.
  - **Convex HTTP responses** (always `content-type: application/json` and `cache-control: no-store`):
    - `200` with data
    - `400 {"error":"bad_request"}`
    - `401 {"error":"unauthorized"}`
    - `500 {"error":"server_error"}`

    Callers never get a reason; the reason goes to the log.
- **Keys and env:**
  - **Convex env:**
    - `N8N_WEBHOOK_BASE_URL=http://n8n:5678/webhook`
    - `LENDLOOP_C2N_KEY` and `LENDLOOP_N2C_KEY`: each 64 hex characters from `openssl rand -hex 32`
    - `LENDLOOP_C2N_KEY_ID=c2n-1` and `LENDLOOP_N2C_KEY_ID=n2c-1`
  - **Same names in `.env`** (compose side, read by the setup script).
  - **Outbound allow-list:** the only allowed webhook host is `n8n`, over http. It's checked at every delivery.
- **n8n names (fixed IDs, 16 characters):**

  | Kind | ID | Name |
  |---|---|---|
  | Workflow | `lendloopNotify01` | "LendLoop - request notification" |
  | Workflow | `lendloopOverdue1` | "LendLoop - daily overdue reminders" |
  | Workflow | `lendloopErrorWf1` | "LendLoop - error reporter" |
  | Credential (crypto) | `lendloopCredC2N1` | `lendloop-c2n` |
  | Credential (crypto) | `lendloopCredN2C1` | `lendloop-n2c` |
  | Credential (smtp) | `lendloopCredSmtp` | `lendloop-smtp` |

  - **Webhook path:** `lendloop-notify`. The notify webhook replies:
    - `200 {"sent":true}` after the email is sent
    - `401 {"error":"unauthorized"}` for a request that fails verification
    - `409 {"error":"not_claimable"}` when Convex refuses the claim or the claim call fails
    - `502 {"error":"send_failed"}` when the send fails
  - **Convex routes:** `POST /n8n/notifications`, `POST /n8n/overdue`, `POST /n8n/reminders`, `POST /n8n/automation-errors`. n8n calls them at `http://convex-backend:3211`.
  - **Mail:** sent from `LendLoop <noreply@lendloop.test>`. The fallback operator mailbox is `ops@lendloop.test`.
- **Outbox:**
  - **Backoff** after failed attempt *n* = 1…5: **1 m, 5 m, 30 m, 2 h, 6 h**, each with ±10 % jitter. The **6th** failed attempt makes the row `dead`.
  - **Row states:** `pending` (Convex is attempting it, or it's waiting) → `sending` (n8n holds the claim) → `delivered`. A failure goes back to `pending` with backoff, or to `dead`. `skipped` means there's nothing to send.
  - **Leases:**
    - A Convex attempt lease lasts **120 000 ms**, and an n8n send lease (a `sending` row) **600 000 ms**. When a send lease expires, the row returns to `pending` with backoff (Decision 2).
    - The sweep runs every **1 minute** and claims at most **25** rows. The fetch timeout is **60 000 ms**.
  - `lastError` is one of `config`, `timeout`, `network`, `http_<status>`, `send_failed`, `send_unconfirmed`, `loan_missing`, `tool_missing`, `recipient_missing`, `recipient_anonymized` or `no_email`. Never a response body.
- **Reminders and escalation:**
  - Overdue means `status = approved` and `endDate ∈ [today−7, today−1]`.
  - n8n runs daily at **08:00 UTC** with `misfirePolicy: "coalesce_owner"` (P16).
  - Escalation goes out once per loan when `endDate ≤ today−8`.
  - Convex daily jobs run at **00:15 UTC**, retention at **03:00 UTC**, and the nonce purge hourly at **:30**.
- **Retention** (spec §6.8; "older than" means strictly before the cutoff):

  | Data | Deleted after |
  |---|---|
  | closed loans | 180 d, by `closedAt` (fallback `_creationTime`) |
  | reminders and automation events | 90 d |
  | delivered or skipped outbox rows | 30 d |
  | dead outbox rows | 90 d |
  | audit events | 365 d |
  | removed tools | 30 d, once no loan references them |
  | used nonces | at `expiresAt` |

  Inactive users (`lastSeenAt` older than 365 d, no requested or approved loan on either side, no live listing) are anonymized.
- **Rate limits (ASVS 2.4.1, 2.4.2).** All are keyed per user unless stated:

  | Name | Config | Applies to |
  |---|---|---|
  | `humanTiming` | token bucket, 60/min, capacity 10 | every userMutation and adminMutation |
  | `toolCreate` | fixed window, 10/h | `tools.create` |
  | `toolWrite` | fixed window, 60/h | `tools.update`, `tools.remove` |
  | `loanRequest` | fixed window, 20/h | `loans.request` |
  | `loanAction` | fixed window, 60/h | `loans.cancel`, `approve`, `decline`, `markReturned`, `markNotReturned` |
  | `adminAction` | fixed window, 120/h | every adminMutation |
  | `ensure` | fixed window, 60/h, keyed by `identity.subject` | `users.ensure` |
  | public `/` | 60/min per client IP, in memory, in `proxy.ts` | the public page |

  Rate-limit denies are **log-only**, with no audit row.
- **Naming convention** (closes a Layer 1 carry-forward):
  - **Audit `action` and log `event`:** `<area>.<verb>`, lowercase, with snake_case words. The area is a table (`loans`, `tools`, `users`, `reminders`) or a subsystem (`outbox`, `n8n`, `jobs`, `retention`). Operator commands keep their `operator.` prefix.
  - **The single existing outlier,** `loans.notReturned`, becomes `loans.not_returned`.
- **Logging:** never log a request or response body, a payload, an email address, a key or a signature. Reasons are short categorical strings.
- **Testing bar (owner instruction, 2026-12-01): rigorous, never happy-path only.** The tests listed in each task are the minimum. Every new function's tests must also cover each of the following that applies:
  - **denial paths:** anonymous, non-owner or non-party, wrong role, bad signature
  - **boundaries:** exactly at a limit, one past it, empty, max length, unicode, UTC date edges
  - **state conflicts:** stale, duplicate or concurrent actions
  - **injected failures:** downstream down, timeout, malformed input
  - **idempotency:** run the same thing twice

  Reviewers treat missing edge-case or failure-path coverage as an **Important** finding.
- **Commands:** in this environment the rtk hook hides vitest output, so run `rtk proxy npx vitest run <file>`.
- **Commits:** commit after every task on `Michael/layer2-automation`, which tracks `origin/Michael/layer2-automation`. Never push to `main`.

## Review Focus

1. **An email sent twice, or never (Decision 2).**
   - **The mail server is down when a notification goes out.** Expected: n8n reports `failed`, Convex retries, and exactly one email arrives once the server is back.
   - **The same event is re-sent after it was delivered.** Expected: the claim is refused, and no second email goes out.
   - (Task 5 `claim is granted once per attempt`; Task 8 `mailpit down then up: exactly one email arrives after a retry` and `a re-sent delivered event sends nothing`.)
2. **UTC midnight during the reminder run.** n8n started at 23:59:59 and writes back after midnight, with `forDate` = yesterday. Expected: accepted. A `forDate` two days old → 400. (Task 5 `reminderStep accepts forDate today or yesterday only`.)
3. **The recipient changes between enqueue and delivery.** They are anonymized, or have no email. Expected: `skipped`, nothing sent, no retry, and no PII in any log. (Task 4 `skips an anonymized recipient without fetching`.)
4. **n8n down for hours.** Expected: rows back off at 1 m, 5 m, 30 m, 2 h and 6 h, then turn `dead`, and appear in admin automation health. No more than 25 rows are claimed per minute when n8n comes back. (Task 4 backoff and batch tests; Task 9 health view.)
5. **Replay and clock skew on n8n → Convex.** A captured request replayed → 401. `issuedAt` 300 001 ms off → 401. Exactly 300 000 ms → accepted. The same write-back with a new nonce → 200 and no second effect. (Task 2 window tests; Task 5 route tests.)

---

### Task 1: Spec amendments, schema groundwork and Layer 1 carry-forwards

**Files:**
- Modify:
  - `docs/superpowers/specs/2026-12-01-lendloop-design.md`: §4.1 item 6, §6.2, §6.5, §6.6 and §6.8. Add one line per approved decision, marked "(Layer 2 plan, 2026-12-02)".
  - `convex/schema.ts`
  - `convex/lib/domain.ts`
  - `convex/lib/notify.ts`
  - `convex/loans.ts`
  - `convex/lib/cascade.ts`
  - `convex/lib/availability.ts`
  - `convex/lib/audit.ts`: a header comment stating the naming convention
- Test: `tests/convex/loans.test.ts`, plus every test or doc that asserts `loans.notReturned` (find them with grep)

**Interfaces:**
- Produces:
  - `TERMINAL_STATUSES = ["declined","cancelled","returned","notReturned"] as const` in `domain.ts`
  - `loans.closedAt?: number`
  - Loan indexes:
    - `by_tool_status_end: ["toolId","status","endDate"]`, which replaces `by_tool_status`
    - `by_status_start: ["status","startDate"]`
    - `by_status_closed: ["status","closedAt"]`
  - `transition()` sets `closedAt: now` whenever `patch.status` is terminal

- [ ] **Step 1: Amend the spec** with the decisions the owner approved. Commit it separately: `docs: record Layer 2 design decisions`.
- [ ] **Step 2: Write the failing tests:**
  - `closedAt is set by every terminal transition and never by approve`. It runs through the real mutations and one cascade (`admin.removeListing`).
  - `request ignores the borrower's own stale request when checking duplicates`. Seed a requested loan from `today−2` to `today+3` by the same borrower; a new request from `today+1` to `today+2` returns `ok`.
  - `approved-loan overlap is inclusive at the index bound`, for both `request` and `approve`:
    - an approved loan with `endDate === start` → CONFLICT
    - an approved loan with `endDate === start−1` → ok
  - `markNotReturned audits as loans.not_returned`
- [ ] **Step 3: Run** `rtk proxy npx vitest run tests/convex/loans.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement:**
  - `loansOn(db, toolId, status, fromDate)` queries `by_tool_status_end` with `.gte("endDate", fromDate)`. Every former `by_tool_status` caller moves to the new index.
  - The duplicate check skips loans with `startDate < today`.
  - The rename and the `closedAt` patch in `transition()`.
- [ ] **Step 5: Run the full suite** with `rtk proxy npx vitest run`. Expected: all pass, with no behaviour change beyond the new tests. Regenerate `docs/security/authorization.md` with `UPDATE_DOCS=1` if a rule string changed.
- [ ] **Step 6: Commit:** `feat: closedAt, range index and stale-request fix for Layer 2`.

### Task 2: Signing module and golden vectors

**Files:**
- Create: `convex/lib/signing.ts`, `tests/fixtures/signing-vectors.json`, `tests/unit/signing.test.ts`

**Interfaces:**
- Produces (all in `convex/lib/signing.ts`):
  - `SIGNATURE_HEADER = "x-lendloop-signature"`, `MAX_BODY_BYTES = 16384`, `WINDOW_MS = 300_000`
  - `hmacHex(key: string, body: string | Uint8Array): Promise<string>`, using Web Crypto
  - `verifySignature(key: string, body: Uint8Array, header: string | null): Promise<boolean>`. The header must match `^v1=[0-9a-f]{64}$`, and the comparison uses `crypto.subtle.verify`.
  - `newNonce(): string`
  - `buildBody(keyId: string, eventId: string, payload: Record<string, unknown>, now: number): string`. Envelope keys come first. It throws `Error` if the payload contains an envelope key.
  - `type Envelope = { v: 1; keyId: string; issuedAt: string; nonce: string; eventId: string }`
  - `type FieldCheck = (v: unknown) => boolean`, with helpers `text(min, max)` (counts code points and rejects FORBIDDEN), `oneOf(...values)` and `isoDate`
  - `parseSigned(text: string, o: { now: number; keyId: string; fields: Record<string, FieldCheck>; optional?: string[] }): { ok: true; env: Envelope; payload: Record<string, unknown> } | { ok: false; layer: "envelope" | "payload"; reason: string }`
    - Envelope reasons: `bad_json`, `bad_version`, `unknown_key`, `bad_issued_at`, `stale`, `bad_nonce`, `bad_event_id`
    - Payload reasons: `unknown_field:<k>`, `bad_field:<k>`, `missing_field:<k>`

- [ ] **Step 1: Write the vectors file** as `[{name, key, body, signature}]`.
  - It includes the P12 vector: key `Jefe`, body `{"v":1,"eventId":"evt-p12","note":"é"}`, signature `1272aec84b246d2229bcb75881d8cd5506762e49fa9e1c2c9bddef1922b19d86`.
  - Add at least three more vectors: an empty object `{}`, a 4-byte emoji body, and a body exactly 16 384 bytes long.
  - Every signature comes from `printf '%s' "$body" | openssl dgst -sha256 -hmac "$key"`, never from the code under test.
- [ ] **Step 2: Write the failing tests:**
  - **Vectors:** every vector matches `hmacHex` and passes `verifySignature`.
  - **Tampering:** changing one byte → false; the wrong key → false.
  - **Bad headers:** a missing header, `v1=` with 63 or 65 hex characters, uppercase hex, `v2=…`, surrounding spaces, and two comma-separated signatures → false.
  - **Time window:** `issuedAt` at exactly −300 000 and +300 000 ms → ok; ±300 001 → `stale`; no milliseconds or no `Z` → `bad_issued_at`.
  - **Nonce:** 31, 33 or uppercase characters → `bad_nonce`.
  - **Key ID and version:** `keyId` ≠ the expected ID → `unknown_key`; `v: 2` or `"1"` → `bad_version`.
  - **Bad JSON:** a body that is a JSON array, `null` or a number → `bad_json`.
  - **Payload fields:** an unknown payload field → `unknown_field:x`. A missing required field → `missing_field`, and an optional one may be absent. A field failing its check → `bad_field`.
  - **`buildBody`:** throws when the payload contains `nonce`. `newNonce` returns 32 hex characters and never the same value twice in 1 000 calls.
- [ ] **Step 3: Run** `rtk proxy npx vitest run tests/unit/signing.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Implement `convex/lib/signing.ts`.** Use only Web Crypto and `TextEncoder`, so it runs in Convex actions and HTTP actions.
- [ ] **Step 5: Run** it again. Expected: PASS.
- [ ] **Step 6: Commit:** `feat: HMAC signing protocol with golden vectors`.

### Task 3: System and service wrappers, the n8n route wrapper, and the registry

**Files:**
- Modify:
  - `convex/lib/functions.ts`
  - `convex/schema.ts`: `auditEvents.actor` gains `v.literal("n8n")`
  - `tests/authz/matrix.ts`
  - `tests/authz/render.ts`
  - `tests/convex/authz-matrix.test.ts`
  - `tests/convex/no-raw-exports.test.ts`
  - `tests/convex/probe.ts`: test-only system and service functions
  - `tests/convex/wrappers.test.ts`
  - `docs/security/authorization.md` (regenerated)
- Create: `convex/http.ts`, a `httpRouter()` with no routes yet, exported as default

**Interfaces:**
- Produces (in `convex/lib/functions.ts`, each tagged with `WRAPPER` and its own kind name):
  - `systemMutation({ action, args, handler: (ctx: { db: DatabaseWriter; scheduler: Scheduler; now; today; requestId }, args) => Promise<R> })` → internal mutation
  - `systemQuery({ args, handler: (ctx: { db: DatabaseReader; now; today }, args) => Promise<R> })` → internal query
  - `systemAction({ action, args, handler: (ctx: { runQuery; runMutation; now; requestId }, args) => Promise<R> })` → internal action
  - `type ServiceResult<O> = { ok: true; data: O } | { ok: false; code: ErrorCode | "REPLAY" }`
  - `serviceMutation({ action, args, check, run })` → an internal mutation taking `{ nonce: string; eventId: string; payload: ObjectType<args> }`. `check` and `run` have the same shapes as `operatorMutation`'s, plus a last argument `{ eventId }`. The notifications route uses `eventId` as the outbox key.
    - **Order:** consume the nonce first. A nonce already in `usedNonces` → `{ok:false, code:"REPLAY"}` and the log line `n8n.replay`. Otherwise insert `{nonce, expiresAt: now + 600_000}`.
    - **Deny:** a `check` AppError → `{ok:false, code}`, a log line `authz.deny` with `actor: "n8n"`, and no audit row. The transaction commits, so the nonce stays consumed.
    - **Allow:** writes an audit row with `actor: "n8n"`.
    - **Unexpected error:** masked and rethrown, so the transaction rolls back and the nonce is not consumed.
  - `n8nRoute({ action, mutation, fields, optional? })` → an HTTP action. Route handlers are **never exported**; `convex/http.ts` registers them inline. The handler's order:
    1. A body over `MAX_BODY_BYTES` → 400.
    2. Read `LENDLOOP_N2C_KEY` and `LENDLOOP_N2C_KEY_ID`. If either is missing → 500 and the log line `n8n.config_missing`.
    3. `verifySignature` fails → 401.
    4. A body that isn't valid UTF-8 (`TextDecoder` with `fatal: true`) → 400.
    5. `parseSigned` fails at the envelope layer → 401; at the payload layer → 400.
    6. Run `mutation`: `REPLAY` → 401, any other `ok:false` → 400, `ok` → 200 with `data`.

    Every non-200 response logs `n8n.reject` with `{route, status, reason}`.
- Produces (in `tests/authz/matrix.ts`):
  - `SYSTEM_FUNCTIONS: { fn: string; kind: "systemMutation" | "systemQuery" | "systemAction" | "serviceMutation"; trigger: string; rule: string }[]`, starting empty
  - `HTTP_ROUTES: { method: "POST"; path: string; rule: string }[]`, starting empty
  - `renderAuthzDoc(MATRIX, OPERATOR_FUNCTIONS, SYSTEM_FUNCTIONS, HTTP_ROUTES)` adds the sections "System functions" and "n8n HTTP routes"

- [ ] **Step 1: Write the failing tests:**
  - **`wrappers.test.ts`, through probe functions in `tests/convex/probe.ts`:**
    - **`serviceMutation`, allow:** returns data, writes one audit row with `actor: "n8n"`, and stores the nonce with `expiresAt === now + 600000`.
    - **Same nonce again:** `REPLAY`, with no second audit row and no second effect.
    - **`check` deny:** `{ok:false, code}`, the nonce is consumed, no audit row is written, and the log carries `actor: "n8n"`.
    - **`run` throws a plain Error:** the call rejects, the nonce is **not** consumed, and `wrapper.unexpected_error` is logged.
    - **A foreign `ConvexError`:** masked.
    - **`systemMutation` and `systemAction`:** both mask errors, and both receive a `requestId`.
  - **`no-raw-exports.test.ts`:** negative controls for `internalQueryGeneric` and `internalActionGeneric`.
  - **`authz-matrix.test.ts`:**
    - internal functions = `OPERATOR_FUNCTIONS` ∪ `SYSTEM_FUNCTIONS`, and the two lists don't overlap
    - every system-kind function is listed with its kind
    - `http.getRoutes()` mapped to `"POST /path"` equals `HTTP_ROUTES`, and every handler carries the `n8nRoute` tag
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** the wrappers and `convex/http.ts`. Then regenerate the doc: `UPDATE_DOCS=1 rtk proxy npx vitest run tests/convex/authz-matrix.test.ts`.
- [ ] **Step 4: Run the full suite.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat: system, service and n8n route wrappers with registry`.

### Task 4: Outbox delivery (Convex → n8n)

**Files:**
- Create:
  - `convex/lib/outbox.ts`: constants and pure helpers
  - `convex/outbox.ts`
  - `convex/crons.ts`
  - `tests/convex/outbox.test.ts`
  - `tests/unit/outbox-backoff.test.ts`
- Modify: `tests/authz/matrix.ts` (`SYSTEM_FUNCTIONS` rows), `tests/convex/authz-matrix.test.ts` (cron targets), `docs/security/authorization.md`

**Interfaces:**
- Consumes: `buildBody` and `hmacHex` (Task 2); `systemMutation`, `systemQuery` and `systemAction` (Task 3)
- Produces:
  - `convex/lib/outbox.ts`:
    - constants `BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]`, `MAX_ATTEMPTS = 6`, `LEASE_MS = 120_000`, `SEND_LEASE_MS = 600_000`, `SWEEP_BATCH = 25`, `FETCH_TIMEOUT_MS = 60_000`
    - `retryDelay(attempt: number, rand: number): number`. `attempt` runs 1–5 and `rand` lies in [0, 1); the result is `BACKOFF_MS[attempt-1] × (0.9 + 0.2·rand)`.
    - `webhookUrl(base: string | undefined): string | null` returns `${base}/lendloop-notify` only for an `http:` URL whose hostname is `n8n`
    - **Shared row transitions,** used by both `settle` (Task 4) and the notifications route (Task 5) so the two can't drift:
      - `markDelivered(db, row, now)` sets `delivered` and `nextAttemptAt = now`, and writes the event `lender_notified` or `borrower_notified` (whichever the recipient is on the loan), detail `kind=<kind>`.
      - `markFailed(db, row, now, error)`:
        - with `attempts ≥ 6`: sets `dead` and `nextAttemptAt = now`, and writes the event `notification_dead`, detail `attempts=6 lastError=<cat>`
        - otherwise: back to `pending` with `nextAttemptAt = now + retryDelay(attempts, Math.random())`, `lastError` set, and the log line `outbox.attempt_failed`
  - `convex/schema.ts`: the outbox `status` gains `v.literal("sending")`.
  - `internal.outbox.sweep` (systemMutation, called by the cron `outbox-sweep` every minute). Up to 25 rows in total, in index order:
    - **`sending` rows with `nextAttemptAt ≤ now`** (the n8n send lease expired): `markFailed(…, "send_unconfirmed")`. Decision 2: retried, not given up.
    - **`pending` rows with `nextAttemptAt ≤ now`:**
      - attempts already ≥ 6 → `dead`, with an event
      - otherwise → patch `{attempts: attempts+1, nextAttemptAt: now + LEASE_MS}` and `runAfter(0, internal.outbox.deliver, {id, attempt})`
  - `internal.outbox.payload` (systemQuery, `{id, attempt}`) returns one of three states:
    - `{state:"stale"}` when the row is missing, isn't `pending`, or has a different `attempts`
    - `{state:"skip", reason}`
    - `{state:"send", eventId, fields}`. `eventId` is the outbox `eventKey`. `fields` is exactly `{kind, recipientEmail, recipientDisplayName, counterpartyDisplayName, toolName, startDate, endDate, status, attempt}`:
      - a missing display name becomes `"Neighbor"`
      - an anonymized counterparty becomes `"deleted user"`
  - `internal.outbox.settle` (systemMutation, `{id, attempt, outcome: "delivered" | "skipped" | "failed", error?: string}`):
    - **`delivered`:** applies when the row is `pending` or `sending`, whatever its attempt (the reply proves the email went out), through `markDelivered`. An already-`delivered` row is a no-op.
    - **`skipped`:** applies only to `pending` with `attempts === attempt`. It sets `skipped` and `nextAttemptAt = now`, and writes the event `notification_skipped` with detail = the reason.
    - **`failed`:** applies only to `pending` with `attempts === attempt`, through `markFailed`. When n8n holds the claim (`sending`), a Convex-side failure is **ignored**: n8n's `sent` or `failed` call, or the send lease, decides.
  - `internal.outbox.deliver` (systemAction, `{id, attempt}`):
    1. Run `payload`.
    2. If stale, stop. If skip, settle as skipped.
    3. If the URL, key or key ID isn't valid, settle as failed with `config`.
    4. Otherwise sign `buildBody(LENDLOOP_C2N_KEY_ID, eventId, fields, now)` and POST it with `content-type: application/json`, the signature header and `redirect: "manual"`. Bound it by an `AbortController` timeout **and** a `Promise.race` timer, both 60 s.
    5. Settle: 2xx → delivered. 3xx or any other status → `http_<status>`. An abort or the timer → `timeout`. Any other throw → `network`.

- [ ] **Step 1: Write `tests/unit/outbox-backoff.test.ts`:**
  - `retryDelay` at rand 0 and at rand just under 1 for each of attempts 1–5 (the ±10 % bounds)
  - `webhookUrl` accepts `http://n8n:5678/webhook`
  - `webhookUrl` rejects `https://n8n.evil`, `http://n8n.example`, `http://127.0.0.1:5678`, `file:///x`, an empty value and `undefined`
- [ ] **Step 2: Write `tests/convex/outbox.test.ts`.** Use `vi.useFakeTimers()`, `vi.stubGlobal("fetch", …)`, and env vars set and restored per test. Seed through the real `loans.request`.
  - **The full chain:** sweep → deliver → settle. Fetch is called once, at `http://n8n:5678/webhook/lendloop-notify`. The header verifies against the exact body with `hmacHex`. The body keys are exactly the envelope plus the 9 fields; there's no counterparty email and no id other than `eventId`. The row ends `delivered`, with a `lender_notified` event.
  - `skips an anonymized recipient without fetching`. The same for no email, a deleted loan and a deleted tool. Each ends `skipped` with its reason, and a later sweep never re-claims it.
  - **Backoff:** a 500 response → `pending`, attempts 1, and `nextAttemptAt − now ∈ [54 000, 66 000]`. Repeated 500s follow the 5 m, 30 m, 2 h and 6 h bounds. The 6th failure → `dead` plus `notification_dead`, and later sweeps skip the row.
  - **Failure categories:**
    - a fetch that never settles → `timeout` once the 60 s timers fire
    - a thrown `TypeError` → `network`
    - a 302 → `http_302`, with `redirect: "manual"` in the fetch init
  - **Config:** `N8N_WEBHOOK_BASE_URL=http://evil.example/webhook` → `config`, and fetch is never called. A missing key → `config`.
  - **Leases:**
    - two sweeps within 60 s → one claim, one fetch
    - a deliver that never settles → after 120 s the row is re-claimed as attempt 2
    - a stale `settle` with an older attempt → no change
    - a row with attempts already at 6 → `dead` without a fetch
  - **`sending` rows (n8n holds the claim):**
    - a Convex-side `failed` or `timeout` settle while the row is `sending` → no change
    - a `delivered` settle while `sending` → `delivered`
    - the sweep leaves a `sending` row alone until 600 s have passed. After that it goes back to `pending` with `send_unconfirmed` and backoff, or to `dead` when it was attempt 6.
  - **Batch cap:** 30 due rows → the first sweep claims 25.
  - **Idempotent settle:** settling `delivered` twice → one automation event.
  - **No PII in logs:** a console spy never sees the recipient's email in any log line.
- [ ] **Step 3: Run** both files. Expected: FAIL.
- [ ] **Step 4: Implement** `convex/lib/outbox.ts`, `convex/outbox.ts` and `convex/crons.ts` (`crons.interval("outbox-sweep", { minutes: 1 }, internal.outbox.sweep, {})`). Add the `SYSTEM_FUNCTIONS` rows, and add the matrix test that every cron job targets a `SYSTEM_FUNCTIONS` entry.
- [ ] **Step 5: Run the full suite.** Expected: PASS. Then push with `npx convex dev --once` and confirm the cron is listed in the dashboard.
- [ ] **Step 6: Commit:** `feat: signed outbox delivery with backoff, leases and dead letters`.

### Task 5: n8n → Convex routes

**Files:**
- Create: `convex/n8n.ts`, `tests/convex/n8n-routes.test.ts`
- Modify:
  - `convex/http.ts`
  - `convex/schema.ts`: reminders `status` gains `v.literal("sending")`, plus the index `by_recorded: ["recordedAt"]`
  - `tests/authz/matrix.ts` (`SYSTEM_FUNCTIONS` and `HTTP_ROUTES`)
  - `docs/security/authorization.md`

**Interfaces:**
- Consumes: `serviceMutation`, `n8nRoute` and the field helpers (Tasks 2 and 3); `markDelivered`, `markFailed` and `SEND_LEASE_MS` (Task 4)
- Produces:
  - `POST /n8n/notifications` → `internal.n8n.notificationStep`
    - **Payload:** `{step: "claim" | "sent" | "failed", attempt: integer 1–6}`. The envelope `eventId` is the outbox `eventKey`.
    - **Check:** no outbox row with that key → NOT_FOUND (400).
    - **`claim`:** granted only while the row is `pending` and `attempts === attempt`. A grant sets `sending` with `nextAttemptAt = now + SEND_LEASE_MS` and returns `{send: true}`. Anything else returns `{send: false}` and writes nothing.
    - **`sent`:** `markDelivered` when the row is `pending` or `sending`; a no-op when it's already `delivered`. Returns `{}`.
    - **`failed`:** `markFailed(…, "send_failed")` only when the row is `sending` and `attempts === attempt`, otherwise a no-op. Returns `{}`.
    - **Audit:** action `n8n.notification_<step>`, targetType `outbox`, targetId = the row id, reason `attempt=<n> granted=<bool>` for a claim.
  - `POST /n8n/overdue` → `internal.n8n.overdue`
    - **Payload:** `{}`.
    - **Returns** `{forDate: today, loans: [{loanId, borrowerEmail, borrowerDisplayName, toolName, endDate}]}`, at most 200 loans, through `by_status_end`. A loan is included when all of these hold:
      - it is approved, with `endDate` in `[today−7, today−1]`
      - its borrower exists, isn't anonymized and has an email
      - there is no reminder for `today` that is `sent`, or that is `sending` and less than 600 s old
    - **Audit:** action `n8n.list_overdue`, targetType `loans`, reason `count=<n>`.
  - `POST /n8n/reminders` → `internal.n8n.reminderStep`
    - **Payload:** `{loanId, forDate, step: "claim" | "sent" | "failed", executionId}`. `executionId` is 1–100 characters from `[A-Za-z0-9_-]`.
    - **Check:**
      - `loanId` must pass `normalizeId("loans")`, otherwise INVALID_INPUT
      - `forDate` must be `today` or `today−1`, otherwise INVALID_INPUT
      - the loan must be approved, with `forDate − endDate` between 1 and 7 days, otherwise CONFLICT
    - **Run, looked up by `by_loan_date`:**
      - **`claim`:**
        - granted (`{send: true}`, row `sending`, `recordedAt = now`) when there's no row, the row is `failed`, or the row is `sending` and at least 600 s old (Decision 2)
        - otherwise `{send: false}`
      - **`sent`:** any state that isn't `sent` → `sent`, with the event `reminder_sent`; `sent` → no-op
      - **`failed`:** `sending` → `failed`, with the event `reminder_failed`; otherwise a no-op

      Event detail is `forDate=<d>`. Events are written only on those transitions.
    - **Audit:** action `n8n.reminder_<step>`, targetType `reminders`.
  - `POST /n8n/automation-errors` → `internal.n8n.recordError`
    - **Payload:** `{workflow, executionId, node, errorClass}`, each 1–100 characters and cleaned with `cleanText`, plus an optional `eventId` (0–200 characters).
    - **Loan link:** `loanId` is derived when the `eventId` prefix before the first `:` normalizes to a loans ID.
    - **Event:** `n8n_error` with detail `workflow=… node=… error=… execution=…`.
    - **Audit:** action `n8n.record_error`, targetType `automationEvents`.

- [ ] **Step 1: Write the failing tests**, using convex-test `t.fetch` and bodies signed with `buildBody` and `hmacHex`.
  - **For each route:**
    - no header → 401
    - a wrong signature → 401
    - the wrong `keyId` → 401
    - `issuedAt` −300 001 or +300 001 ms → 401
    - exactly 300 000 ms → 200
    - the identical request twice → 200, then 401 (replay)
    - the same payload with a new nonce → 200 and no second effect
    - `GET` → not 200, with no row written
    - a body of 16 385 bytes → 400
    - invalid UTF-8 → 400
    - an unknown field → 400
    - a missing field → 400
    - env unset → 500
    - every error body exactly equals the generic JSON
  - **`notificationStep`:**
    - `claim is granted once per attempt`: a second claim for the same attempt → `{send:false}`, with no change
    - a claim with an older attempt → `{send:false}`
    - a claim on a `delivered`, `dead` or `skipped` row → `{send:false}`
    - an unknown `eventId` → 400
    - **`sent`:** → `delivered` with one `lender_notified` or `borrower_notified` event; `sent` twice → still one event; `sent` on a `pending` row (claim reply lost) → `delivered`
    - **`failed`:**
      - while `sending` at the same attempt → `pending`, with `send_failed` and backoff
      - when the row isn't `sending` → no-op
      - at attempt 6 → `dead`
    - **The full race:**
      1. claim granted
      2. Convex fetch times out, so its `failed` settle is ignored
      3. n8n sends `sent` → `delivered`
      4. a later sweep never re-sends it
  - **`overdue`:**
    - `endDate` at `today−1` and `today−7` included; `today` and `today−8` excluded
    - excludes a loan reminded today: either `sent`, or `sending` and less than 600 s old
    - includes one whose reminder is `failed`, or `sending` and 600 s old or more
    - excludes an anonymized borrower and one with no email
    - excludes every non-approved status
    - items carry exactly the 5 keys, with no lender data
  - **`reminderStep`:**
    - **Claims:**
      - a claim on a fresh loan → `send:true`; a second claim → `send:false`
      - a claim after `failed` → `send:true`
      - a claim on a `sending` row 599 s old → `false`; 600 s old → `true`
    - **`sent` and `failed`:**
      - `sent` → one `reminder_sent` event; `sent` twice → still one event
      - `failed` after `sent` → no-op
    - **Validation:**
      - `reminderStep accepts forDate today or yesterday only` (`today−2` → 400)
      - a loan 8 days overdue → 400
      - an unknown or malformed `loanId` → 400
  - **`recordError`:**
    - a control character in `node` → 400
    - an `eventId` whose prefix is a real loan → the event is linked
    - a junk `eventId` → the event is recorded with no `loanId`
    - `detail` has no fields beyond the four
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** `convex/n8n.ts` and the four routes in `convex/http.ts`. Add the registry rows and regenerate the doc.
- [ ] **Step 4: Run the full suite.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat: signed n8n write-back routes with replay protection`.

### Task 6: Daily loan jobs (escalation and request expiry)

**Files:**
- Create: `convex/jobs.ts`, `tests/convex/jobs.test.ts`
- Modify:
  - `convex/schema.ts`: `vNotificationKind` gains `request_expired`
  - `convex/lib/notify.ts`
  - `convex/crons.ts`: `crons.daily("loan-jobs", { hourUTC: 0, minuteUTC: 15 }, internal.jobs.daily, {})`
  - `tests/authz/matrix.ts`
  - `lib/` labels, if `request_expired` shows anywhere in the UI

**Interfaces:**
- Produces:
  - `enqueueEscalation(db: DatabaseWriter, l: Doc<"loans">, now: number, lenderActive: boolean): Promise<"queued" | "skipped" | "exists">`
    - The key is `${loanId}:escalation`, the kind `overdue_escalation`, and the recipient the lender.
    - When the lender is inactive, it inserts the row as `skipped` with `lastError: "lender_inactive"`, and writes an automation event `escalation_skipped`.
  - `enqueueNotification` throws `Error("overdue_escalation must use enqueueEscalation")` for that kind. This is the kind-collision guard.
  - `internal.jobs.daily` (systemMutation):
    - **Escalation:** approved loans with `endDate ≤ today−8`, at most 200.
    - **Expiry:** requested loans with `startDate < today` (from `by_status_start`), at most 200. Each goes through `transition(…, {status:"declined", decidedAt: now}, now, {kind:"request_expired", recipientId: borrowerId})`, with one audit row per loan: action `loans.expire`, actor `system`.
    - **Run audit row:** action `jobs.daily`, targetType `loans`, reason `escalated=<n> skipped=<n> expired=<n>`.

- [ ] **Step 1: Write the failing tests:**
  - **Escalation:**
    - `endDate = today−8` escalates and `today−7` doesn't
    - two runs → one outbox row
    - a suspended lender → one `skipped` row and one `escalation_skipped` event across two runs
    - an anonymized lender → the same
    - a loan returned before the run → nothing
    - `enqueueNotification` with `overdue_escalation` throws
  - **Expiry:**
    - `startDate = today−1` → declined, with `closedAt` set and the borrower notified (`request_expired`)
    - `startDate = today` → untouched
    - approved loans untouched
    - a second run is a no-op
    - an anonymized borrower → still declined (delivery skips the email later)
    - one `loans.expire` audit row per loan, plus the run row
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** it, then add the cron and the registry row.
- [ ] **Step 4: Run the full suite.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat: daily escalation and request expiry jobs`.

### Task 7: n8n workflows, credentials and setup scripts

**Files:**
- Create:
  - `n8n/workflows/lendloop-notify.json`
  - `n8n/workflows/lendloop-overdue.json`
  - `n8n/workflows/lendloop-errors.json`
  - `scripts/gen-automation-keys.sh`
  - `scripts/setup-automation.sh`
  - `tests/unit/workflow-exports.test.ts`
- Modify: `.env.example`, `README.md` ("Automation setup" section)

**Interfaces:**
- Consumes: the protocol (Global Constraints), the routes (Task 5) and the outbox payload (Task 4)
- Authoring: hand-write the JSON, modelled on the spike exports:
  - `git show spike/layer0:spike/n8n/spikeWfP12hmac01.json` (Webhook raw body → Crypto → Code verify)
  - `…/spikeWfP13dedup1.json` (the Send Email node's shape only; Remove Duplicates is **not** used, per Decision 2)
  - `…/spikeWfP11echo01.json` (Crypto over a string → HTTP Request raw body)
  - `…/spikeWfP14fail01.json` and `spikeWfP14err001.json` (retries and the error workflow)
- **Workflow contract:**
  - **`lendloopNotify01`**
    - **Verification chain:**
      - Webhook: POST `lendloop-notify`, `rawBody: true`, `responseMode: "responseNode"`
      - → Crypto: HMAC-SHA256, hex, over binary `data`, credential `lendloop-c2n`
      - → Code "Verify":
        - header format and `timingSafeEqual`
        - `v`, `keyId === "c2n-1"`, the ±300 s window, the nonce format
        - `kind` ∈ the 9 notification kinds
        - string and date checks on every field
    - **Then:**
      - **invalid** → Respond 401 `{"error":"unauthorized"}`
      - **valid** → a signed `claim` to `/n8n/notifications`, sending `{step:"claim", attempt}` with the same `eventId`, signed with `lendloop-n2c` (`retryOnFail` 3 × 5000, `onError: "continueErrorOutput"`)
    - **After the claim:**
      - **the call failed, or the reply isn't `send: true`** → Respond 409 `{"error":"not_claimable"}`, and nothing is sent
      - **`send: true`** → Code "Compose": a plain-text subject and body per kind, with CR and LF stripped from every interpolated value
      - → Send Email: `lendloop-smtp`, `emailFormat: "text"`, `retryOnFail`, `maxTries: 3`, `waitBetweenTries: 5000`, `onError: "continueErrorOutput"` *(Amended 2026-12-03, ruling R29. Originally `retryOnFail`, `maxTries: 3`, `waitBetweenTries: 5000`. Now no Send Email retry: n8n 3.4.1 re-runs a node whose first item came out as an error, so a retried send can deliver twice after a lost SMTP reply. The outbox backoff is the retry.)*
    - **After Send Email:**
      - **success** → a signed `sent` call (`retryOnFail` **5** × 5000, `onError: "continueRegularOutput"`) → Respond 200 `{"sent":true}`
      - **error output** → a signed `failed` call (same retries) → Respond 502 `{"error":"send_failed"}`
    - **Settings:** `errorWorkflow: "lendloopErrorWf1"`, `timezone: "UTC"`.
  - **`lendloopOverdue1`**
    - **Overdue list:**
      - Schedule Trigger: typeVersion 1.4, daily at 08:00, `misfirePolicy: "coalesce_owner"`
      - → Code: builds the signed body for `/n8n/overdue`, with `eventId` `overdue-<execution id>`
      - → Crypto: credential `lendloop-n2c`, over the string
      - → HTTP Request: POST, raw body, `retryOnFail` 3 × 5000
      - → split `loans`
    - **Per loan:**
      - a signed `claim` to `/n8n/reminders` (`forDate` from the overdue response)
      - → only on `send: true`, Send Email (`onError: "continueErrorOutput"`)
      - → a signed `sent` (success branch) or `failed` (error branch) call, with 5 × 5000 retries
    - **Settings:** `errorWorkflow` and `timezone` as above.
  - **`lendloopErrorWf1`**
    - **Report:**
      - Error Trigger
      - → Code: a signed body `{workflow, executionId, node, errorClass}` taken from the trigger data. **Never** the error message, which may hold PII.
      - → Crypto `lendloop-n2c`
      - → HTTP Request to `/n8n/automation-errors` (`onError: "continueErrorOutput"`)
    - **Fallback:** if the report fails, a Send Email to `ops@lendloop.test` with the same four fields.
    - It must be **published** (P14).
- **`scripts/gen-automation-keys.sh`:**
  - Appends `LENDLOOP_C2N_KEY` and `LENDLOOP_N2C_KEY` (from `openssl rand -hex 32`), plus the two key IDs, to `.env`.
  - Refuses if any of these names is already present.
  - Uses `umask 077` and generates every value before the heredoc, as `gen-secrets.sh` does.
- **`scripts/setup-automation.sh`:** idempotent, verified by running it twice. It needs `.env` with the four `LENDLOOP_*` values and the compose stack up.
  1. Pipe each Convex env value on stdin (`printf '%s' "$v" | npx convex env set NAME`), plus `N8N_WEBHOOK_BASE_URL`.
  2. Write the credentials JSON to a `mktemp` file with `trap … EXIT` cleanup.
  3. `docker compose cp` it in, run `n8n import:credentials`, then `docker compose exec -u root n8n rm`.
  4. Copy `n8n/workflows` in, run `n8n import:workflow --separate --input=…`, then `n8n publish:workflow --id=` for all three.
  5. Remove the copies.

  It never echoes a secret.

- [ ] **Step 1: Write `tests/unit/workflow-exports.test.ts` (failing).** For every file in `n8n/workflows/*.json`:
  - **Secrets:**
    - no `hmacSecret` or `password` key with a non-empty value
    - no 64-hex-character string anywhere
    - credentials are referenced only as `{id, name}` with the allowed names
    - when `.env` exists, no `LENDLOOP_*` value appears in any file
  - **Node settings:**
    - the Webhook is POST with `rawBody: true`
    - every HTTP Request URL starts with `http://convex-backend:3211/n8n/`
    - every Send Email node uses `emailFormat` `text`
    - no workflow contains a Remove Duplicates node
    - **Claims gate every email:** walking the connections backwards from every Send Email node that emails a user (all except the error reporter's fallback) passes through an HTTP Request whose URL ends `/n8n/notifications` or `/n8n/reminders`, and then an IF on `send`
  - **Workflow settings:**
    - notify and overdue both set `settings.errorWorkflow` to `lendloopErrorWf1`
    - every workflow sets `settings.timezone` to `UTC`
    - the Schedule Trigger has typeVersion 1.4 and `misfirePolicy` `coalesce_owner`
- [ ] **Step 2: Run** it. Expected: FAIL (no files).
- [ ] **Step 3: Write the workflows and both scripts.** Run `scripts/gen-automation-keys.sh`, then `scripts/setup-automation.sh` twice. Check that `n8n list:workflow` shows exactly 3 workflows, and that `curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:5678/webhook/lendloop-notify` returns 401 (the workflow is published, and an unsigned request is refused).
- [ ] **Step 4: Run the export test and the full suite.** Expected: PASS.
- [ ] **Step 5: Update the README:** the setup order (`gen-secrets` → `gen-automation-keys` → `compose up` → `npx convex dev --once` → `setup-automation`), the new env vars, and how to view mail at `http://127.0.0.1:8025`.
- [ ] **Step 6: Commit:** `feat: n8n workflows, credentials import and automation setup`.

### Task 8: Integration tests against the compose stack

**Files:**
- Create: `vitest.integration.config.ts` (Node environment, `include: ["tests/integration/**/*.int.test.ts"]`, `testTimeout: 300_000`), `tests/integration/helpers.ts`, `tests/integration/automation.int.test.ts`, `tests/e2e/automation.spec.ts` (browser E2E, owner decision 2026-12-02)
- Modify: `package.json` (script `"test:integration": "vitest run -c vitest.integration.config.ts"`, which is deliberately **not** part of `check`), `README.md` (tests section)

**Interfaces:**
- `helpers.ts` provides:
  - an `.env` reader for the key values
  - Mailpit helpers: `clearMail()` (`DELETE /api/v1/messages`) and `mail()` (`GET /api/v1/messages`)
  - `signedPost(url, keyEnv, keyId, payload)`, built on `buildBody` and `hmacHex`
  - `convexRun(fn, args)`, which wraps `npx convex run`
  - `compose(…)`, which wraps `docker compose`
- Real users and requests come from the Clerk user and `ConvexHttpClient` helpers in `tests/e2e/harness.ts`, following the same recipe as `global-setup.ts`.

- [ ] **Step 1: Probe two unverified facts. Record each result and ruling in the ledger.**
  - (a) Does `docker compose exec n8n n8n execute --id=lendloopOverdue1` run the scheduled workflow?
    - **Fallback:** add a Webhook trigger `lendloop-overdue-run` to the same workflow, behind the same C2N verification as notify, and have the test call it signed. A replay can only re-run the list; the reminder claims still stop duplicate emails.
  - (b) Seeding an overdue loan:
    - `npx convex import --table users --append <jsonl>`, then read the IDs back with `npx convex data users --format jsonLines`, then do the same for `tools` and `loans` (`endDate = today−2`, approved).
    - **Fallback:** the reminder test runs against whatever the list holds. It asserts signing, a 200 and at most one email per loan. The ledger notes that the one-email rule then rests on convex-test.
- [ ] **Step 2: Write the tests.**
  - **Before each:** `clearMail()`.
  - **After each:** close and anonymize what was seeded, with `internal/admin:closeLoan` and `anonymizeUser`, and make sure `n8n` and `mailpit` are running.
  1. **C2N webhook.**
     - A bad signature, a stale `issuedAt`, the wrong `keyId` or an unknown `kind` → 401 and no email.
     - A correctly signed body whose `eventId` matches no outbox row → 409 and no email.
  2. **N2C route.** A signed POST to `http://127.0.0.1:3211/n8n/overdue` → 200 with `{forDate, loans}`. A replay → 401.
  3. **End to end.**
     - A harness user requests another harness user's tool through the real API.
     - Within 120 s, Mailpit holds exactly 1 `request_created` email to the lender, and the outbox row is `delivered` (check with `npx convex data outbox`). This also proves that `redirect: "manual"` and the abort timer work on the real runtime.
     - **`a re-sent delivered event sends nothing`.** The test signs a fresh body for the same `eventId` and attempt and POSTs it to the webhook → 409, and still exactly 1 email after 30 s.
  4. **Reminder twice.** Run the overdue workflow twice on a seeded overdue loan → exactly 1 reminder email and 1 `reminders` row with status `sent`.
  5. **`mailpit down then up: exactly one email arrives after a retry`.**
     1. Stop Mailpit, then trigger a request.
     2. Within 150 s the row is `pending`, with attempts ≥ 1 and `lastError` `send_failed`.
     3. Start Mailpit. Within 240 s, exactly 1 email has arrived and the row is `delivered`.
  6. **n8n down.**
     1. Stop n8n, then trigger a request.
     2. Within 150 s the row is `pending` with `lastError` `network` or `timeout`.
     3. Start n8n. The email arrives within 240 s.
  7. **Real-backend checks carried from Task 5:** a signed request whose `workflow` field holds a lone surrogate (`"a\uD800"`) → 400, never 500.
- [ ] **Step 3: Write the browser E2E `tests/e2e/automation.spec.ts`** (owner decision 2026-12-02: user-visible backend flows get a browser test, covering the happy path AND the edge cases).
  - **Setup:** use the existing Playwright setup (`global-setup.ts`, the harness users with two-factor, `storageState`). Clear Mailpit before each test; in a `finally`, always make sure n8n and Mailpit are running again.
  - **Happy path:**
    1. The borrower requests a tool in the browser UI.
    2. The lender gets exactly one `request_created` email. The recipient is the lender, the subject matches the kind, and the body names the tool and the borrower's display name. No other email address appears anywhere in the message.
    3. The outbox row is `delivered`.
    4. The lender approves in the UI, and the borrower gets exactly one `request_approved` email.
  - **Edge cases:**
    - **Double-click Request:** exactly one loan and exactly one email.
    - **The borrower cancels the request:** the lender gets exactly one `request_cancelled` email.
    - **The lender declines:** the borrower gets exactly one `request_declined` email and no `request_approved`.
    - **n8n is stopped when the request is made:** the UI request still succeeds at once, nothing arrives while n8n is down, and exactly one email arrives after n8n restarts.
  - **Wait bound:** wait for an email with a bounded poll of the Mailpit API (≤ 120 s, or ≤ 240 s in the n8n-down case), never a fixed sleep.
- [ ] **Step 4: Run** `docker compose up -d --wait`, `npx convex dev --once` and `scripts/setup-automation.sh`, then `rtk proxy npm run test:integration` and `npx playwright test`. Expected: both PASS. The existing 23 E2E tests must stay green. A test that can't pass on the real stack goes back to the owning task, never to a weaker assertion.
- [ ] **Step 5: Commit:** `test: compose integration and browser E2E tests for both automation directions`.

---
**Cut line.** Everything the posting requires from n8n is done here. Layer 3 can start from this point. Tasks 9–11 continue Layer 2 (see Decision 9).

**Before Task 9:**
1. Run the whole-branch review of Tasks 1–8, using the final-review procedure on the most capable model, and its single fix wave.
2. Confirm the Task 8 integration tests are green.
3. Merge PR #1 into `master` with `gh pr merge 1 --merge`.
4. Branch `Michael/layer2-hardening` from the merged `master`, push it with `-u` so it tracks its own remote ref, and open PR #2 for Tasks 9–12.

---

### Task 9: Automation activity on loans (F-12) and automation health (F-13)

**Files:**
- Modify:
  - `convex/lib/dto.ts`
  - `convex/loans.ts` (`myRequests` and `incoming`)
  - `convex/admin.ts`
  - `components/LoanRow.tsx`
  - `app/(signed-in)/admin/page.tsx`
  - `lib/` (activity labels and relative time)
  - `tests/authz/matrix.ts` (row `admin.automationHealth`)
- Tests: `tests/convex/loans.test.ts`, `tests/convex/admin.test.ts`, `tests/e2e/flows.spec.ts` (the admin page shows "Automation health" and passes axe)

**Interfaces:**
- `LoanDto.activity: { kind: "lender_notified" | "borrower_notified" | "reminder_sent"; at: number }[]`. It's newest first, at most 5 entries, read from automation events through `by_loan`. Failure kinds never reach parties.
- `admin.automationHealth` (adminQuery, action `admin.automation_health`) returns `{ pending: number; dead: number; recent: { kind; at; loanId?: Id<"loans">; detail: string }[] }`:
  - `pending` and `dead` are counted with `.take(1001)`; the UI shows `1000+` at 1 001.
  - `recent` is the last 20 events of kinds `notification_dead`, `notification_skipped`, `reminder_failed`, `escalation_skipped` and `n8n_error`.
- **Labels:** "Lender notified", "Borrower notified", "Reminder sent to borrower".

- [ ] **Step 1: Write the failing tests:**
  - **Activity:**
    - order, the 5-entry limit, and that only party-safe kinds are shown
    - a non-party still gets NOT_FOUND through the existing paths
    - `activity` is empty when there are no events
  - **Health:**
    - the counts
    - `1000+` at 1 001 (seed 1 001 dead rows)
    - `recent` holds only failure kinds
    - no email address appears anywhere in the response for seeded data
  - **Matrix row:** admin only, FORBIDDEN for the rest.
- [ ] **Step 2: Run the Convex tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the DTO, the query and the UI: a "Reminder sent 2 days ago" line in each loan row, and an "Automation health" section on the admin page with counts and a table. Regenerate `authorization.md`.
- [ ] **Step 4: Run** `rtk proxy npx vitest run`, then `npx playwright test`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat: automation activity on loans and admin automation health`.

### Task 10: Rate limits and human timing

**Files:**
- Create: `convex/convex.config.ts` (`app.use(rateLimiter)`), `convex/lib/limits.ts`, `tests/convex/limits.test.ts`, `tests/unit/public-limit.test.ts`
- Modify:
  - `package.json`: `@convex-dev/rate-limiter` `0.4.3`
  - `convex/lib/functions.ts`
  - `convex/tools.ts`, `convex/loans.ts`, `convex/admin.ts`: limit names
  - `tests/convex/setup.ts`: `makeT` registers the component
  - `proxy.ts`
  - `lib/publicLimit.ts`: a new pure limiter

**Interfaces:**
- `convex/lib/limits.ts` exports `rateLimiter = new RateLimiter(components.rateLimiter, LIMITS)`, `LIMITS` (the Global Constraints table) and `type LimitName`.
- `MutationDef` gains `limit?: Exclude<LimitName, "humanTiming" | "adminAction" | "ensure">`.
- **The `auditedMutation` order:** `resolveCaller` → `humanTiming` → `assertNotSuspended` → `assertAdmin` → (`adminAction` when admin) → `def.limit` → `check`. *(Amended 2026-12-03, ruling R50. Originally `getCaller` → `assertAdmin` → `humanTiming`, which let a suspended or non-admin caller write one deny audit row per call with no limit.)*
  - **Over a limit:** returns `{ok:false, code:"RATE_LIMITED"}` and logs `authz.deny` with reason `<name> retryAfter=<ms>`. It writes **no audit row**, and no business data.
- `identityMutation` applies `ensure`, keyed by `identity.subject`.
- **Test registration:** `import rateLimiterTest from "@convex-dev/rate-limiter/test"; rateLimiterTest.register(t)` inside `makeT`. This was checked against the published 0.4.3 `src/test.ts`, which also registers `rateLimiter/batchWorker`.
- `lib/publicLimit.ts` exports `allow(ip: string, now: number): { ok: boolean; retryAfterSec: number }`: 60 per minute per IP, using a `Map` capped at 10 000 keys.
  - `proxy.ts` applies it to `GET /` and answers `429` with `Retry-After` when the limit is hit.
  - The code carries this comment: `// shortcut: in-memory, per process; production uses an edge or WAF rate limit`.
  - The IP comes from the first `x-forwarded-for` hop, otherwise `"local"`. The shortcut comment also says this header is trusted only behind a proxy.

- [ ] **Step 1: Write the failing tests:**
  - **Every bucket:** exactly at the limit → ok; one more → `RATE_LIMITED` with no audit row and no business write; advancing past the window (fake timers) → ok again.
  - **Isolation:** the owner hitting a limit doesn't limit the other user.
  - **`humanTiming`:** 10 in a burst are ok, the 11th is denied, and 1 s later one more is ok.
  - **Admin mutations:** count toward `adminAction`.
  - **`ensure`:** limited by subject.
  - **Matrix:** the authz matrix and every existing test still pass with the component registered.
  - **`public-limit`:** 60 ok, then the 61st refused; the window resets; the IP map is capped at 10 000.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, run `npm install` with the exact version, and deploy (`npx convex dev --once` must print that it installed the `rateLimiter` component).
- [ ] **Step 4: Run the full vitest suite and `npx playwright test`.** A spec that trips a limit is fixed in the spec (spread the work across users, or wait), **never** by raising a limit.
- [ ] **Step 5: Commit:** `feat: per-user rate limits, human timing and public page limit`.

### Task 11: Retention and inactive-user anonymization

**Files:**
- Create: `convex/lib/retention.ts` (the `RETENTION` constants), `convex/retention.ts`, `tests/convex/retention.test.ts`
- Modify:
  - `convex/schema.ts`: `users` index `by_last_seen: ["lastSeenAt"]`
  - `convex/lib/cascade.ts`: extract `anonymizeAccount`
  - `convex/internal/admin.ts`: `anonymizeUser` uses it
  - `convex/crons.ts`: `retention` daily at 03:00 UTC, `nonce-purge` hourly at :30
  - `tests/authz/matrix.ts`

**Interfaces:**
- `anonymizeAccount(db: DatabaseWriter, userId: Id<"users">, c: { now; today; requestId; actor: Actor }): Promise<{ declined; cancelled; removedTools }>`. It's exactly the body of the current `anonymizeUser` run, unchanged.
- `internal.retention.run` (systemMutation):
  - Deletes per the retention table, at most 500 per table per run. *(Amended 2026-12-03, ruling R75. Originally: "Deletes per the retention table, at most 500 per table per run." Now: each table step deletes at most 500 rows per transaction. A step that returns a full batch re-runs in the same run (same cutoffs, counts summed), up to 200 passes (`RETENTION.maxPasses`). If pass 200 is still full, the run logs warn `retention.backlog` and the rest waits for the next run. That allows up to 100,000 rows per table per run. Removed tools are the exception: a pass that meets a tool a loan still references is not followed by another pass, and the rest wait for the next run. The users step stays single-pass (100 anonymizations, and it stops once about 100 listings have been removed).)* Closed loans come from `by_status_closed` per terminal status; a missing `closedAt` falls back to `_creationTime`.
  - A removed tool is deleted only when `by_tool_status_end` holds no loan for that tool.
  - Anonymizes at most 100 inactive users through `anonymizeAccount`.
  - Writes **one** audit row: action `retention.run`, actor `system`, targetType `retention`, reason `loans=… reminders=… automationEvents=… outbox=… tools=… auditEvents=… anonymized=…`.
- `internal.retention.purgeNonces` (systemMutation) deletes `usedNonces` with `expiresAt < now` through `by_expires`, at most 1 000 per run. The comparison is strict `<`: the nonce TTL equals the freshness span with no margin, so `<=` would reopen a replay window.

**Amendment (2026-12-02, carried from the Layer 2 reviews; ASVS 14.2.7, 14.2.6, 14.2.4).** Convex is not the only place personal data lives. This task also covers the following:
- **n8n execution history** (ruling R16). n8n's Postgres keeps every execution's data by default, and that data includes `recipientEmail` and display names. `anonymizeUser` never reaches it, which is an erasure gap.
  - In `docker-compose.yml` for n8n, set `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` and keep error executions for debugging.
  - Set `EXECUTIONS_DATA_PRUNE=true` with a documented `EXECUTIONS_DATA_MAX_AGE` in hours, so error executions age out too. Failed executions hold the same fields.
  - Prune orphaned `crashed` executions from failed CLI runs (ruling R19).
  - Pin these env lines in a test.
  - In the Layer 3 retention docs, state that erasure reaches n8n only through this max age.
- **Mailpit** keeps every delivered message. It is dev-only, so document its retention (or set `MP_MAX_MESSAGES`) in the same docs section.
- **The integration helpers must be reworked.** `tests/integration/helpers.ts` `runOverdue` and its execution lookups read *successful* `execution_entity` rows, so they break once success data is no longer saved. Find runs another way, for example by the CLI's exit status plus Convex state, and keep every integration assertion's meaning.
- **Pin the binary-data mode.** The overdue workflow's verify step depends on `N8N_DEFAULT_BINARY_DATA_MODE` staying inline: it fails closed to 401, and the reminders go dead. Pin it in compose, and add a test. *(Amended 2026-12-03, Task 11b ruling. Originally: "Pin the binary-data mode. The overdue workflow's verify step depends on `N8N_DEFAULT_BINARY_DATA_MODE` staying inline". n8n 3.x has no inline binary-data mode: `docker-compose.yml` pins the default, `N8N_DEFAULT_BINARY_DATA_MODE: filesystem`, and `tests/unit/compose-retention.test.ts` pins that line. What keeps the Webhook's raw body inline for Verify is that no workflow sets `binaryMode: "combined"`, so every workflow's settings are pinned instead, in `tests/unit/workflow-exports.test.ts`.)*
- **Skipped-row fields.** `loan_missing` skips and dead-branch events keep a deleted loan's id. Retention by loan must delete or expire them with the loan's rows. Pin the skipped-row fields.
- **SMTP timeouts.** Check nodemailer's socket and greeting timeouts against the 600 s n8n send lease, and pin or set them so a hung SMTP cannot outlive the lease. *(Amended 2026-12-03, ruling R70. Originally: "Check nodemailer's socket and greeting timeouts against the 600 s n8n send lease, and pin or set them so a hung SMTP cannot outlive the lease." n8n 3.4.1's Send Email node passes no timeouts to nodemailer, and `executionTimeout` cannot cancel an in-flight send, so neither is set and the lease stays 600 s. The residual: a pathologically slow-but-accepting SMTP server, or a manual same-day re-run during a slow run, can produce a duplicate email. It is documented in Layer 3.)*

- [ ] **Step 1: Write the failing tests:**
  - **Cutoffs:** for each table, a row exactly at the cutoff is kept and a row 1 ms older is deleted.
  - **`closedAt` fallback:** a closed loan with no `closedAt` falls back to `_creationTime`. Insert it under fake timers set 181 days back.
  - **What's never deleted:**
    - requested or approved loans, at any age
    - a removed tool that a loan still references
    - a live tool
    - `pending` outbox rows
  - **Audit rows:** older than 365 days deleted, 365 days kept.
  - **Inactive users:**
    - 366 days with an open loan → kept
    - 366 days with a live listing → kept
    - 364 days → kept
    - 366 days and otherwise clear → anonymized: email and displayName wiped, role `user`, trustedLender false
  - **Already anonymized:** not touched again.
  - **Batch cap:** 501 old reminders → 500 deleted, and the next run deletes the last one.
  - **Second run:** deletes nothing new, and writes one more run row.
  - **`purgeNonces`:** removes only expired nonces. A nonce with `expiresAt === now` is kept; one with `now − 1` is deleted.
  - **n8n retention env:** a compose pin test for `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE` and the binary-data mode. The integration suite must stay green with the reworked helpers.
  - **closedAt (Task 1 carry):** an explicit `closedAt` assertion for operator `closeLoan` and for the suspend and anonymize cascades.
  - **`anonymizeUser` regression:** the operator command's existing tests still pass unchanged.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** it, then add the crons and registry rows.
- [ ] **Step 4: Run the full suite.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat: retention job and inactive-user anonymization`.

### Task 12: Close the layer

**Files:**
- Modify: `tasks/todo.md`, `README.md`, `docs/security/authorization.md` (regenerated)

- [ ] **Step 1: Run the checks:** `npm run check`, then `rtk proxy npm run test:integration` against a fresh `docker compose up -d --wait`, `npx convex dev --once` and `scripts/setup-automation.sh`. Expected: all green. Record the counts.
- [ ] **Step 2: Secret check:**
  - `git grep -n -E '[0-9a-f]{64}' -- . ':!package-lock.json' ':!tests/fixtures'` finds no key material. A hit that's a digest in `docker-compose.yml` is expected; note it.
  - `n8n export:workflow --all` back out of the container matches the committed files apart from volatile fields such as `updatedAt` and `versionId`.
- [ ] **Step 3: Update `tasks/todo.md`:**
  - tick the Layer 2 items
  - add a Layer 2 Review section: every deviation from this plan, and every ledger ruling
  - move carried-forward items to Layer 3 or 4
- [ ] **Step 4: Commit:** `docs: close Layer 2`. Then `git push`. The upstream must be `origin/Michael/layer2-automation`; check it with `git rev-parse --abbrev-ref --symbolic-full-name '@{u}'` before pushing.
