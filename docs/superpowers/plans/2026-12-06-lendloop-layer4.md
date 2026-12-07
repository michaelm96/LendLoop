# LendLoop Layer 4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every ASVS gap a repo change can close. This file holds PR 1 in full (the test stack, the secrets split, supply chain, and the five L1 rows), plus an index for PRs 2–6.

**Architecture:** PR 1 ships as two back-to-back PRs.
- **1a (infrastructure):** tests move to their own compose project, compose secrets leave every file Next.js loads, and CI gains an image and SBOM gate with an advisory ledger.
- **1b (the app's L1 rows):** the build-output image serves the app, Convex keeps a list of ended sessions, operator erasures can't be undone by signing in, admin mutations need a server-minted signed assertion, and every session end clears site data in three browsers.

PRs 2–6 each get their own plan, written right before they start against the merged code, because each builds on names PR 1 creates.

**Tech Stack:** Next.js 16.4.6, Convex 1.51.0 (self-hosted), Clerk (`@clerk/nextjs` 7.10.11), n8n, docker compose, Playwright, vitest with convex-test, Syft and Grype (CI binaries).

**Spec:** `docs/superpowers/specs/2026-12-06-lendloop-layer4-design.md` (approved 2026-12-06). Parked task specs it cites:
- `docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md` (C5a, C5b, C7, C11, C13);
- `docs/superpowers/plans/2026-12-04-lendloop-ui-and-test-stack.md` (U1, U2).

## Global Constraints
- **Secrets and accounts:**
  - Never print `.env*` contents, `secrets/` or `secrets-test/` contents, or any key.
  - Use `+clerk_test` users only.
  - No Clerk dashboard change without the owner's per-action yes.
- **Git:**
  - Never push to `master`.
  - Each PR gets its own branch. `git rev-parse --abbrev-ref --symbolic-full-name '@{u}'` must print `origin/<branch>`.
    - PR 1a branches from `Michael/layer4-plan`, so the design and this plan ship as its first commits.
    - Every later PR branches from a fresh `origin/master`: `git checkout --detach origin/master`, then `git checkout -b <branch>`, then `git push -u origin <branch>`.
  - **Work only in a separate worktree,** never in `/Users/michael/orca/workspaces/LendLoop/moonjelly`.
    - That directory hosts the live `moonjelly` compose project (`docker compose ls` shows its `docker-compose.yml`), and the owner's :3001 dev server runs from it (checked 2026-12-06). Editing there changes the live stack's compose file and the running dev server.
    - Create the worktree with `superpowers:using-git-worktrees`, and copy `.env.local` into it at mode 600 for the shared Clerk keys. Never print it, and delete the copy when Layer 4 ends.
    - Put the main directory back on `master` before the owner's next dev-server restart.
  - Merge only on the owner's explicit yes, after an independent fresh review (security and test rigor) of the PR's final code.
- **Stacks:**
  - Never touch the `moonjelly` compose project while a PR is open, and never run `docker compose down -v` against it.
  - All E2E and integration runs go to `lendloop-test` once Task 1 lands.
- **Code:**
  - No new npm dependencies.
  - Syft and Grype are installed in CI from their releases, checked against published SHA-256 (the gitleaks step's pattern in `.github/workflows/ci.yml`).
  - Every action is pinned to a full commit SHA.
  - Strict nonce CSP: no `style=` attributes, no inline scripts.
  - No data-deleting function in `convex/` outside retention. Audit rows stay append-only.
- **Matrix:**
  - A row flips only on cited evidence (`path#needle`, or a probe result with its date).
  - A partly closed row keeps `gap`, its reason narrowed and its cause re-tagged.
  - Regenerate with `UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts`.
  - Docs never claim ASVS conformance. L1 is not met.
- **Suites per change:**
  - Unit and convex-test always.
  - Full Playwright for `app/`, `components/`, `proxy.ts`, `next.config.ts`.
  - `npm run test:integration` for Convex HTTP routes, `n8n/`, compose or scripts.
  - `npx convex deploy` to the test stack before either.
- **Environment:**
  - macOS bash 3.2: no `$(...)` heredocs.
  - The `rtk` hook rewrites `npx next`, vitest and similar; call `node node_modules/...` or `command` when output matters.
  - Ports: 3000 is E2E's, 3001 is the owner's dev server (run from the `master` checkout).
  - The test stack uses 13210/13211, 16791, 15678, 18025 and 13000.

## Review Focus
1. **The owner's `npm run build && npm run start` after an E2E run** must still point at the dev Convex. E2E builds into `.next-e2e`, and the `build` script's standalone `.env*` cleanup covers both dist dirs. Pinned in Task 1, Step 3.
2. **A test run started with the test stack down, or with only `.env.local` present,** refuses with a message containing `scripts/test-stack.sh up` and never reaches `127.0.0.1:3210`. Pinned in Task 1 (guard tests) and Task 2, Step 4.
3. **An admin who replays a captured assertion, edits the target id, or uses another admin's assertion** is refused. A legitimate double-click of "Suspend" gives one suspension and a clean `CONFLICT` on the second, not a 500. Pinned in Task 8, Steps 1 and 6.
4. **A user signed in on two tabs who signs out on one:**
   - the other tab ends on `/signed-out` with its storage cleared;
   - a token captured before sign-out is refused by Convex at once;
   - a user who signs back in gets a new `sid` and works normally.

   Pinned in Task 6, Step 6, and Task 9, Step 1.
5. **Legacy rows:** a users row anonymized before `anonymizedBy` existed is treated as operator-anonymized (refused, fail-safe). A Clerk token with no `sid` claim is refused. Pinned in Task 7, Step 1, and Task 6, Step 1.

---

## Part A: PR 1a, the test stack, secrets split and supply-chain gate
Branch: `Michael/layer4-1a-test-stack`.

### Task 1: Port the U1 work in progress onto master

**Files:**
- Cherry-pick `4c22d76` (from branch `worktree-agent-a2c49ea5a84958852`). It applies with no conflicts (`git merge-tree`, 2026-12-06). It brings:
  - `docker-compose.test.yml`, `scripts/test-stack.sh`, `tests/test-stack.ts`, `tests/unit/test-stack.test.ts`;
  - changes to `playwright.config.ts`, `vitest.integration.config.ts`, `next.config.ts`, `scripts/gen-secrets.sh`, `scripts/gen-automation-keys.sh`, `scripts/setup-automation.sh`, `scripts/smoke-infra.sh`, `tests/integration/helpers.ts`, both global setups, `.gitignore`, `.dockerignore`, `eslint.config.mjs`, `tsconfig.json`.
- Modify `README.md` (env-var section), `docs/security/crypto-inventory.md`, `tests/unit/test-stack.test.ts`, `package.json` (`build` script).

**Interfaces:**
- Produces:
  - `testStackProblem(env, hasEnvLocal): string | null`, `loadTestStack(): void` and `assertTestStackUp(suite: string): Promise<void>` in `tests/test-stack.ts`;
  - `TEST_STACK = { project: "lendloop-test", envLocal: ".env.test.local", composeFile: "docker-compose.yml:docker-compose.test.yml", envFile: ".env.test" }`.
  - Every later task's E2E or integration run goes through `loadTestStack()`.

- [ ] **Step 1:** Cherry-pick, then run `command node node_modules/vitest/vitest.mjs run tests/unit`. Expected: exactly these three failures (observed on a scratch cherry-pick, 2026-12-06):
  - `crypto-inventory.test.ts › every cryptographic call is in a docs/security/crypto-inventory.md row that cites its file`, reporting `scripts/test-stack.sh: openssl rand`;
  - `docs.test.ts › (d) the README's Environment variables section names every variable the repo reads`, reporting `NEXT_DIST_DIR`;
  - `test-stack.test.ts › next.config.ts maps NEXT_DIST_DIR to distDir, defaulting to .next`, failing with `Unknown variable dynamic import: ../../next.config.ts?with=…`.
- [ ] **Step 2:** Fix each at its cause:
  - add a `crypto-inventory.md` row citing `scripts/test-stack.sh` (it generates the n8n owner password and the test secrets with `openssl rand`);
  - add `NEXT_DIST_DIR` to the README env table ("E2E only: `.next-e2e`");
  - rewrite the `distDir` test to read `next.config.ts` with a static import plus `vi.stubEnv`/`vi.resetModules`, the way `tests/unit/next-config.test.ts` loads the config. Don't use a query-string dynamic import.
- [ ] **Step 3: Write the failing test** `build cleans the standalone env copy in whichever dist dir it built` in `tests/unit/test-stack.test.ts`. It asserts that `package.json`'s `build` script removes `${NEXT_DIST_DIR:-.next}/standalone/.env*`, not only `.next/…`. Run it and see it fail, then change `build` to `next build && rm -f "${NEXT_DIST_DIR:-.next}"/standalone/.env*`. Run it and see it pass.
- [ ] **Step 4:** Run `command node node_modules/vitest/vitest.mjs run`, `npm run lint`, `npm run typecheck` and `bash -n scripts/test-stack.sh`. Expected: all pass.
- [ ] **Step 5: Commit:** `feat: tests run on their own stack (lendloop-test), never on the dev stack (U1 port)`.

### Task 2: Bring the test stack up and prove the separation

**Files:**
- Modify `scripts/test-stack.sh` (as the live run needs), `tests/e2e/automation.spec.ts`, `README.md` (one step: `scripts/test-stack.sh up` before tests), `docs/security/connections.md` and its pins in `tests/unit/connections.test.ts` (the test stack's ports).

**Interfaces:**
- Consumes: Task 1's guard.
- Produces: a running `lendloop-test` project and `.env.test` and `.env.test.local` (gitignored, mode 600). Every later task runs its suites here.

- [ ] **Step 1:** Record the dev stack's row count for each table, read-only: `npx convex data <table>` against `127.0.0.1:3210` with the dev admin key, counting rows. Save the list to the ledger as `dev-counts-before`.
- [ ] **Step 2:** Run `scripts/test-stack.sh up`. It needs the n8n owner created through n8n's REST setup.
  - Expected: `scripts/test-stack.sh status` reports Convex, n8n and Mailpit answering on 13210, 15678 and 18025.
  - Then run `scripts/test-stack.sh up` again. Expected: a no-op ("already up"), with no secrets regenerated (compare the files' mtimes).
- [ ] **Step 3: Write the reminder-line E2E test** `an overdue loan's borrower sees "Reminder sent to borrower" on My requests after the overdue workflow runs` in `tests/e2e/automation.spec.ts`:
  - Make the loan overdue the way `tests/integration/automation.int.test.ts` does, through the test stack's admin key.
  - Run the real overdue workflow.
  - Assert `rowShows(borrowerPage, "/requests", tool, "Reminder sent to borrower")`.
  - The test calls `testStackProblem(process.env, true)` first and fails if it is non-null.
- [ ] **Step 4: Guard checks, live.**
  1. With `.env.test.local` moved aside, run `npm run test:integration`. Expected: it exits non-zero, saying `refusing to run: no .env.test.local … scripts/test-stack.sh up`.
  2. Stop the test stack, then run `npm run test:e2e -- --list`. Expected: refused, naming `scripts/test-stack.sh up`.
  3. Restore both.
- [ ] **Step 5:** Run `npm run test:integration`, then the full `npm run test:e2e`. Expected: all pass (integration 26 plus any new tests; Playwright 68 passed and the 1 opt-in skip).
- [ ] **Step 6:** Count the dev stack's rows again. Expected: **identical** to `dev-counts-before`. Put both lists in the PR description.
- [ ] **Step 7: Commit:** `test: test stack live; reminder line in the browser; README step`.

### Task 3: Compose secrets and the admin key leave every file Next.js loads (13.3.2, 15.2.5, 11.1.1)

**Files:**
- Modify:
  - `scripts/gen-secrets.sh`, `scripts/gen-automation-keys.sh`, `scripts/setup-automation.sh`, `scripts/check-secret-files.sh`, `scripts/smoke-infra.sh`, `scripts/test-stack.sh`, `scripts/migrate-c6.sh` (read-path only), `tests/integration/helpers.ts`, `tests/e2e/global-setup.ts`;
  - `docker-compose.yml` (header comment), `.env.example` (renamed), `.env.local.example`, `.gitignore`, `README.md` §2 and the env table;
  - `docs/security/secrets-and-rotation.md`, `tests/security/asvs-matrix.ts`.
- Create: `scripts/migrate-env-split.sh`, `tests/unit/env-split.test.ts`.

**Interfaces:**
- Produces two files:
  - **`secrets/compose.env`** (mode 600, gitignored) holds every compose interpolation value that was in `.env`: `INSTANCE_NAME`, `INSTANCE_SECRET`, `POSTGRES_PASSWORD`, `POSTGRES_SUPERUSER_PASSWORD`, `MAILPIT_UI_PASSWORD`, `MAILPIT_UI_AUTH` and the HMAC keys while setup needs them.
  - **`secrets/convex-admin.env`** (mode 600) holds `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` for operator CLI calls.
- **Mechanism, decided:** the root `.env` keeps only `COMPOSE_ENV_FILES=secrets/compose.env` (no secret).
  - Step 1's probe confirms that docker compose honours that variable from `.env`.
  - If it doesn't, the fallback is a committed `scripts/compose` wrapper that passes `--env-file secrets/compose.env`, and the README uses it everywhere.
- Every script that calls `npx convex` loads `secrets/convex-admin.env` itself.
- The test stack mirrors this: `secrets-test/compose.env` and `secrets-test/convex-admin.env`, with `LENDLOOP_ENV_FILE` pointing at the former.

- [ ] **Step 1: Probe:**
  1. In a throwaway compose project `-p lendloop-envprobe`, write a `.env` holding only `COMPOSE_ENV_FILES=probe.env`, plus a `probe.env` with one variable that a service's `environment` interpolates.
  2. Run `docker compose -p lendloop-envprobe config`, and check the value appears.
  3. Remove the probe project.

  Record the answer in the ledger. It picks the mechanism above.
- [ ] **Step 2: Write the failing tests** in `tests/unit/env-split.test.ts`:
  - `no compose secret name appears in any file Next.js loads`: for each of `.env.example`, `.env.local.example`, and the files `gen-secrets.sh` writes in a temp dir (run it with `LENDLOOP_SECRETS_DIR` and `LENDLOOP_ENV_FILE` pointed there), none of the six compose names above, `CONVEX_SELF_HOSTED_ADMIN_KEY` or `N8N_TO_CONVEX_*`/`CONVEX_TO_N8N_*` occurs in `.env`, `.env.local`, `.env.production*` or `.env.development*`;
  - `gen-secrets writes secrets/compose.env and secrets/convex-admin.env at mode 600`;
  - `setup-automation removes the HMAC keys from the host after installing them on the dev stack, and keeps them on the test stack` (assert on the script's behaviour with a stubbed `npx` and `curl` on `PATH`, the way `tests/unit/setup-automation.test.ts` stubs them);
  - `re-running setup on the dev stack with no keys on the host generates a fresh pair and installs it on both sides in the same run` (Convex env and n8n credential both receive the new `LENDLOOP_C2N_KEY` and `LENDLOOP_N2C_KEY`; neither side is left on the old pair). First grep `scripts/` and `tests/` for every reader of those two names and their `_KEY_ID`s (today: `gen-automation-keys.sh`, `setup-automation.sh`, `tests/integration/helpers.ts`), and give each a source that still works;
  - `every script that runs npx convex loads secrets/convex-admin.env` (grep `scripts/*.sh`).
- [ ] **Step 3:** Run them. Expected: FAIL.
- [ ] **Step 4:** Implement across the files listed.
  - Keep each script's existing refusals: missing file, wrong mode, `KEY: value` form (C6b minor N2), and newline stripping (N1).
  - Fold in the README's "dump first" line (C6b minor N3).
- [ ] **Step 5:** Run the unit suite. Then `scripts/test-stack.sh down`, delete `secrets-test/` and `.env.test*`, and `scripts/test-stack.sh up` from scratch. Then run `npm run test:integration` and the full `npm run test:e2e`. Expected: all pass.
- [ ] **Step 6: Write `scripts/migrate-env-split.sh` for the owner's stack.** It refuses without `--yes`. When run, it:
  1. backs up `.env` and `.env.local` to `backups/` (mode 600);
  2. moves the values into `secrets/compose.env` and `secrets/convex-admin.env`;
  3. rewrites `.env` to the single `COMPOSE_ENV_FILES` line;
  4. runs `docker compose config -q`;
  5. never recreates containers (no value changes).

  Test it in `tests/unit/env-split.test.ts` against a temp copy. **Don't run it on `moonjelly`.** That runs after merge, with the owner's yes.
- [ ] **Step 7:** Update rows 13.3.2, 15.2.5 and 11.1.1, with evidence `tests/unit/env-split.test.ts#<test title>`.
  - 15.2.5's reason keeps "the admin key runs anything" as Convex's design (vendor), and closes the "Next.js holds it" part.
  - Regenerate the matrix.
- [ ] **Step 8: Commit:** `feat: compose secrets and the Convex admin key out of every file Next.js loads`.

### Task 4: Image and SBOM gate with an advisory ledger (15.2.1, 15.1.2, 15.2.4)

**Files:**
- Create:
  - `security/advisories.json`;
  - `scripts/advisory-gate.mjs`;
  - `scripts/clerk-script-versions.mjs`;
  - `tests/unit/advisory-gate.test.ts`.
- Modify:
  - `.github/workflows/ci.yml` (new job `supply-chain`; a `convex codegen` drift step in `checks`);
  - `app/layout.tsx` (Clerk script version props);
  - `.env.local.example` and README env table (`NEXT_PUBLIC_CLERK_JS_VERSION`, `NEXT_PUBLIC_CLERK_UI_VERSION`);
  - `docs/security/risky-components.md`, `tests/security/asvs-matrix.ts`.

**Interfaces:**
- `security/advisories.json`:
  ```json
  { "advisories": [ { "id": "CVE-…", "component": "<purl>", "severity": "High", "firstSeen": "YYYY-MM-DD", "exception": null } ] }
  ```
  `exception` is `null` or `{ "reason": string, "vendor": string, "until": "YYYY-MM-DD" }`.
- `scripts/advisory-gate.mjs <grype.json…> --ledger security/advisories.json --today YYYY-MM-DD` exits 0 or 1, printing one line per problem. `--today` defaults to the UTC date. It is a pure function `gate(findings, ledger, today) → problems[]`, exported for the test.
- Deadlines come from `risky-components.md`: Critical 3 days, High 7, Medium (Moderate) 30, Low, Negligible and Unknown 90.

- [ ] **Step 1: Write the failing tests** in `tests/unit/advisory-gate.test.ts`, calling `gate()`:
  - `an advisory missing from the ledger fails, naming the id, component and "add it with firstSeen = today"`;
  - `a High first seen 7 days ago passes, and 8 days ago fails`;
  - `a Critical first seen 3 days ago passes, and 4 days ago fails`;
  - `a Medium at 30 days passes, and at 31 fails`;
  - `an expired exception fails; an unexpired one passes`;
  - `a ledger entry no longer found passes` (fixed upstream), and is listed as "can be removed";
  - `an exception without reason, vendor or until is refused as a malformed ledger`.
- [ ] **Step 2:** Run them. Expected: FAIL (`gate` not defined).
- [ ] **Step 3:** Implement `gate` and the CLI in `scripts/advisory-gate.mjs` (Node built-ins only).
- [ ] **Step 4: The CI job `supply-chain`.**
  1. Install Syft and Grype from their GitHub releases, each checked against its published SHA-256 (the gitleaks pattern).
  2. Run `syft scan file:package-lock.json -o cyclonedx-json`.
  3. For each `image:` in `docker-compose.yml` (pinned by digest), and each `FROM` in `Dockerfile` (the `app` service uses `build:`, so its base image isn't an `image:` line), run `syft scan <image>`. A test in `tests/unit/advisory-gate.test.ts` checks that the job's image list equals the compose `image:` lines plus the Dockerfile's `FROM` lines.
  4. Fetch the pinned Clerk tarballs with `npm pack @clerk/clerk-js@$NEXT_PUBLIC_CLERK_JS_VERSION` and the UI package, the versions read by `scripts/clerk-script-versions.mjs` from `.env.local.example`. Run `syft scan` on each extracted tarball.
  5. Run `grype sbom:<file> -o json` on each SBOM, then `node scripts/advisory-gate.mjs`.
  6. Upload the SBOMs as a workflow artifact.

  The job runs on the same triggers as `audit`, weekly included.
- [ ] **Step 5: Clerk pins.** First check that `@clerk/nextjs` 7.10.11 reads `NEXT_PUBLIC_CLERK_JS_VERSION` and `NEXT_PUBLIC_CLERK_UI_VERSION` (grep `node_modules/@clerk/nextjs/dist`).
  - If it reads both, set them in `.env.local.example`, to the versions the app loads today. Read those from the script URL in a live page's HTML on the test stack.
  - If it doesn't, pass them as `ClerkProvider` props in `app/layout.tsx`, whichever names the installed version exports.
- [ ] **Step 6: Codegen drift.** Add a step to `checks`: run `npx convex codegen --typecheck disable`, then `git diff --exit-code convex/_generated`.
  - Check `npx convex codegen --help` for an offline mode first. The rate-limiter component may make codegen need a deployment.
  - If it does, run the drift check in the pre-merge live run instead (the README's Tests section and A-close Step 1), against the test stack, and say so in the CI comment.
- [ ] **Step 7: Seed the ledger.**
  - Run the job's commands locally (with Syft and Grype checked the same way, or in the CI run on the PR).
  - Add every finding with `firstSeen` = today.
  - For each Critical or High whose image has a patched digest **within the same major version**, bump the digest in `docker-compose.yml` (or the Dockerfile) in this task, then re-run Task 2, Step 5.
    - A fix that needs a new major (Postgres, n8n, Convex) needs a data migration and an owner decision. It gets a dated exception instead, and goes on the owner's list.
  - An advisory with no fixed version gets an exception naming the vendor, with `until` at most 30 days out.
  - List the bumps and exceptions in the PR description.
- [ ] **Step 8:** Run the unit suite. Push the branch, and confirm the `supply-chain` job passes on the PR. Then, on a scratch commit that drops one ledger entry, confirm the job fails, and drop that commit.
- [ ] **Step 9:** Update rows 15.2.1, 15.1.2 and 15.2.4 (evidence: the CI job and `tests/unit/advisory-gate.test.ts`).
  - 15.2.1's reason says the Clerk tarball scan matches advisories filed against those packages only, not code bundled inside them. Update `risky-components.md`: detection is now per run, and the deadlines count from the ledger. Regenerate.
- [ ] **Step 10: Commit:** `feat: SBOM and image scan gate with an advisory ledger; Clerk scripts pinned; codegen drift check`.

### Task A-close: PR 1a review, merge and apply
- [ ] **Step 1:** Run the full suites on the test stack: unit, lint, typecheck, integration, Playwright. Record the counts.
- [ ] **Step 2:** Open the PR. Dispatch the independent review: security and test rigor, fresh reviewers, the spec plus the diff. Fix findings and repeat until clean.
- [ ] **Step 3:** Ask the owner to merge. (n8n 3.5.3, on n8n's next channel, alone fixes ws GHSA-37g9-w4hg-h9qr; the owner decided on 2026-12-07 to stay on 3.4.4 until 3.5.x is stable, so it stays an owner-deferred exception.) After the merge, ask for a yes to apply it to `moonjelly`. With the yes:
  1. take a `pg_dump` to `backups/`;
  2. run `scripts/migrate-env-split.sh --yes`;
  3. if Task 4 bumped any digest, run `docker compose pull <services>` and `docker compose up -d --force-recreate <services>` for those services only;
  4. run `scripts/smoke-infra.sh`, then `scripts/setup-automation.sh` if the HMAC keys need re-installing. Expected: all pass.
- [ ] **Step 4: U2, the wipe.** Re-confirm with the owner first: it can't be undone, and the approval dates from 2026-12-04. With the yes:
  1. print the dev stack's per-table counts and its Convex env var **count** (names never needed);
  2. empty every table with `npx convex import --replace-all` and an empty snapshot naming each table (check `--help` first), adding no code to `convex/`;
  3. print the counts again. Expected: every table 0, env var count unchanged, `tools.listPublic` returns `[]`, and `/` on :3001 shows the empty state (screenshot).

---

## Part B: PR 1b, the five L1 rows
Branch: `Michael/layer4-1b-l1-rows`, from `origin/master` after PR 1a merges. By the owner's decision (2026-12-07), PR 1b was built on the PR 1a branch instead.

### Task 5: The build-output image serves the app (13.4.1)

**Files:**
- Modify:
  - `app/page.tsx`, `app/(signed-in)/admin/actions.ts` (every `fetchQuery`/`fetchMutation` call);
  - `docker-compose.yml` (service `app`: `CONVEX_SERVER_URL: http://convex-backend:3210`, network `default`), `docker-compose.test.yml`;
  - `tests/test-stack.ts` (`CONVEX_SERVER_URL` in `DEV_PORTS`, dev port 3210), `scripts/test-stack.sh`;
  - `README.md` and `docs/production-note.md` (the production path is the image; `npm run start` is the local reviewer path);
  - `Dockerfile` (the runtime stage drops npm and corepack), `.github/workflows/ci.yml` (`supply-chain` scans the built runtime stage), `security/advisories.json`, `docs/security/risky-components.md`;
  - `tests/security/asvs-matrix.ts`.
- Create: `lib/convexServer.ts`.
- Test: `tests/unit/convex-server.test.ts`, `tests/unit/dockerfile.test.ts`, `tests/unit/advisory-gate.test.ts`.

**Interfaces:**
- Produces: `convexServerOptions(token?: string): { url: string; token?: string }` in `lib/convexServer.ts`. It returns `url: process.env.CONVEX_SERVER_URL ?? process.env.NEXT_PUBLIC_CONVEX_URL`. Every server-side Convex call passes it as the third argument.

- [ ] **Step 1: Write the failing tests:**
  - `convexServerOptions prefers CONVEX_SERVER_URL and falls back to NEXT_PUBLIC_CONVEX_URL`;
  - `no server file calls fetchQuery or fetchMutation without convexServerOptions` (grep `app/`, `lib/`).
- [ ] **Step 2:** Run them. Expected: FAIL. Implement, run them again, and expect PASS.
- [ ] **Step 3: The app's runtime has no npm or corepack, and CI scans the built runtime stage beside the node base image (15.2.1).** The app never runs them, and their bundled packages hold the ledger's owner-deferred node-image exceptions (1 critical, 32 high on 2026-12-06).
  1. `Dockerfile`: name the final stage (`FROM node:…@sha256:… AS runtime`) and, before its `USER node`, remove `/usr/local/lib/node_modules/{npm,corepack}` and the `npm`, `npx` and `corepack` links in `/usr/local/bin`. `tests/unit/dockerfile.test.ts` asserts the removal and allows that one `RUN` in the final stage. Syft scans the squashed filesystem, so this clears the runtime and its scan, but the bytes stay in the base layers: the docs say "the app's runtime has no npm", never "the image contains no npm".
  2. `supply-chain`: keep the node base digest in `IMAGES` (the build stage still runs its npm, `tar` 7.5.22 included, during `npm ci`), and scan the built runtime stage beside it: `docker build --target runtime -t lendloop-app-runtime .` (dummy public build args), then `./syft -c security/syft.yaml scan docker:lendloop-app-runtime -o cyclonedx-json=sbom/image-app-runtime.cdx.json`, the one stated exception to "from the registry, not a Docker daemon". The gate counts it as an image (`--images "$IMAGES lendloop-app-runtime"`), so its OS-component and distro checks apply. In `tests/unit/advisory-gate.test.ts`, the exact-scan-lines filter also captures `docker build` lines and pins both new lines; the image-list test stays as it is.
  3. Triage what the runtime stage's scan adds (Next's standalone `node_modules`, `next/dist/compiled`) into `security/advisories.json`.
  4. The 33 node-image npm entries stay: the base image's scan still finds them. They become build stage only (npm runs only while the image builds), vendor-pending on the npm that Node and its Docker official image ship, no longer owner-deferred. Of the 21 `tar@7.5.22` entries (20 excepted), the n8n and Convex copies stay vendor-pending as they are. Then update 15.2.1 (still `gap` while ws GHSA-37g9-w4hg-h9qr waits on the owner) and `risky-components.md`.
- [ ] **Step 4: Live check.**
  1. Build the image with `docker compose -p lendloop-test --profile app build app`, then start it.
  2. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:13000/` must print `200`.
  3. Run Playwright once with `baseURL` `http://127.0.0.1:13000` (`PLAYWRIGHT_BASE_URL`, read in `playwright.config.ts`, with `webServer` skipped when set).
  4. Expected: the full suite passes against the image. Record the counts.
- [ ] **Step 5:** Update 13.4.1 (evidence: `Dockerfile`, `tests/unit/dockerfile.test.ts#<final stage title>`, the image run's date and counts) and 13.4.2's reason. Regenerate.
- [ ] **Step 6: Commit:** `fix: the app image reaches Convex from inside compose (C7b)`.

### Task 6: An ended-session list at Convex, and a SignOut control (7.4.1)

**Files:**
- Modify:
  - `convex/schema.ts`;
  - `convex/lib/authz.ts` (`resolveCaller`, `isActiveSession`), `convex/lib/functions.ts` (`identityMutation` refuses ended sessions too, except for `users.endSession`, which must stay idempotent), `convex/users.ts`, `convex/lib/retention.ts` and `convex/retention.ts`;
  - `app/(signed-in)/layout.tsx`, `components/EnsureUser.tsx`;
  - `tests/authz/matrix.ts` (regenerate `docs/security/authorization.md`), `tests/e2e/signout.spec.ts`, `docs/security/sessions.md`, `tests/security/asvs-matrix.ts`;
  - `docs/security/data-classification.md` (the `sessions` table) and `docs/security/logging-inventory.md` (the `session_ended` and `no_sid` deny reasons);
  - **the test identities:**
    - `tests/convex/setup.ts` (its fixed identities, `user_owner`, `user_other` and `user_admin`, have no `sid`), and `tests/convex/probe.ts`, plus the authz matrix harness: every identity gets a stable `sid`, or nearly every convex-test fails on `no_sid`;
    - `tests/integration/helpers.ts`: confirm its Backend-API tokens carry `sid` (the C1 probe suggests they do), and fail loudly if not.
- Create: `components/SignOut.tsx`.
- Test: `tests/convex/sessions.test.ts`.

**Interfaces:**
- **Table `sessions`:** `{ sid: string, userId: Id<"users">, firstSeenAt: number, lastActiveAt: number, endedAt?: number }`, with indexes `by_sid ["sid"]` and `by_user ["userId", "endedAt"]`.
  - `firstSeenAt` and `lastActiveAt` are written now and used by PR 2's limits.
- **`users.ensure`** upserts the caller's `sid` row.
- **`users.endSession`:** an `identityMutation`, args `{}`. It sets `endedAt = now` on the caller's `sid` row (inserting one if missing) and returns `null`. It is idempotent.
- **`endSessionsOf(db, userId, now)`** in `convex/lib/cascade.ts` ends every open row of a user. Task 8 uses it.
- **`resolveCaller`** throws `AppError("UNAUTHENTICATED", "session_ended")` when the `sid` row has `endedAt`. It throws `AppError("UNAUTHENTICATED", "no_sid")` when the identity has no string `sid`.
- **`<SignOut />`** calls `useMutation(api.users.endSession)`, then `useClerk().signOut({ redirectUrl: "/signed-out" })`. Its accessible name is "Sign out". If `endSession` fails, it still signs out, and it logs nothing client-side.
- **Retention** deletes `sessions` rows with `endedAt` older than 1 day, or `lastActiveAt` older than 8 days (Clerk's 7-day lifetime plus a day), at `RETENTION.perTable`.

- [ ] **Step 1: Write the failing tests** in `tests/convex/sessions.test.ts`:
  - `ensure records the sid with firstSeenAt and lastActiveAt = now`;
  - `endSession sets endedAt, and a second call is a no-op`;
  - `a query or mutation from an ended sid is refused UNAUTHENTICATED with reason session_ended, and the deny is logged`;
  - `another sid of the same user keeps working after one sid ends` (the two-tabs-two-devices case);
  - `an identity with no sid is refused UNAUTHENTICATED no_sid` (positive control: the same identity with a `sid` is accepted);
  - `retention deletes an ended row after 1 day and an idle row after 8 days, and keeps a fresh one`.
- [ ] **Step 2:** Run `command node node_modules/vitest/vitest.mjs run tests/convex/sessions.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the schema, functions, retention and `SignOut`.
  - Hide `UserButton`'s own sign-out item. First check whether `@clerk/nextjs` 7.10.11's `UserButton` appearance has an element key for that menu item.
  - If it doesn't, replace `UserButton` with an account link (`/user` via Clerk's `UserProfile`, or Clerk's `openUserProfile`) plus `<SignOut />`.
  - Swap `EnsureUser`'s suspended-panel `SignOutButton` for `<SignOut />`.
- [ ] **Step 4:** Add `users.endSession` to `tests/authz/matrix.ts`, then regenerate. Expected: the authz completeness test passes.
- [ ] **Step 5:** Deploy to the test stack. Run the unit and convex-test suites. Expected: PASS.
- [ ] **Step 6: E2E tests** in `tests/e2e/signout.spec.ts`:
  - `a token captured before sign-out is refused by Convex at once`. Capture with `window.Clerk.session.getToken({ template: undefined })`, sign out with the new control, then call a user query over HTTP with that token within 5 s. Expected: `UNAUTHENTICATED`. Positive control: the same call before sign-out succeeds.
  - `signing back in after sign-out gives a working session`.

  Update existing selectors to the "Sign out" control, and give the reason in the commit.
- [ ] **Step 7:** Run the full Playwright suite on the test stack. Expected: PASS.
- [ ] **Step 8:** Update 7.4.1 and `sessions.md`, then regenerate.
- [ ] **Step 9: Commit:** `feat: ended-session list at Convex and a custom sign-out (C5b part 1)`.

### Task 7: Operator erasure can't be undone by signing in (7.4.2, part 1)

**Files:**
- Modify `convex/schema.ts` (`anonymizedBy`), `convex/lib/cascade.ts` (`anonymizeAccount`), `convex/users.ts` (`ensure`), `README.md` §5, `docs/security/data-classification.md`.
- Test: `tests/convex/users.test.ts`, `tests/convex/retention.test.ts`.

**Interfaces:**
- `users.anonymizedBy?: "operator" | "retention"`.
- `anonymizeAccount(db, userId, c)` sets it from `c.actor`: `"operator"` gives `"operator"`, `"system"` gives `"retention"`.
- `ensure` on an anonymized row:
  - reactivates only when `anonymizedBy === "retention"`, as today;
  - otherwise, `"operator"` or undefined, it returns `{ ok: false, code: "NOT_PROVISIONED" }`, writes no patch, logs `authz.deny` with reason `operator_erased`, and writes an audit row (`action: "users.ensure"`, `decision: "deny"`).

- [ ] **Step 1: Write the failing tests:**
  - `ensure refuses a row the operator anonymized and leaves it unchanged`;
  - `ensure refuses a legacy anonymized row with no anonymizedBy` (fail-safe);
  - `ensure reactivates a retention-anonymized row as a plain, untrusted user` (existing behaviour, now requiring `anonymizedBy: "retention"`);
  - `anonymizeUser sets anonymizedBy operator; retention sets retention`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement, run again, expect PASS.
- [ ] **Step 3: Commit:** `fix: operator erasure can't be undone by signing in (carry 38)`.

### Task 8: A signed admin assertion; every admin mutation behind a server action (7.4.2, part 2)

**Files:**
- Create:
  - `convex/lib/assertion.ts`;
  - `app/(signed-in)/admin/assert.ts` (server-only minting);
  - `tests/unit/assertion.test.ts`.
- Modify:
  - `convex/schema.ts` (table `adminNonces`), `convex/lib/functions.ts` (`adminMutation`), `convex/admin.ts`, `convex/lib/cascade.ts` (`suspendAccount` calls `endSessionsOf`), `convex/retention.ts` (purge expired nonces);
  - `app/(signed-in)/admin/actions.ts` (add `removeListingAction` and `setTrustedLenderAction`; every action mints);
  - `app/(signed-in)/admin/page.tsx` (calls the actions, not `useMutation(api.admin.*)`);
  - `scripts/gen-secrets.sh`, `scripts/setup-automation.sh`, `scripts/test-stack.sh` (generate `ADMIN_ASSERTION_KEY`, set it in the Convex env and the server env);
  - `.env.local.example` (`ADMIN_ASSERTION_KEY`, server-only), `tests/unit/env-split.test.ts`;
  - `docs/security/crypto-inventory.md`, `docs/security/secrets-and-rotation.md`, `tests/authz/matrix.ts`;
  - `docs/security/data-classification.md` (`adminNonces`), `docs/security/logging-inventory.md` (the `assertion_*` deny reasons).
- Test: `tests/convex/admin.test.ts`, `tests/convex/wrappers.test.ts`, `tests/e2e/flows.spec.ts`.

**Interfaces:**
- `convex/lib/assertion.ts` (Web Crypto only, shared by Next and Convex):
  - `type AdminAssertion = { v: 1; keyId: "adm-1"; action: string; argsHash: string; sub: string; nonce: string; exp: number }`
  - `argsHash(args: Record<string, unknown>): Promise<string>`: the SHA-256 hex of `JSON.stringify` with keys sorted recursively, without the `assertion` key.
  - `mintAssertion(key: string, a: Omit<AdminAssertion, "v" | "keyId" | "nonce" | "exp">, now: number): Promise<string>` returns `base64url(json) + "." + hmacHex`. `exp = now + 60_000`.
  - `verifyAssertion(key, token, expect: { action, argsHash, sub }, now): Promise<{ ok: true; nonce: string; exp: number } | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "mismatch" }>`. It uses `crypto.subtle.verify` from `convex/lib/signing.ts`'s helpers, never `===` on hex.
- `adminMutation` adds `assertion: v.string()` to every admin mutation's args.
  - After `assertAdmin`, it verifies with `process.env.ADMIN_ASSERTION_KEY`. An empty key fails closed.
  - It then inserts the nonce into `adminNonces { nonce, exp }` (`by_nonce`), refusing a seen one.
  - Failures deny `FORBIDDEN` with reason `assertion_<reason>` or `assertion_replayed`, through the existing audited deny path.
  - Admin queries are unchanged.
- `mintFor(action: string, args: Record<string, unknown>): Promise<string>` in `app/(signed-in)/admin/assert.ts` reads `ADMIN_ASSERTION_KEY` and `auth().userId` (as `sub`). It starts with `import "server-only"` if the installed Next resolves it; otherwise it relies on the `"use server"` file boundary, with a test that no client component imports it.
- `suspendAccount` calls `endSessionsOf(db, u._id, c.now)` from Task 6.

- [ ] **Step 1: Write the failing tests:**
  - **`tests/unit/assertion.test.ts`:**
    - round trip;
    - one changed byte in the payload is `bad_signature`;
    - `exp` in the past is `expired`;
    - the wrong action, argsHash or sub is `mismatch`;
    - garbage is `malformed`;
    - an empty key never verifies;
    - `argsHash` ignores key order and the `assertion` key.
  - **`tests/convex/admin.test.ts` and `wrappers.test.ts`:**
    - `an admin mutation without a valid assertion is refused FORBIDDEN and audited` (positive control: the same call with a minted assertion succeeds);
    - `a replayed assertion is refused assertion_replayed`;
    - `an assertion for another target, action or admin is refused mismatch`;
    - `suspension ends every open session of the target`, then a call from the target's `sid` is `UNAUTHENTICATED session_ended`;
    - `retention purges expired adminNonces`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement, run again, expect PASS.
- [ ] **Step 3:** Update `tests/authz/matrix.ts` (admin mutations now take `assertion`; the "admin without an assertion" column is deny), then regenerate.
- [ ] **Step 4:** Update the scripts and env for `ADMIN_ASSERTION_KEY`. Extend `env-split.test.ts`: the key is in the server env file and the Convex env, never `NEXT_PUBLIC_*`.
- [ ] **Step 5:** Deploy to the test stack, then run unit, convex-test and integration. Expected: PASS.
- [ ] **Step 6: E2E tests** in `tests/e2e/flows.spec.ts`:
  - The existing suspend, Trusted Lender and remove-listing flows pass through the server actions.
  - New: `an admin calling admin.suspendUser straight from the browser is refused`. Use `window.Clerk.session.getToken()` and an HTTP mutation call without an assertion. Expected: `FORBIDDEN`, and the target is not suspended.
  - New: `a double-clicked Suspend suspends once`. The second result is `CONFLICT`, with no 500 and no error page.
- [ ] **Step 7:** Run the full Playwright suite. Expected: PASS.
- [ ] **Step 8:** Update 7.4.2 (evidence: Tasks 7 and 8 tests, plus the C1 deletion probe) and `crypto-inventory.md`, then regenerate.
- [ ] **Step 9: Commit:** `feat: admin mutations need a server-minted single-use assertion; suspension ends sessions`.

### Task 9: Clear site data at every session end, in three browsers (14.3.1)

**Files:**
- Create `components/SessionEndWatcher.tsx`.
- Modify `app/layout.tsx`, `playwright.config.ts` (projects), `tests/e2e/signout.spec.ts`, `README.md` (Tests: `npx playwright install firefox webkit`), `tests/security/asvs-matrix.ts`.

**Interfaces:**
- `<SessionEndWatcher />` is a client component, mounted once inside `ClerkProvider`. When `useAuth()` goes from `isSignedIn === true` to `false` and the path isn't `/signed-out`, it calls `window.location.replace("/signed-out")`. It never fires on first load while signed out.
- Playwright projects:
  - `chromium`: every spec;
  - `firefox` and `webkit`: `testMatch: /signout\.spec\.ts/` only (D11).

- [ ] **Step 1: Write the failing E2E tests** in `tests/e2e/signout.spec.ts`:
  - `signing out in one tab sends the other tab to /signed-out with storage cleared`;
  - `a ban sends the signed-in tab to /signed-out within one token refresh` (ban through the Backend API on a dedicated `+clerk_test` user, waiting up to 90 s);
  - `the MFA-setup page's sign-out link lands on /signed-out with storage cleared`;
  - existing menu and suspended-panel cases unchanged.

  "Storage cleared" means `localStorage.length === 0` and `sessionStorage.length === 0`, checked after the `/signed-out` load.
- [ ] **Step 2:** Run `npm run test:e2e -- signout --project=chromium`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement the watcher and the projects. Then run `npx playwright install firefox webkit`.
- [ ] **Step 4:** Run `npm run test:e2e -- signout` (all three projects), then the full suite. Expected: PASS in all three browsers.
  - If WebKit or Firefox can't honour `Clear-Site-Data` for a case, record the observed result. The row then keeps `gap`, narrowed to that browser, with the cause `vendor`. Don't skip the test: mark it `test.fail()` with the reason, so a fix upstream is noticed.
- [ ] **Step 5:** Update 14.3.1, then regenerate.
- [ ] **Step 6: Commit:** `feat: clear site data on every session end, in Chromium, Firefox and WebKit (C11)`.

### Task B-close: PR 1b review, merge and apply
- [ ] **Step 1:** Run the full suites on the test stack, and the image run from Task 5, Step 4. Record the counts. Check the matrix summary: L1 gaps should read 19, apart from any row a probe left as a verified vendor gap. Say which rows if so. 15.2.1 (L1) stays `gap` while the ws exception (n8n 3.5.3; the owner decided on 2026-12-07 to stay on 3.4.4 until 3.5.x is stable) or any node-image npm one stands, so L1 reads 20 until then.
- [ ] **Step 2:** Open the PR and run the independent review (security and test rigor; fresh reviewers; spec plus diff). Fix findings and repeat until clean.
- [ ] **Step 3:** Ask the owner to merge. After the merge, ask for a yes to apply it to `moonjelly`. With the yes:
  1. take a `pg_dump`;
  2. generate `ADMIN_ASSERTION_KEY` into the dev stack's files and the Convex env;
  3. run `npx convex deploy` against the dev stack;
  4. restart the owner's :3001 server, from `master`;
  5. open `/`, `/tools` and `/admin` in a browser, sign out from the new control, and take screenshots.
- [ ] **Step 4:** Update `tasks/todo.md` (Layer 4 items done, counts) and `.claude/session-state.md`.

---

## Index: PRs 2–6 (each gets its own plan before it starts)
Each plan is written against `master` after the previous PR merges, from the design's section of the same name. The design lists each PR's rows and carried minors.

| PR | Design section | Plan file (to write) | Starts after |
|---|---|---|---|
| 2 | "PR 2: sessions and admin" | `docs/superpowers/plans/YYYY-MM-DD-lendloop-layer4-pr2-sessions-admin.md` | PR 1b merged. The second-factor claim's dashboard change needs the owner's yes at that point. Carried from PR 1b (14.3.1, owner decision 2026-12-07): when Convex refuses a call because the session ended there while Clerk is still active, sign out and clear (`signOut(leaveSession)`), without signing out on a transient expired-token refusal; E2E: operator suspension, then the open tab's storage is empty. |
| 3 | "PR 3: signing v2 and n8n" | `…-layer4-pr3-signing.md` | PR 2 merged (the assertion key joins rotation) |
| 4 | "PR 4: logging and data" | `…-layer4-pr4-logging-data.md` | PR 3 merged. Carried from PR 1b (review M-1): retention deletes each sid's `endSession` rate-limit row with its session row; measure a 500-row sessions pass with limiter resets on the live backend first (a reverted attempt put 500 component calls in one transaction, unmeasured), and lower the step's batch if needed. |
| 5 | "PR 5: protocol probes" | `…-layer4-pr5-probes.md` | PR 4 merged |
| 6 | "PR 6: UI part 2" | `…-layer4-pr6-ui.md` | PR 5 merged (the owner moved it last, 2026-12-07) |

Layer 4 closes after PR 6, with a review section in `tasks/todo.md`:
- changes from the plan and why;
- rulings;
- final counts;
- the matrix summary, which states that L1 is not met.
