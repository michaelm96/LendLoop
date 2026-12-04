# LendLoop — Design

Date: 2026-12-01 · Status: **approved by owner 2026-12-01** · Source spec: Fluence International take-home ("Build LendLoop"), https://remotive.com/remote-jobs/software-development/full-stack-developer-2091165

## 1. Intent

LendLoop is the take-home for a Fluence International full-stack contract. Fluence builds B2B products for clinicians and researchers, and the reviewers grade five things: code structure, security-minded thinking, UX and practicality, n8n integration reliability and error handling, and documentation and reasoning. After the take-home comes an interview where the candidate walks the reviewers through the solution.

The owner's bar: **every decision is made with OWASP ASVS 5.0 Level 3 in mind**. Time is not the constraint. The plan still delivers a complete, submittable version first and layers hardening on top, so the owner can stop and submit at any layer boundary.

## 2. Goals, non-goals, anti-goals

**Goals**
- Meet every functional requirement in the posting (§4), with role-based access enforced in Convex functions.
- At least two n8n workflows that are signed both ways, never fail silently, and are safe to retry.
- Hold everything our code controls to ASVS 5.0 L3, which means L1 + L2 + L3, not just the L3-only items.
- A reviewer can run it locally with `docker compose up` plus their own Clerk keys, following the README.
- Documentation that shows reasoning: an ASVS matrix, an authorization matrix, crypto, logging and data inventories, and a production note.

**Non-goals**
- Real hosting, real email delivery, payments, file uploads, mobile apps, realtime chat.
- Features the posting doesn't ask for, such as tool photos, ratings or messaging.

**Anti-goals** (these count as failure even if the app works)
- Claiming "ASVS L3 compliant". Every requirement is classified **owned / inherited / gap / N/A**, honestly.
- Authorization that lives only in the UI, or role checks that read a claim out of the token instead of the database.
- Secrets in code, in `.env` files that get committed, or in exported n8n workflow JSON.
- Any failure path that leaves no visible trace, whether in Convex, n8n, or between the two.
- Exposing owner identity or email on public surfaces.

## 3. Constraints

- **Mandated stack:** Next.js (App Router), Clerk, Convex, n8n, TypeScript.
- **Topology A (chosen by owner):** a single docker-compose runs self-hosted Convex (backend and dashboard), n8n (main process plus the external task-runner sidecar), Postgres for n8n, and Mailpit. Clerk is the only cloud dependency. Next.js runs on the host with `npm run dev`, and the builder may also add it to compose.
- **Verified facts the design rests on** (sources gathered 2026-12-01):
  - Self-hosted Convex serves its API on :3210, HTTP actions on :3211 and the dashboard on :6791. The admin key comes from `docker compose exec backend ./generate_admin_key.sh`, and the CLI is pointed at it with `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY`. The only parity evidence is one sentence: "supports all the free-tier features". Crons, the scheduler, Clerk auth and components are **unverified** on self-hosted, so the spike (§9, Layer 0) has to prove them.
  - Convex mutations are serializable, so a check-then-write inside one mutation is atomic. Each `ctx.runMutation` call from an HTTP action is its own transaction.
  - Convex deliberately removes Clerk's `fva` (factor-verification age) claim from `getUserIdentity()`. Convex therefore cannot enforce step-up on its own (see §6.4).
  - Clerk session tokens live 60 s. Requiring MFA needs a paid plan in production but works in development. It is **unverified** that email can be fully disabled as a factor; Device Trust and sign-up verification may still send email codes.
  - n8n latest is 3.4.1, and it is pinned. The Webhook node has a `rawBody` option that exposes the raw bytes as binary property `data`. Crypto node v2 takes its HMAC secret **only from a Crypto credential**, so the secret never appears in exported JSON. Env access from nodes is blocked by default (`N8N_BLOCK_ENV_ACCESS_IN_NODE=true`) and stays blocked. `require('crypto')` in Code nodes needs `NODE_FUNCTION_ALLOW_BUILTIN=crypto` in the **runner sidecar's** config. Node retries are capped at 5 tries with at most 5 s between them. The Error Trigger fires only for non-manual runs and only when a node is set to stop the workflow on error. Catch-up for missed Schedule Trigger runs is opt-in. CLI export is `n8n export:workflow --all --separate --output=<dir>`; never use `--backup`, because it includes credentials.
- **Topology consequence:** Clerk cloud can't call webhooks into local Convex. No Clerk→Convex webhooks are used, and users are provisioned lazily from the verified token (F-02).
- **ASVS version:** 5.0, and only 5.0 IDs are cited. In 5.0, V2 is Validation and Business Logic, V6 Authentication, V7 Sessions, V8 Authorization, V11 Cryptography, V13 Configuration, V14 Data Protection and V16 Logging. The requirement source is `docs/security/asvs-5.0-requirements.tsv` (345 requirements: 70 L1, 183 L2, 92 L3), extracted from OWASP ASVS 5.0 (CC BY-SA 4.0) and attributed in its header line.

## 4. Functional requirements (from the posting, plus resolved ambiguities)

From the posting:
- **Public page:** the company name LendLoop, a tagline, a read-only list of available tools from Convex showing **name and category only, with no owner details**, and a "Sign in to lend or borrow" button wired to Clerk.
- **Signed-in users** can list a tool (name, category, condition, short description), request to borrow a tool for a date range, approve or decline requests on their own tools, and mark a loan returned.
- **Views:** all tools with availability status, filterable by category; My listings; My requests; Incoming requests. The layout is clean and minimal.
- **Roles:**
  - `admin` can remove any listing, view all loans, and mark a lender "Trusted Lender".
  - `user` can create, edit and delete only their own listings, and act only on requests involving their own tools or their own borrowing.
  - All of this is enforced in Convex functions.
- **n8n workflows:**
  - (a) A request notification. When a request is created or changes status, Convex calls an n8n webhook, which notifies the relevant user using only the fields it needs.
  - (b) A daily overdue reminder. n8n fetches overdue loans from a Convex HTTP endpoint, reminds each borrower, and writes the reminder status back.
  - Both directions are signed with an HMAC. Secrets stay in env vars and n8n credentials. Write-backs are idempotent. Retries and an error workflow handle failures.
  - Bonus: show automation activity on each loan.
- **Deliverables:** the repository, exported workflow JSON, a README (setup including docker-compose, env vars, architecture, and security and data-minimization decisions), and a production note.

Ambiguities resolved here (**owner's calls unless marked "builder's call"**; they're open to correction):
1. **Loan lifecycle (owner-approved 2026-12-01).** The statuses are `requested → approved | declined | cancelled`, `approved → cancelled` (only before `startDate`), and `approved → returned | notReturned`.
   - The borrower may cancel while the loan is `requested`.
   - **Either party** may cancel an `approved` loan while `today < startDate`. The other party is notified.
   - **Only the lender marks a loan returned**, since they're the one who knows it came back (builder's call).
   - The lender may close an **overdue** loan as `notReturned`. It's a terminal status: it ends the reminders and keeps the record.
   - "On loan" isn't stored. It's derived: approved, with `startDate ≤ today`, and not closed.
   - "Overdue" means approved, `endDate < today` (UTC), and not closed.
2. **Availability and overlap.**
   - A borrower can't request their own tool.
   - Overlapping *requests* are allowed.
   - **Approving** checks, inside the same mutation (ASVS 2.3.4), that:
     - (a) no other approved loan for that tool overlaps the dates, and
     - (b) the tool has **no overdue, unclosed loan**. A tool that hasn't come back is unavailable until the lender closes that loan.

     In the same transaction it auto-declines the overlapping requests that are still pending, and each of those declines emits a notification.
   - On the browse view a tool shows as "Available", "On loan until <date>", or "Overdue".
3. **Dates.**
   - Dates are calendar dates stored as `YYYY-MM-DD` and interpreted in UTC.
   - `startDate ≥ today`, and `endDate ≥ startDate`.
   - The maximum loan length is 30 days, and a request can be at most 90 days ahead. These are business limits under ASVS 2.1.3 / 2.3.2, and the builder may tune the numbers but must document them.
4. **Trusted Lender.** This is an admin-set flag on a user. Signed-in users see a badge next to that lender's listings. It changes no permissions (builder's call).
5. **Deleting a tool.**
   - An owner can't delete a tool that has a loan in `requested` or `approved` state. They have to resolve those first, which gives predictable behavior (FIASSE Least Astonishment).
   - Admin removal is a soft delete that records `removedBy`, `removedAt` and a reason. In the same transaction (owner-approved 2026-12-01):
     - `requested` loans on the tool are auto-declined, and the borrower is notified.
     - **Future** approved loans (`today < startDate`) are cancelled, and both parties are notified.
     - Loans **already in progress** stay open, so the lender can still mark them returned or not returned.
   - Retention purges a soft-deleted tool only once **all its loans are closed** (§6.8).
6. **Who gets notified.**
   - On create, the lender.
   - On approve or decline, the borrower.
   - On a borrower's cancel of a `requested` loan, the lender.
   - On cancel of an `approved` loan, the other party.
   - On an auto-decline, the borrower.
   - On an admin-removal cancel, both parties.
   - On returned or not returned, nobody.
   - **Overdue:** the borrower gets a reminder once a day for 7 days after `endDate`. Then the reminders stop, and the lender gets **one** escalation email saying they can close the loan as not returned (owner-approved 2026-12-01).
   - **Expired requests:** a daily job declines `requested` loans whose start date passed without a decision, and emails the borrower a new `request_expired` notification (Layer 2 plan, 2026-12-02).
   - **Inactive lender:** if the lender is suspended or anonymized, no escalation is sent. It is recorded once as `escalation_skipped` in the admin "Automation health" view, so the operator can run `closeLoan` (Layer 2 plan, 2026-12-02).
8. **Account suspension (owner-approved 2026-12-02).**
   - **Who can suspend.** Admins can suspend users whose role is `user`. Only the operator can suspend an admin, through `internal/admin:suspendUser`. Nobody can suspend themselves. A reason of 1–200 characters is required, and every suspension is audited.
   - **Enforcement, in two layers:**
     - (a) A Convex flag checked in `getCaller` on every call. It's immediate and authoritative (ASVS 8.3.2).
     - (b) A Clerk ban: `(await clerkClient()).users.banUser(clerkUserId)`. Per Clerk's docs, "all their sessions are revoked and they are not allowed to sign in again" (7.4.2, 7.4.5).
   - **Why the Convex flag is authoritative:** Clerk session tokens already issued stay valid for up to 60 s after a ban. The flag closes that window.
   - **Order:** Convex first, then Clerk. If the Clerk call fails, the user is still locked out; the failure is logged and shown to the admin with a retry button.
   - **What happens to their activity.** This reuses the anonymize cleanup:
     - their own `requested` loans are cancelled, and lenders are notified
     - `requested` loans on their tools are declined, and borrowers are notified
     - future approved loans where they're either party are cancelled, and the counterparty is notified
     - in-progress loans stay open
     - their listings are **hidden** (filtered on owner status), not removed
   - **Unsuspending** restores access and listings. Cancelled loans stay cancelled.
   - **No email or domain blacklist.** It's trivially bypassed with a new email. Clerk's sign-up blocklist is paid in production.
   - **Still unverified:** whether ban is free on a dev instance. Spike probe P17 checks it. If it isn't, enforcement is the Convex flag alone, and blocking sign-in is listed as a gap.
9. **Admins.** There is no UI to grant roles. Admin is granted or revoked only through an internal Convex function run by the operator (`npx convex run internal/admin:setRole`), and every change is audited. The README documents how to create the first admin.

## 5. Approaches considered (topology)

| | Setup | Reviewer needs | Trade-off |
|---|---|---|---|
| **A (chosen)** | Everything in one docker-compose: self-hosted Convex, n8n with runner, Postgres, Mailpit | `docker compose up` and a Clerk app | Private network between Convex and n8n, nothing exposed publicly, one-command setup. Self-hosted feature parity rests on one sentence of docs, so it needs a spike. |
| B | Hosted Convex, local n8n, and a tunnel | A Convex account and a tunnel | Every feature is verified on cloud, but the webhook becomes public through the tunnel and setup is fiddly. |
| C | Hosted Convex and n8n Cloud | Two cloud accounts | Closest to production. Needs a paid n8n account and drops the self-hosted n8n that the posting lists as a bonus. |

The owner picked A. **Spike failure policy (builder's call):**
- **Rate-limiter component fails on self-hosted:** hand-roll a limiter on a Convex table, using the same interface. Stay on A.
- **Byte-exact raw-body send from n8n fails:** use the envelope fallback in §6.5. Stay on A. B wouldn't help here, because n8n is local in both topologies.
- **Crons, the scheduler, Clerk auth, or `crypto.subtle` HMAC fail in self-hosted Convex:** stop and bring it to the owner, recommending B. Application code doesn't change; only URLs and keys do. This switch is never made silently.

## 6. Architecture

### 6.1 Components and trust boundaries

```
Browser ──(Clerk-hosted UI, session cookie)──► Clerk (cloud)
   │  Next.js pages (SSR) + Convex React client (WebSocket, Clerk JWT)
   ▼
Next.js (host :3000) ──fetchQuery/fetchMutation + user JWT──► Convex backend (:3210)
   │  server actions: admin step-up (Clerk has({reverification}))
   │
Convex backend ──outbox delivery, HMAC (key C2N)──► n8n webhook (private network)
n8n ──signed POST, HMAC (key N2C)──► Convex HTTP actions (:3211)
n8n ──SMTP──► Mailpit (:8025 UI)
n8n error workflow ──signed POST──► Convex /n8n/automation-errors
```

The trust boundaries are:
- browser ↔ Next.js
- browser ↔ Convex
- Next.js ↔ Convex
- Convex ↔ n8n, in both directions
- n8n ↔ SMTP
- everything ↔ Clerk

Every inbound edge validates its input and authenticates the caller.

### 6.2 Data model (Convex)

| Table | Key fields | Notes |
|---|---|---|
| `users` | `tokenIdentifier` (unique idx), `clerkUserId` (= identity `subject`, idx), `role: "user"\|"admin"`, `trustedLender: bool`, `displayName`, `email`, `createdAt`, `lastSeenAt`, `anonymizedAt?`, `suspendedAt?`, `suspendedBy?`, `suspensionReason?` | Upserted from the verified identity on the first authenticated mutation. `email` is PII and is only ever sent to n8n as a notification recipient, never returned to another user. Role lives **here**, not in Clerk metadata (ASVS 8.3.2: changes apply immediately). |
| `tools` | `ownerId`, `name`, `category` (enum), `condition` (enum), `description`, `createdAt`, `updatedAt`, `removedAt?`, `removedBy?`, `removalReason?` | Indexes on owner and category. Length limits: name 1–80, description ≤ 500. Categories and conditions are fixed allow-lists. |
| `loans` | `toolId`, `lenderId` (denormalized at request time), `borrowerId`, `startDate`, `endDate`, `status`, `decidedAt?`, `returnedAt?`, `closedAt?`, `version` | Indexes on tool+status+endDate, borrower, lender, status+endDate, status+startDate, status+closedAt. `version` increments on every transition, which feeds the outbox idempotency key. `closedAt` is set on every terminal transition and drives retention; rows closed before Layer 2 fall back to `_creationTime` (Layer 2 plan, 2026-12-02). |
| `outbox` | `eventKey` (unique idx, `${loanId}:v${version}:${recipientId}`, or `${loanId}:escalation`), `kind`, `loanId`, `recipientId`, `status: pending\|delivered\|dead\|skipped`, `attempts`, `nextAttemptAt`, `lastError?` | Written in the **same transaction** as the loan transition. It stores **references only**. The minimal payload (§6.7) is built at delivery time, so no PII sits in the outbox, and anonymized or email-less recipients come out as `skipped`. Delivered by a scheduled internal action. (Refined during planning, 2026-12-01.) |
| `reminders` | `loanId`, `forDate` (unique idx on the pair), `status: sent\|failed`, `executionId`, `recordedAt` | n8n write-back target, made idempotent by the unique pair. |
| `automationEvents` | `loanId?`, `kind`, `source: convex\|n8n`, `detail` (non-PII), `at` | Feeds the "Reminder sent 2 days ago" display and the admin automation-health view. |
| `auditEvents` | `at` (UTC), `requestId`, `actorId?`, `action`, `targetType`, `targetId?`, `decision: allow\|deny`, `reason?` | Append-only. No public or internal mutation can update or delete rows, except the retention job. `actor` may be `"n8n"` for accepted n8n write-backs (Layer 2 plan, 2026-12-02). |
| `usedNonces` | `nonce` (unique idx), `expiresAt` | Replay protection for inbound n8n calls and step-up assertions. Purged by cron. |

Convex has no unique constraints. "Unique idx" means: look the value up by index, and insert only if it's absent, all inside one mutation. Serializable transactions make that safe.

### 6.3 Authorization (ASVS V8)

- **One central module, `convex/lib/authz.ts`.** It's the only place that resolves the caller. `requireUser(ctx)` loads `users` by `tokenIdentifier` and throws if the user is missing or has no identity. `requireAdmin(ctx)` loads the role from the database on every call. Ownership helpers cover `assertToolOwner`, `assertLoanParty` and `assertLoanLender`.
- Every public Convex function is built through wrapper builders (`userQuery`, `userMutation`, `adminMutation`, `publicQuery`), and a lint rule or test makes sure nothing in `convex/` exports a raw `query`/`mutation`. **Deny by default:** a function with no wrapper fails the test.
- **Field-level access (8.2.3).** Every query returns explicit DTOs built by projection functions, never raw documents:
  - The public DTO is `{name, category}`.
  - The DTO for a counterparty adds `displayName` and `trustedLender`.
  - Email is never in any DTO.
- **Authorization documentation (8.1.1, 8.1.2).** `docs/security/authorization.md` holds a matrix of function × role × ownership rule × fields readable or writable. The test suite is generated from the same matrix (§8).
- **Every decision is logged (16.3.2 at L3).**
  - Mutations write an `auditEvents` row for both allow and deny.
  - Queries can't write in Convex, so their decisions go out as structured JSON log lines (`{requestId, actor, fn, decision}`).
  - Both destinations are documented in the logging inventory.
- **Suspension check.** `getCaller` throws `ACCOUNT_SUSPENDED` once the `users` row has loaded and `suspendedAt` is set, so every wrapped function denies a suspended caller on their next call. `users.ensure` never reads or writes the suspension fields. Tools whose owner is suspended are excluded from every tool listing.
- **Service subject (8.3.3).** n8n is a service, not a user. Its endpoints are narrow, purpose-built operations ("list overdue loans", "record reminder for loan X on date D", "record automation error"). They never let a caller act on behalf of an arbitrary user, and they never expose a generic mutation proxy. `"n8n"` is an audit actor: accepted write-backs get audit rows, rejected calls are log-only (Layer 2 plan, 2026-12-02).
- **Adaptive or contextual controls (8.1.3, 8.1.4, 8.2.4).** Documented as a **gap**: the stack has no device posture or location signal. Clerk's bot protection is listed as inherited.

### 6.4 Admin step-up (ASVS 7.5.3, 8.4.2) — the riskiest custom piece

Convex strips `fva`, so step-up is enforced like this:

1. The admin UI calls a **Next.js server action**.
2. The action checks Clerk `has({ reverification: "strict" })`. If the check fails, it returns Clerk's reverification-required response, and the client handles it with `useReverification()`.
3. If the check passes, the action mints a **step-up assertion**: compact JSON `{sub, act, tgt, iat, exp: iat+120s, jti}`, HMAC-SHA256 signed with key `STEPUP_KEY` and carrying a key ID.
4. The action calls the Convex admin mutation with `fetchMutation(..., { token })`, using the user's own Clerk JWT, and passes the assertion as an argument.
5. Convex then verifies all of the following:
   - the caller is authenticated
   - the role is `admin` according to the database
   - the assertion's signature, checked with `crypto.subtle.verify`, which is constant-time
   - `sub` equals the caller
   - `act` and `tgt` match this operation
   - `exp` is in the future
   - `jti` is unused, which is then recorded in `usedNonces`

Step-up applies to state-changing admin actions: remove a listing, set or unset Trusted Lender, and suspend or unsuspend a user. "View all loans" is a read and doesn't need it, but it's still admin-only and its access is logged.

**Risk:** this is custom token plumbing, so it must satisfy V9 (self-contained tokens):
- an algorithm allow-list
- `aud`/`act` binding
- expiry
- single use

It gets its own unit tests, including a tampered-signature case, an expired case, a replay, a wrong-actor case and a wrong-action case. If Layer 0 finds that Clerk reverification can't be checked server-side as documented, 7.5.3 becomes a documented **gap** and the code is not shipped half-working.

### 6.5 Convex ↔ n8n signing protocol (ASVS 4.1.5, 13.2.1, 11.x)

- **Two keys, one per direction:** `C2N` (Convex→n8n) and `N2C` (n8n→Convex). Each key has a key ID so it can be rotated: verifiers accept the current key and the previous one during a rotation window (13.3.4). Layer 2 uses fixed key IDs `c2n-1` and `n2c-1` and accepts the current key only; the previous-key window stays in Layer 4 (Layer 2 plan, 2026-12-02). Key generation, storage, rotation schedule and revocation are documented in `docs/security/secrets-and-rotation.md` (13.1.4).
- **The signed bytes are exactly the raw request body.** The body is JSON and always contains `v`, `keyId`, `issuedAt` (ISO UTC), `nonce` (128-bit CSPRNG) and `eventId`. Header: `X-LendLoop-Signature: v1=<hex HMAC-SHA256(rawBody)>`. Because the timestamp and nonce sit inside the signed body, n8n's Crypto node can HMAC the raw binary `data` directly.
- **Convex verification** of inbound calls:
  - read `request.arrayBuffer()`
  - `crypto.subtle.verify` with HMAC
  - check `|now − issuedAt| ≤ 300 s`
  - check the nonce is unused, then record it
  - only after all that, parse and validate the payload against a strict schema
  - reject unknown fields (FIASSE request-surface minimization)
  - return a generic `401` or `400` with no detail (16.5.1)
  - log the failure reason (16.3.3)
- **n8n verification** of inbound webhooks:
  - Webhook (Raw Body on, POST only) → Crypto node (HMAC SHA256 over binary `data`, secret from Crypto credential `lendloop-c2n`)
  - → Code node: constant-time compare with `crypto.timingSafeEqual` (the runner sidecar allow-lists `crypto`), timestamp window, and schema check
  - → **Claim and confirm through Convex (replaces Remove Duplicates, which records the event ID even when the email then fails):** a signed `claim` call before sending, granted once per attempt and only while the row is `pending`; a signed `sent` call after (retried 5 times); `failed` on a send error (Layer 2 plan, 2026-12-02)
  - → Send Email (plain text)
- **n8n signing** of outbound calls: a Code or Set node builds the body string, the Crypto node computes its HMAC with credential `lendloop-n2c`, and the HTTP Request node sends **the same string as a raw body**. Whether the raw-body send is byte-exact is **unverified**, so Layer 0 proves it against Convex.
  - **Envelope fallback** (if the raw body isn't byte-exact): the body becomes `{"payload": "<canonical JSON string>"}`, and the signature covers the UTF-8 bytes of the `payload` string. A JSON string value survives re-serialization of the outer object unchanged. Convex parses the outer object, verifies the payload, and only then parses the payload. If the fallback is used, it applies in both directions so there is a single protocol.
- **Outbound allow-list (13.2.4, 13.2.5).** Convex only ever `fetch`es `N8N_WEBHOOK_BASE_URL`, which is validated at startup against an allow-list of hosts. n8n only calls the Convex site URL and Mailpit.
- The Webhook and HTTP endpoints accept POST only. Convex's HTTP router registers explicit routes and methods, and everything else gets a 404 or 405 (4.1.4, 3.5.3).

### 6.6 Reliability (posting: "never fail silently")

- **Convex → n8n uses a transactional outbox.**
  - Each loan transition writes its outbox row in the same mutation.
  - A 1-minute cron claims due rows and a system action attempts delivery, instead of `runAfter(0)` from each mutation; a notification can take about a minute (Layer 2 plan, 2026-12-02). A 2xx response from the n8n webhook means sent; the webhook is set to respond when the last node finishes. A row stuck in `sending` is retried after 10 minutes, which can rarely send a second copy (Layer 2 plan, 2026-12-02).
  - Failures retry with exponential backoff and jitter (1 m, 5 m, 30 m, 2 h, 6 h).
  - After the last attempt the row becomes `dead`, and an `automationEvents` error appears in the admin "Automation health" view.
  - A cron sweeps for stuck `pending` rows.
  - Per-run caps: outbox sweep 25 rows a minute, overdue list 200 loans, request expiry 200 a day; anything over is picked up on a later run (Layer 2 plan, 2026-12-02).
  - This covers the case where n8n is down, so its own error workflow never fires.
- **n8n side.**
  - *(Amended 2026-12-03, rulings R29 and R23. Originally: "HTTP and Email nodes retry 3–5 times, ≤ 5 s apart (n8n's cap), then stop the workflow." Now: only the signed HTTP Request nodes retry, ≤ 5 s apart (n8n's cap): the Claim call in the notify workflow (3 tries), the List overdue call in the overdue workflow (3), the error workflow's Report call (3), and the `sent` and `failed` calls in both workflows (5). The per-loan Claim call in the overdue workflow never retries, because a node retry re-runs every item. Send Email nodes never retry, because a retried send can deliver twice after a lost SMTP reply. Convex's outbox backoff (1 m, 5 m, 30 m, 2 h, 6 h) is the retry for notifications. An overdue reminder whose send fails is recorded `reminder_failed` and is not retried that day.)*
  - Every workflow points at an Error workflow. That workflow signs a minimal error report (workflow name, execution ID, node name, error class, and **no payload or PII**) and POSTs it to Convex `/n8n/automation-errors`, with a fallback email to the operator mailbox in Mailpit if Convex can't be reached.
- **Reminders.**
  - The schedule runs daily at a fixed UTC time, with workflow timezone `UTC`, `GENERIC_TIMEZONE=UTC`, and "Run the most recent missed execution" turned on.
  - The write-back is `recordReminder(loanId, forDate)`, which is idempotent on the pair. Re-runs on the same day never create duplicates and never send a second email: the overdue list leaves out loans that already have a `sent` reminder for `forDate`.
  - The overdue endpoint returns only loans overdue by 1 to 7 days. When a loan passes day 7, a Convex cron writes a single escalation outbox row with `eventKey` `${loanId}:escalation`, so the lender gets exactly one email through the request-notification workflow.
- **Idempotency.** Every write-back mutation does an indexed lookup followed by an insert inside one transaction, and returns the existing record on a repeat call.

### 6.7 Data minimization (ASVS 14.x)

- The public query returns `{name, category}` for tools that are non-removed and **currently available**, which is how this design reads the posting's "available tools", server-rendered by Next.js with a short cache. The browser never subscribes to raw tool documents on the public page. *(Amended 2026-12-03, Layer 3 D1: rendered per request, because the CSP nonce is per response; no short cache.)*
- **Notification payload to n8n** carries only what's needed:
  - `eventId`
  - `kind`
  - `recipientEmail`
  - `recipientDisplayName`
  - `toolName`
  - `startDate` and `endDate`
  - `status`
  - and nothing about the other party beyond their display name
- **Overdue endpoint** returns `{loanId, borrowerEmail, borrowerDisplayName, toolName, endDate}` and nothing else.
- Emails are **plain text**. User-supplied strings such as the tool name are never interpolated into HTML (V1 injection).
- Data classification and protection levels live in `docs/security/data-classification.md` (14.1.1, 14.1.2). Authenticated pages send `Cache-Control: no-store` (14.3.2), and sign-out sends `Clear-Site-Data` (14.3.1).

### 6.8 Retention (ASVS 14.2.7)

A daily Convex cron enforces these defaults; the builder may tune the numbers but must document them:

| Data | Deleted after |
|---|---|
| Closed loans (returned, not returned, declined or cancelled) | 180 days |
| Reminders and automation events | 90 days |
| Delivered outbox rows | 30 days |
| Dead outbox rows | 90 days |
| Expired nonces | when they expire |
| Soft-removed tools | 30 days, and only once no loan references them (Layer 2 plan, 2026-12-02) |
| Audit events | 365 days |
| Users with no activity for 12 months and no open loans or active listings | **Anonymized**: `email` and `displayName` are wiped and `anonymizedAt` is set. Their closed loans show "deleted user". |

Every deletion and anonymization run is itself audited, with counts only. Per-run caps: 500 deletions per table a day and 100 anonymizations a day; anything over is picked up on a later run (Layer 2 plan, 2026-12-02). *(Amended 2026-12-03, ruling R75. Originally: "Per-run caps: 500 deletions per table a day and 100 anonymizations a day; anything over is picked up on a later run" Now: each table step deletes at most 500 rows per transaction. A step that returns a full batch re-runs in the same run (same cutoffs, counts summed), up to 200 passes (`RETENTION.maxPasses`). If pass 200 is still full, the run logs warn `retention.backlog` and the rest waits for the next run. That allows up to 100,000 rows per table per run. Removed tools are the exception: a pass that meets a tool a loan still references is not followed by another pass, and the rest wait for the next run. The users step stays single-pass (100 anonymizations, and it stops once about 100 listings have been removed).)*

The operator can also anonymize a user on request with `npx convex run internal/admin:anonymizeUser`. That command first closes the user's open requests, cancels their future approved loans with notifications, and soft-removes their listings, then wipes the personal fields. It's audited. This covers people who delete their Clerk account, since Clerk can't notify local Convex (owner-approved 2026-12-01).

### 6.9 Web tier (ASVS V3, V13.4)

- Headers via Next.js middleware and config:
  - *(Amended 2026-12-03, Layer 3 D2. The nonce-based CSP comes from Clerk's `clerkMiddleware` `contentSecurityPolicy` option in strict mode (a fresh nonce per response, `'strict-dynamic'`, no `http:`/`https:` in `script-src`), with the app's directives in `lib/csp.ts`. HSTS is `max-age=31536000; includeSubDomains`, and `Cross-Origin-Resource-Policy: same-origin` is added. `report-to` stays in Layer 4 (3.4.7).)*
  - HSTS (3.4.1; it's a no-op on localhost, documented)
  - a nonce-based CSP with Clerk's required sources and a `report-to`/`report-uri` pointing at `/api/csp-report` (3.4.3, 3.4.7)
  - `frame-ancestors 'none'` (3.4.6)
  - `X-Content-Type-Options: nosniff` (3.4.4)
  - `Referrer-Policy: strict-origin-when-cross-origin` or stricter (3.4.5)
  - `Cross-Origin-Opener-Policy: same-origin` (3.4.8)
  - `poweredByHeader: false` (13.4.6)
- No `dangerouslySetInnerHTML` anywhere, enforced by lint.
- **Cookies.** Clerk owns them. Layer 0 records the real `__session` attributes, and any shortfall against 3.3.x is listed as **inherited/gap** with the reason.
- **Errors.** `global-error.tsx`, `error.tsx` and a Convex wrapper act as last-resort handlers (16.5.4). Users see a generic message (16.5.1), while details go to the logs with the request ID.

### 6.10 Authentication and sessions (ASVS V6, V7) — mostly inherited from Clerk

The README gets an exact list of Clerk dashboard settings to apply:
- Require MFA (TOTP or passkey).
- Turn off email code and email link as sign-in factors (6.3.6), as far as Clerk allows. Layer 0 records whatever email path remains, and it's listed as a gap.
- Session inactivity timeout and maximum lifetime (7.3.x), with the values documented in `docs/security/sessions.md`.
- Bot protection on.

**Google sign-in (owner decision 2026-12-02: keep).**
- **What it is.** Clerk's "Sign in with Google" is enabled, using Clerk's shared development OAuth credentials.
- **Two-factor still applies, checked by hand on 2026-12-02 on the hosted sign-in page.**
  - A first Google sign-in is stopped at "Two-step verification setup / Add authenticator application". It does not land in the app.
  - Cancelling that step and opening the account page does not let the user in; they must enroll an authenticator app.
- **No automated tests.** Google blocks automated sign-ins, so this path can't be covered by automated tests. The ASVS matrix marks it **manually verified (2026-12-02), not in automated tests**, and the README gives the manual check steps.
- **Account linking.** Clerk links a Google sign-in to an existing account when the email matches and Google has verified it. Inherited (6.8.x / 10.5.x).
- **Production note.** Production needs the app's own Google Cloud OAuth client and consent screen, not Clerk's shared development credentials. Enterprise SSO (SAML or OIDC through the customer's identity provider) is the real B2B need and is listed as a future step.

Sign-out appears on every authenticated page (7.4.4). Admins can end a user's sessions through a step-up-protected server action calling Clerk's Backend API (7.4.5). That one is owned, built in Layer 4.

### 6.11 Anti-automation (ASVS 2.4.1, 2.4.2)

- `@convex-dev/rate-limiter` throttles every state-changing user mutation per user, for example 10 listings an hour and 20 requests an hour, with the limits documented.
- A minimum interval between successive submissions provides realistic human timing (2.4.2).
- The public page is rate-limited at the Next.js layer. The local in-memory limiter is a `shortcut:` comment that names the production upgrade (WAF or edge rate limit).

### 6.12 Logging (ASVS V16)

- Structured JSON logs carrying `requestId`, actor, action, decision and a UTC timestamp.
- Every log string goes through a single encoder that escapes control characters, so log lines can't be injected (16.4.1).
- Audit rows are append-only, as described in §6.2.
- `docs/security/logging-inventory.md` records what is logged at each layer (Next.js, Convex, n8n, Clerk), where it goes, how long it's kept, and who can read it (16.1.1).
- **Gap locally:** logs are not shipped to a separate system (16.4.3). The production note names Convex log streams → Datadog. Fluence uses Datadog, which is worth calling out.

## 7. Feature ↔ ASVS summary

The full matrix of all 345 ASVS 5.0 requirements, each marked owned, inherited, gap or N/A with a one-line reason and evidence, is a **deliverable**: `docs/security/asvs-matrix.md`. This table lists only the requirements that shape each feature's build:

| Feature | Load-bearing ASVS 5.0 requirements |
|---|---|
| F-01 Public tool list | 8.2.3, 14.2.6, 2.4.1, 3.4.x |
| F-02 Sign-in and lazy user upsert | 6.3.6, 6.8.x / 10.5.x (Clerk, inherited), 7.2.1, 8.3.2, 16.3.1 (Clerk-inherited, plus app-level "first seen" audit) |
| F-03 Manage own listings | 2.2.1, 2.2.2, 8.2.2, 8.2.3 (allow-listed writable fields), 16.3.2 |
| F-04 Browse with availability and filter | 2.2.1 (category allow-list), 8.2.3 |
| F-05 Request / cancel | 2.1.2, 2.2.3, 2.3.1, 2.3.2, 2.4.2, 8.2.2 |
| F-06 Approve / decline | 2.3.3, 2.3.4, 15.4.2, 8.2.2, 16.3.2 |
| F-07 Mark returned | 2.3.1, 8.2.2 |
| F-08 My listings / requests / incoming | 8.2.2, 8.2.3 |
| F-09 Admin actions | 7.5.3, 8.3.2, 8.4.2 (partial), 16.3.2, V9 (step-up token) |
| F-10 Request notification | 4.1.5, 11.2.4, 11.5.x, 13.2.1, 13.3.1/13.3.2 (gap: no vault locally), 14.2.6, 16.5.2 |
| F-11 Overdue reminders and write-back | 4.1.4, 4.1.5, 8.3.3, 2.3.3, 16.5.3 |
| F-12 Automation activity on loan (bonus) | 14.2.6, 8.2.2 |
| F-13 Automation error visibility | 16.3.4, 16.5.2, 16.2.1 |
| F-14 Retention and user anonymization | 14.2.7, 14.2.4, 16.4.2, 16.3.3 |
| F-15 Account suspension | 8.3.2, 7.4.2, 7.4.5 (moves from gap to owned through the Clerk ban), 2.3.3, 15.4.2, 16.3.2 |

**Known gaps** (these go in the matrix and the production note, never get hidden):
- 13.3.3 (crypto in an isolated security module)
- 13.3.1 (vault)
- 11.7.1 (memory encryption)
- 12.1.4 and 12.1.5 (OCSP stapling and ECH; hosting-level)
- 12.3.x (TLS between services inside compose). This one is optional for Layer 4: a Caddy internal CA.
- 16.4.3 (separate log system)
- 8.2.4 (adaptive authorization)
- 2.3.5 (multi-user approval). Judged N/A: there are no high-value flows, and role grants are operator-only and out-of-band. The reasoning is documented.

**N/A** with reasons:
- V5 (no file uploads)
- V17 (no WebRTC)
- V4.3 (no GraphQL)
- V10.4 and 10.6 (we're not an authorization server or OpenID provider)

Convex's sync WebSocket (V4.4) is a **gap locally**, because self-hosted Convex runs plain `ws://`. In production it's inherited, since Convex Cloud uses `wss://`.

## 8. Testing strategy

- **Authorization matrix tests** use `convex-test` with vitest, generated from `authorization.md`: every public function × {anonymous, user-owner, user-other, admin} × {allowed, denied}. They also assert the DTO fields (email never leaks).
- **Business-rule tests** cover overlap and the approve race (two approvals racing for the same dates, so that exactly one wins), lifecycle transitions, date limits and auto-decline.
- **Crypto tests** use golden test vectors shared by the Convex verifier and the n8n workflow (the same body, key and signature fixture). They cover tamper, expired, replay, wrong key ID, key rotation and step-up assertion abuse.
- **Integration tests** run against compose: scripts send signed and unsigned requests at the Convex HTTP routes and the n8n webhooks; run a reminder twice and assert one email in the Mailpit API; and stop n8n then assert the outbox retries, ends up `dead` and is visible.
- **E2E (Playwright)** covers the public page, sign-in through Clerk test mode, a full request → approve → returned flow, and a non-owner trying to act (UI and API).
- **Supply chain (V15):** a pinned lockfile, `npm audit` / osv-scanner in CI, an SBOM, Docker images pinned by digest, and `docs/security/risky-components.md` (15.1.4, 15.1.5).
- **Secret hygiene:** a CI step greps the exported workflow JSON and the repo for key material, plus gitleaks.

## 9. Delivery layers (each layer ends in a working, committed state)

0. **Spike (throwaway, on a branch).** Prove, or disprove, each of these:
   - self-hosted Convex: crons, the scheduler, Clerk `auth.config.ts`, the rate-limiter component, HMAC through `crypto.subtle` in an HTTP action
   - n8n 3.4.1: Raw Body → Crypto HMAC over binary; HTTP Request sending a byte-exact raw body; Remove Duplicates across executions; the error workflow firing after retries run out
   - Clerk: the real `__session` cookie flags, which email paths remain after configuration, and whether `has({reverification})` works in a server action

   Write up the results. **If anything fails, stop and bring it to the owner** before Layer 1 (fallback: topology B).
1. **Core app:** schema, authz module and wrappers, all features F-01 to F-09 without step-up, DTOs, validation, the audit log, authz matrix tests, and a minimal UI.
2. **Automation:** outbox, signing protocol, both workflows plus the error workflow, idempotent write-backs, F-12 and F-13, integration tests, and workflow exports with a secret scan.
3. **Docs (submittable):** README (setup, env vars, architecture diagram, security and data-minimization decisions), the production note, and first versions of the security docs and ASVS matrix. Also a short page of **talking points** for the application email's required "security/privacy consideration in a healthcare or similar context" note. They're facts drawn from this build, and the owner writes the email themselves.
4. **L3 hardening:** step-up (F-09), CSP violation reporting, key rotation, admin session termination, supply-chain CI, an optional TLS mesh inside compose, and finishing the ASVS matrix with evidence links.

**Owner decision (2026-12-01):** three Level 2 items move ahead of the submit point:
- rate limits and human timing go to Layer 2
- the retention cron and inactive-user anonymization go to Layer 2
- the full nonce-based CSP and header set go to Layer 3

Internal TLS (12.3.1) is listed as a gap at submission. Admin session termination (7.4.5) is covered by suspension, through the Clerk ban (owner decision 2026-12-02).

## 10. Left to the builder

- Exact UI design (it must stay minimal and accessible), component library, and styling.
- Exact rate-limit numbers, retention periods and backoff steps, provided they're documented.
- Repository layout details, test tooling versions and pinning, and CI provider (default: GitHub Actions).
- Whether Next.js also runs inside compose.
- Notification email wording.

## 11. Risks

- **Self-hosted Convex parity is unverified.** Mitigation: Layer 0, with topology B as the fallback.
- **Step-up assertion is custom crypto plumbing.** Mitigation: V9 checklist and abuse tests. If it doesn't fully work, it gets documented as a gap.
- **n8n raw-body signing on outbound calls is unverified.** Mitigation: Layer 0 against Convex.
- **Clerk can't fully remove email.** Mitigation: list the remaining email paths as gaps.
- **Scope vs. timing:** the posting may fill before Layer 4. Mitigation: Layer 3 is submittable on its own.
