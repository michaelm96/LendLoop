# LendLoop: UI pass and a separate test stack (design)

Approved by the owner on 2026-12-04 ("yes, approved, go ahead").

## Intent
The owner opened the app at `localhost:3001` and found two things wrong. The page was unstyled, and it listed hundreds of tools left behind by test runs. The owner judged it "horrible". This is a take-home, and the UI is the first thing a reviewer sees. Two goals follow:
- The app looks **clean and minimal** (the owner's chosen direction).
- Test runs never leave data in the instance people browse.

The owner confirmed that all current dev data is test data.

## Goals
- A consistent, clean and minimal look on every page: home, browse (`/tools`), my listings, requests, incoming, admin, and MFA setup. It works in light and dark mode.
- E2E and integration runs write only to their own stack. The dev stack (compose project `moonjelly`, the owner's) never receives test data again.
- The dev Convex instance starts empty after a one-off wipe.

## Non-goals
- New features, new pages, and changes to copy beyond labels and empty states.
- A component library or any new dependency.
- Changing the Layer 3 security behaviour.

## Anti-goals (failure even if it looks fine)
- A data-deleting function in the app's Convex code, or audit rows that stop being append-only.
- Inline styles or scripts that need the strict nonce CSP to be loosened.
- Broken E2E tests, or selectors weakened to make them pass.
- Contrast below WCAG AA, or no visible keyboard focus.

## Constraints
- Next.js 16 with Tailwind 4 (`app/globals.css` imports `tailwindcss`, with Geist fonts). The house style helpers live in `lib/` (`btn`, `btnPrimary`, `field`), and components live in `components/`.
- The CSP is strict and nonce-based. Use class names only, never `style=` attributes.
- No new dependencies.
- Keep the E2E selectors' accessible names and texts stable. If one must change, change the test in the same commit and say why.
- The tests reach Convex through `NEXT_PUBLIC_CONVEX_URL` (E2E, baked into the Playwright build) and `CONVEX_SELF_HOSTED_URL` (integration). The integration tests also drive n8n, which calls Convex back. So the test stack must hold Convex and n8n together.
- Since C6, the compose file, `scripts/` and the integration helpers read port overrides. The throwaway projects `lendloop-c6` and `lendloop-c6m` used them.

## Approaches
1. **A separate test stack** (chosen): a second compose project with its own volumes and ports, holding its own Convex, n8n, Mailpit and Postgres. Tests point at it.
   - Clean separation, no delete code in the app, audit rows stay append-only.
   - Costs: more memory, a one-time setup, and one extra README step.
2. **Tests clean up after themselves:** an internal "purge this run" Convex function, called by teardown.
   - Rejected. It puts a delete function in the app, it breaks append-only audit rows, and a killed run still leaves junk.
3. **Hide test rows in the UI.**
   - Rejected: the page would misrepresent the data.

The UI is restyled in place with Tailwind. A component library is ruled out by the no-new-dependencies rule.

## Decisions
- **The test stack:**
  - Compose project `lendloop-test`, with host ports offset from the dev stack. All ports bind to `127.0.0.1`.
  - One script brings it up from scratch: secrets, n8n owner setup, workflows, Convex deploy and env.
  - Playwright and the integration suite point at it through their existing env variables.
  - The README gains one step.
  - The dev stack's `.env` and `.env.local` keep pointing at the dev stack.
- **The UI:**
  - A top bar with the wordmark, navigation (Browse, My listings, Requests, Incoming, plus Admin for admins) and the account control on the right.
  - The home page has a short hero and a responsive grid of tool cards (name, category, condition), capped at a page of results.
  - One status-badge style, labelled form fields with inline errors, and real empty states.
  - Neutral greys with one accent colour, in light and dark.
  - A screenshot checkpoint: home and browse are restyled first, and their screenshots go to the owner before the rest.
- **The wipe:** delete every row of every table in the dev Convex instance at `127.0.0.1:3210`.
  - It runs only after the test stack has landed, so no later run refills it.
  - Deployed functions and Convex environment variables are kept, and Clerk and n8n aren't touched.
  - First, print the row count of each table; after, show every count at zero.
  - It can't be undone, and the owner approved it on 2026-12-04.

## Left to the builder
- The exact accent colour, spacing scale and card details, within "clean and minimal".
- How the test-stack script gets its secrets (reuse `gen-secrets.sh` against a separate env file).
- The wipe mechanism (for example `npx convex import --replace-all` with empty tables, or per-table deletes through the CLI), as long as it doesn't add a delete function to `convex/`.
