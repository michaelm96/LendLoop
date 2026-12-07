# LendLoop: roadmap

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md` (approved 2026-12-01)
**Bar:** ASVS 5.0 Level 3 for everything our code controls. Every requirement is classified owned, inherited, gap or N/A. Never claim "L3 compliant".
**Submit point:** end of Layer 3. Layer 4 is optional polish.

## Layer 0: Infrastructure and feasibility spike
Plan: `docs/superpowers/plans/2026-12-01-lendloop-layer0-1.md`, Tasks 1–2
- [x] Task 1: pinned docker-compose (self-hosted Convex, n8n with runners, Postgres, Mailpit), ports bound to localhost only
- [x] Task 2: spike probes P1–P17, then `docs/spike/layer0-results.md`, then the gate (PROCEED or STOP)

## Layer 1: Core app
Plan: same file, Tasks 3–11
- [x] Task 3: scaffold, Clerk and Convex wiring, baseline headers
- [x] Task 4: domain constants, UTC dates, input validation
- [x] Task 5: schema, audited check/run wrappers, `users.ensure`/`me`, authorization matrix harness
- [x] Task 6: tools (public list, browse, owner create/edit/delete)
- [x] Task 7: loan lifecycle and outbox enqueue
- [x] Task 8: admin functions, operator `setRole`, `anonymizeUser`
- [x] Task 9: UI
- [x] Task 10: E2E, API-level authorization checks, accessibility
- [x] Task 11: `npm run check`, README setup, close the layer

## Layer 2: n8n automation, rate limits, retention
Plan: `docs/superpowers/plans/2026-12-02-lendloop-layer2.md`, Tasks 1–12 (PR #1 merged at the cut line after Task 8; Tasks 9–12 on PR #2)
- [x] Outbox delivery action with backoff (1 m, 5 m, 30 m, 2 h, 6 h), then `dead`, plus a cron sweeper for stuck rows (`0ba3d36`; shipped as claim-and-confirm: n8n claims right before sending and confirms after, so one attempt sends at most one email, R26)
- [x] Signing protocol, separate keys per direction, key IDs, nonces, a ±300 s time window (`700db90`; shipped as an HMAC envelope over the raw body, nonce kept 600 s, i.e. twice the window)
- [x] HTTP routes: overdue loans, record reminder, automation errors (`8453d54`; shipped as four routes: notifications, overdue, reminders, automation-errors; reminders are claim, sent, failed per loan and date)
- [x] Workflows: request notification, daily overdue reminder (days 1–7), error workflow (`178851e`); escalation (shipped as a Convex daily job at 00:15 UTC that enqueues one `overdue_escalation` email per loan, delivered by the notify workflow: `c2e218e`, `72f9c38`)
- [x] Automation activity on each loan (bonus), admin automation-health view (`8a5b448`, `82e2396`)
- [x] Integration tests against compose; export workflows and scan them for secrets (`651e5bb`, `10425d5`; the Task 12 scan found only image digests and public test vectors, and the live export matches the committed workflows)
- [x] Rate limits and human-timing limits (shipped as the `@convex-dev/rate-limiter` component per spike P4, plus an in-memory per-IP limit on `/` in `proxy.ts`: `e1e3cd5`, `0d74bf3`; the bad-signature alarm: `88e345c`, `42199ee`)
- [x] Retention cron and inactive-user anonymization (`462d0b9`, `72f9c38`; plus n8n execution data and Mailpit retention: `4162feb`, `4481f84`, `4a67005`)

## Layer 3: Docs (submittable)
- [x] Full nonce-based Content Security Policy and the complete header set. Moved up from Layer 4 on 2026-12-01 because ASVS 3.4.3 is Level 2.
- [x] README: setup, env vars, architecture, security and data-minimization decisions
- [x] Production note (include: own Google OAuth client and consent screen; enterprise SSO via SAML/OIDC as the B2B next step; Clerk Pro for session timeouts)
- [x] README: manual check steps for Google sign-in two-factor enforcement (owner kept Google sign-in, 2026-12-02; it can't be covered by automated tests)
- [x] `docs/security/`: ASVS matrix (all 345 requirements), data classification, crypto inventory, logging inventory, secrets and rotation, sessions, risky components
- [x] Talking points for the application email's security/privacy note. The owner writes the email.
- [x] Clear-Site-Data on sign-out (ASVS 14.3.1, L1; spec §6.7). Partly: the menu and suspended-panel sign-outs. Every other session end (C11) moved to Layer 4, below, and 14.3.1 stays a gap.
- [x] Layer 2 docs and matrix entries from "Carried forward from the Layer 2 reviews" (retention and erasure limits, n8n execution data, rate limits, the Decision 2 duplicate window, the `fva` gap R22)

## Layer 4: L3 hardening (plan to be written after Layer 3)
- [ ] Admin step-up (Clerk reverification plus a signed single-use assertion), V9 abuse tests
- [ ] Content Security Policy violation reporting (3.4.7)
- [ ] Key rotation and signing v2: a previous-key window, and the route inside the signed envelope. Today the signature covers the body, not the path, and only the fact that no two routes take the same set of fields (with `parseSigned` refusing unknown fields) stops a body signed for one route being accepted by another (11.2.2, 13.2.1, 13.3.4).
- [x] ~~Admin session termination (7.4.5)~~ Covered in Layer 1 by account suspension through the Clerk ban (owner decision 2026-12-02).
- [ ] Supply-chain CI: the rest. The SBOM, the image and Clerk scan gate (Syft and Grype, not osv-scanner) and the `convex codegen` drift check (pre-merge, on the test stack: codegen needs a deployment) landed in Layer 4. CI already runs lint, typecheck, the unit suites, `npm audit --audit-level=high`, `npm audit signatures` and gitleaks on every PR (added 2026-12-03, before PR #2 merged). Also drop the `ws` override once `convex` depends on `ws` 8.23.0 or later.
- [ ] `fva` probe: log the identity's claim names on the live backend; require a second-factor claim only if one is visible (R22, R21). This is the rest of closure task C5b's second-factor part (6.3.3, 6.3.4, 10.3.4).
  - Probed 2026-12-03 (closure C1, `docs/security/sessions.md#Claim names at Convex, observed 2026-12-03`): no second-factor claim reaches Convex (`fva` is dropped), while the scalar custom claims `sts`, `sid` and `v` pass.
  - Left: try a scalar second-factor claim set through Clerk's session-token customization. It needs an owner-approved Clerk dashboard change. If Convex then requires it, move the integration suite to ticket plus TOTP (R21).
- [ ] Optional: TLS between services inside compose (Caddy internal CA). 12.3.1, 12.3.3, 12.3.4 and 12.3.5 are accepted gaps at submission (spec §9).
- [ ] Optional: deduplicate repeated identical denials per actor per minute (R54)

**Moved from Layer 3 by owner decision (2026-12-04), to submit sooner.** Each task is specified in `docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md` (C-tasks) or `docs/superpowers/plans/2026-12-04-lendloop-ui-and-test-stack.md` (U-tasks and the UI pass). Each matrix row named here says Layer 4.
- [x] Build-output image that serves the app (C7b; 13.4.1, L1), done in Layer 4 (plan Part B, Task 5): the server reaches Convex at `CONVEX_SERVER_URL` (`http://convex-backend:3210` in compose), and the full E2E suite passes against the image.
- [ ] Ended-session list at Convex: a custom sign-out control, and `getCaller` refuses a token whose `sid` has ended (part of C5b; 7.4.1, L1). The C1 probe found `sid` reaches Convex and is stable across refresh.
- [ ] Clear site data at every session end: expiry, ban, revocation in another tab, the MFA-setup page's sign-out link, plus Firefox and WebKit (C11, D11; 14.3.1, L1). The menu and suspended-panel sign-outs already do.
- [ ] Layer 4 PR 2 (14.3.1, from PR 1b, owner decision 2026-12-07): when Convex refuses a call because the session ended there while Clerk is still active, sign out and clear (`signOut(leaveSession)`), without signing out on a transient expired-token refusal; E2E: operator suspension, then the open tab's storage is empty.
- [ ] Layer 4 PR 4: endSession rate-limit rows keyed by sid are never deleted (one per signed-out session). Delete each with its session row in retention, after measuring a 500-row sessions pass with limiter resets on the live backend (review M-1 of the PR 1b fix review; the in-transaction reset was reverted unmeasured).
- [ ] `users.ensure` refuses to reactivate an operator-anonymized row (carry 38), and a suspension path that can't skip the Clerk ban (part of C5a; 7.4.2, L1). Both are still open in code: `ensure` clears `anonymizedAt` on any anonymized row, operator erasures included, so a token issued before the Clerk deletion can restore the row until that token expires; and `admin.suspendUser` is a public admin mutation, so an admin who calls it directly skips the ban the server action adds. Suspension itself still holds: every user and admin wrapper refuses a suspended caller, and anonymization keeps the suspension.
- [x] Image scanning in CI (C13; 15.2.1, L1), done in Layer 4: the `supply-chain` CI job and `security/advisories.json`. It belongs with the supply-chain CI line above.
- [x] The app image's runtime stage drops npm, corepack and yarn (their bytes stay in the base layers), and CI scans it beside the node base image, so npm's 1 critical and 32 high advisories are build stage only, vendor-pending: done in Layer 4 (plan Part B, Task 5, Step 3; part of 15.2.1).
- [ ] The rest of 15.2.1 (L1): `ws` GHSA-37g9-w4hg-h9qr, fixed only in n8n 3.5.3 (next channel); the owner decided (2026-12-07) to stay on n8n 3.4.4 until 3.5.x is stable.
- [ ] **Re-review `security/advisories.json` by 2026-12-27 (Critical, High), 2027-01-03 (Medium) and 2027-01-05 (Low, Negligible, Unknown).** After each date the `supply-chain` job is red on every run for the exceptions that expired; the 193 medium advisories without one pass their 30 days on 2027-01-05. Staggered by the owner's decision (2026-12-07).
- [ ] Client error reporting: `POST /api/client-error`, name and digest only (C3; 16.3.4, 16.5.4).
- [ ] Signed service replies, the per-loan claim, send, sent loop in the overdue workflow (R70), and the claim reply carrying the address n8n mails (R78) (C4b; 4.1.5, 15.4.2).
- [ ] Protocol probes: request smuggling, logger escaping and fairness (C10; 4.2.1, 4.2.2, 15.4.4, 16.4.1).
- [ ] App-level session limits at Convex: refuse a session idle for 30 minutes or older than 12 hours, with activity from a heartbeat (rest of C5b, D7; 7.1.1, 7.3.1, 7.3.2). The second-factor part is the `fva` line above.
- [ ] The retention erasure event (`users.erasure_pending`) and redaction of admin free-text audit reasons (rest of C5a, D16, D17; 14.2.7, 16.2.5).
- [ ] A separate test stack, so tests never touch the dev stack (U1; no ASVS row). Partial work: WIP commit `4c22d76` on branch `worktree-agent-a2c49ea5a84958852`.
- [ ] One-off wipe of the dev Convex data, after U1 lands and the owner's runs use the test stack (U2; no ASVS row). Owner-approved 2026-12-04; it can't be undone.
- [ ] UI pass part 2: the other pages restyled, and the request disclosure on browse cards (U3; no ASVS row). Partial patch kept.
- [ ] C6b review minors (no ASVS row): N1, `scripts/check-secret-files.sh` strips newlines from the container value; N2, `scripts/gen-secrets.sh` misses the `KEY: value` form; N3, the README apply steps lack "dump first".

**From the final pre-merge review (2026-12-04).**
- [ ] Split compose's secrets from Next's environment. Next.js loads the root `.env`, the file compose reads, so locally its server holds `INSTANCE_SECRET`, both HMAC keys, `N8N_ENCRYPTION_KEY` and the Postgres passwords. Keep compose's values only in `secrets/` or a vault (or a file Next.js never loads, through `COMPOSE_ENV_FILES` or `--env-file`), and update every script that reads `.env` (13.3.2). The build already deletes the copy in Next's standalone output.
- [ ] Key the public `/` limiter on the hop your own proxy appends, not on the first `x-forwarded-for` hop, which the client sets; or rate-limit `/` at the edge. Today a client that rotates the header gets unlimited `GET /`, each one a `listPublic` render, and spoofed keys can push real clients' windows out of the 10,000-key map (4.1.3, 2.4.1).
- [ ] Cheaper refusals on `/n8n/*`, and a bounded `noOpenActivity`. Every unsigned POST to `/n8n/*` costs one Convex mutation (the probe that feeds the bad-signature alarm), and retention's `noOpenActivity` collects all of a user's loans on both sides, with a budget sized in index ranges, not documents (15.2.2).
- [ ] Clerk rate limits across Playwright workers: pace sign-ins across processes (a lock file in `playwright/.auth/` that `signIn` uses too), or move `clerk-probes` and `account-page` into their own project with `workers: 1`. Today each process paces on its own, and the unpaced sign-ins in `flows.spec.ts` and `signout.spec.ts` fail on a 429 (inferred, not observed; no ASVS row).
- [ ] The Google state probe presents the callback through `page.context().request.get(callback, { maxRedirects: 0 })` instead of a page, so Clerk's sso-callback script can't race the reads that follow; also fix its "Recorded, not asserted" comment, which sits over an assertion (the probe is evidence for 10.1.2 and 10.2.1).
- [ ] Pin Clerk's browser scripts: set `NEXT_PUBLIC_CLERK_JS_VERSION` and `NEXT_PUBLIC_CLERK_UI_VERSION` to exact versions (deferred from closure task C8a; 3.6.1). A pinned version is versioned, but still has no SRI.
- [ ] Log the proxy's extension 404s, and `TRACE`, which Next answers with its own 500 (or record `TRACE` as a vendor residual). CSP violations are the 3.4.7 line above (16.3.3).
- [ ] Find the rules by which Convex purges its server-side query cache, and record them in the matrix (14.2.2).
- [ ] Rate-limit the admin server actions: an id-shaped but unknown id logs one line per call, so the volume is unbounded (ASVS 16.x, 2.4.x).
- [ ] The Playwright CSP guard is read after `close()` with no flush, so late violations can be lost (`tests/e2e/flows.spec.ts`, `tests/e2e/automation.spec.ts`).
- [ ] The `.env` leak check in `tests/unit/workflow-exports.test.ts` never runs in CI, because it needs a `.env` (Gitleaks covers part of it).
- [ ] Several E2E requests to `/` share the limiter's "local" bucket with global setup: about 11 of 60, low risk.

## Review
### Layers 0–1 (closed 2026-12-02)
Changes from the plan, and why:
- **Account suspension added** (admin and operator): the Convex `suspendedAt` flag is authoritative, with a Clerk ban as the second layer (P17: a pre-ban token stays valid up to 60 s). On the admin path the ban is automatic (the server action bans once Convex says ok, with a retry button if Clerk fails); only the operator CLI path leaves it as a manual step. It covers admin session termination (7.4.5), so that item left Layer 4.
- **Google sign-in kept** (owner decision). Automated tests can't cover it, so the README gives a manual MFA-enforcement check.
- **MFA enforced at the Convex API layer**: a session without completed MFA is rejected there, not only in the UI (fix `efff5d7`).
- **`operatorMutation`** wrapper for CLI-only commands (`setRole`, `suspendUser`, `unsuspendUser`, `anonymizeUser`, `closeLoan`): audited, internal, addressed by email with loud failure on ambiguity.
- **Auto-decline audit**: declines done automatically by cascades (suspension, anonymization) write audit rows like manual actions.
- **Core rulings**: audited `check`/`run` wrappers with an authorization matrix harness; roles read from the table on every call (8.3.2); UTC dates and central input validation; Clerk email codes turned off and Client Trust handled in E2E setup (P8, P9).
- Spike grew from P1–P16 to P17 (Clerk ban).
- **Final whole-branch review** (with fixes, all re-verified): lender-side open loans block anonymization, plus an operator `closeLoan`; requests overlapping approved dates are refused; only the operator can lift operator suspensions; admin actions refuse anonymized targets; per-action conflict messages; client-side "today" for long-lived tabs; logging and encoder hardening; `.gitignore` covers `.env*`.

### Carried forward from the Layers 0–1 reviews
- **Layer 2:** all six done in Layer 2.
  - [x] expire stale `requested` loans (cron), and stop stale requests counting as duplicates: duplicate check in `db7a621`, daily expiry job and `request_expired` email in `c2e218e`
  - [x] `["toolId","status","endDate"]` index (`by_tool_status_end`, replaced `by_tool_status`): `db7a621`
  - [x] outbox kind-collision guard: `enqueueNotification` throws for `overdue_escalation`, which must use `enqueueEscalation` (`c2e218e`)
  - [x] one audit and log naming convention: header comment in `convex/lib/audit.ts`, `loans.notReturned` renamed `loans.not_returned` (`db7a621`); older audit rows keep the old name (Layer 3 logging inventory)
  - [x] n8n: error workflow published (P14: setup imports and publishes all three, `178851e`). The duplicate webhook path (P13) is superseded by claim-and-confirm: a refused claim answers 409, and the notify workflow stops (Decision 2, R13). `misfirePolicy` (P16): moved to Layer 3 docs, see below
  - [x] escalation and a suspended lender: skipped once as `escalation_skipped` (`lender_inactive`) so the operator can run `closeLoan` (`c2e218e`); re-checked at delivery (R27, `fe268b0`) and at claim (`800b61a`)
- **Layer 3 docs:**
  - `REDACT_LOGS_TO_CLIENT` is load-bearing for generic client errors
  - cached Convex queries emit no allow log (platform limit)
  - Convex keeps deleted docs for 2 days (`DOCUMENT_RETENTION_DELAY`; unverified, see the retention verify item under the Layer 2 carries)
  - Clerk gaps: inactivity timeout is Pro-only; `__session` is not httpOnly (3.3.4)
  - the 6.3.6 email-path rows are inferred (P8)
  - the TOTP step-up still has to be proven (P6 only covered the password case)
  - decide whether U+00AD, tag characters and variation selectors are forbidden
  - audit reasons keep free text after anonymization
- **Layer 4:** admins can call `admin.suspendUser` directly and skip the Clerk ban; step-up closes this.
- **Polish:**
  - unban retry action
  - no component test for the `suspendedByOperator` UI gate
  - the operator can't take over an admin-imposed suspension without a brief unsuspend window
  - a request on a tool with an overdue approved loan is accepted, then refused at approve
  - moderate a11y heading-order on `/tools`
  - stale Clerk `e2e-` users if a run is hard-killed

### Layer 2 (closed 2026-12-03)
Every number below comes from the controller's working ledger (not committed); `Rn` is that ledger's ruling number, and the rulings are listed in full below.

#### Changes from the plan, and why
- **Claim-and-confirm replaces n8n's Remove Duplicates** (owner choice B, Decision 2, `d948cc6`; spec §6.5 amended in `bc544e0`). A probe on the live stack showed Remove Duplicates records an event even when the email after it fails, so the retry is dropped and the email never arrives. Convex now grants one `claim` per attempt (R26 closed a claim, failed, claim double grant found by review) and n8n confirms with `sent` or `failed`. The residual is a crash between SMTP accept and `sent`; a `sending` row is retried after 600 s.
- **Merged at the cut line.** PR #1 (Tasks 1–8) merged as `c3d70b0` after a whole-branch review, an independent security review, an independent test-rigor review and their fix waves (`9fe5c48`). Tasks 9–12 went on `Michael/layer2-hardening` (PR #2), tracking its own ref. Task 12's brief named `origin/Michael/layer2-automation`; that is outdated.
- **Committed plan amendments:** `9fe5c48` (merge at the cut line), `065c53a` (Task 8 gains the browser E2E `tests/e2e/automation.spec.ts`), `275eca3` (Task 11 carries n8n execution retention and erasure, Mailpit retention, the integration-helper rework, the binary-data pin, skipped-row fields, a strict nonce purge, SMTP timeouts against the lease, the `closedAt` carry), `dc6dd2b` (Task 10 wrapper order follows R50: `humanTiming` runs before the suspension and admin checks, so a suspended or non-admin caller is bounded to the bucket and stops writing audit rows).
- **Plan defects and premise errors, found by review or on the live stack:**
  - **R3:** a 502 from n8n means its `failed` step already ran, so `deliver` must not settle again (it would overwrite `send_failed` and double the backoff).
  - **R4, R7, R8:** the all-routes "new nonce, no second effect" test excludes automation-errors; its payload has no `eventId` field (it collides with the envelope key); each route's `fields` and its mutation validator must match, or a bad payload becomes a 500.
  - **R10, R11, R14:** the logging rule (categorical reasons only) outranks Task 2's reason format; one `requestId` per n8n request (spec §6.12); reminder `sent` and `failed` skip the "1–7 days overdue" check so a send is always recordable.
  - **R20:** the plan's claim that a delivered row proves the 60 s abort was wrong (a stopped n8n always gives `network`). A pause/unpause case now proves `timeout`.
  - **R50:** wrapper order, see above.
  - **R64 (plan defect, found in review of the retention work):** the plan's outbox retention deleted the `<loanId>:escalation` row while the loan was still approved, so the daily job re-enqueued the escalation about every 30 days, against spec §6.6 (once per loan). Fixed with `loans.escalatedAt` and the `by_status_escalated_end` index (`72f9c38`).
  - **R61, R63 (plan structure):** one retention transaction sat at about 95% of Convex's 4,096 index-range limit and two scans could starve. Retention is now a chain of per-table steps with persisted cursors; actor `system` is allowed; cutoffs come from the run's start time.
  - **R70 (premise error):** n8n 3.4.1 has no inline binary-data mode, so the brief's pin could not exist; `filesystem` is pinned instead. Also `executionTimeout` cannot cancel an in-flight Send Email, so none is set and the residual is documented.
  - **R71, R72:** the hard-delete interval drops from 15 to 1 minute, and editor runs are not saved, so neither keeps recipient addresses.
  - **R55:** n8n 3.4.1 takes fractional MiB and its payload cap is global, so `N8N_PAYLOAD_SIZE_MAX=0.0625` (65 536 bytes); tests pin that all three workflows stay under half of it.
- **Claim-time recheck added to PR #2** (not in the plan): a claim re-checks deliverability for every skip reason, not only the escalation (R35 widened after an erasure case under ASVS 14.2.7 was found while briefing; `800b61a`, `cb7dd86`, `fbc47ed`; R38, R39).
- **Plan tasks split for review:** Task 10 into 10a (rate limiter, wrappers, public `/` limit) and 10b (links in names, streamed body cap, alarm) (R49); Task 11 into 11a (Convex retention) and 11b (n8n and Mailpit side) (R60).
- **Spec deviations accepted:** Send Email nodes no longer retry (R29; the outbox backoff is the retry); the overdue workflow's Send Email has no retry (R23); spec §8's "dead on the real stack" is covered by convex-test only; the bad-signature alarm replaces a blocking limit on `/n8n/*` (R47, owner: "yes add the alarm").
- **Field and enum additions beyond the plan:** `lastError` gains `lender_inactive` (R5), `loan_not_overdue` and `recipient_suspended` (R27); audit actor `system` (R63); `outbox.claimedAttempt` (R26); `loans.escalatedAt`; table `retentionCursors`; index `by_kind_at` on automation events (R34); `automationEvents.kind` stays a free string.

#### Rulings
Rulings R1–R73 have no gap. R38 and R47 were each ruled twice (a revision follows the first); their lines here give both. R9, R13 and R17 sit inside longer ledger lines. Each line: decision; cost if wrong.
- **R1:** the owner's start of Task 1 approves Decisions 1–8 as the spec amendment; the cut line (Decision 9) is scheduling and goes to this file. Revert one docs commit.
- **R2:** Task 4 also edits `convex/schema.ts` (outbox status `sending`). None.
- **R3:** a 502 reply leaves the row unchanged; every other non-2xx, timeout or network error settles `failed`. One branch in `deliver`.
- **R4:** the "new nonce, no second effect" test covers notifications, overdue and reminders, not automation-errors. One test.
- **R5:** skipped escalation rows set `nextAttemptAt = now` and `lastError = lender_inactive`. One field.
- **R6:** `n8nRoute` is covered by per-route tests (later a direct test through a probe router). A test-only router.
- **R7:** the automation-errors payload has no `eventId` field. One field.
- **R8:** each route's `fields` and mutation args describe one payload, with a test per route. One test per route.
- **R9:** Convex's platform 404 for unrouted paths is acceptable (static body); documented and tested. A catch-all route.
  - Reversed by C4a (closure addendum): an `httpNotFound` catch-all answers every unrouted path with a 404 carrying the service headers.
- **R10:** `unknown_field` is logged without the signer's key name. One log string.
- **R11:** one `requestId` per n8n request, passed through to the audit row. One arg.
- **R12:** `markFailed(db, row, now, error, requestId)` is the interface. None.
- **R13:** after the notify workflow's `failed` call its only reply is 502, and only after a granted claim. One node.
- **R14:** the "1–7 days overdue" loan check applies to `claim` only. One branch.
- **R15:** add a Manual Trigger to the overdue workflow so `n8n execute --id` can run it; assert the per-loan path live. One node.
- **R16:** n8n execution data holds recipient emails: carry to Task 11 (no save on success, error runs kept, pruning with a max age). Compose env lines.
- **R17:** integration tests never assert Mailpit's total; every "exactly N emails" is scoped to the test's recipient and a unique marker. Flaky tests.
- **R18:** the CLI run with runner overrides is accepted as R15's "CLI works"; the runner sandbox concern was refuted from n8n's source. A signed webhook trigger.
- **R19:** a failed CLI run is never reported (exit code 1 is the signal; the README says so); the scheduled run is unaffected. A webhook trigger or a doc step.
- **R20:** add a pause/unpause case proving the 60 s fetch bound returns `timeout`; stop cases assert `network`. One more integration case.
- **R21:** integration users come from Clerk Backend API sessions; if Convex starts requiring a second-factor claim the suite must move to ticket plus TOTP. Helper rework.
- **R22:** the `fva` gap is carried: a Layer 3 matrix entry (6.8.4, 6.3.3) and a Layer 4 probe. A Layer 1 authz change.
- **R23:** the overdue Send Email has no retry (a node retry would re-send to every item); record the deviation in docs. A borrower misses one day's reminder.
- **R24:** suspended, not anonymized, recipients still get notifications and reminders; a product call for the owner. A filter.
- **R25:** accept or carry the remaining review lines as stated (nonce purge, `/n8n/*` limit, Decision 4, R14 widening, unsigned `/n8n/overdue` inside compose, failed CLI run, old audit names, `check` stops n8n). As each line.
- **R26:** add `outbox.claimedAttempt` so a claim is granted once per attempt. One optional field and a gate.
- **R27:** the payload re-checks `overdue_escalation` at delivery (loan approved, lender not suspended). A stale escalation email.
- **R28:** a capped overdue list writes one `overdue_capped` event per `forDate`. Silent missed reminders above 200.
- **R29:** remove the Send Email retry in the notify workflow. A transient SMTP failure waits one backoff step.
- **R30:** overdue Sent and Failed error outputs go to Stop and Error so write-back failures reach the error workflow. One node.
- **R31:** `setup-automation.sh` fails closed while n8n has no owner; the owner creates the account. One manual step.
- **R32:** a failed settle twice is accepted (one internal call per attempt; effect is one backoff re-roll). One re-roll.
- **R33:** n8n execution data and Mailpit retention stay R16; URLs in names go to Task 10; body size to Task 10; nonce-reusing retries and hung SMTP to docs. As each line.
- **R34:** fix round takes the missing boundary tests, an `by_kind_at` index and point read, budgets and a setup-gate unit test. One more deploy cycle.
- **R35:** the claim-time escalation re-check is carried to PR #2 (later widened to every skip reason, see the claim-time recheck above). A stale email until PR #2.
- **R36:** one address rule (`SINGLE_ADDRESS`) shared by Convex and the n8n Verify node; a non-sendable stored address skips as `no_email`. A user with a quoted-local-part address gets no email.
- **R37:** health also lists `overdue_capped`, never shows outbox `lastError`, renders `detail` as text; browser E2E asserts the activity labels. About 1 minute of E2E.
- **R38:** the payload-to-claim race: first ruled accept-and-document, then revised: `deliver` re-runs the check on a 409 and settles skipped, because the window is the 60 s fetch. One branch.
- **R39:** fix round 2 fixes the 15.4.2 overclaim on the 409 re-check and adds the missing live-row tests. About 10 minutes.
- **R40:** keep the stricter email length check (3–254 code points and at most 254 UTF-16 units). Astral-heavy addresses stored as no email.
- **R41:** the overdue list applies the same address rule as a filter. None.
- **R42:** Task 9 fix round takes the overdue gap, a non-vacuous a11y check and two test-accuracy fixes. Deferred: relative-time refresh, Verify FORBIDDEN pin.
- **R43:** each E2E run leaves one labelled `E2E seed` `n8n_error` row in the dev deployment; retention removes it at 90 days. Dev health noise.
- **R44:** the rate-limit table is `RATE_LIMITS`, since `LIMITS` already names field lengths. A rename.
- **R45:** a shared `hasLink` refuses URL schemes, `www.`, `@` and bare domains in tool and display names; legacy names are mailed as a placeholder. A false positive such as "Drill.Pro" is refused with a clear error.
- **R46:** Convex refuses a declared length over 16 384 before reading and caps a streamed body at 16 384 bytes; n8n gets `N8N_PAYLOAD_SIZE_MAX`. One compose line.
- **R47:** no blocking limit on `/n8n/*` (a keyless limiter would let an attacker lock n8n out); revised after the owner's "yes add the alarm": one `n8n_auth_failures` event per minute window on a spike; docs must say the routes are public on hosted Convex and an edge per-source limit is the production control. CPU burn by a local attacker.
- **R48:** email templates present user-written names as user-written; no phone-number rule. Cost not recorded.
- **R49:** Task 10 splits into 10a and 10b. One extra review cycle.
- **R50:** `humanTiming` runs right after the caller is resolved, before suspension and admin checks. A non-admin's admin attempts use their own tokens.
- **R51:** `HEAD /` is limited like `GET /`. None.
- **R52:** `EnsureUser` treats `RATE_LIMITED` from `users.ensure` as non-fatal. A profile refresh deferred up to 1 hour.
- **R53:** 10a fix round takes the order fix (charge `humanTiming` once), R52, R51 and three comment fixes; the spoofable-XFF wording. Cost not recorded.
- **R54:** a suspended caller sees `RATE_LIMITED` after a burst of 10; audit growth is bounded to about 3,600 rows per hour per abusive account. Audit growth from one account.
- **R55:** `N8N_PAYLOAD_SIZE_MAX=0.0625`, pinned against body cap and workflow size. Editor saves over 64 KiB get a 413.
- **R56:** legacy tool-name fallback is "(name hidden)"; the recipient's own greeting name is unquoted. Cost not recorded.
- **R57:** fix the integration helper (`addressesInRaw`: unfold headers, drop Message-ID by name, decode QP and base64), not the product. Cost not recorded.
- **R58:** accept the visible tool-name hint as the link rule's UI; fix round 2 takes the `hasLink` bypasses, IPv4, quote lookalikes, a live chunked test and test gaps; the TAB case deferred. Cost not recorded.
- **R59:** a name with four dotted numbers after a space is refused. A rare tool name.
- **R60:** Task 11 splits into 11a and 11b. One extra review.
- **R61:** retention is a chain of per-table steps with persisted cursors and a new index `by_anon_last_seen`. One small table; a chain that can stop mid-way (no audit row that day).
- **R62:** child rows age out before their loan, so no permanent orphan; pin skipped and dead row fields. An id-only reference lives at most 90 days.
- **R63:** accept actor `system`, the start-time cutoff carry and fixed-range cursors. An audit actor value.
- **R64:** add `loans.escalatedAt` and its index (see plan defects). One field and an index.
- **R65:** a suspended owner's hidden listings are not "live listings" for anonymization. A suspended, inactive user is erased after 365 days, as the spec intends.
- **R66:** 11a fix round takes R64, R65, a cursor-test fix, invalid-cursor recovery and the run id on error logs. Cost not recorded.
- **R67:** accept the listing-removal budget and the one-time backfill (up to about 3,402 of 4,096 ranges). One suspended user with thousands of hidden listings stops that day's chain.
- **R68:** add a live escalation test (seed, run, marker set, second run adds nothing) plus the `suspendedAt` pin. One more integration case.
- **R69:** run that live test with 11b's live run. Cost not recorded.
- **R70:** no `executionTimeout`, lease unchanged; document the residual duplicate window; carry the one-loan-at-a-time overdue loop. A duplicate email in a pathological edge case.
- **R71:** `EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL=1` (minute), pinned. Cost not recorded.
- **R72:** `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false`, pinned. Cost not recorded.
- **R73:** 11b fix round takes the absent-timeout pins, the storage-mode pin, the left-join erasure check and three accuracy fixes. One live run.
- **R74:** deferred minors go to Layer 4 as self-contained lines; this file never cites the controller's working ledger. A long Layer 4 minors list to re-triage.
- **R75:** retention's 500 cap is per transaction, not per run: a delete step that returns a full batch re-runs (same run, same cutoffs, counts summed) up to 200 passes, then logs `retention.backlog`; users stay single-pass. Amends spec §6.8 "500 per run". Up to 200 extra small mutations per table on a backlogged night.
- **R76:** a reminder claim whose borrower is missing, anonymized or has no address answers `{send:false}` with an audit row (decision allow, `skip=` reason), like `notificationStep`, not a `CONFLICT` (a 400 with no audit row that fires the error workflow). A race skip reads "allow" in the audit trail.
- **R77:** fix wave B takes the review-B test gaps plus spec and plan amendments recording R29, R23, R70 and the binary-data finding. About an hour.
- **R78:** fix-A round 1 takes the scheduled-pass test, a suspended-borrower control, two comment fixes and a pass clamp; documents the tools-page limit and the claim-vs-list address window. The address window can mail a just-changed old address once.
- **R79:** `package.json` overrides `ws` to 8.23.0 (GHSA-37g9-w4hg-h9qr, high; `convex` pins 8.21.0). The override holds `ws` back if `convex` later moves past it; remove it once `convex` depends on 8.23.0 or later.
- **R80:** CI runs lint, typecheck, the unit suites, `npm audit --audit-level=high`, `npm audit signatures` and gitleaks on every PR, push to `master`, by hand and weekly; actions pinned by SHA, read-only token, no secrets. Playwright and integration stay in the pre-merge live run. CI minutes on a private repo; CI is not enforced (no branch protection on this plan).
- **R81:** `.gitleaksignore` lists exactly three reviewed false positives by fingerprint. A real secret among them, ruled out by checking each value's length and character class.
- **R82:** the last fix round takes the delta review's test gaps (borrower re-check behind an existing reminder row, default and first pass numbers, a failing later pass, the error-report character class), rejects a non-finite hand-run `at`, records R75 in the spec and plan, adds a weekly CI run and a README note on unenforced CI. Another short review loop.
- **R83:** fix the last review's minors as well (owner: "fix the wording minors too"): wording in `2cb7400`; the error-report test runs n8n's own Sign report node, covers a lone surrogate beside a valid pair, and drains scheduled steps on failure. The NFC-expansion gap in that node is carried, not fixed, because it changes a workflow. One more short review loop.

#### Independent pre-merge review (owner rule: fresh reviewers, spec, plan and code only)
- **A, security and runtime** (all 46 production files): merge with fixes; 0 Critical, 1 Important, 8 Minor. New and fixed: retention could never catch up once inflow passed 500 rows a day (R75, `4bac538`, `4f95801`); a reminder claim did not re-check the borrower, so an erasure during a run could still be mailed (R76, `22e12c9`). New and carried: a failed retention or daily job leaves only a log line; the signed envelope does not name its route, and replays do not feed the alarm. The other five were already known (R70, R5, A-M6, R29/R23, R47 and the `listPublic` note).
- **B, test rigor** (all 39 test files, 150 mutations, 142 caught): merge with fixes; 0 Critical, 5 Important, 4 Minor. Every security-critical Convex mutant was caught. Fixed in `bb0d988`: a username-only webhook URL, `recordError` cleaning on all four fields, the n8n Verify and Sign report character classes pinned to Convex's (no drift found), the escalation once-guard, `N8N_BLOCK_ENV_ACCESS_IN_NODE`, a real admin positive control. Spec and plan text now records R29, R23, R70 and the binary-data finding (`6983799`). The type-level checks bite only under `tsc`: `npm run check` runs it, and CI is a Layer 4 item.
- Each fix wave had its own task review with mutation probes and a scoped re-review.
- **Delta reviews of every later commit** (owner rule: the independent review covers everything that merges). `4a67005..26e72a2` (the fix waves, the `ws` override, CI): security and runtime said merge (0 Critical, 0 Important, 9 Minor); test rigor ran 59 mutations, 56 caught, 4 Important test gaps, fixed in `80b05c9` and `4514854`. Those two commits had their own fresh review (security: merge; tests: 4 Minor, fixed in `e6cb085`), then `4514854..e6cb085` (security: approve, 4 Minor; tests: 2 Important test gaps and 3 Minor, fixed in `10b20ba` and `e71610a`), then a changed-lines review of `e6cb085..e71610a`: approve, 0 Critical, 0 Important, 2 Minor, 14 of 14 mutations caught. R84's stopping rule sent those last minors to Layer 4.

#### Live verification
Last recorded before this write-up: unit 1907/1907; integration 19/19 (690 s, includes the live escalation test and the erasure check); Playwright 28/28 (about 8 minutes, on the 11b stack). Secret scan: every 64-hex hit is one of six image digests in `docker-compose.yml` or a public test vector (RFC 4231 key "Jefe", P12); the live `n8n export:workflow --all` matches the committed workflows.
Counts on `4f95801` (2026-12-03): lint clean; typecheck clean; unit and convex-test 1961/1961 (31 files); Playwright 28/28 (9.4 min); integration 19/19 (768 s) against the deployed stack after `setup-automation.sh` re-imported and published the three workflows.
Final counts (2026-12-03): Playwright 28/28 and integration 19/19 on `4514854`, the last commit that changed runtime code (also on `5d77572` with `ws` 8.23.0). Every later commit changes only tests, comments or docs. At `e71610a`: lint clean, typecheck clean, unit and convex-test 1970/1970; CI green (checks, dependency audit with 0 vulnerabilities and verified signatures, gitleaks over the full history).

### Carried forward from the Layer 2 reviews
Every carry and deferred minor from the Layer 2 reviews is in one place below, or marked fixed with its commit or file.
- **Fixed in Layer 2:**
  - retention falls back to `_creationTime` for loans with no `closedAt` (`462d0b9`); an empty signing key is a `config` error before signing (`0ba3d36`); `n8nRoute` field lists are held to the mutation's payload keys by the compiler (`8453d54`, `exact` guard in `6c0dffd`); the nonce purge deletes only `expiresAt < now` (`462d0b9`)
  - `docs/security/authorization.md` now says an admin-key `npx convex run` of a service mutation skips the HMAC and freshness checks, that `outbox.sweep` also kills malformed attempt counts, and what the n8n routes reject with 401; orphan outbox rows age out on their own clock (R62); the notify race test and the overdue missing-tool rule are pinned and documented (`6c0dffd`)
  - the address a Convex row accepts but n8n refuses (R36); base64 and encoded-header scanning in the integration address check (R57, `7cc50ca`); N2C future-issuedAt and live `no-store` checks (`6c0dffd`); E2E and integration time budgets (`2d85eab`, `b87f822`)
  - the claim-time deliverability recheck (`800b61a`, `cb7dd86`, `fbc47ed`); the admin health, rate-limit, link-in-name, retention and n8n-settings review findings (`82e2396`, `0d74bf3`, `d18de10`, `72f9c38`, `a0a25ba`, `4a67005`)
  - retention carries: binary-data pin, integration-helper rework, skipped-row fields, SMTP timeouts (R70), erasure query (`4162feb`, `f948078`, `4481f84`, `4a67005`)
  - the n8n Verify `FORBIDDEN` list and the error workflow's `BAD` class are pinned against `convex/lib/validation.ts` (`bb0d988`)
- **Layer 3 docs:**
  - the Decision 2 duplicate window: a Convex outage over 25 s after SMTP accept, a hung SMTP server against the 600 s lease, a slow overdue run during a manual re-run (R70), and the payload-to-claim race (R38)
  - `misfirePolicy: coalesce_owner` is honoured on source evidence only (spike P16); the overdue Sent and Failed retries replay accepted bodies, which gives 401 log noise and false error reports on a blip; a nonce-reusing retry stalls up to 600 s after a lost claim reply
  - R22: the `fva` gap in the ASVS matrix (6.8.4, 6.3.3) with its compensating controls; R23: the overdue workflow has no email retry; R24: suspended recipients still get mail (a product call for the owner)
  - R32: a failed settle twice is accepted; spec §8 "dead on the real stack" is covered by convex-test only; the `recordError` loan link is dead code (`convex/n8n.ts:123`); old `loans.notReturned` audit names (logging inventory); the unsigned `/n8n/overdue` response inside compose (12.3.x gap)
  - R47: `/n8n/*` is public on hosted Convex and an edge per-source limit is the production control; `tools.listPublic` is callable directly with no per-IP limit; the `/` limit trusts `x-forwarded-for`, is per process, and puts every request with no header in one shared bucket; R54: audit growth bound and the deduplicate option; fixed-window boundaries allow up to 2x the rate
  - retention: what anonymization leaves behind (free-text audit reasons, Clerk ids, removed tool text, Convex's document history). **Verify** the document-history period against the deployment before any doc states it: the Layers 0–1 note above says 2 days, a Layer 2 review said 14. This is the single place the question is tracked. Also the R62 and R67 range-budget notes, R65, and the one-time backfill of `jobs.daily`
  - n8n: the `DEFAULT` settings trap (exports are pinned, setup re-imports them, the erasure assertion guards it), failed CLI runs stay `running` until restart, annotated or voted runs are never pruned, error runs keep personal data up to 7 days; the overdue list scan is unbounded (shortcut comment at `convex/n8n.ts:73`, roughly 1,350 scanned loans)
  - delivered outbox rows keep a stale `lastError` (R37); `setRole` cannot find a user whose stored email fails the address rule; the `E2E seed` rows left by each run (R43); `hasLink` false positives (R59)
- **Layer 4:**
  - probe the identity's claim names on the live backend and require a second-factor claim only if one is visible (R22); if Convex then requires `fva`, move the integration suite to ticket plus TOTP (R21)
  - a `convex codegen` drift check in the supply-chain CI item
  - the overdue workflow's claim, send, sent loop one loan at a time (R70). Today every claim runs before the first email and every `sent` after the last: if Convex is down at the write-back, the whole batch stays `sending` and a manual re-run after the 600 s lease mails those borrowers again, and a long batch can outlast the 300 s signature window so late write-backs get 401. A per-loan loop bounds both to one loan. Deduplicate repeated identical denials per actor per minute (R54)
  - a health event when retention or `jobs.daily` has not completed in 48 hours (today a failing step leaves only `retention.step_failed` in the logs)
  - retention backlog signals: treat a tools page read without reaching the cutoff or wrapping as full (today one blocked tool ends tools for the night with no warning), put backlogged step names in the `retention.run` audit row, and count rows read, not deleted, for the loans step so pre-Layer-2 loans with no `closedAt` cannot hide a backlog
  - n8n's Sign report node trims to 100 code points before Convex normalizes to NFC, so a name of composition-excluded characters (for example U+0958) can double past 100 and the error report is refused; normalize to NFC in the node before slicing
  - prove `N8N_BLOCK_ENV_ACCESS_IN_NODE` on the external runner with a live probe (a Code node reading `$env` must fail); today only the compose pin and the source grep cover it
  - signing v2 with key rotation: put the route in the signed envelope (today only the fact that no two routes take the same set of fields stops a body for one route being accepted by another), and let `replay`, `stale` and `unknown_key` feed the `n8n_auth_failures` alarm
  - the claim reply carries the address n8n mails, so an email re-sync between list (or payload) and claim cannot mail the old address (R78)
  - **Deferred minors (triaged at the Layer 2 close).** None was confirmed fixed; each is small and none blocks the layer.
    - Tests, convex-test:
      - `tests/convex/admin.test.ts` asserts `closedAt` only indirectly; add explicit assertions for operator `closeLoan` and the suspend and anonymize cascades
      - `tests/convex/loans.test.ts` brackets the stale-duplicate boundary (`startDate` of today−2 and today) but does not pin `startDate == today−1`
      - `tests/convex/wrappers.test.ts` (near line 958): a comment claims a payload-value absence check the test does not make
      - `tests/convex/authz-matrix.test.ts:73`: `SYSTEM_KINDS` is a hand-copied list of the wrapper names
      - `tests/convex/outbox.test.ts`: a test name (near line 665) over-claims, and a wait loop (near line 367) has no bound
      - `tests/convex/jobs.test.ts`: the cap test does not mix skipped and queued loans; skipped escalation rows' `recipientId`, `loanId` and `eventKey` are unpinned; the closed-loan version is not asserted unchanged; `notReturned` and `cancelled` closes are not exercised; expiry for a suspended (not anonymized) borrower is untested
      - the workflow-exports test has a tautological signing self-check, and its `ROUTES` list is hand-copied from the private rules in `convex/http.ts`
      - the claim-recheck tests' log-hygiene check does not list the stubbed C2N key
      - the compose pin test's "not set" checks miss list-style `environment` entries and `env_file` (compose uses neither)
      - `tests/convex/admin.test.ts`: the paged shape uses `objectContaining`, so an extra key on a paged DTO would not fail
    - Convex code and comments:
      - `convex/retention.ts` `step`: the comment on an older hand-run `at` says it "deletes only what a run at now would" but does not mention that it can also anonymize users (still only those a run at now would)
      - retention: `RETENTION.toolPage` must equal `perTable` for the R75 tools rule ("a pass that meets a referenced tool deletes fewer than 500, so no further pass follows") and for the scan comment "only users' cap can stop a page early"; nothing states or pins that coupling (also in the spec §6.8 and plan R75 notes)
      - README section 8: "Removed tools stop for the night at the first page that holds a tool a loan still references" should say that page is still handled and only further passes stop; README section 7: after a scheduled workflow is disabled and re-enabled, GitHub notifies whoever re-enabled it
      - `retention.step` clamps a hand-run `pass` to an integer of at least 1 but not `Infinity`, which counts as past the cap (logs a backlog and moves on)
      - `jobs.daily` escalation scan (`convex/jobs.ts`) reads the lender before `enqueueEscalation` checks for an existing escalation row; since R64's index skips escalated loans, only a pre-marker loan whose escalation row already exists pays an extra read
      - `parseSigned` (`convex/lib/signing.ts`) does not guard a custom `FieldCheck` that throws; the signature header constant is lowercase (harmless)
      - `systemQuery` (`convex/lib/functions.ts`) awaits `getFunctionMetadata()` inside its catch, so the original error is lost if that rejects
      - `serviceMutation` (`convex/lib/functions.ts`) takes any string as `requestId` from an admin-key caller, computes its action name outside its try, and its type lets free text into action names
      - `convex/outbox.ts` `deliver`: a comment near lines 146–147 holds only when n8n claimed (a 502 on a still-pending row recovers via the lease and can end `dead` with `timeout`), and the response body is never cancelled
      - `convex/lib/outbox.ts`: `markFailed` and `settle` take `error` as a plain string rather than the `lastError` union (swapped `error` and `requestId` compile), and the helpers trust the caller's gate without saying so
      - `settle` could re-check deliverability inside its own transaction
      - `convex/retention.ts`: the `purgeNonces` comment (line 235) is slightly off; closed loans from before Layer 2 take cap slots until they age out
      - an old implementer report mis-described the order of `convex/_generated/api.d.ts`; nothing to change, since codegen writes it
    - Scripts:
      - `scripts/gen-automation-keys.sh`: the refusal check fails open when `grep` exits 2 and misses `export LENDLOOP_` lines
    - Integration and E2E harness (`tests/integration`, `tests/e2e`):
      - `automation.int.test.ts` lines 305–307: negative checks that a CLI run can never fail (scoped by workflow name only); delete them
      - `automation.int.test.ts` lines 260–308: the scheduled 08:00 UTC overdue run can claim the seeded loan mid-test; guard on non-CLI `lendloopOverdue1` executions
      - `automation.int.test.ts` lines 85–88 and `automation.spec.ts` lines 34–36: the `afterEach` restore does not wait for `n8nReady`, so one flake can cascade
      - `helpers.ts` line 201: credentials are only counted; pin the three ids and types
      - `helpers.ts` lines 116–123: the last `mailStays` check runs about 2 s before the window ends
      - `automation.int.test.ts` lines 263–264 and 76–81: a partly failed `seedOverdueLoan` leaks users, and `afterAll` restores services before the Clerk deletes
      - `vitest.integration.config.ts` prints a Vite ESM/CJS warning, and some `@clerk/testing` FAPI log lines are unverified noise
      - the 14.2.6 address check is duplicated at `automation.int.test.ts` lines 108–115 and `automation.spec.ts` lines 71–80
      - `helpers.ts` line 233: the tolerated-error regex `/Container \w+ is not paused/` matches only the hex-id form
      - `automation.int.test.ts` line 60: import order
      - `addressesInRaw` (`helpers.ts`): a quoted-printable soft break followed by trailing whitespace is not joined (use `/=[ \t]*\n/`), and a duplicate `Content-Transfer-Encoding` header reads only the first
      - the E2E `convexImport` seed has no local-only URL guard, and `rowShows` throws "found 0" if the row vanishes between its wait and its read
    - UI and validation:
      - the admin automation-health table's relative times never refresh
      - `lib/errorMessages.ts:14`: "Slow down a moment and try again." is also shown for hour-long windows
      - `hasLink` (`convex/lib/validation.ts`) does not match short or hex IPv4 forms (`127.1`, `0x7f.1`), and `cleanText`'s single-line rule leaves a TAB inside a domain

### Layer 3 review (closed 2026-12-04)
Counts are live runs at `b11833f`, listed below. This section makes no conformance claim against ASVS.

#### Changes from the plan, and why
- **Closure addendum** (`docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md`). The owner chose to close every code-related gap. On 2026-12-04 the owner narrowed that to every Level 1 `app` gap, then chose to submit as soon as possible. That last decision moved C3, C4b, C5a, C5b, C7b, C10, C11 and C13, plus the separate test stack and the dev-data wipe, to Layer 4. The addendum names each moved item.
- **UI pass, part 1 only**, by owner decision (`docs/superpowers/plans/2026-12-04-lendloop-ui-and-test-stack.md`). The later parts of that plan are not done.
- **Live migrations of the owner's stack:** C6, then C6b. Each had a dump taken first, and smoke-infra was re-run after C6b.

#### Rulings worth knowing
- **12.3.x** is accepted (spec §9), so those rows are `hosting`.
- **Next.js server process can read compose's `.env`:** mitigated (the build strips the standalone copy); the env split is a Layer 4 item.
- **10.1.2** stays a vendor gap (state is not bound to the presenting browser); **10.2.1** and **6.6.3** are unverified, each with a pre-launch check.
- **7.1.2** has no concurrent-session limit, and **15.1.1** uses 3/7/30/90-day deadlines (owner decisions, 2026-12-03).

#### Final review (2026-12-04)
- Three independent reviewers, each on the final code and docs:
  - **Security and runtime.**
  - **Test rigor:** 50 mutants, 37 killed by behaviour before the fixes; every survivor is killed after them.
  - **Docs accuracy:** every Level 1 owned or inherited row, plus 25 random rows.
- Then one fix wave (`010d1d0`), a delta review, and a wording round (`b11833f`). No Critical findings.

#### Live counts at `b11833f`
- vitest: 3,689 / 3,689
- lint: 0 errors
- typecheck: clean
- integration on the live stack: 26 / 26
- Playwright on a fresh `npm run build && npm run start`: 67 passed, 1 skipped (the opt-in Clerk burst probe), 0 failed
- smoke-infra after C6b: 18 / 18
- owner manual checks: both done 2026-12-04

#### Matrix at submission
- 345 rows: 88 owned, 34 inherited, 144 gaps, 79 N/A.
- Level 1: 24 of 70 rows are gaps.
- Gaps by cause: 63 vendor, 31 hosting, 39 app, 11 unverified.
- This is a status table, not a conformance claim. It does not say LendLoop meets ASVS at any level; Level 1 is not met (24 gaps).
