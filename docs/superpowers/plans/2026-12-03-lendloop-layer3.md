# LendLoop Layer 3 (submit point) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make LendLoop submittable: a per-response nonce Content Security Policy and the full header set, `Clear-Site-Data` on sign-out, and the documentation set (README, an ASVS matrix of all 345 requirements, the security inventories, an automation reliability doc, the production note and the email talking points).

**Architecture:** The CSP comes from Clerk's own `clerkMiddleware` CSP option in strict (nonce) mode, extended with our directives from one small module. Every page renders per request, so Next.js and `<ClerkProvider dynamic>` can stamp the nonce. Sign-out lands on a server route that sends `Clear-Site-Data` and forces a full page load. The ASVS matrix copies the authorization-matrix pattern: a typed data module in `tests/`, a generated markdown file, and a vitest checker. A second checker keeps every doc's file citations, `npm run` commands and env table honest.

**Tech Stack:** Next.js 16.4.6 (App Router, `proxy.ts`), @clerk/nextjs 7.10.11, Convex 1.51.0, Playwright 1.65.1, Vitest 5.1.2. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md` (§6.7, §6.9, §6.10, §6.12, §7, §9 Layer 3). Scope source: `tasks/todo.md`, section "Layer 3" plus both "Layer 3 docs" carry lists. Executors read both.

## Decisions for the owner (review before Task 1)

- **D1. The public page `/` renders per request.**
  - Why: ASVS 3.4.3 at L3 requires "a per-response policy with nonces or hashes", and Next.js stamps a nonce only while rendering a request ("you **must use dynamic rendering** to add nonces", `node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md`).
  - Cost: each `GET /` runs `tools.listPublic`. It is already behind the 60-a-minute per-IP limit, and `tools.listPublic` is already callable directly on Convex, so this exposes nothing new. Spec §6.7's "with a short cache" is amended.
  - Alternative: Next's experimental SRI keeps `/` static, but that gives a fixed hash policy, not a per-response one. Not recommended.
- **D2. Use Clerk's CSP option (`clerkMiddleware(handler, { contentSecurityPolicy: { strict: true, directives } })`), not our own policy builder.**
  - Why: it fits into Clerk's own request handling and nonce pickup, and it follows Clerk's source list across SDK upgrades. Our part is about ten lines of directives.
  - Cost: Clerk's defaults (`node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js`) add sources we don't use: Stripe, Google Maps, Clerk telemetry and `*.protect.clerk.com`. Its merge can only add values, never remove them.
    - Under `'strict-dynamic'`, browsers ignore script-src host entries and `'unsafe-inline'`.
    - The connect-src and frame-src extras stay live.
    - style-src keeps `'unsafe-inline'`, because Clerk injects styles.
    - All of this is recorded as an accepted residual on 3.4.3.
  - Alternative: our own builder that lists only Clerk's Frontend API host, `img.clerk.com` and `challenges.cloudflare.com`. Tighter, but we would maintain Clerk's source list ourselves.
- **D3. U+00AD, tag characters (U+E0000–E007F) and variation selectors stay allowed in names; the decision is documented.**
  - Why:
    - Variation selector 16 and tag sequences are part of ordinary emoji (❤️, subdivision flags).
    - `hasLink` already strips `\p{Default_Ignorable_Code_Point}` before matching (`convex/lib/validation.ts`), so these characters can't hide a link.
    - React escapes text, and emails are plain text.
  - Cost if wrong: two display names can look identical.
  - Alternative: forbid them. That changes `FORBIDDEN`, the log encoder and the pinned n8n Verify list, so the workflows must be re-imported and the live integration suite re-run.
- **D4. R24 stays: suspended (not anonymized) users keep getting reminders and notifications. It is documented in `docs/automation.md`.**
  - Why: a suspended borrower may still hold a tool, and the overdue reminder is what asks for it back.
  - Cost if wrong: mail reaches someone an admin wanted silenced.
  - Alternative: a `recipient_suspended` skip for reminders too. That is a Convex change, so it would go to Layer 4.
- **D5. Sign-out sends `Clear-Site-Data: "cache", "storage"`, without `"cookies"`.**
  - Why: cookies are not port-scoped.
    - On localhost, `"cookies"` would also sign the reviewer out of n8n (:5678) and the Convex dashboard (:6791).
    - In production it would cover the whole registrable domain.
  - Clerk already ends the session and removes its session cookie at sign-out.
  - Side benefit: a link to `/signed-out` from another site can't sign anyone out.
- **Defaults** (say if you want otherwise):
  - HSTS `max-age=31536000; includeSubDomains`, with no preload. 3.7.4 is hosting-level, and browsers ignore HSTS over plain http, so it's safe on localhost.
  - `Cross-Origin-Resource-Policy: same-origin` (3.5.8).
  - CSP violation reporting (3.4.7) stays in Layer 4, as `todo.md` has it, even though spec §6.9 lists `report-to` in the header set.
  - The talking points live at `tasks/email-talking-points.md`, not linked from the README.

## Global Constraints

- ASVS 5.0 IDs only.
  - The README and `docs/` never contain the words "compliant", "certified" or "certification"; the docs checker enforces it.
  - Every requirement is exactly one of `owned`, `inherited`, `gap` or `N/A`.
  - Partial coverage is `gap`, and its reason says what is covered and where the rest is tracked.
- Evidence cites `path#needle`: the file plus text that occurs in it, usually a symbol or a test title. Never a line number.
- Secrets:
  - Never print `.env*` files or secret values; env var names are fine.
  - Clerk test users are `+clerk_test` only.
  - No Clerk dashboard setting changes without per-action approval. Reading settings is fine.
- No new dependencies. Pinned versions: next 16.4.6, @clerk/nextjs 7.10.11, @playwright/test 1.65.1.
- Shell is bash 3.2: no `$(...)` heredocs. Write files with the Write tool.
- Git:
  - Branch `Michael/layer3-docs`, which tracks `origin/Michael/layer3-docs`.
  - Never push `master`. Merge only on the owner's explicit yes.
- Docs follow the house style of `README.md` and `docs/security/authorization.md`:
  - plain English and short sentences;
  - absolute dates;
  - one fact per bullet;
  - cite the ruling (`Rn`) or commit where one exists.
- Reviewers get the spec, this plan and the code only (owner rule). Fresh reviewers for every task, split security/runtime from test rigor for Tasks 1–2.

## Review Focus

1. **A reviewer follows the README and runs `npm run dev`**, and the CSP blocks React's dev tooling, HMR or Clerk. Expected: dev works with zero violations. Covered by Task 1 Step 11.
2. **A Clerk surface no E2E flow renders hits the CSP**: the account modal with avatar images, the bot-protection challenge (the testing token bypasses it), and Google sign-in. Expected: no violations. Covered by `csp.spec.ts` in Task 1 for the modal, and the manual check in Task 10 for the challenge and Google.
3. **After sign-out, Back or the same tab still shows signed-in data** (bfcache, or the Convex client's in-memory cache). Expected: a full page load, and Back shows nothing signed-in. Covered by Task 2 test 1.
4. **A link to `/signed-out` from another site** signs the user out or wipes another localhost app's session. Expected: the Clerk session survives, and only cache and storage are cleared. Covered by Task 2 test 2.
5. **A grader finds an `owned` claim the code doesn't back.** Expected: every `owned` and `inherited` row re-derives from code or a probe. Covered by the checker (Task 3) and the docs-accuracy sample in the Task 10 review.

## File map

| File | Task | Responsibility |
|---|---|---|
| `lib/csp.ts` (new) | 1 | `cspDirectives(convexUrl)`: our additions to Clerk's strict policy |
| `proxy.ts` | 1 | passes the CSP option to `clerkMiddleware` |
| `next.config.ts` | 1 | HSTS and CORP; the config CSP, as Step 8's probe decides |
| `app/layout.tsx` | 1, 2 | `<ClerkProvider dynamic afterSignOutUrl="/signed-out">` |
| `app/page.tsx` | 1 | drops `force-static` and `revalidate` |
| `app/signed-out/route.ts` (new) | 2 | `GET`: a 200 HTML page with `Clear-Site-Data` that refreshes to `/` |
| `tests/e2e/harness.ts` | 1, 2 | the CSP-violation guard; role `signout` |
| `tests/e2e/headers.spec.ts`, `tests/e2e/csp.spec.ts` (new), `tests/e2e/signout.spec.ts` (new) | 1, 2 | header values, browser CSP behaviour, sign-out |
| `tests/e2e/flows.spec.ts`, `tests/e2e/automation.spec.ts` | 1 | fixture teardown asserts no violations; the public-page test drops its ISR polling |
| `tests/unit/csp.test.ts`, `tests/unit/signed-out.test.ts` (new) | 1, 2 | unit tests |
| `tests/unit/docs.test.ts` (new) | 3, 8 | citations, `npm run` commands, banned words, env table |
| `tests/security/asvs-matrix.ts` (new), `tests/unit/asvs-matrix.test.ts` (new), `docs/security/asvs-matrix.md` (generated) | 3–6 | the matrix |
| `docs/security/sessions.md`, `crypto-inventory.md`, `secrets-and-rotation.md`, `data-classification.md`, `logging-inventory.md`, `risky-components.md` (new) | 4–6 | inventories |
| `docs/automation.md` (new) | 7 | reliability, failure modes, limits |
| `README.md` | 8 | front door |
| `docs/production-note.md`, `tasks/email-talking-points.md` (new) | 9 | production note and talking points |
| spec, `tasks/todo.md` | 1, 10 | amendments; closing the layer |

## Carry map

Every "Layer 3 docs" carry in `tasks/todo.md`, with where it lands. Task 10 checks each row.

| # | Carry | Destination | Task |
|---|---|---|---|
| 1 | `REDACT_LOGS_TO_CLIENT` is load-bearing for generic client errors | `logging-inventory.md`; matrix 16.5.1 | 6 |
| 2 | cached Convex queries emit no allow log | `logging-inventory.md`; matrix 16.3.2 | 6 |
| 3 | Convex document-history period (2 or 14 days): **verify first** | `data-classification.md` | 6 (probe) |
| 4 | Clerk: inactivity timeout is Pro-only; `__session` is not httpOnly | `sessions.md`; matrix 7.3.x, 3.3.4 | 4, 3 |
| 5 | the 6.3.6 email-path rows are inferred (P8) | matrix 6.3.6 | 4 |
| 6 | TOTP step-up unproven (P6 covered only the password case) | `sessions.md`; matrix 7.5.3 | 4 |
| 7 | U+00AD, tag characters, variation selectors (D3) | matrix 1.x/2.2.x row; README decisions | 3, 8 |
| 8 | audit reasons keep free text after anonymization | `data-classification.md` | 6 |
| 9 | Decision 2 duplicate window: Convex outage over 25 s after SMTP accept, hung SMTP against the 600 s lease, slow overdue run during a manual re-run (R70), payload-to-claim race (R38) | `automation.md` | 7 |
| 10 | `misfirePolicy` honoured on source evidence only (P16) | `automation.md` | 7 |
| 11 | overdue Sent/Failed retries replay accepted bodies (401 noise, false error reports); a nonce-reusing retry stalls up to 600 s after a lost claim reply | `automation.md` | 7 |
| 12 | R22: the `fva` gap (6.8.4, 6.3.3) with its compensating controls | matrix; `sessions.md` | 4 |
| 13 | R23: the overdue workflow has no email retry | `automation.md` | 7 |
| 14 | R24: suspended recipients still get mail (D4) | `automation.md` | 7 |
| 15 | R32: a failed settle twice is accepted | `automation.md` | 7 |
| 16 | spec §8 "dead on the real stack" is covered by convex-test only | `automation.md` (test coverage) | 7 |
| 17 | `recordError`'s loan link is dead code | `automation.md` (cite `convex/n8n.ts#recordError`) | 7 |
| 18 | old `loans.notReturned` audit names | `logging-inventory.md` | 6 |
| 19 | unsigned `/n8n/overdue` response inside compose (12.3.x) | matrix 12.3.x; `crypto-inventory.md` | 5 |
| 20 | R47: `/n8n/*` is public on hosted Convex; an edge per-source limit is the production control | production note; matrix 2.4.1 | 9, 3 |
| 21 | `tools.listPublic` is callable directly with no per-IP limit | README §8; matrix 2.4.1 | 8, 3 |
| 22 | the `/` limit trusts `x-forwarded-for`, is per process, and puts requests with no header in one bucket | README §8; production note | 8, 9 |
| 23 | R54: the audit growth bound and the deduplicate option | `logging-inventory.md` | 6 |
| 24 | fixed-window boundaries allow up to 2x the rate | README §8 | 8 |
| 25 | what anonymization leaves (free-text audit reasons, Clerk ids, removed tool text, Convex document history); R62/R67 range budgets, R65, the one-time `jobs.daily` backfill | `data-classification.md` | 6 |
| 26 | n8n's `DEFAULT` settings trap; failed CLI runs stay `running` until restart | `automation.md` | 7 |
| 27 | annotated or voted n8n runs are never pruned; error runs keep personal data up to 7 days | `data-classification.md`; `automation.md` | 6, 7 |
| 28 | the overdue list scan is unbounded (shortcut comment in `convex/n8n.ts`) | `automation.md` | 7 |
| 29 | delivered outbox rows keep a stale `lastError` (R37) | `automation.md` | 7 |
| 30 | `setRole` can't find a user whose stored email fails the address rule | README §5 | 8 |
| 31 | the `E2E seed` rows each run leaves (R43) | README §7 | 8 |
| 32 | `hasLink` false positives (R59) | README decisions | 8 |
| 33 | Layer 4 minors in README text: §8 "Removed tools stop for the night…" wording; §7 the re-enabled-workflow notification note | README §7, §8 | 8 |

---

### Task 1: Per-response nonce CSP and the header set

**Files:**
- Create: `lib/csp.ts`, `tests/unit/csp.test.ts`, `tests/e2e/csp.spec.ts`
- Modify: `proxy.ts`, `next.config.ts`, `app/layout.tsx`, `app/page.tsx`, `tests/e2e/harness.ts`, `tests/e2e/headers.spec.ts`, `tests/e2e/flows.spec.ts`, `tests/e2e/automation.spec.ts`, `docs/superpowers/specs/2026-12-01-lendloop-design.md`

**Interfaces:**
- Produces:
  - `cspDirectives(convexUrl: string): Record<string, string[]>` in `lib/csp.ts`. Values are unquoted keywords (`"none"`); Clerk quotes them.
  - `cspViolations(context: BrowserContext): string[]` in `tests/e2e/harness.ts`: every violation recorded since `openApp` first saw that context, each formatted as `csp-violation <directive> <blockedURI>`.

- [ ] **Step 1: Write the failing unit test** `tests/unit/csp.test.ts`

```ts
test("adds the Convex origin for HTTP and its WebSocket twin, origin only", () => {
  expect(cspDirectives("http://127.0.0.1:3210/")["connect-src"]).toEqual(["http://127.0.0.1:3210", "ws://127.0.0.1:3210"]);
  expect(cspDirectives("https://x.convex.cloud")["connect-src"]).toEqual(["https://x.convex.cloud", "wss://x.convex.cloud"]);
});
test("sets the 3.4.3 and 3.4.6 floor", () => {
  const d = cspDirectives("http://127.0.0.1:3210");
  expect([d["object-src"], d["base-uri"], d["frame-ancestors"]]).toEqual([["none"], ["none"], ["none"]]);
});
test("refuses anything but an http(s) URL", () => {
  for (const bad of ["", "javascript:alert(1)", "ws://127.0.0.1:3210", "not a url"]) expect(() => cspDirectives(bad)).toThrow();
});
```

- [ ] **Step 2:** Run `npx vitest run tests/unit/csp.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `cspDirectives` in `lib/csp.ts`.**
  - Build the result from `new URL(convexUrl).origin`, plus the `ws:`/`wss:` twin of that origin.
  - Throw on a non-http(s) protocol.
  - A source added later (Step 10) gets a one-line why comment.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5: Write the failing header tests** in `tests/e2e/headers.spec.ts`.
  - `expectBaselineHeaders` gains these checks:
    - `strict-transport-security` is `max-age=31536000; includeSubDomains`;
    - `cross-origin-resource-policy` is `same-origin`.
  - New helper `noncePolicy(res): string`:
    - Read the CSP entries from `res.headersArray()`.
    - Return the one entry that matches `'nonce-([A-Za-z0-9+/]{22,}={0,2})'`; fail if there are zero or more than one.
    - Assert that entry contains `'strict-dynamic'`, `object-src 'none'`, `base-uri 'none'` and `frame-ancestors 'none'`.
    - Assert it contains neither `'unsafe-eval'` nor a bare `http:` or `https:` in script-src.
  - Apply `noncePolicy` to `/`, `/does-not-exist`, all five unauthenticated redirects, and the signed-in `/tools` response.
  - New tests:
    - "each response gets its own nonce": two `GET /` requests have different nonces.
    - "every script tag carries the response's nonce": for `/` and the signed-in `/tools` HTML, every `<script` opening tag has `nonce="<that response's nonce>"`.
    - "`/` is not cacheable": `cache-control` contains `no-store`.
- [ ] **Step 6:** Run `npx playwright test tests/e2e/headers.spec.ts`. Expected: FAIL (no `'nonce-` yet).
- [ ] **Step 7: Add the violation guard** to `tests/e2e/harness.ts`'s `openApp`.
  - The first time it sees a context (the existing `withTestingToken` WeakSet), and before `page.goto`, it:
    - adds `context.addInitScript` with a `securitypolicyviolation` listener that does `console.error("csp-violation " + e.violatedDirective + " " + e.blockedURI + " on " + location.href)`;
    - adds `context.on("console")`, collecting messages that start with `csp-violation ` into a `Map<BrowserContext, string[]>`. It keeps only violations whose `location.href` is on the app's origin (`baseURL`). Clerk's hosted sign-in page has its own CSP and isn't ours to test, and a redirect there, after Back or `auth.protect`, must not fail a test.
  - Never set `bypassCSP`.
  - In both `as` fixtures (`flows.spec.ts`, `automation.spec.ts`): close every context, then `expect(opened.flatMap(cspViolations)).toEqual([])`.
  - The signed-in test in `headers.spec.ts` asserts `cspViolations(context)` is `[]` before it closes.
  - Write `tests/e2e/csp.spec.ts`:
    - **"an injected inline script is refused and seen by the guard"**:
      - Open `/` in a fresh context.
      - `page.evaluate` appends a `<script>` whose `textContent` sets `window.__injected = 1`.
      - Expect `window.__injected` to be `undefined`.
      - Expect `cspViolations(context)` to poll to exactly one entry containing `script-src`. Chrome reports `script-src-elem`.
      - This is also the proof that `'unsafe-inline'` is ignored.
    - **"Clerk's account modal opens without violations"**:
      - Open `/tools` in the `lender` saved session.
      - Click `.cl-userButtonTrigger`, then `.cl-userButtonPopoverActionButton__manageAccount`.
      - Expect `getByRole("dialog")` to be visible.
      - Expect `cspViolations(context)` to be `[]`.
- [ ] **Step 8: Implement, then probe the static responses.**
  - Implement:
    - `proxy.ts`: pass `{ contentSecurityPolicy: { strict: true, directives: cspDirectives(process.env.NEXT_PUBLIC_CONVEX_URL!) } }` as `clerkMiddleware`'s second argument.
    - `app/layout.tsx`: `<ClerkProvider dynamic …>`.
    - `app/page.tsx`: delete the `revalidate` and `dynamic` exports and their comments. Add one line: rendered per request, because the CSP nonce is per response (ASVS 3.4.3).
    - `next.config.ts`: add HSTS and CORP, and replace the "Full nonce-based CSP lands in Layer 4" comment.
  - Probe: run `npm run build && npm run start`, then record the CSP entries from `headersArray()` for five responses: `/`, `/does-not-exist`, unauthenticated `/tools`, one `/_next/static/…` chunk (take a `src` from `/`'s HTML), and `/favicon.ico`.
  - Decide:
    - If the nonce policy is intact on the first three: keep `next.config.ts`'s `frame-ancestors 'none'` CSP as the floor for static files. Two CSP headers on HTML are fine, since browsers enforce both.
    - If the config value replaced the nonce policy anywhere: narrow that rule's `source` to `/_next/:path*` and `/favicon.ico`.
  - Add a test: the static chunk and `/favicon.ico` each carry `frame-ancestors 'none'` and `nosniff`.
  - Put the observed shape in the task report.
- [ ] **Step 9: Update the public-page test in `flows.spec.ts`.**
  - Drop the 240 s timeout, the ISR comment and the `expect.poll`.
  - After sign-out, `(await request.get("/")).text()` contains the new tool's name at once.
  - Keep the owner-absence assertions.
- [ ] **Step 10: Run everything.**
  - `npm run build` lists every app route as `ƒ` (dynamic).
  - `npx playwright test` passes in full: the 28 existing tests plus the new ones.
  - If the guard reports a violation in a real flow, add the narrowest source to `cspDirectives` with a why comment and a unit-test line, then re-run.
- [ ] **Step 11: Dev smoke check.**
  - Start `npm run dev` in the background.
  - Run `npx playwright test tests/e2e/flows.spec.ts -g "borrow flow"`. `reuseExistingServer` makes it run against dev.
  - Expected: PASS, and the fixture's guard reports zero violations. Clerk adds `'unsafe-eval'` outside production.
  - Stop the dev server.
- [ ] **Step 12: Amend the spec.**
  - §6.7, the public-query bullet: append "*(Amended 2026-12-03, Layer 3 D1: rendered per request, because the CSP nonce is per response; no short cache.)*".
  - §6.9, the headers bullet: CSP through Clerk's strict option (D2); HSTS and CORP values; `report-to` stays in Layer 4 (3.4.7).
- [ ] **Step 13:** Run `npm run lint && npm run typecheck && npx vitest run`. Expected: all pass. Then commit: `feat: per-response nonce CSP, HSTS and CORP; every page renders per request`.

**Mutation probes for the test-rigor reviewer.** Each one must turn a test red:
- restore `dynamic = "force-static"` on `/`;
- remove `dynamic` from `ClerkProvider`;
- drop `object-src` from `cspDirectives`;
- make `cspViolations` return `[]`. The positive control must fail.

### Task 2: Clear-Site-Data on sign-out

**Files:**
- Create: `app/signed-out/route.ts`, `tests/unit/signed-out.test.ts`, `tests/e2e/signout.spec.ts`
- Modify: `app/layout.tsx`, `tests/e2e/harness.ts` (add `"signout"` to `ROLES`; global setup then creates it and saves its state)

**Interfaces:**
- Consumes: `cspViolations`, `signIn`, `openApp`, `clerkApi`, `statePath`, `runUser`, `tokenOf`, `convexAs` and `deniedCode` from `tests/e2e/harness.ts`. Test 1 sets `test.setTimeout(180_000)`, since it waits out the token and may wait for a fresh TOTP window.
- Produces: `GET(): Response` in `app/signed-out/route.ts`.

- [ ] **Step 1: Write the failing unit test** `tests/unit/signed-out.test.ts`

```ts
test("signed-out page clears cache and storage, never cookies, and returns home", async () => {
  const res = GET();
  expect(res.status).toBe(200);
  expect(res.headers.get("clear-site-data")).toBe('"cache", "storage"');
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const html = await res.text();
  expect(html).toContain('<meta http-equiv="refresh" content="0;url=/">');
  expect(html).toContain('<a href="/">');
  expect(html).toContain('<html lang="en">');
});
```

- [ ] **Step 2:** Run `npx vitest run tests/unit/signed-out.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `GET` in `app/signed-out/route.ts`.**
  - It returns a fixed HTML page with no scripts:
    - `<title>Signed out · LendLoop</title>`;
    - `<main><h1>You're signed out</h1><p><a href="/">Back to LendLoop</a></p></main>`;
    - the meta refresh.
  - Why HTML and not a redirect: a 200 non-RSC response makes Next's client router fall back to a full page load. A full load resets the JS heap, which holds the Convex client's cached query results. A 303 to `/` would be followed as a soft navigation.
  - One line on why `"cookies"` is excluded (D5).
- [ ] **Step 4:** Run the unit test. Expected: PASS.
- [ ] **Step 5: Write the E2E tests** in `tests/e2e/signout.spec.ts`. They run in file order.
  1. **"signing out from the user menu clears site data and the page can't come back"**
     - Setup:
       - Fresh context; `signIn(page, "signout")`; go to `/listings` and wait for the `Main` navigation.
       - Seed `localStorage["e2e-marker"]`, a Cache Storage entry (`caches.open("e2e")` then `put`), and `window.__heapMarker = 1`.
       - Capture `window.Clerk.session.id`, and a session token from `tokenOf(page)`.
     - Act: click `.cl-userButtonTrigger`, then `.cl-userButtonPopoverActionButton__signOut`.
     - Assert:
       - A navigation request (`isNavigationRequest()`) to `/signed-out` happened, and its response has `clear-site-data` equal to `"cache", "storage"`.
       - The page ends on `/`.
       - `window.__heapMarker` is `undefined`, which proves a full page load.
       - The localStorage marker is `null`, and `caches.keys()` is `[]`.
       - `window.Clerk.user` is `null`.
       - `clerkApi().sessions.getSession(id)` has a `status` other than `"active"`.
         - Probe the exact value once: single-session sign-out may remove the client rather than end the session.
         - Pin the observed value, with a comment.
       - After the token's `exp`, Convex refuses it: `deniedCode(convexAs(token).query(api.users.me, {}))` is `"UNAUTHENTICATED"`. That is the 7.4.1 evidence. Wait for `exp` plus 2 s; the token lives 60 s.
       - After `page.goBack()`, `getByRole("navigation", { name: "Main" })` has count 0.
  2. **"a visit to /signed-out while signed in does not sign the user out"**
     - Context with `storageState: statePath("signout")`; `openApp(page, "/tools")`; then `page.goto("/signed-out")`.
     - Ends on `/`, and `window.Clerk.session?.status` is still `"active"`.
  3. **"the suspended panel's Sign out also clears site data"**
     - Fresh context; `signIn(page, "signout")`; go to `/tools`.
     - Suspend the user through the operator CLI: `execFileSync("npx", ["convex", "run", "internal/admin:suspendUser", JSON.stringify({ email, reason: "E2E sign-out" })])`, the same pattern as `global-setup.ts`.
     - Expect the `alert` with the suspension message.
     - Click its "Sign out" button.
     - Expect the same `/signed-out` navigation and header as test 1.
     - Unsuspend in `finally`, with the args declared in `convex/internal/admin.ts#unsuspendUser`.
  - Every test asserts `cspViolations(context)` is `[]` before closing.
- [ ] **Step 6:** Run `npx playwright test tests/e2e/signout.spec.ts`. Expected: FAIL (no `afterSignOutUrl` yet).
- [ ] **Step 7:** Add `afterSignOutUrl="/signed-out"` to `ClerkProvider` in `app/layout.tsx`.
  - No per-button prop.
  - If test 3 fails because `SignOutButton` ignores the provider default, add `signOutOptions={{ redirectUrl: "/signed-out" }}` to the panel's button in `components/EnsureUser.tsx`, and say so in the report.
  - If the `"cache"` directive makes the `/signed-out` response take longer than 10 s in Chromium, drop `"cache"`, keep `"storage"`, and record why.
- [ ] **Step 8:** Run `npx playwright test`. Expected: the whole suite passes, including the new role in global setup.
- [ ] **Step 9:** Run `npm run lint && npm run typecheck && npx vitest run`, then commit: `feat: Clear-Site-Data on sign-out through a full page load`.

**Mutation probes:**
- remove `afterSignOutUrl`;
- add `"cookies"` to the header (unit test and test 2 must fail);
- make the route a 303 redirect (the heap marker must survive, so test 1 must fail).

**ASVS note for Task 3:** classify 14.3.1 as `gap`.
- Owned on explicit sign-out from both entry points.
- Not on session expiry, a ban, or when the server is unreachable: Clerk ends the session, but nothing clears storage. Status: accepted.

---

### Matrix authoring rules (Tasks 3–6)

- **Read before writing:**
  - the requirement's full text in `docs/security/asvs-5.0-requirements.tsv`;
  - spec §6–§7;
  - `docs/spike/layer0-results.md` (P1–P17 and its ASVS notes);
  - `docs/security/authorization.md`;
  - the rulings and carries in `tasks/todo.md`.
- **`owned`**: only after opening the cited file and seeing the control. Cite the enforcing code and, where one exists, the test that proves it.
- **`inherited`**: needs a spike probe (`docs/spike/layer0-results.md#P7`) or a vendor doc URL. With neither, the row is `gap`, with reason "inherited, unverified".
- **Judge at the requirement's own level wording.** For example, 3.4.3's L3 clause decides it, not its L2 minimum.
- **`N/A`**: only when the feature is absent (no uploads, no GraphQL, no WebRTC, not an IdP). Not needed for a feature we have means `gap` with "accepted".
- **Reasons**: one sentence saying what makes the classification true; at most 300 characters.
- **Fixed by spec §7.** The checker pins these:
  - `gap`: 4.4.1, 7.5.3, 3.4.7, 3.3.4, 8.2.4, 11.7.1, 12.1.4, 12.1.5, 13.3.1, 13.3.3, 14.3.1, 16.4.3;
  - `N/A`: 2.3.5, every 5.x, every 17.x, 4.3.x, 10.4.x, 10.6.x.
- **Spot check before commit**: re-derive every L1 row and five random others from the code, and report each one checked.

### Task 3: Docs checker, matrix scaffold, and V1–V5 (103 rows)

**Files:**
- Create: `tests/unit/docs.test.ts`, `tests/security/asvs-matrix.ts`, `tests/unit/asvs-matrix.test.ts`, `docs/security/asvs-matrix.md` (generated)
- Modify: `README.md` or `docs/security/authorization.md` only if the new citation check finds a broken citation in them

**Interfaces:**
- Produces, in `tests/security/asvs-matrix.ts`:

```ts
export type Status = "owned" | "inherited" | "gap" | "N/A";
export type Row = { status: Status; reason: string; evidence: string[] }; // evidence: "path#needle" | "path" | "https://…"
export const MATRIX: Record<string, Row>; // keyed by ASVS id, e.g. "3.4.3"
```

- The docs checker's file list (`DOCS`) is `README.md`, `docs/security/*.md`, `docs/automation.md` and `docs/production-note.md`, whichever exist. Tasks 4–9 add docs to these paths only.

- [ ] **Step 1: Write `tests/unit/docs.test.ts`** with three tests.
  - **(a) Citations.** For each backticked token in `DOCS` with no whitespace and no `://`:
    - A `\.(ts|tsx|mjs|js|json|md|yml|yaml|sh|tsv):\d+` match fails, with the message "cite a symbol, not a line".
    - Any other token containing `:` is skipped (Convex function refs).
    - A token is a path if its first `/`-segment is an entry in the repo root, or it ends in one of those extensions.
      - The path (before `#`) must exist, unless it is in `UNTRACKED_OK = ["playwright/.auth/"]`.
      - If the token has `#needle`, the file must contain the needle.
  - **(b) Commands.** Every `npm run <name>` in `README.md` names a script in `package.json`.
  - **(c) Banned words.** No `DOCS` file except the generated `docs/security/asvs-matrix.md` matches `/\b(compliant|certified|certification)\b/i`.
    - The matrix is excluded because its Requirement column quotes ASVS itself: 12.1.4 says "proper certification revocation".
    - `asvs-matrix.test.ts` applies the same pattern to every `MATRIX` reason instead.
- [ ] **Step 2:** Run `npx vitest run tests/unit/docs.test.ts`. Expected: PASS.
  - Fix any real broken citation the test finds in the existing docs, and list it in the report.
  - `docs/security/authorization.md` is generated, so never hand-edit it: fix `tests/authz/matrix.ts`, then run `UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts`.
- [ ] **Step 3: Write `tests/unit/asvs-matrix.test.ts`.**
  - Every `MATRIX` key is an ID in the TSV.
  - Every row's reason is non-empty, one line, at most 300 characters, and free of the banned words (docs test (c)).
  - `owned` has at least one resolving `path#needle`.
  - `inherited` has at least one resolving `path#needle` or `https://` URL.
  - The reason of every `gap` row matches `/Layer 4|production note|accepted/i`.
  - No evidence entry matches `/:\d+$|#L\d+$/`.
  - Every `FIXED` ID present in `MATRIX` has its fixed status.
  - The generated markdown equals `docs/security/asvs-matrix.md`. `UPDATE_DOCS=1` writes it, the same pattern as `tests/convex/authz-matrix.test.ts`.
  - Generator layout:
    - title;
    - a `<!-- Generated from tests/security/asvs-matrix.ts … -->` notice;
    - fixed intro copy: what the four statuses mean, and that the matrix is a classification, not a claim of conformance;
    - a summary table of status × level counts, computed;
    - one section per chapter, using ASVS 5.0's 17 chapter names, with columns `ID | L | Requirement | Status | Reason | Evidence`:
      - Requirement is the TSV text without its leading "Verify that ", cut at a word boundary to at most 100 characters, plus "…".
      - Escape `|`.
      - A chapter with no rows says "Not yet classified."
- [ ] **Step 4: Classify V1–V5** in `MATRIX` (V1 30, V2 13, V3 31, V4 16, V5 13), following the authoring rules.
  - Carries landing here: 4 (3.3.4), 7 (D3, in the V1/V2 input rules), 20 and 21 (2.4.1).
  - V3 cites Tasks 1–2's code and tests for 3.4.1, 3.4.3, 3.4.4, 3.4.5, 3.4.6, 3.4.8 and 3.5.8.
- [ ] **Step 5:** Run `UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts`, then `npx vitest run tests/unit/asvs-matrix.test.ts tests/unit/docs.test.ts`. Expected: PASS. Run the spot check.
- [ ] **Step 6:** Commit: `docs: ASVS matrix scaffold and checker; V1–V5 classified; docs citation checker`.

### Task 4: V6–V10 (122 rows) and `docs/security/sessions.md`

**Files:** Create `docs/security/sessions.md`. Modify `tests/security/asvs-matrix.ts` and the generated `docs/security/asvs-matrix.md`.

- [ ] **Step 1: Probe Clerk's session settings, read only.**
  - The owner reads the dev instance's maximum session lifetime and inactivity timeout from Clerk Dashboard → Sessions. Alternatively, the controller reads them in the dashboard with the owner's OK.
  - Record the values and the date read.
  - If they can't be read, `sessions.md` states Clerk's documented default with its URL and marks it unverified.
- [ ] **Step 2: Write `sessions.md`** with these sections:
  - **Session model**: the 60 s `__session` JWT and refresh (P7 cookie attributes).
  - **Lifetime and inactivity**: Step 1's values. The inactivity timeout needs Clerk Pro.
  - **Ending a session**:
    - sign-out with `Clear-Site-Data` (Task 2);
    - suspension through the Convex flag plus a Clerk ban (P17, with the 60 s token window);
    - admin termination through the ban (7.4.5).
  - **MFA enforcement**:
    - required in Clerk;
    - enforced at the Convex API (`efff5d7`);
    - session tasks;
    - Google sign-in, manually verified 2026-12-02 and not in automated tests.
  - **Step-up**: Layer 4. TOTP step-up is unproven, because P6 covered only the password case.
  - **The `fva` gap (R22)** and its compensating controls.
  - **Known gaps**: `__session` is not httpOnly; inactivity timeout is Pro-only. Carries 4, 6 and 12.
- [ ] **Step 3: Classify V6–V10** (V6 47, V7 19, V8 13, V9 7, V10 36).
  - V8 cites `docs/security/authorization.md` and `tests/convex/authz-matrix.test.ts`.
  - V9 rows note that the step-up token is Layer 4 (`gap`) and that the Clerk JWT is inherited.
  - Carry 5 (6.3.6 is inferred from P8) and carry 12 (6.8.4, 6.3.3).
- [ ] **Step 4:** Run `UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts`, then the two checkers. Expected: PASS. Run the spot check.
- [ ] **Step 5:** Commit: `docs: sessions doc; V6–V10 classified`.

### Task 5: V11–V13 (57 rows), `crypto-inventory.md`, `secrets-and-rotation.md`

**Files:** Create the two docs under `docs/security/`. Modify the matrix module and the generated doc.

- [ ] **Step 1: Write `crypto-inventory.md`** as one table with columns `Use | Algorithm and parameters | Implementation | Key | Evidence | Notes`. Rows:
  - the C2N and N2C HMAC-SHA256 signatures over the raw body (`crypto.subtle`, and n8n's Crypto node with credentials);
  - verification (`crypto.subtle.verify` in Convex; `crypto.timingSafeEqual` in the n8n Code node);
  - 128-bit CSPRNG nonces and their 600 s store;
  - the ±300 s window;
  - Clerk JWT verification in Convex (inherited);
  - TOTP (Clerk, inherited);
  - n8n credential encryption with `N8N_ENCRYPTION_KEY` (inherited);
  - Convex's `INSTANCE_SECRET` (inherited);
  - TLS: none inside compose (12.3.x gap). The `/n8n/overdue` response is unsigned and travels in plain HTTP inside compose (carry 19).
  - Close with what is not used: no password hashing of our own, no encryption at rest of our own (inherited from disk and hosting), and 13.3.3's isolated module (gap).
- [ ] **Step 2: Write `secrets-and-rotation.md`** (13.1.4).
  - For each secret, a row: name, purpose, where it's stored (`.env`, `.env.local`, Convex env, n8n credential), how it's generated (`scripts/gen-secrets.sh`, `scripts/gen-automation-keys.sh`, Clerk dashboard, `generate_admin_key.sh`), who reads it, the blast radius if leaked, and the rotation steps today.
  - The key IDs are fixed (`c2n-1`, `n2c-1`). Rotation with a previous-key window is Layer 4.
  - Revocation.
  - The rotation schedule the production note recommends.
  - 13.3.1 (vault) is a gap.
  - Name secrets only. Never values.
- [ ] **Step 3: Classify V11–V13** (V11 24, V12 12, V13 21).
- [ ] **Step 4:** Run the generator and the checkers. Expected: PASS. Run the spot check.
- [ ] **Step 5:** Commit: `docs: crypto inventory, secrets and rotation; V11–V13 classified`.

### Task 6: V14–V17 (63 rows), data classification, logging, risky components; the matrix is complete

**Files:** Create `data-classification.md`, `logging-inventory.md` and `risky-components.md` under `docs/security/`. Modify the matrix module, `tests/unit/asvs-matrix.test.ts` and the generated doc.

- [ ] **Step 1: Probe the Convex document-history period** (carry 3).
  - Run `docker compose exec backend env | cut -d= -f1 | grep -i -E 'retention|document'`. This prints names only.
  - Find the backend image's version or revision label (`docker image inspect`, `.Config.Labels`), then read `DOCUMENT_RETENTION_DELAY`'s default in `get-convex/convex-backend` at that revision (`crates/common/src/knobs.rs`).
  - Record the value and its source.
  - If it can't be pinned, the doc says "unverified: 2 days or 14 days" and names both sources.
- [ ] **Step 2: Write `data-classification.md`** (14.1.1, 14.1.2).
  - Classes: Public, Internal, Personal, Secret, each with its protection rules.
  - A field table covering every stored field in `convex/schema.ts`, n8n execution data, Mailpit messages and Clerk-held data, with columns `class | where | who can read | sent to whom | retention`.
  - The retention table from spec §6.8, with R75.
  - **What erasure leaves**: carries 8, 25 and 27, plus Step 1's result.
  - The minimal payloads to n8n (spec §6.7).
- [ ] **Step 3: Write `logging-inventory.md`** (16.1.1).
  - Per layer (Next.js, Convex logs, the Convex `auditEvents` table, n8n, Clerk, Mailpit): what is logged, the format, where it goes, how long it's kept, and who can read it.
  - The single encoder (`convex/lib/log.ts#encodeLogValue`).
  - Carries 1, 2, 18 and 23.
  - 16.4.3: a gap locally; the production note names Convex log streams to Datadog.
- [ ] **Step 4: Write `risky-components.md`** (15.1.4, 15.1.5).
  - Risky components: Clerk, self-hosted Convex (parity rests on one sentence of docs), n8n 3.4.1 with its runner, `@convex-dev/rate-limiter`, Next.js, Mailpit, Postgres, and the `ws` override (R79).
    - For each: why we use it, the version or digest pin, the risk, the mitigation, and the update policy.
  - Dangerous functionality:
    - n8n Code nodes (`NODE_FUNCTION_ALLOW_BUILTIN=crypto`, `N8N_BLOCK_ENV_ACCESS_IN_NODE`);
    - admin-key `npx convex run`;
    - operator mutations;
    - the retention job's deletes.
- [ ] **Step 5: Classify V14–V17** (V14 13, V15 21, V16 17, V17 12).
- [ ] **Step 6: Make completeness mandatory** in `asvs-matrix.test.ts`.
  - The `MATRIX` keys equal the TSV's 345 IDs, with level counts 70/183/92.
  - Every row's level is the TSV's (the generator reads levels from the TSV, so assert that the join finds every key).
  - Remove "Not yet classified." from the generator.
- [ ] **Step 7:** Run the generator and the checkers. Expected: PASS. Run the spot check.
- [ ] **Step 8:** Commit: `docs: data classification, logging inventory, risky components; ASVS matrix complete (345)`.

### Task 7: `docs/automation.md` (reliability and failure modes)

**Files:** Create `docs/automation.md`.

- [ ] **Step 1: Write `docs/automation.md`** with these sections, citing code as `path#needle`:
  1. **Delivery model**: the outbox in the same transaction, claim and confirm, the backoff (1 m, 5 m, 30 m, 2 h, 6 h), then `dead`.
  2. **What is guaranteed**: at most one send per attempt. Then the duplicate windows: carry 9.
  3. **How failures become visible**: dead rows, the error workflow and its Mailpit fallback, the `n8n_auth_failures` alarm, and the admin health view.
  4. **Which calls retry**: a table per node: spec §6.6 as amended by R29 and R23. Carries 11 and 13.
  5. **Scheduling**: carry 10; carry 26 (failed CLI runs).
  6. **Limits and scans**: the per-run caps; carry 28.
  7. **Recipient rules**: the address rule (R36), suspended recipients (D4, carry 14), the stale `lastError` (carry 29).
  8. **n8n configuration traps and pruning**: carries 26 and 27.
  9. **Accepted residuals**: carries 15 and 17.
  10. **What the tests cover**: the unit, convex-test, integration and E2E layers; carry 16.
- [ ] **Step 2:** Run `npx vitest run tests/unit/docs.test.ts`. Expected: PASS.
- [ ] **Step 3:** Commit: `docs: automation reliability and failure modes`.

### Task 8: README

**Files:** Modify `README.md` and `tests/unit/docs.test.ts`.

- [ ] **Step 1: Add test (d), the env table, to `docs.test.ts`.**
  - The README has a `## Environment variables` section.
  - Every name in the set below appears in that section:
    - `NAME=` lines in `.env.example` and `.env.local.example`;
    - every name in `docker-compose.yml`'s `${NAME}`, `${NAME:-default}` and `${NAME:?message}` forms (capture `[A-Z0-9_]+` after `${`);
    - `process.env.NAME` in `app/`, `components/`, `lib/`, `convex/`, `proxy.ts` and `next.config.ts`, minus `NODE_ENV`.
- [ ] **Step 2:** Run it. Expected: FAIL (no section yet).
- [ ] **Step 3: Rework the README**, keeping the existing setup sections 1–8 and their order.
  - **Top**: what LendLoop is, with the stack, and a map of the docs: every `docs/security/*.md`, `docs/automation.md`, `docs/production-note.md`, and the authorization and ASVS matrices.
  - **Architecture**:
    - a Mermaid diagram of spec §6.1's components;
    - one line per trust boundary naming its control (Clerk JWT, HMAC envelope with key IDs and nonces, input validation, per-IP limit).
  - **Environment variables**: a table with columns `Name | Set in | Secret | Purpose | Generated by`. Names only.
  - **Security and data-minimization decisions**: one bullet each, linking to the doc that owns the detail:
    - public DTO `{name, category}`;
    - email in no DTO;
    - outbox stores references only;
    - plain-text email;
    - roles read from the database;
    - suspension (two layers);
    - MFA at the Convex API;
    - retention and anonymization;
    - nonce CSP (D1, D2);
    - `Clear-Site-Data` (D5);
    - D3;
    - `hasLink` false positives (carry 32);
    - rate limits;
    - no conformance claim, with a pointer to the matrix.
  - **Manual checks**, each with steps and a "last done" date:
    - Google sign-in two-factor (spec §6.10's steps). It's not automated because Google blocks automated sign-ins.
    - The sign-in page with bot protection on, and the Google path: the browser console shows no `Content-Security-Policy` errors.
  - Carries 21, 22, 24 and 33 in §8; carry 30 in §5; carries 31 and 33 in §7.
- [ ] **Step 4:** Run `npx vitest run tests/unit/docs.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `docs: README architecture, env vars, security decisions, manual checks`.

### Task 9: Production note and talking points

**Files:** Create `docs/production-note.md` and `tasks/email-talking-points.md`.

- [ ] **Step 1: Write `docs/production-note.md`.** Each item says what changes, why, and its ASVS IDs.
  - **Hosting and TLS**: TLS everywhere; HSTS preload (3.7.4); TLS inside the service network (12.3.x); Convex Cloud gives `wss://` (4.4.1); OCSP stapling and ECH (12.1.4, 12.1.5).
  - **Identity**:
    - the app's own Google OAuth client and consent screen;
    - enterprise SSO through SAML or OIDC as the B2B next step;
    - Clerk Pro for session inactivity and lifetime limits;
    - re-check `__session`'s Secure flag and prefix (3.3.x).
  - **Edge controls**: an edge or WAF limit for `/` and `/n8n/*` (carries 20 and 22, R47); trust `x-forwarded-for` only from your own proxy.
  - **Secrets**: a vault or KMS (13.3.1, 13.3.3); the rotation schedule; signing v2 in Layer 4.
  - **Logging**: Convex log streams to Datadog (16.4.3); n8n logs.
  - **Email**: a real SMTP provider with SPF, DKIM and DMARC. Mailpit is dev-only.
  - **Data**: backups and how they interact with erasure; Convex document history (Task 6's value).
  - **Deferred to Layer 4**: step-up, CSP reporting, key rotation, the rest of supply-chain CI, and the `fva` probe.
- [ ] **Step 2: Write `tasks/email-talking-points.md`.**
  - Six to eight bullets for the application email's "security/privacy consideration in a healthcare or similar context". Each is a fact from this build with its evidence link.
  - Topics: data minimization (what n8n and the public page get), the audit trail, retention and erasure, MFA, the honest classification (with gap counts from the matrix), and what production would add.
  - The owner writes the email. This file makes no conformance claim.
- [ ] **Step 3:** Run `npx vitest run tests/unit/docs.test.ts`. Expected: PASS. Then commit: `docs: production note and email talking points`.

### Task 10: Close the layer

**Files:** Modify `tasks/todo.md`. Fixes come from review waves.

- [ ] **Step 1: Check the carry map.** For each row, find its text in the destination doc and tick it in `todo.md`. A row with no landing place is a defect: fix it before going on.
- [ ] **Step 2: Live verification.**
  - Run `npm run lint`, `npm run typecheck` and `npx vitest run`.
  - Then run `npx playwright test` against a fresh `npm run build && npm run start`.
  - If any `convex/` or `n8n/` file changed in this layer, deploy Convex, re-run `scripts/setup-automation.sh`, and also run `npm run test:integration`.
  - Record the counts.
- [ ] **Step 3: Owner's manual checks** (README "Manual checks"): Google two-factor, and the bot-protection and Google paths with no CSP errors. Fill in the dates.
- [ ] **Step 4: Independent pre-merge review.** Fresh reviewers get the spec, this plan and the code only.
  - **(A) Security and runtime**: every changed runtime file (Tasks 1–2).
  - **(B) Test rigor**: mutation probes on Tasks 1–2's tests, including those listed above.
  - **(C) Docs accuracy**:
    - Re-derive from the code, not from the matrix text, every L1 `owned` or `inherited` row, plus 25 other rows drawn at random with seed `20261203`.
    - Check every claim in the README security section and the production note.
    - Report overclaims and stale citations.
  - Fix waves, then delta reviews of the fix commits. R84's stopping rule applies: changed lines only; new minors in untouched text go to Layer 4.
- [ ] **Step 5: Close `tasks/todo.md`.**
  - Tick the Layer 3 items with commits.
  - Add a Layer 3 review section: changes from the plan and why, rulings, live counts.
  - Tick the README minors from the Layer 4 list (carry 33).
  - Add new carries to Layer 4.
- [ ] **Step 6: Push and open the PR.**
  - Check that `git rev-parse --abbrev-ref --symbolic-full-name '@{u}'` is `origin/Michael/layer3-docs`.
  - Push.
  - Open the PR to `master` with the summary and counts.
  - Check the PR's CI. It isn't enforced, so look.
  - Merge only on the owner's explicit yes.
