# LendLoop Layer 3 addendum: closing the code-related ASVS gaps

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax. This addendum runs after Task 6b and before Tasks 9, 8 and 10 of `docs/superpowers/plans/2026-12-03-lendloop-layer3.md`. It inherits that plan's Global Constraints, Matrix authoring rules and carry map.

**Goal:** Close every ASVS gap that a change or a probe in this repo can close. The owner decided this on 2026-12-03. Afterwards, the matrix's remaining gaps are vendor or hosting shortfalls, rows covered by an owner decision, or the four Layer 4 roadmap features.

**Architecture:**
- **Fourteen closure tasks (C1–C11, with C4, C5 and C8 each split in two), each grouped by the code it touches, plus a close-out (C12).** Each task ships its change and its tests, then updates the ASVS rows it closes in `tests/security/asvs-matrix.ts`.
- **Statuses flip only on evidence.** A row moves to `owned` or `inherited` only with a cited `path#needle` or a probe result. A row that is only partly closed keeps `gap`, its reason is narrowed, and its `cause` is re-tagged to what remains.
- **Probes run first (C1),** because their results decide the shape of C5.

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md`.
**Scope source:** the 102-row closure list from Task 6b (gap rows tagged `app` or `unverified`, commit `68aa41e`).
- Task 6b's own review was still running when this addendum was written, so a few cause tags may change.
- C12 reconciles any changes.

## Order and stop points

**Size.** 14 closure tasks plus a close-out. That's roughly the scale of Tasks 1–7 again. Most need a full Playwright run, and many an integration run.

**Order.** Tasks run in this order, so the Level 1 rows close first:

| Order | Task | L1 rows it closes |
|---|---|---|
| 1 | C1 | 7.4.2, 9.1.2, 9.1.3 |
| 2 | C2 | 4.1.1 |
| 3 | C4a | 3.2.1, 3.4.1 |
| 4 | C9 | 6.2.6, 6.2.7, 6.2.8, 6.4.1, 7.2.4 |
| 5 | C5b | 7.4.1 |
| 6 | C11 | 14.3.1 |
| 7 | C7 | 13.4.1 |

Then C3, C4b, C5a, C6, C8a, C8b, C10 and C12.

**Trimmed by owner decision 2026-12-04.** The owner chose to stop early so that the README, production note and PR come sooner.
- **Layer 3 finishes:** C9 (with its review fixes), C6 and C6b, and C7b. C7b is the controller-inserted fix that makes the C7 image serve the app.
- **Same day, the owner added:** "close any L1 in layer 3". Every Level 1 row whose cause is `app` therefore closes here:
  - **13.4.1:** C7b.
  - **7.4.1:** C5b's ended-session part (the custom `SignOut` control and the ended-session list).
  - **14.3.1:** C11.
  - **7.4.2:** C5a's first bullet (`users.ensure` refuses to reactivate an operator-anonymized row), plus a suspension path that can't skip the Clerk ban.
  - **15.2.1:** a new task, C13, that scans images. It was in the supply-chain CI set excluded on 2026-12-03; "any L1" brings it back in.
    - **Later the same day, the owner moved C13 back to Layer 4,** to finish sooner. 15.2.1 stays `gap (app)` with a Layer 4 reason, and the production note says so. Tasks 9 and 8 are drafted in parallel with the remaining Level 1 tasks, and C12 reconciles them with the final matrix.
- **Moved to Layer 4:** C3, C4b, C10, the rest of C5a (the retention erasure event and audit redaction) and the rest of C5b (the D7 heartbeat limits and the second-factor claim). Their rows stay `gap (app)` or `gap (unverified)`, and each reason names Layer 4.
- **Then:** C12 runs its re-tag step and adds the moved work to `tasks/todo.md`'s Layer 4 list, and Tasks 9, 8 and 10 follow.

**Stopping early.** Each task updates its own rows, so the docs stay consistent at every stop point. The natural minimum stop is after C7: every closable Level 1 gap is done. To stop, run C12's re-tag step, then go on to Tasks 9, 8 and 10.

## What stays out (rulings already made)

- **Layer 4 roadmap features, excluded by the owner's decision of 2026-12-03:**
  - admin step-up (7.5.3, 8.4.2);
  - CSP violation reporting (3.4.7);
  - key rotation and signing v2 (11.2.2, 13.2.1, 13.3.4);
  - supply-chain CI (15.1.2, 15.2.1, 15.2.4).
- **Internal TLS (12.3.1, 12.3.3, 12.3.4, 12.3.5):** spec §9 records the owner decision "Internal TLS (12.3.1) is listed as a gap at submission." These rows get "accepted, spec §9" and cause `hosting`.
- **Borderline rows** stay `vendor` or `hosting`, with no change: 4.1.3, 15.3.4, 13.2.5, 15.3.2, 16.4.2, 8.2.4, 11.7.2, 11.2.5, 6.3.5, 6.3.7, 6.4.6, 6.1.1, 4.4.2, 16.3.1. Task 6b's report lists the speculative fix for each. None closes its row, and some add risk, such as wrapping Next's patched `fetch`.

## Decisions for the owner (review before C1)

- **D6. 2.4.2, the minimum interval.** Add a per-user bucket with capacity 1 that refills every **1 s**, applied to every state-changing mutation next to `humanTiming`.
  - Why: ASVS asks for "realistic human timing". Today a burst of 10 passes.
  - Cost: a user who acts twice within a second gets `RATE_LIMITED` on the second action. Double-submits are already blocked separately, by the `useSubmit` guard.
  - Alternative: record an owner acceptance instead.
- **D7. 7.3.1 and 7.3.2, app-level session limits** (conditional on C1 finding `sid` at Convex).
  - Convex records each Clerk session id's first-seen and last-activity times, and refuses a session idle for **30 min** or older than **12 h**. These are NIST SP 800-63B AAL2 reauthentication values. The client then signs out through `/signed-out`.
  - Why: the inactivity timeout is a Clerk Pro feature, so this repo has none.
  - Cost:
    - custom session logic in `getCaller`, one indexed write per user per minute;
    - an idle user is sent to sign in again.
  - If `sid` doesn't reach Convex, 7.3.x and 7.1.1 become `vendor`.
- **D8. 6.3.8, Clerk enumeration protection to Strict.** **Recommend: no, keep Bulk.** It's a Clerk dashboard change that needs your per-action approval. Strict also constrains sign-in flows: Clerk says password can't be the starting strategy. The gap stays `vendor` with "Bulk, owner decision 2026-12-03". C9 still writes the enumeration probe, so the matrix records what Bulk actually reveals.
- **D9. 12.3.2, the untrusted-certificate probe.** **Recommend: drop it.** It needs a throwaway Convex deployment whose issuer points at an HTTPS server with a bad certificate (size L). It also tests only the self-hosted backend's JWKS fetch, while production would run hosted Convex. If dropped, the row stays `vendor (unverified)` in the production note.
- **D10. 16.2.5 and 16.4.1, Convex's validator echo.**
  - **Recommend: keep Convex's argument validators.** Stopping their error messages from echoing arguments into logs would mean loosening every function to `v.any()` and validating in code. That weakens a control the authorization E2E relies on ("unknown extra fields are rejected by the validator").
  - The echo becomes `vendor`.
  - C5 still removes personal data from admin free-text audit reasons.
- **D11. 14.3.1, browser coverage.** Add Playwright projects for Firefox and WebKit **for `signout.spec.ts` only**. This installs two browsers and adds about 3 minutes to a full run.
- **D12. 13.4.1, running from build output.** Add an **optional** compose service `app` that runs a Next `output: "standalone"` image with no `.git` and no sources. The README's `npm run start` path stays, and the matrix cites the image as the control.
- **D13. Live-stack changes.** C6 changes Postgres (a non-superuser n8n role, `scram_iterations=600000`) and the compose networks.
  - C6 develops and tests these on a **throwaway compose project** (`-p lendloop-c6`, other ports), never on your running `moonjelly` stack.
  - Applying them to your stack needs a one-time migration script, which re-sets the n8n role password and recreates containers. It runs only with your explicit yes at that point, after a backup with `pg_dump`.
- **D15. 2.4.1, gating `tools.listPublic` behind a server-only key.** **Recommend: no.**
  - It would make the per-IP limit on `/` the only way to reach that query.
  - But it changes the spec's public-page contract (§4, §6.7), and the authorization matrix's "anonymous: allow" row along with its tests. The data it protects is public anyway: names and categories.
  - If declined, 2.4.1 stays `hosting`, with an edge per-source limit in the production note.
  - If approved:
    - C4a adds a `serverKey` argument compared in constant time;
    - the key is never a `NEXT_PUBLIC_*` variable;
    - `tests/authz/matrix.ts` is updated and regenerated.
- **D16. Audit reasons after anonymization (carry 8).** **Recommend:** remove email-shaped and phone-shaped text from admin free-text reasons **at write time only**, and keep audit rows append-only.
  - Spec §6.2 allows only the retention job to change them, so this doesn't blank the reasons afterwards.
  - The residual stays documented: reasons written before the redaction remain.
- **D17. 14.2.7, deleting the Clerk user at retention.** **Recommend: an operator step** (the README procedure, plus a `users.erasure_pending` health event), not a Convex action holding `CLERK_SECRET_KEY`.
  - Putting that key within reach of every Convex function is a bigger risk than one manual step.
  - 14.2.7 is then only partly closed: `gap`, narrowed.
- **D14. R16, n8n failed runs kept 168 h.** Keep 168 h, now "accepted, R16" per your confirmation, and set `EXECUTIONS_DATA_HARD_DELETE_BUFFER=0`. Failed runs then last about 169 h, and editor runs are gone within a minute.
  - Also confirm "accepted" on **8.1.3 and 8.1.4**. C8 documents both, which closes them anyway.

## Global constraints (additions)

- **Every task updates its rows.**
  - Change status, reason, evidence and cause.
  - Regenerate with `UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts`.
  - The matrix and docs checkers must pass.
- **Runtime changes re-run the suites that cover them.**
  - Unit and convex-test always.
  - The full Playwright suite for any change under `app/`, `proxy.ts`, `next.config.ts` or `components/`.
  - `npm run test:integration` for any change under `convex/` that the HTTP routes or workflows touch, under `n8n/`, or in compose. Before it runs:
    - `npx convex deploy` for a Convex change (`CONVEX_SELF_HOSTED_*` in `.env.local`);
    - `scripts/setup-automation.sh` for a workflow change.
- **No change to Clerk dashboard settings without the owner's per-action yes.** Reading settings is fine.
- **Probes use only `+clerk_test` users.**
  - They create and delete their own users, never the E2E run's.
  - Lockout probes use a dedicated user, because a locked user stays locked for 1 h.

## Review Focus

1. **A probe that can't fail.** For each "refused" assertion, the forged-token and reuse probes need a positive control, a valid token or code accepted, in the same run.
2. **The 405 rule breaks server actions.** The admin page POSTs to `/admin` with a `Next-Action` header, and must keep working. Covered by C2's test and the existing admin E2E.
3. **Signed `/n8n/*` replies break a live workflow.** n8n must verify before use, and an unsigned or tampered reply must stop the workflow loudly. Covered by C4b's integration tests.
4. **C6's compose changes lock n8n out of Postgres or Mailpit** on a fresh `docker compose up`. Covered by C6's fresh-project smoke run.
5. **App-level session limits sign out active users,** for example when the clock or `sid` handling is wrong. Covered by C5b's convex-test cases at the boundaries (29:59, 30:00, 11:59 h, 12:00 h).

---

### C1: Auth probes that gate the rest (integration)

**Rows:**
- 6.3.3, 6.3.4, 6.8.4, 10.3.4 (fva) — evidence only; the enforcement change, if any, is C5b;
- 7.1.1, 7.3.1, 7.3.2, 7.4.1 (sid prerequisite);
- 9.1.2, 9.1.3 (+9.2.1 nbf confirmation);
- 9.2.2;
- 7.4.2 (deletion half).

**Files:**
- Create `tests/integration/auth-probes.int.test.ts`.
- Modify the matrix and `docs/security/sessions.md`.

**Produces:** a recorded answer to "which claim names reach `ctx.auth.getUserIdentity()` on the running backend". C5b depends on it.

- [ ] **Claim names.**
  - Use a deploy-time probe function (`internal` only, removed in the same task after recording) that returns `Object.keys(identity)`, never the values. Record the list in `sessions.md` with its date.
  - Remove the function before the authorization-matrix suite runs. Its completeness test fails while an unlisted function exists.
  - Assert in the test: `sid` is present, or the test records its absence and the C5b branch.
  - Also check that `sid` keeps the same value across a token refresh. Compare a hash of it from two tokens a minute apart; never print it. C5b keys sessions on it.
- [ ] **Forged tokens** against the running Convex: `alg: none`; HS256 keyed with the public JWKS; RS256 signed with an attacker key; RS256 with `jku`, `x5u` or an embedded `jwk` pointing at the attacker key; a valid token with a future `nbf`.
  - Positive control: a real Clerk token is accepted in the same test.
  - Expected: every forged token is refused as `Unauthenticated`. Record the `nbf` outcome as observed for 9.2.1.
- [ ] **Clerk JWT templates** via the Backend API: assert none carries `aud: "convex"` (9.2.2).
- [ ] **Clerk user deletion** ends sessions: a fresh user and session, then `users.deleteUser`, then `sessions.getSession` is not active and a token mint is refused (7.4.2).
- [ ] Update the rows, run `npm run test:integration -- auth-probes`, then the checkers. Commit: `test: auth probes (claims, forged tokens, templates, deletion)`.

### C2: Next.js surface (proxy, headers, browser docs)

**Rows:** 4.1.1, 4.1.4, 13.4.4, 13.4.7, 13.4.3, 13.4.2, 16.5.1, 16.2.1, 16.3.3, 3.1.1, 3.7.5.

**Files:**
- Modify `proxy.ts`, `tests/e2e/headers.spec.ts`, `README.md` §6.
- Create `docs/security/browser-features.md`.
- Modify `app/layout.tsx`, for a one-line banner component.
- Delete `public/*.svg`. Nothing references them; grep first.

- [ ] **Tests first** (`headers.spec.ts`):
  - PUT, DELETE, PATCH and TRACE to `/`, `/tools` and `/does-not-exist` → 405 with an `Allow` header;
  - POST without `Next-Action` to a page route → 405;
  - paths under `/api/` are excluded from the method rule (route handlers answer 405 for methods they don't export). Test that `POST /api/client-error` is not refused by the proxy once C3 adds it, and that `PUT /api/client-error` gets the route's own 405;
  - the admin server action still works (the existing `flows.spec.ts` suspension test covers it);
  - `/x.bak`, `/x.map` and `/x.zip` → 404;
  - `/public/`, `/_next/` and `/_next/static/` → 404 with no listing;
  - an error page shows no stack or overlay under `next start`.
- [ ] **`proxy.ts`:** method allow-list GET, HEAD and OPTIONS, plus POST only with `Next-Action`. Non-allowlisted extensions → 404.
  - The 429 and the 405 each log one JSON line through `encodeLogValue`: `{requestId, event, path, method}`, never the IP raw. Hash it, or log only "local"/"forwarded".
  - The failed Clerk ban in `app/(signed-in)/admin/actions.ts` logs one line too.
- [ ] **`docs/security/browser-features.md`:** HTTPS, HSTS, the nonce CSP, COOP, CORP, Clear-Site-Data, SameSite cookies, and what happens without each.
  - The banner shows only when `!("SecurityPolicyViolationEvent" in window)`.
  - Don't test `crossOriginIsolated`: that also needs COEP, so it's false for every visitor.
- [ ] **README §6:** lead with `npm run build && npm run start`, and mark `npm run dev` as development only.
- [ ] Run the full Playwright suite, then update the rows. Commit: `feat: method and extension allow-lists, server log lines, browser-features doc`.

### C3: Client error reporting

**Rows:** 16.3.4, 16.5.4.

**Files:** create `app/api/client-error/route.ts`; modify `app/error.tsx`, `app/global-error.tsx`, `docs/security/logging-inventory.md`; add tests.

**Interfaces:** `POST /api/client-error`. Its body is `{name: string ≤64, digest: string ≤64, path: string ≤200}`. Any other field means 400, and a body over 1 KiB is refused before it is read. It is limited per client like `/`. It writes one encoded log line, never the message or stack, and answers `204`.

- [ ] Write unit tests: bad shape, oversize body, extra field, rate limit.
- [ ] Write an E2E test: a forced render error produces exactly one log line and shows the generic error message.
- [ ] Implement, then run the full Playwright suite. Commit: `feat: client error reporting (name and digest only)`.

### C4a: Convex service routes

**Rows:** 3.2.1, 3.4.1, 3.4.4, 3.4.6, 15.2.2. 2.4.1 is included only if D15 is approved. Also the reminder-claim race (not tied to a row).

**Files:**
- `convex/lib/functions.ts` (`respond`);
- `convex/n8n.ts`;
- `tests/convex/n8n-routes.test.ts`;
- if D15 is approved: `convex/tools.ts`, `app/page.tsx`, `tests/authz/matrix.ts` (and regenerate), `.env.local.example`.

**No limit on `/n8n/*` after verification.** It would only bound a holder of the N2C key. It also doesn't close 2.4.1: the open part is unauthenticated load, which is `hosting`. And sized wrong, it would throttle n8n's own runs, because a 200-loan overdue run makes about 400–600 signed calls (R47).

- [ ] **`respond()` headers** on every `/n8n/*` reply:
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`;
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains`;
  - `Cross-Origin-Resource-Policy: same-origin`;
  - `Cache-Control: no-store`.

  Test: every route and every status code carries all five headers.
- [ ] **Only if D15 is approved: `tools.listPublic`.**
  - It requires a server-only argument `serverKey`, compared in constant time against the Convex env `PUBLIC_LIST_KEY`.
  - `app/page.tsx` passes the key from the server environment. It's never `NEXT_PUBLIC_*`. Add it to `.env.local.example`, the README env table in Task 8, and `secrets-and-rotation.md`.
  - Update the authorization matrix row and its tests.
  - Test: a direct call without the key, or with a wrong one, is refused.
- [ ] **Bound the overdue scan** like `ESCALATION_SCAN_LIMIT`. It logs `n8n.overdue_scan_capped`; fix the shortcut comment's "simultaneously overdue" to "scanned".
- [ ] **Reminder claim refused for loan state:** answer `{send:false}` with an audit row (`skip=loan_state`), as R76 does, instead of CONFLICT. Test: a loan closed between list and claim gives `send:false` and no `n8n_error`.
- [ ] Deploy Convex, run unit and convex-test, then `npm run test:integration` and the full Playwright suite. Update the rows. Commit: `feat: service-route headers, bounded overdue scan, reminder-claim race`.

### C4b: n8n workflows (signed replies, per-loan loop, address in claim)

**Rows:** 4.1.5, 15.4.2.

**Files:** `convex/lib/functions.ts`, `convex/lib/signing.ts`, `convex/n8n.ts`, `n8n/workflows/lendloop-overdue.json`, `n8n/workflows/lendloop-notify.json`, `n8n/workflows/lendloop-errors.json`, `tests/unit/signing.test.ts`, `tests/unit/workflow-exports.test.ts`, `tests/integration/automation.int.test.ts`, `docs/automation.md`, `docs/security/risky-components.md` (the carry 19 line).

**Interfaces:**
- Every `/n8n/*` 2xx reply body is a signed envelope `{v:1, keyId:"c2n-1", issuedAt, nonce, inReplyTo: <request nonce>, data}`, with an `X-LendLoop-Signature` header over the raw body.
- n8n verifies the reply (constant-time HMAC, window, `inReplyTo` equals its own request nonce) before it uses `data`.

- [ ] **Unit tests first:**
  - the reply signing vector (shared fixture with n8n's Code node);
  - a tampered reply, the wrong `inReplyTo` and a stale reply are each refused.
- [ ] **Overdue workflow:**
  - one loan at a time: claim, send, then sent or failed (R70);
  - the claim reply carries the address n8n mails (R78);
  - `docs/automation.md` cases 4–6 are narrowed to one loan.
- [ ] **Notify:** the claim reply carries the address to mail. Send Email uses that address, not the one from the payload.
- [ ] Re-import with `scripts/setup-automation.sh`, then run `npm run test:integration`, including a tampered-reply case that stops the workflow and reaches the error workflow. Run `tests/e2e/automation.spec.ts`.
- [ ] Update the rows. Commit: `feat: signed service replies; per-loan overdue loop; claim carries the address`.

### C5a: Erasure and retention

**Rows:** 14.2.7, 16.2.5 (audit free-text part).

**Files:** `convex/users.ts`, `convex/retention.ts`, `convex/lib/retention.ts`, `convex/lib/cascade.ts`, `convex/admin.ts`, `convex/internal/admin.ts`, the tests, `docs/security/data-classification.md`, `README.md` §5 (the erasure steps).

- [ ] **`users.ensure` refuses to reactivate an operator-anonymized row** (carry 38).
  - Add `anonymizedBy: "operator" | "retention"`.
  - Only a retention-anonymized user who signs in again is reactivated.
  - Test both cases.
- [ ] **Deleting the Clerk user at retention (D17, operator step).**
  - The README procedure has the operator delete the user in Clerk first, wait more than 60 s, then run `anonymizeUser`.
  - When retention anonymizes an inactive user, it writes one `users.erasure_pending` automation event, which the admin health view lists for the operator.
  - 14.2.7 stays `gap`, narrowed to the manual Clerk step.
- [ ] **Admin free-text reasons (D16, write time only).**
  - Audit rows store the free text with email-shaped and phone-shaped substrings replaced by `[redacted]`. Test both shapes, plus a reason with neither.
  - Audit rows stay append-only.
  - Carry 8's residual stays documented: reasons written before this change.
- [ ] Run convex-test and the integration erasure check, and update the rows and docs. Commit: `feat: operator erasure cannot be undone by sign-in; audit reasons minimised`.

### C5b: Sessions at Convex (branches on C1)

**Rows:** 7.4.1; and, if `sid` reaches Convex and D7 is approved, 7.3.1, 7.3.2 and 7.1.1. Also 6.3.3, 6.3.4, 6.8.4 and 10.3.4, if a second-factor claim is visible.

**Files:** `convex/schema.ts` (table `sessions`: `sid`, `userId`, `firstSeenAt`, `lastActiveAt`, `endedAt?`), `convex/lib/authz.ts`, `convex/lib/functions.ts`, `convex/users.ts`, `components/EnsureUser.tsx`, `app/signed-out/route.ts` or the sign-out components, the tests, `docs/security/sessions.md`.

- [ ] **Ended sessions (7.4.1). The mechanism is a custom sign-out control.** Clerk's built-in `UserButton` sign-out can't be hooked.
  - Add a `SignOut` component, used in the signed-in header and the suspended panel. It calls `users.endSession`, which sets `endedAt` for its `sid`, then `clerk.signOut({ redirectUrl: "/signed-out" })`.
  - Hide `UserButton`'s own sign-out item through its `appearance` element key. Verify the key exists in the installed `@clerk/react` first; if it doesn't, replace `UserButton` with an account link plus `SignOut`.
  - `getCaller` refuses a token whose `sid` has ended.
  - Update `signout.spec.ts`'s selectors. E2E: a token captured before sign-out is refused at once, not after its `exp`.
- [ ] **D7 limits. Convex queries can't write, so activity comes from a heartbeat.**
  - Add a `users.heartbeat` mutation, called every 5 minutes only while `document.visibilityState === "visible"`, and on the first interaction after the tab becomes visible.
  - `getCaller` refuses when `now − lastActiveAt > 30 min` or `now − firstSeenAt > 12 h`.
  - `lastActiveAt` is written at most once a minute per `sid`.
  - The client signs out through `/signed-out` on that refusal.
  - convex-test:
    - the boundaries 29:59, 30:00, 11:59 h and 12:00 h;
    - **a read-only user whose heartbeats keep arriving stays signed in past 30 minutes;**
    - a hidden tab with no heartbeat is refused after 30 minutes.
- [ ] **fva.** If C1 found a second-factor claim, require it in `isActiveSession`, and move the integration helper to ticket plus TOTP (R21). Otherwise record the rows as `vendor`.
- [ ] Deploy, then run the unit, convex-test, integration and full Playwright suites. Update the rows. Commit: `feat: ended-session list and app-level session limits at Convex`.

### C6: Compose and infra hardening (on a throwaway project; see D13)

**Rows:** 13.2.2, 15.2.5, 11.4.2, 11.4.4, 13.2.4, 13.4.5, 13.4.6 (Mailpit part), 15.2.3 (public API part), 14.2.6, 14.3.2, 13.3.2, and 14.2.4 (roll-up).

**Files:** `docker-compose.yml`, `infra/postgres/init.sql` (new), `scripts/gen-secrets.sh`, `scripts/setup-automation.sh`, `scripts/migrate-c6.sh` (new; for the owner's stack), `tests/unit/compose-retention.test.ts`, `tests/integration/helpers.ts` (Mailpit credential), `scripts/smoke-infra.sh`, `docs/security/*.md`.

- [ ] **Pin tests first** (`compose-retention.test.ts`):
  - the n8n role is not a superuser (init SQL creates `n8n` with `NOSUPERUSER NOCREATEROLE` that owns only its database);
  - `-c scram_iterations=600000`;
  - `N8N_PUBLIC_API_DISABLED=true` and `N8N_PUBLIC_API_SWAGGERUI_DISABLED=true`;
  - `EXECUTIONS_DATA_HARD_DELETE_BUFFER=0`;
  - Mailpit `--ui-auth-file` and a `no-store` proxy in front of its UI and API (Caddy, pinned by digest);
  - `internal: true` networks for postgres, runners and Mailpit's backend side.
- [ ] **`scripts/gen-secrets.sh`** writes the Mailpit UI credential, and creates `.env` and `.env.local` (when copying from the example) at mode 600 (13.3.2).
- [ ] **Smoke-test a fresh project:**
  - `docker compose -p lendloop-c6` with alternative ports from an override file;
  - `docker compose up`, then `scripts/smoke-infra.sh`;
  - n8n owner setup, then `scripts/setup-automation.sh`, then the integration suite against that project.
  - Expected: everything green; n8n reaches Postgres and Mailpit; the public API is 404.
- [ ] **Write `scripts/migrate-c6.sh` for the owner's live stack:**
  - `pg_dump` to a file under `backups/` (gitignored);
  - re-create the role non-superuser;
  - re-set the n8n role password so its verifier uses the new iterations;
  - `docker compose up -d --force-recreate`.

  It refuses to run without `--yes`. **Don't run it.** The controller asks the owner (D13).
- [ ] Update the rows: `risky-components.md`'s "7 days" becomes "about 169 h". Commit: `feat: compose hardening (n8n role, scram, networks, public API off, Mailpit auth, no-store)`.

### C7: Build-output image (optional service, D12)

**Rows:** 13.4.1.

**Files:** `next.config.ts` (`output: "standalone"`), `Dockerfile` (new, multi-stage, final stage holds only `.next/standalone`, `.next/static` and `public`), `docker-compose.yml` (service `app`, profile `app`), `tests/unit/` (a test that asserts the final stage copies no `.git` and no sources), `README.md` (one optional section).

- [ ] Build, then run Playwright with `baseURL` pointing at the container once. The default Playwright run stays `next start`.
- [ ] Update the row. Commit: `feat: optional build-output app image`.

### C8a: Docs: sessions, authentication, authorization

**Rows:** 6.1.2, 6.4.4, 6.8.4, 7.1.2, 7.1.1 (after C5b), 8.1.3, 8.1.4, 16.1.1, 3.6.1.

6.8.4 was added by the C1 ruling. It needs the documented minimum-strength fallback: when Convex receives no second-factor claim, LendLoop assumes the weakest factor, a password alone.

**Files:** `docs/security/sessions.md`, `docs/security/authorization.md` (generated from `tests/authz/matrix.ts`; put the new prose in its header template), `docs/security/logging-inventory.md`, `docs/security/risky-components.md`, `app/layout.tsx` (pin clerk-js and the UI to exact versions, if the props exist in @clerk/nextjs 7.10.11; check `node_modules` first).

- [ ] Write each doc section the rows ask for. For 16.1.1, read Clerk's docs and the dashboard's log pages (read only).
- [ ] Update the rows. Commit: `docs: word list, MFA reset, sessions, contextual attributes, Clerk logs, SRI decision`.

### C8b: Docs and checks: crypto and connections

**Rows:** 11.1.1, 11.1.2, 11.1.3, 11.1.4, 13.1.1, 13.1.2, 13.1.3, 13.2.6, 15.1.3, 15.3.5.

**Files:** `docs/security/crypto-inventory.md`, `docs/security/secrets-and-rotation.md`, `docs/security/connections.md` (new), `docs/automation.md`, `tests/unit/crypto-inventory.test.ts` (new), `tests/unit/connections.test.ts` (new), `eslint.config.mjs` (`eqeqeq: "always"`).

- [ ] **`crypto-inventory.test.ts`:** grep `convex/`, `app/`, `lib/`, `scripts/` and `n8n/workflows/` for `crypto.subtle`, `createHmac`, `randomBytes`, `getRandomValues`, `openssl rand` and n8n Crypto nodes. Fail on any call site not listed in the inventory.
- [ ] **`connections.test.ts`:** pin every timeout, limit and retry the connections doc states against the code and compose values.
- [ ] Update the rows. Commit: `docs: key lifecycle, crypto discovery check, connections and limits`.

### C9: Clerk behaviour probes (E2E)

**Rows:** 3.3.5, 6.2.6, 6.2.7, 6.2.8, 6.2.9, 6.4.1, 6.5.1, 6.5.4, 6.5.5, 6.6.2, 6.6.3, 7.2.4, 7.4.3, 7.5.2, 10.1.2, 10.2.1; and 6.3.8 (enumeration probe only, D8).

**Files:** `tests/e2e/clerk-probes.spec.ts` (new), `tests/e2e/account-page.spec.ts` (new), `tests/e2e/harness.ts` (dedicated probe roles).

- [ ] Each probe needs a positive control: the right code or password is accepted in the same test. Lockout and reuse probes use their own users.
- [ ] Record the outcomes in `sessions.md`, with their dates. A probe that shows Clerk failing the requirement leaves its row `gap (vendor)`, now verified.
- [ ] Run the new specs, then the full Playwright suite once. Update the rows. Commit: `test: Clerk behaviour probes and account-page checks`.

### C10: Protocol probes

**Rows:** 4.2.1, 4.2.2, 15.4.4, 16.4.1 (logger probe part). 12.3.2 only if D9 is approved.

**Files:** `tests/integration/protocol-probes.int.test.ts` (new).

- [ ] Raw-socket smuggling cases against `next start`, Convex :3211 and n8n's webhook: CL+TE, duplicate CL, obs-fold. Also: a mismatched CL never reaches a handler; CR, LF and control characters in n8n and Next log paths are escaped or refused.
- [ ] Fairness: one user floods queries while another's p95 stays under 2× its baseline. Record `N8N_RUNNERS_MAX_CONCURRENCY`.
- [ ] Update the rows. Commit: `test: request smuggling, logger and fairness probes`.

### C11: Session-end clearing everywhere (14.3.1)

**Rows:** 14.3.1.

**Files:** a `SessionEndWatcher` client component in `app/layout.tsx`, `tests/e2e/signout.spec.ts`, `playwright.config.ts` (Firefox and WebKit projects for `signout.spec.ts` only, D11).

- [ ] **`SessionEndWatcher`:** when Clerk's session goes from active to none without an explicit sign-out (expiry, ban, revocation in another tab), navigate to `/signed-out`. The tests cover:
  - the MFA-setup page's sign-out link;
  - a second tab, which ends on `/signed-out` with its storage cleared;
  - a ban, which leads to `/signed-out` within one token refresh;
  - all three browsers.
- [ ] Run the full Playwright suite. Update the row. Commit: `feat: clear site data on every session end`.

### C12: Close-out of the addendum

- [ ] Re-tag every remaining gap whose closure landed partly. Run `grep cause:` and check that no `app` or `unverified` row remains, apart from the excluded roadmap rows and the D-decision rows.
- [ ] The intro copy says which `app` rows stay in Layer 4 by owner decision (Task 6b's concern 6).
- [ ] Final live run: unit, convex-test, integration and the full Playwright suite on the deployed stack. Record the counts.
- [ ] Append the addendum's rulings, changes and counts to `tasks/todo.md` (Task 10 consolidates).
