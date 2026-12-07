# LendLoop Layer 4: close every ASVS gap a repo change can close (design)

Status: draft for the owner's approval, 2026-12-06.

## Intent
The owner's instruction (2026-12-06): "anything that can be closed through code, close it."

Layer 3 was submittable, with the Level 1 work cut short by owner decision. Layer 4 picks it back up. The bar is unchanged: ASVS 5.0 Level 3 for everything our code controls, with every row classified and no compliance claim.

**What Layer 4 cannot do.** Level 1 stays unmet. Layer 4 can close the five L1 rows tagged `app`, which takes L1 gaps from 24 to 19. The other 19 are Clerk, Convex or hosting shortfalls (15 vendor, 4 hosting), which no change in this repo closes. Every doc, PR and talking point must keep saying so.

## Goals
- Every matrix row tagged `app` or `unverified` (50 today: L1 5, L2 27, L3 18) ends Layer 4 in one of two states:
  - **closed:** `owned` or `inherited`, on cited evidence, as the authoring rules require;
  - **narrowed:** still `gap`, with the reason cut down to what is left and the cause re-tagged to it (`vendor`, `hosting`), or naming the owner decision or project rule that keeps it open.
- Tests never write to the dev stack again, and the dev Convex data starts empty (U1, U2).
- Every page has the clean, minimal look that part 1 started (U3 part 2).
- The deferred minors from the Layer 3 final review are fixed in the PR that touches the same code.

## Non-goals
- Reopening vendor or hosting rows (63 + 31), apart from the two decisions the owner reopened below.
- Clerk Pro. The owner's "through code" rule means the session limits are built in Convex (D7). Clerk Pro stays a production-note option.
- Internal TLS between compose services (12.3.x stays accepted, spec §9).
- New product features.

## Anti-goals (failure even if every row flips)
- A row flipped without evidence, or a probe that can't fail (each refusal probe needs a positive control in the same run).
- Any doc, README or talking point that implies LendLoop meets ASVS at any level.
- A data-deleting function in `convex/`, or audit rows that stop being append-only.
- A control weakened to clear a row (this is why D10 and D17 stand).
- Test runs that touch the `moonjelly` stack, or anything that runs `docker compose down -v` against it.
- One giant PR the independent review can't really read.

## Constraints (standing rules)
- **Secrets and accounts:**
  - Never print `.env*` contents or secrets.
  - Use `+clerk_test` users only.
  - No Clerk dashboard change without the owner's per-action yes.
- **Git and merging:**
  - Never push to `master`. Every branch tracks its own remote ref; check `@{u}` before every push.
  - Every PR gets an independent, fresh review (security and test rigor) of its final code before merging.
  - Merge only on the owner's explicit yes.
- **Code:**
  - Strict nonce CSP: no `style=` attributes or inline scripts.
  - No new npm dependencies. The only new tools are Syft and Grype, as CI binaries pinned by checksum.
  - Every GitHub Action is pinned to a full commit SHA.
- **Testing** (the owner's rigorous-testing rule):
  - Happy path and edge cases at every level.
  - Unit and convex-test on every change.
  - The full Playwright suite for any change under `app/`, `components/`, `proxy.ts` or `next.config.ts`.
  - `npm run test:integration` for any change to Convex HTTP routes, n8n workflows or compose.
  - E2E re-runs after every deploy: on the test stack while a PR is open, and again on `moonjelly` after it is applied there.
  - A browser E2E test for every user-visible backend flow.
- **Matrix discipline:**
  - Each task updates its own rows: status, reason, evidence and cause.
  - Regenerate with `UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts`. The matrix and docs checkers must pass.
- **Environment:**
  - macOS bash 3.2: no `$(...)` heredocs.
  - The `rtk` hook rewrites `npx next`, vitest and similar; use `node node_modules/...` or `command`.
  - Port 3000 is E2E's, 3001 is the owner's dev server. The test stack's ports are in U1.

## Approaches (how Layer 4 ships)
1. **One PR per code area, Level 1 first (chosen).** Six PRs, each from a fresh `master`, merged in order.
   - Each area (sessions, signing, logging) is finished in one PR, and each PR stays small enough for an independent review.
   - The L1 rows merge first, not at the end.
   - This was my call, offered to the owner on 2026-12-06, who raised no objection.
2. **One PR per level (three PRs).**
   - Rejected: the signing and session code would be edited twice. Key rotation is L2 while signed replies are L3; the heartbeat limits are L2 while step-up is L3.
3. **One PR.**
   - Rejected: the independent-review rule can't be met on a diff that size, and nothing merges until everything is done.

## Owner decisions
**Made on 2026-12-06:**
- **Try a second-factor claim at Convex.** Plan a scalar claim through Clerk's session-token customization, because Convex drops `fva`.
  - The dashboard change still needs the owner's per-action yes when it happens.
  - It may turn out to be impossible. If so, 6.3.4 and 10.3.4 become verified `vendor` gaps.
- **Supply-chain tools: Syft and Grype.** Syft writes SBOMs for the lockfile and each compose image, and Grype scans them in CI.
  - Trivy was rejected: its GitHub Action had over 75 tags hijacked in March 2026 (GHSA-69fq-xp46-6x23).
- **D9 reopened:** the untrusted-certificate probe for 12.3.2 comes back.
- **D14 reopened:** n8n stops saving failed runs' payloads, which closes 14.2.6. The error workflow still records every failure.
- **UI part 2 is in, as the last PR** (the owner moved it last, 2026-12-07). The L1 PR adds sign-out and the session watcher to the header first, so the restyle isn't redone.

**Made on 2026-12-06, after the builder check:**
- **Image advisories: a ledger plus image bumps.**
  - A committed first-seen record (`security/advisories-first-seen.json`, or similar) makes the 3/7/30/90-day deadlines real. Without it, every CI run detects every advisory afresh, and the gate can never fail.
  - When an image goes red, bump it to a patched digest, on the test stack first.
  - An advisory with no fixed version gets a dated exception that names the vendor.
- **I apply each merged PR to `moonjelly`.**
  - Until a PR merges, it runs only on the test stack.
  - After the owner merges, I apply it to `moonjelly` (deploy, Convex env, workflows) only with the owner's yes at that moment.
  - I take a `pg_dump` first whenever compose or secrets change.
  - The owner's :3001 server runs from the `master` checkout, not the Layer 4 worktree.
- **Try rotating `INSTANCE_SECRET`, on the test stack only.**
  - If it works, it joins the rotation scheme, and the live run needs the owner's yes.
  - `N8N_ENCRYPTION_KEY` changes only by migration, so it becomes a documented vendor exception. 13.3.4 therefore narrows to that key.

**Standing, unchanged:**
- **D6:** a 1 s minimum interval between state-changing mutations. Approved on 2026-12-03 but never built; it is built here.
- **D7:** 30 min idle and 12 h absolute session limits at Convex, with a heartbeat.
- **D8:** Clerk enumeration protection stays on Bulk.
- **D10:** keep Convex's argument validators. 16.2.5 and 16.4.1 narrow to Convex's own echo.
- **D11:** Firefox and WebKit run for the sign-out spec only.
- **D15:** `listPublic` stays public.
- **D16:** admin reasons are redacted at write time only.
- **D17:** deleting the Clerk user stays an operator step. 14.2.7 narrows.

**Re-confirm at the time:** the U2 wipe. It was approved on 2026-12-04 and can't be undone, so ask again immediately before it runs.

## Technical decisions (my calls; the owner can veto them in review)
### A signed admin assertion (PR 1, used again in PR 2)
**Problem.** `admin.suspendUser` is a public mutation, so an admin who calls it directly skips the Clerk ban that the server action adds (7.4.2). In PR 2, step-up has to prove a Clerk reverification to Convex, which can't see `fva`.

**Mechanism.**
- The admin server actions mint a short-lived assertion: `{op, targetUserId, adminSubject, nonce, exp ≤ 60 s}`.
- It is signed with HMAC-SHA256 under a new key held only by the Next server and the Convex env. The key is never `NEXT_PUBLIC_*`.
- Every admin mutation requires the assertion. Convex verifies it in constant time, checks that `op`, target and caller match, and burns the nonce. A direct call without one is refused.
- In PR 1, the assertion makes the server action the only way to suspend, so the ban is always attempted. A failure is logged, and the existing retry stays.
- Suspension also ends all of that user's sessions in the ended-session list. Belt and braces: the user's tokens die at Convex even if the ban fails.
- In PR 2, the server action requires Clerk reverification (second factor) before it mints. That makes the same assertion the step-up proof (7.5.3).

The key joins the rotation scheme in PR 3.

### An ended-session list (PR 1)
- A `sessions` table keyed by Clerk `sid`, which the C1 probe found at Convex and stable across refresh.
- A custom `SignOut` control replaces `UserButton`'s own sign-out item. It calls `users.endSession`, then Clerk's `signOut` to `/signed-out`.
- `getCaller` refuses a token whose `sid` has ended. The full spec is closure C5b's first bullet.

PR 2's heartbeat limits (D7) reuse the same table: first-seen and last-active times.

### Signing v2 (PR 3)
- **Key IDs carry a generation** (`c2n-2`, `n2c-2`). Verifiers accept the current key and the previous one during an overlap window, and nothing older.
- **The route is inside the signed envelope.** A body signed for one route is refused on another. This removes today's reliance on routes taking disjoint field sets.
- **Rotation:**
  - One rotation script generates the next generation, installs it on both sides, waits out the overlap and retires the old one.
  - Each key records when it was issued.
  - A check refuses keys older than a maximum age, so secrets expire (13.3.4).
  - It covers:
    - both HMAC directions and the admin-assertion key;
    - the Postgres role and superuser passwords, and the runner token;
    - Mailpit's login and the n8n owner password;
    - `INSTANCE_SECRET` (and with it every admin key), if the test-stack trial works.
  - Two keys are documented exceptions:
    - the Clerk secret key, rolled in Clerk's dashboard;
    - `N8N_ENCRYPTION_KEY`, which changes only by migration.
  - 13.2.1 and 13.3.4 narrow to those two. Self-hosted Convex has no vendor console: its admin key derives from `INSTANCE_SECRET`, which `gen-secrets.sh` makes.
- **The same envelope signs every 2xx `/n8n/*` reply,** with `inReplyTo` set to the request's nonce. n8n verifies the reply before using it (4.1.5, closure C4b).

### Which way of running is judged (my call)
- **One standard for every row: the production path is the build-output image.** `docs/production-note.md` already says so.
- `npm run build && npm run start` stays the local path for reviewers, and the README says which is which.
- This closes 13.4.1 through the image. 13.2.4 narrows only on the Convex backend's open egress to Clerk.

### Clerk's browser scripts (my call)
`@clerk/clerk-js` and Clerk's UI package aren't in `package-lock.json`. CI therefore fetches the npm tarballs of the exact pinned versions, Syft adds them to the SBOM, and Grype scans them with the rest.

## Work breakdown
### PR 1: test stack, secrets split, the five L1 rows
- **U1, the separate test stack.**
  - Cherry-pick WIP commit `4c22d76` (from branch `worktree-agent-a2c49ea5a84958852`). It applies to `master` with no conflicts (checked with `git merge-tree`, 2026-12-06).
  - Then make its two failing tests pass, and finish the rest of U1: the reminder-line E2E test, the README step, `connections.md`, and the live check that the dev stack's row counts don't change across a full test run.
- **Split compose's secrets out of the root `.env` that Next.js loads (13.3.2).**
  - Design it with U1, because both change `gen-secrets.sh`, `setup-automation.sh` and the integration helpers.
  - Also move the Convex admin key out of every file Next.js loads, so only operator-run CLI commands hold it (15.2.5).
  - Also stop keeping the HMAC keys on the host once setup has installed them (11.1.1).
- **C7b:** the build-output image serves the app; its `/` answers 500 today (13.4.1).
- **The ended-session list and `SignOut`** (7.4.1).
- **`users.ensure` refuses to reactivate an operator-anonymized row** (carry 38, `anonymizedBy`), plus the signed admin assertion (7.4.2).
  - `removeListing` and `setTrustedLender` are still called straight from the browser. They move behind server actions, so every admin mutation takes the assertion.
- **C11:** the session-end watcher, the MFA-setup sign-out link, a second tab and a ban, in Chromium, Firefox and WebKit (14.3.1, D11).
- **C13 and the SBOM:**
  - Syft and Grype in CI, for the lockfile, every compose image and the pinned Clerk scripts. CI fails on the 15.1.1 deadlines, counted from the committed first-seen ledger (15.2.1, 15.1.2, 15.2.4).
  - A test shows the gate fails once an advisory is past its deadline.
  - Clerk's browser scripts pinned to exact versions (`NEXT_PUBLIC_CLERK_JS_VERSION`, `NEXT_PUBLIC_CLERK_UI_VERSION`).
  - A `convex codegen` drift check in the same workflow.
- **After PR 1 merges: U2, the wipe.** Re-confirm first. Print the counts before and after; every count after must be zero. Deployed functions and env names stay.

### PR 2: sessions and admin
- **D7 limits** through `users.heartbeat` (7.1.1, 7.3.1, 7.3.2).
  - Boundary tests at 29:59, 30:00, 11:59 h and 12:00 h.
  - A read-only user whose heartbeats keep arriving stays signed in.
  - A hidden tab with no heartbeat is refused after 30 min.
- **D6:** a capacity-1 bucket per user that refills each second, on every state-changing mutation (2.4.2).
- **The second-factor claim** (6.3.4, 10.3.4; 6.3.3 narrows to the hardware-factor half).
  1. Read Clerk's session-token customization docs.
  2. Get the owner's yes, make the dashboard change, then probe what reaches Convex.
  3. If a scalar claim arrives, require it in `isActiveSession` and move the integration helper to ticket plus TOTP (R21).
- **Admin step-up** (7.5.3; 8.4.2 narrows: device posture and contextual risk stay accepted, spec §6.3).
  - First, probe Clerk reverification for a TOTP-only user. P6 covered only a password user.
  - Then require it before the assertion is minted.
  - Abuse tests: replayed assertion, wrong op, wrong target, expired, other admin's assertion.
- **A rate limit on the admin server actions,** including the Clerk-ban retry (15.1.3; 15.2.2 narrows). This also fixes the unbounded log volume from id-shaped unknown ids.

### PR 3: signing v2 and n8n
- **Signing v2, as above** (11.2.2, 13.3.4; 13.2.1 narrows to the vendor-held keys).
- **C4b** (4.1.5, 15.4.2):
  - signed replies;
  - the overdue workflow loops one loan at a time (claim, send, then sent or failed; R70);
  - the claim reply carries the address n8n mails (R78).
- **Short timeouts on synchronous calls** (13.1.3): Convex to n8n (60 s today), n8n's HTTP nodes (300 s today), and the Next server's Clerk and Convex calls (none today).
- **Connection maxima** for n8n runs, Postgres and SMTP, written into compose and pinned by `connections.test.ts` (13.1.2, 13.2.6). Convex's own limit is recorded as its vendor default.
- **Remove the overdue workflow's test Manual Trigger** (15.2.3 narrows to Mailpit being a dev tool).
- **Carried minors:**
  - cheaper refusals on `/n8n/*`, and a bounded `noOpenActivity`;
  - key the `/` limiter on the hop our own proxy appends, not the client-set first `x-forwarded-for` hop;
  - (the C6b minors N1–N3 moved to PR 1's secrets split, which edits the same scripts).

### PR 4: logging and data
- **C3:** `POST /api/client-error`, name and digest only (16.3.4, 16.5.4).
- **CSP violation reporting:** a `report-to` endpoint that logs one encoded, rate-limited line per violation (3.4.7).
- **A log line for the proxy's extension 404s,** and for `TRACE`, or `TRACE` recorded as a Next residual (16.3.3).
- **D16:** email- and phone-shaped text in admin reasons is redacted at write time (16.2.5 narrows to Convex's validator echo).
- **D17:** retention writes one `users.erasure_pending` event, which the admin health view lists (14.2.7 narrows to the manual Clerk step).
- **D14 reopened:** n8n saves no data for failed runs (14.2.6). Probe first that the error workflow still fires and records the failure.
- **Crypto:**
  - document what n8n's internal keys and Convex's `INSTANCE_SECRET` protect, from a read of the running images (11.1.2);
  - extend the crypto discovery check to compose and YAML, and to the crypto libraries the SBOM lists (11.1.3).
- **Carried minors:**
  - the Playwright CSP guard reads after `close()` with no flush;
  - the `.env` leak check that never runs in CI;
  - Convex's query-cache purge rules recorded for 14.2.2.

### PR 5: protocol probes
- **C10:**
  - request smuggling against `next start`, Convex :3211 and n8n's webhook (4.2.1, 4.2.2);
  - CR, LF and control characters in the n8n and Next log paths (16.4.1 narrows to Convex's echo);
  - fairness: one user floods while another's p95 stays under 2× its baseline (15.4.4).
- **D9 reopened:** a throwaway Convex whose JWKS issuer serves a bad certificate must be refused, with a valid issuer accepted in the same run (12.3.2).
- **Egress (13.2.4):** probe whether the Convex backend honours a proxy, and record the answer. No forward-proxy image is added: stock Caddy has none, and the row narrows either way (my call).
- **Carried minors:**
  - pace Clerk sign-ins across Playwright workers;
  - present the Google-state probe's callback without a page;
  - E2E requests to `/` share the limiter's "local" bucket.

### PR 6: UI part 2
U3 steps 3–5 of `docs/superpowers/plans/2026-12-04-lendloop-ui-and-test-stack.md`:
- the remaining pages restyled, with the `SignOut` control in the shell;
- the request disclosure on browse cards;
- `tests/e2e/ui.spec.ts`: no horizontal scroll at 390 px, long names stay in their cards, empty states, visible focus, no `style` attributes;
- the contrast pairs listed in the report.

Start from the partial patch `.superpowers/sdd/2026-12-03-lendloop-layer3/ui-U3-part2-partial.patch`.

## Row outcomes (all 50)
"Close" means the expected outcome. A probe that shows the platform failing still ends the row as a verified `vendor` gap, which is a legitimate result, not a failure of Layer 4.

| Level | Expected to close | Expected to narrow (and why) |
|---|---|---|
| L1 (5) | 7.4.1, 7.4.2, 13.4.1, 14.3.1, 15.2.1 | none |
| L2 (27) | 4.2.1 (probe), 6.3.4 and 10.3.4 (if the claim works), 7.1.1, 7.3.1, 7.3.2, 11.1.1, 11.1.2, 11.2.2, 12.3.2 (probe), 13.3.2, 15.1.2, 15.1.3, 16.3.3, 16.3.4 | 6.3.3 (hardware factor), 6.6.2, 6.6.3 and 10.2.1 (need a real mailbox or real Google code, which the `+clerk_test` rule forbids; pre-launch checks), 13.2.1 (Clerk secret key and `N8N_ENCRYPTION_KEY` don't rotate on a schedule), 13.2.4 (Convex backend egress), 13.4.2 (hosting modes), 14.2.4 (encryption at rest and on hops), 15.2.2 (edge limits), 15.2.3 (Mailpit), 16.2.5 and 16.4.1 (Convex echo, D10) |
| L3 (18) | 2.4.2, 3.4.7, 4.1.5, 4.2.2 (probe), 7.5.3, 11.1.3, 13.1.2, 13.1.3, 13.2.6, 14.2.6, 15.2.4, 15.2.5, 15.4.2, 15.4.4 (probe), 16.5.4 | 8.4.2 (spec §6.3), 13.3.4 (`N8N_ENCRYPTION_KEY`, Clerk secret key), 14.2.7 (D17) |

In total, about 35 rows are expected to close and 15 to narrow. Rows marked "probe", or "if the claim works", may instead end as verified vendor gaps. 11.1.1, 11.1.3, 13.1.2 and 15.2.5 are the least certain closes; each narrows if its check falls short.

## Risks and probes that come first
- **The second-factor claim may not be expressible** in Clerk's session-token customization. It's probed at the start of PR 2, and the fallback is already decided.
- **Clerk reverification for a TOTP-only user is unproven** (P6). It's probed before step-up is built. If it fails, 7.5.3 stays a gap with that evidence.
- **The secrets split touches every script that reads `.env`,** plus the owner's live stack. It's developed on the test stack first, and applying it to `moonjelly` needs a dump and the owner's yes, as C6 did.
- **D7 could sign out active users** if the clock or the `sid` handling is wrong. The boundary tests above pin it.
- **Signed replies could break a live workflow.** An unsigned or tampered reply must stop the workflow loudly and reach the error workflow (integration test).
- **Turning off n8n's failed-run data could silence the error workflow.** It's probed before the change.
- **The image gate will likely go red within days of PR 1** (inferred, not scanned yet). Bumping images changes the live stack, so each bump runs integration on the test stack, then needs the owner's yes before `moonjelly` gets it.
- **Rotating `INSTANCE_SECRET` may lose Convex data or lock out the backend.** It runs on the throwaway test stack only, and a failure ends as documented evidence.

## Left to the builder
- Each PR's internal task order and file list, and whether PRs 4–6 run in parallel lanes. Merges stay sequential.
- The assertion's exact wire format, the overlap window's length and the maximum key age, as long as each is written in `secrets-and-rotation.md` and pinned by a test.
- The heartbeat transport, as long as it follows the C5b spec (visible tab only, written at most once a minute per `sid`).
- How Syft and Grype are installed in CI (pinned binaries or SHA-pinned actions) and the output formats.
- The exact timeout values, within "short", each with its reason in `connections.md`.
