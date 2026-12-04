# LendLoop UI pass and test stack: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** tests never write to the dev stack again, the dev Convex data starts clean, and every page looks clean and minimal.

**Architecture:** E2E and integration runs move to their own compose project (`lendloop-test`, own ports and volumes), and a guard refuses any run that targets the dev Convex. After that lands, a one-off wipe empties the dev Convex tables. The UI is restyled in place with Tailwind 4, from the shared helpers in `lib/ui.ts` up through a new app shell.

**Tech Stack:** Next.js 16.4.6 (Turbopack), Tailwind 4, Convex self-hosted, n8n 3.4.1, docker compose, Playwright, vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-lendloop-ui-and-test-stack-design.md`

## Global Constraints
- No new dependencies.
- Shell is macOS bash 3.2: no `$(...)` heredocs.
- Never print `.env*` contents or secrets.
- Commit on `Michael/layer3-docs`, or in your worktree for lane B. Don't push. Leave the untracked `AGENTS.md` alone.
- Never use class-free inline `style=` attributes or inline scripts. The CSP stays strict and nonce-based.
- Never touch the `moonjelly` compose project's volumes. Never run `docker compose down -v` against it.
- Keep the accessible names and texts that E2E selectors use. If one must change, change its test in the same commit and say why.
- Port 3000 is the E2E run's. The owner's dev server uses 3001.

## Review Focus
1. **Tests run while the test stack is down, or with the dev `.env.local` loaded.** They must refuse with a message naming `scripts/test-stack.sh up`, never fall through to `127.0.0.1:3210`. Pinned in U1, Step 1.
2. **The owner runs `npm run build && npm run start` after an E2E run.** The production build must still point at the dev Convex: E2E builds into its own directory. Pinned in U1, Step 1.
3. **Zero tools after the wipe.** The home, browse, listings, requests and incoming pages each show a real empty state, not a blank area. Pinned in U3, Step 4.
4. **A 390 px wide phone, and long tool names (80 characters, no spaces).** No horizontal scroll, and no text overflows a card. Pinned in U3, Step 4.
5. **Dark mode and keyboard use.** Text contrast is at least 4.5:1 in both themes, and focus is visible on every nav link, button and field. Pinned in U3, Step 4.

---

### U1: A separate test stack (lane B, after C6b, in the same worktree chain)

**Files:**
- Create:
  - `docker-compose.test.yml`: overrides for project `lendloop-test`. Host ports Convex 13210/13211, dashboard 16791, n8n 15678, Mailpit 18025. All bind `127.0.0.1`.
  - `scripts/test-stack.sh`: `up`, `down` and `status`.
  - `tests/unit/test-stack.test.ts`.
- Modify:
  - `playwright.config.ts`, `vitest.integration.config.ts` (or their setup files), `next.config.ts` (`distDir` from env);
  - `package.json` scripts;
  - `.gitignore` (`.env.test`, `.env.test.local`, `.next-e2e/`);
  - `README.md` (one step);
  - `docs/security/connections.md` and its test pins, if they list ports.

**Interfaces:**
- Produces:
  - `.env.test` (gitignored, mode 600) holding the test stack's compose secrets.
  - `.env.test.local` (gitignored, mode 600) holding `CONVEX_SELF_HOSTED_URL=http://127.0.0.1:13210`, `CONVEX_SELF_HOSTED_ADMIN_KEY`, `NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:13210`, `LENDLOOP_CONVEX_SITE_URL=http://127.0.0.1:13211`, `LENDLOOP_N8N_URL=http://127.0.0.1:15678` and `LENDLOOP_MAILPIT_URL=http://127.0.0.1:18025`. If C7b has landed, also `CONVEX_SERVER_URL`. Clerk keys stay in `.env.local`, shared.
  - `npm run test:e2e` and `npm run test:integration` load `.env.test.local` over `.env.local`, then run the existing suites.

**Steps:**
- [ ] **Step 1: Write the failing tests** in `tests/unit/test-stack.test.ts`. Each must fail before the change, and each pins:
  - the test compose file's project name is `lendloop-test`;
  - every published port differs from the dev stack's and binds `127.0.0.1`;
  - no service in the override reuses a dev volume name;
  - the E2E and integration entry points refuse when the resolved Convex URL is `127.0.0.1:3210` or `localhost:3210`, or when `.env.test.local` is missing. The refusal message contains `scripts/test-stack.sh up`. Test it by calling the guard function with both URLs;
  - Playwright's webServer builds with `NEXT_DIST_DIR=.next-e2e`, and `next.config.ts` maps that variable to `distDir`. Check Next 16's `distDir` docs in `node_modules/next/dist/docs/` first.
- [ ] **Step 2: Implement.**
  - `scripts/test-stack.sh up` creates `.env.test` with `scripts/gen-secrets.sh` pointed at that file, so dev keys are never reused. It then brings the project up with both compose files and creates the n8n owner through n8n's REST setup, with a generated password kept only in `.env.test`.
  - It runs `scripts/setup-automation.sh` against the test URLs, deploys Convex functions to the test backend, sets the Convex env that `README.md` lists, and writes `.env.test.local`.
  - The script is idempotent; a second `up` is a no-op. `down` stops the stack and keeps its volumes.
- [ ] **Step 3: Verify the separation is real.**
  1. Record the dev Convex row count of each table (read-only, through the CLI against `127.0.0.1:3210`).
  2. Run `npm run test:integration`, then `npm run test:e2e` (the full suite).
  3. Record the dev counts again. **They must be identical.** Put both count lists in the report.
- [ ] **Step 4: A browser test for the reminder line** (owner request, 2026-12-04). The posting's bonus example is "Reminder sent 2 days ago"; today only unit, Convex and integration tests cover it. Add one test to `tests/e2e/automation.spec.ts`: "an overdue loan's borrower sees 'Reminder sent to borrower' on My requests after the overdue workflow runs".
  - Make a loan overdue on the **test stack only**, the way `tests/integration/automation.int.test.ts` does (its overdue setup through the admin key).
  - Run the real overdue workflow.
  - Then use `rowShows(borrowerPage, "/requests", tool, "Reminder sent to borrower")`.
  - The test refuses to run unless the Step 1 guard passes. It must never set up an overdue loan on the dev stack.
- [ ] **Step 5:** Run `npx vitest run`, `npm run lint`, `npm run typecheck` and `bash -n scripts/test-stack.sh`. Commit: `feat: tests run on their own stack (lendloop-test), never on the dev stack`.

### U2: One-off wipe of the dev Convex data (after U1 is merged and the owner's runs use the test stack)

Owner-approved on 2026-12-04. This can't be undone. It isn't committed: it's a one-off operation, recorded in the report.

- [ ] **Step 1:** Print the row count of each table in the dev Convex at `127.0.0.1:3210`. Also print the number of Convex env variable **names** (never the values).
- [ ] **Step 2:** Delete every row of every table without adding code to `convex/`. Use for example `npx convex import --replace-all` with an empty snapshot that names each table; check the CLI's help for the exact flags.
- [ ] **Step 3:** Print the counts again: all must be 0. The number of env variable names must be unchanged, and the functions still answer: the public tools query returns an empty list, and `/` on the dev server shows the empty state.

### U3: UI pass, clean and minimal (lane A, after C7b)

**Files:**
- Modify:
  - `lib/ui.ts`: buttons, fields, plus new `card`, `badge` and `pageTitle` class strings;
  - `app/globals.css`: tokens for neutral greys and one accent colour, in light and dark;
  - `app/layout.tsx` and `app/(signed-in)/layout.tsx`: the app shell;
  - `app/page.tsx`, `app/(signed-in)/*/page.tsx` and `app/session-tasks/setup-mfa/page.tsx`;
  - `components/*.tsx` where they render lists, rows, forms or badges (`LoanRow`, `ToolCard`, `ToolForm`, `RequestForm`, `Paged`, `TrustedBadge`, `ResultMessage`).
- Test: `tests/e2e/ui.spec.ts` (new), plus the existing E2E suite unchanged.

**Interfaces:**
- Consumes: the existing components and `lib/labels.ts` labels.
- If C5b's `SignOut` or C11's watcher already exist, place them in the shell. If not, leave a clearly named slot in the header for C5b.

**Steps:**
- [ ] **Step 1: The shell, home and browse (screenshot checkpoint).**
  - The shell: a top bar with the "LendLoop" wordmark, nav (Browse, My listings, Requests, Incoming, plus Admin for admins) and the account control on the right. On narrow screens the nav wraps under the wordmark, with no JavaScript menu.
  - The home page: a short hero (the existing tagline and the sign-in button), then a responsive grid of tool cards showing name, category and condition, capped at 12 cards.
  - Browse uses the same cards.
- [ ] **Step 2: Take screenshots and stop.**
  - Screenshot home and browse at 1280 px and 390 px wide, in light and in dark mode: 8 images in all. Use a Playwright script, not a test; signed-in pages use the E2E auth state.
  - Save them under the workspace path the controller gives you, and report. **Wait for the controller's go**; the owner reviews them first.
- [ ] **Step 3: The remaining pages,** after the go: my listings, requests, incoming, admin, MFA setup, the error pages and every form. Apply the owner's feedback from Step 2.
- [ ] **Step 4: Write `tests/e2e/ui.spec.ts`.** It asserts, at 390 px and 1280 px:
  - `document.documentElement.scrollWidth <= window.innerWidth` on every page;
  - a tool named with 80 characters and no spaces stays inside its card (the card's `scrollWidth <= clientWidth`);
  - each page with no data shows a visible empty-state text;
  - `Tab` reaches every nav link, and the focused element has a non-`none` outline or ring;
  - no element on any page has a `style` attribute.

  Check contrast by hand against Tailwind's palette values: at least 4.5:1 for text in both themes. List the pairs in the report.
- [ ] **Step 5:** Run the full Playwright suite (on the test stack once U1 has landed), `npx vitest run`, `npm run lint` and `npm run typecheck`. Commit: `feat: clean, minimal UI across every page`.
