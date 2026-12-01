# LendLoop Layers 0–1 (Infrastructure, Feasibility Spike, Core App) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the local stack. Prove or disprove the design's unverified assumptions. Ship the core LendLoop app with authorization enforced in Convex and tested from a single authorization matrix.

**Architecture:**
- One docker-compose runs self-hosted Convex, n8n with its external task runner, Postgres and Mailpit, with every port bound to `127.0.0.1`. Next.js runs on the host. Clerk is the only cloud dependency.
- Every public Convex function goes through wrappers in `convex/lib/functions.ts`:
  - they resolve the caller from the `users` table, never from token claims;
  - mutations are split into a read-only `check` phase and a write-only `run` phase, so a denied request writes its audit row without committing anything else;
  - they return DTOs, never raw documents.

**Tech Stack:**
- Next.js 16 (App Router), React 19, `@clerk/nextjs` 7, `convex` 1.51, Tailwind 4
- `vitest` 5 with `convex-test`, `@playwright/test` with `@clerk/testing`
- Docker Compose with self-hosted Convex, n8n 3.4.1 plus `n8nio/runners` 3.4.1, Postgres 17, Mailpit v1.34.1

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md` (approved 2026-12-01). Read §4 (product rules) and §6 (architecture) before any task.

**Scope note:** This plan covers Layer 0 (infrastructure and spike) and Layer 1 (core app). Layers 2–4 (n8n automation, docs, L3 hardening) get their own plans **after** the spike results are in, because the spike decides the signing format (raw body or envelope), the rate-limiter approach and the E2E sign-in method. The roadmap lives in `tasks/todo.md`.

## Global Constraints

- **Package versions:** pin exact versions, with no `^` or `~`. The versions are next 16.4.6, @clerk/nextjs 7.10.11, convex 1.51.0, convex-test 0.0.75, vitest 5.1.2, @edge-runtime/vm 5.0.0, @playwright/test 1.65.1 and @clerk/testing 2.3.10. For react, typescript, eslint and tailwind, keep the exact versions `create-next-app` installs. Commit `package-lock.json`.
- **Docker images are pinned by digest** (`name@sha256:…`), with the tag in a trailing comment. Never use `latest`.
- **Ports:** every published port binds to `127.0.0.1`.
- **Secrets:** they live only in the gitignored `.env` (compose), `.env.local` (Next.js), Convex env vars (`npx convex env set`) and n8n credentials. Committed files contain only `.env.example`-style placeholders.
- **ASVS citations** use ASVS 5.0 IDs only, from `docs/security/asvs-5.0-requirements.tsv`.
- **Dates** are `YYYY-MM-DD` strings in UTC. "Today" is always `todayUtc(Date.now())` on the server.
- **Business limits:** loans last at most **30 days**, counting both the start and end date. A loan can start at most **90 days** after today. Tool name is **1–80** characters, description **1–500**, admin removal reason **1–200**, display name at most **60**.
- **Categories** (fixed list): `power_tools`, `hand_tools`, `garden`, `kitchen`, `camping`, `cleaning`, `other`. **Conditions:** `new`, `good`, `fair`, `worn`.
- **Error codes:** `UNAUTHENTICATED`, `NOT_PROVISIONED`, `ACCOUNT_SUSPENDED`, `FORBIDDEN`, `NOT_FOUND`, `INVALID_INPUT`, `CONFLICT`, `RATE_LIMITED`.
- **Suspension** (spec §4.8, added 2026-12-02): a suspended caller is denied by `getCaller` with `ACCOUNT_SUSPENDED`, and their tools are hidden from every listing.
  - Acting on an object the caller may not see returns **`NOT_FOUND`**, which hides whether the object exists.
  - A non-admin calling an admin function gets **`FORBIDDEN`**.
  - Callers only ever see the code. The detailed reason goes to the audit row or the log line.
- **Raw function builders:** no file outside `convex/lib/functions.ts` may import `query`, `mutation` or `action` from `_generated/server`. A test enforces this.
- **Banned in app code:** `dangerouslySetInnerHTML`, `eval` and `new Function`. An ESLint rule enforces this.
- **Testing bar (owner instruction, 2026-12-01): rigorous, never happy-path only.** The tests listed in each task are the minimum. Every new function's tests must also cover each of the following that applies:
  - **denial paths:** anonymous, non-owner or non-party, wrong role
  - **boundaries:** exactly at a limit, one past it, empty, max length, unicode, UTC date edges
  - **state conflicts:** stale, duplicate or concurrent actions
  - **injected failures:** downstream down, timeout, malformed input
  - **idempotency:** run the same thing twice

  E2E tests exercise abuse paths through the real API, not just the UI. Reviewers treat missing edge-case or failure-path coverage as an **Important** finding.
- **Commits:** commit after every task. Never push to `origin/main`. Work on `Michael/moonjelly` (or a feature branch), with the spike on `spike/layer0`.

## Review Focus

These five failure modes are the ones most likely to hurt a real user that the per-feature tests wouldn't catch on their own. Each one has a test pinned in the task named.

1. **Timezone edge.** A user in UTC+8 just after local midnight requests a loan for their "today", which is still yesterday on the server. Expected: the date picker's minimum is the server's `todayUtc`, served by `users.me`, so the request never goes out stale. (Task 5 `me returns todayUtc`, Task 9 picker min.)
2. **Stale tab.** The lender approves a request in one tab that was already declined or cancelled in another. Expected: `{ok:false, code:"CONFLICT"}` and a "refresh and try again" message, not a crash. (Task 7 `approve on non-requested loan returns CONFLICT`.)
3. **Double-click on "Request".** Expected: only one request is created, and the second click gets `CONFLICT`. (Task 7 `duplicate overlapping request by same borrower returns CONFLICT`.)
4. **Hostile or odd text in tool names.** This covers leading and trailing spaces, zero-width characters, the bidi override characters U+202A–U+202E and U+2066–U+2069, and C0 control characters. Expected: text is trimmed and NFC-normalized; bidi and control characters are rejected with `INVALID_INPUT`; emoji is allowed. (Task 4 validation tests.)
5. **Sign-in identity missing a name or email.** Expected: `users.ensure` still creates the user, with display name "Neighbor" and email unset. Notifications for that user are skipped later (Layer 2). (Task 5 `ensure tolerates missing name and email`.)

---

### Task 1: Local infrastructure (docker-compose)

**Files:**
- Create: `docker-compose.yml`, `infra/n8n/n8n-task-runners.json`, `.env.example`, `scripts/gen-secrets.sh`, `scripts/smoke-infra.sh`
- Modify: `.gitignore` (create it if missing: `.env`, `.env.local`, `node_modules/`, `.next/`, `playwright-report/`, `test-results/`)

**Interfaces:**
- Produces:
  - service names on the compose network: `convex-backend` (:3210 API, :3211 HTTP actions), `convex-dashboard` (:6791), `n8n` (:5678), `n8n-runners`, `n8n-postgres`, `mailpit` (:1025 SMTP, :8025 UI and API)
  - env vars in `.env`: `INSTANCE_NAME`, `INSTANCE_SECRET`, `N8N_ENCRYPTION_KEY`, `N8N_RUNNERS_AUTH_TOKEN`, `POSTGRES_PASSWORD`

- [ ] **Step 1: Write `scripts/smoke-infra.sh` (failing)**
  - Use `set -euo pipefail`. Each check prints `PASS <name>` or exits non-zero with `FAIL <name>`.
  - It checks:
    - `curl -fsS http://127.0.0.1:3210/version`
    - `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3211/` is not `000`
    - `curl -fsS http://127.0.0.1:6791`
    - `curl -fsS http://127.0.0.1:5678/healthz`
    - `curl -fsS http://127.0.0.1:8025/api/v1/info`
    - `docker compose config` contains no `:latest` and every `image:` contains `@sha256:`
    - every `published` port in `docker compose config --format json` has `host_ip` equal to `127.0.0.1`
- [ ] **Step 2: Run it and confirm it fails.** Run `bash scripts/smoke-infra.sh`. Expected: `FAIL` on the first check.
- [ ] **Step 3: Write `scripts/gen-secrets.sh`.**
  - If `.env` exists, exit 1 with the message "refusing to overwrite .env".
  - Otherwise write `.env` with `INSTANCE_NAME=lendloop`, `INSTANCE_SECRET=$(openssl rand -hex 32)`, `N8N_ENCRYPTION_KEY=$(openssl rand -hex 32)`, `N8N_RUNNERS_AUTH_TOKEN=$(openssl rand -hex 32)` and `POSTGRES_PASSWORD=$(openssl rand -hex 24)`, then `chmod 600 .env`.
  - `.env.example` lists the same keys with empty values and a comment saying to run `scripts/gen-secrets.sh`.
- [ ] **Step 4: Write `docker-compose.yml`.**
  - **Pin the images.** For each image, run `docker pull <image:tag>` and then `docker inspect --format '{{index .RepoDigests 0}}' <image:tag>`. Write the result as `image: <digest>  # <tag>`. The images are `ghcr.io/convex/convex-backend:latest` and `ghcr.io/convex/convex-dashboard:latest`, whose digests you record on the day, plus `docker.n8n.io/n8nio/n8n:3.4.1`, `n8nio/runners:3.4.1`, `postgres:17` and `axllent/mailpit:v1.34.1`.
  - **`convex-backend` and `convex-dashboard`:** start from the official self-hosted compose file at `get-convex/convex-backend/self-hosted/docker/docker-compose.yml`. Add these settings:
    - `INSTANCE_NAME` and `INSTANCE_SECRET` from `.env`. The image default is a well-known secret, which ASVS 13.2.3 forbids.
    - `DISABLE_BEACON=true` (14.2.3)
    - `REDACT_LOGS_TO_CLIENT=true` (16.5.1)
    - `DISABLE_METRICS_ENDPOINT=true` (13.4.5)
    - Leave `DOCUMENT_RETENTION_DELAY` at its default. Its effect, deleted data lingering for 2 days, gets documented in Layer 3.
  - **`n8n`** gets these env vars:
    - `DB_TYPE=postgresdb` plus the postgres connection vars
    - `N8N_ENCRYPTION_KEY`
    - `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_AUTH_TOKEN`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`
    - `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`
    - `GENERIC_TIMEZONE=UTC`
    - `N8N_DIAGNOSTICS_ENABLED=false`
    - `N8N_SECURE_COOKIE=false`, with a comment: `# shortcut: plain http on localhost, set true behind TLS in production`
    - `WEBHOOK_URL=http://n8n:5678/`
  - **`n8n-runners`** connects with `N8N_RUNNERS_TASK_BROKER_URI=http://n8n:5679` and `N8N_RUNNERS_AUTH_TOKEN`. Mount `infra/n8n/n8n-task-runners.json` at `/etc/n8n-task-runners.json`. In that file, the JS runner's `env-overrides` sets `"NODE_FUNCTION_ALLOW_BUILTIN": "crypto"` and nothing else.
  - **`mailpit`** publishes `127.0.0.1:8025:8025` only. SMTP on :1025 stays internal to the network.
  - **Every** published port uses the `127.0.0.1:` prefix. Every service gets a healthcheck.
- [ ] **Step 5: Start the stack and run the smoke test.** Run `bash scripts/gen-secrets.sh && docker compose up -d --wait && bash scripts/smoke-infra.sh`. Expected: every check prints `PASS`.
- [ ] **Step 6: Commit.** Run `git add docker-compose.yml infra scripts .env.example .gitignore && git commit -m "infra: pinned local stack (self-hosted Convex, n8n + runners, Postgres, Mailpit)"`.

---

### Task 2: Layer 0 feasibility spike (throwaway code, kept results)

**Files:**
- Spike code lives only on branch `spike/layer0`, under `spike/` (a Convex functions dir, a minimal Next.js page and n8n probe workflows). **None of it is merged.**
- Create on the working branch: `docs/spike/layer0-results.md`

**Interfaces:**
- Produces: `docs/spike/layer0-results.md`, with one row per probe: `ID | result PASS/FAIL | evidence (command output or screenshot path) | consequence`. It ends with a **Gate** line set to either `PROCEED` or `STOP: <reason>`, applying the policy in spec §5.

Each probe is one step: build the smallest thing that answers the question, run it, and record the evidence.

- [ ] **P1 Convex cron.** Add `crons.interval("probe", {minutes: 1}, internal.probe.tick)`, which inserts a row into `probe`. Pass: 2 or more rows within 3 minutes.
- [ ] **P2 Scheduler.** A mutation calls `ctx.scheduler.runAfter(0, internal.probe.tick)`. Pass: a row appears within 5 seconds.
- [ ] **P3 Web Crypto HMAC in an HTTP action.** On `POST /probe/hmac`, import the key `"Jefe"` with `{name:"HMAC", hash:"SHA-256"}` and sign `"what do ya want for nothing?"`. Pass: the hex output equals `5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843` (RFC 4231 test case 2). Also `crypto.subtle.verify` must return true for that signature and false after flipping one bit.
- [ ] **P4 Rate-limiter component.** Install `@convex-dev/rate-limiter@0.4.3` and add `convex/convex.config.ts` with `app.use(rateLimiter)`. Define a limit of 1 per minute, then call it twice. Pass: the second call reports `ok:false`. If it fails, record `FALLBACK: table-based limiter`.
- [ ] **P5 Clerk to Convex identity.** Activate the Convex integration in the Clerk dashboard. Customize the session token to `{"email":"{{user.primary_email_address}}","name":"{{user.first_name}}"}`. Add `convex/auth.config.ts` with `{providers:[{domain: process.env.CLERK_JWT_ISSUER_DOMAIN, applicationID:"convex"}]}` and run `npx convex env set CLERK_JWT_ISSUER_DOMAIN <issuer>`. Pass: a `whoami` query returns `tokenIdentifier`, `email` and `name` for a signed-in user.
- [ ] **P6 Clerk re-verification in a server action.** A server action returns the result of `(await auth()).has({ reverification: "strict" })`. Pass: it's `true` right after sign-in and `false` after waiting 11 minutes, and completing `useReverification()` makes it `true` again.
- [ ] **P7 Cookie attributes.** Use Playwright's `context.cookies()` after sign-in. Record `httpOnly`, `secure`, `sameSite` and the name prefix for `__session` and `__client_uat`. These are evidence for ASVS 3.3.x.
- [ ] **P8 Remaining email paths.** In the Clerk dev instance:
  - Configure it: require MFA, use password with authenticator app (TOTP) or passkey, and turn off email code and email link as sign-in factors.
  - Try sign-up, sign-in from a new browser profile, and password reset.
  - Record which of these still send email. Those paths become rows in the gap list.
- [ ] **P9 E2E sign-in with MFA required.** Try `@clerk/testing`'s `clerk.signIn({ page, emailAddress })`, which uses a sign-in token, against a test user. Pass: Playwright reaches a signed-in page. Record the working method, or `FAIL`.
- [ ] **P10 Convex to n8n over the compose network.** An action calls `fetch("http://n8n:5678/webhook/probe", {method:"POST"})` against an activated probe workflow. Pass: HTTP 200. Self-hosted Convex may block private addresses, so record any error verbatim.
- [ ] **P11 n8n to Convex, byte-exact raw body.**
  - Add a Convex HTTP route `POST /probe/echo` that returns `{sha256: hex(SHA-256(await req.arrayBuffer())), contentType}`.
  - Build an n8n workflow: a Set node builds the string `{"b":"é","a":1}`, a Crypto node computes its SHA256, and an HTTP Request node POSTs that string as a raw body with `Content-Type: application/json`.
  - Pass: the two hashes are equal.
  - If it fails, repeat with the envelope `{"payload":"<string>"}` and hash only the `payload` field on both sides. Record which one passed.
- [ ] **P12 n8n inbound HMAC check.**
  - Create a Crypto credential `probe-hmac` with secret `Jefe`.
  - Build: Webhook (POST, Raw Body on) → Crypto node (HMAC SHA256, Binary File on, property `data`, credential `probe-hmac`, hex output) → Code node that does `require('crypto').timingSafeEqual` between the computed hex and the `x-lendloop-signature` header with its `v1=` prefix stripped.
  - Pass: a valid signature passes, and a body with one byte changed fails.
  - This also proves the runner's `crypto` allow-list works.
- [ ] **P13 Deduplication across executions.** Put a Remove Duplicates node ("across executions", keyed on `eventId`) before a Send Email node pointed at Mailpit. POST the same body twice. Pass: `GET http://127.0.0.1:8025/api/v1/messages` shows exactly 1 message.
- [ ] **P14 Error workflow after retries run out.**
  - Activate a workflow whose HTTP Request node targets `http://nowhere.invalid`, with Retry On Fail, 3 tries, 1000 ms apart, and On Error set to stop the workflow.
  - Its Error workflow sends an email to Mailpit.
  - Trigger it through its webhook, which counts as a production execution.
  - Pass: an error email arrives after the retries.
- [ ] **P15 Exports contain no secrets.** Run `docker compose exec n8n n8n export:workflow --all --separate --output=/tmp/export`, then `docker compose cp n8n:/tmp/export ./spike/export`, then `grep -r "Jefe" spike/export`. Pass: zero hits, with only the credential name and ID present.
- [ ] **P16 Schedule catch-up.** A newly added Schedule Trigger on 3.4.1 offers "Run the Most Recent Missed Execution". Pass: the option exists. Record a screenshot.
- [ ] **Gate: write `docs/spike/layer0-results.md` and apply spec §5.**
  - A failure in P1, P2, P3 or P5 means `STOP: recommend topology B`, and you message the owner before any further task.
  - A P10 failure (self-hosted Convex can't reach n8n on the compose network) means `STOP`. Record the error verbatim and bring options to the owner, because topology A depends on it.
  - A P12 or P14 failure means `STOP`. Both are required by the posting, so bring options to the owner.
  - A P13 failure means using the design's fallback: Convex records the processed `eventId` and n8n checks it before sending. Record it for the Layer 2 plan.
  - Any secret found in P15 means `STOP`.
  - A P4 failure means a table-based limiter, recorded for the Layer 4 plan.
  - A P11 failure means the envelope protocol, recorded for the Layer 2 plan.
  - A P6 failure means 7.5.3 is listed as a gap.
  - A P9 failure means E2E uses a separate Clerk dev instance without MFA, and that's documented.
- [ ] **Commit the results:** `git add docs/spike && git commit -m "docs: Layer 0 spike results"`.

---

### Task 3: App scaffold, Clerk and Convex wiring, baseline security headers

**Files:**
- Create (with `create-next-app`): `package.json`, `app/layout.tsx`, `app/page.tsx` (placeholder), `next.config.ts`, `eslint.config.mjs`, `tsconfig.json`
- Create: `app/ConvexClientProvider.tsx`, `proxy.ts`, `convex/auth.config.ts`, `.env.local.example`, `vitest.config.ts`, `playwright.config.ts`, `tests/e2e/headers.spec.ts`

**Interfaces:**
- Produces:
  - `<ConvexClientProvider>` wraps `ConvexProviderWithClerk` with `useAuth` from `@clerk/nextjs`
  - env vars `NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`
  - protected route prefixes `/tools`, `/listings`, `/requests`, `/incoming`, `/admin`
  - npm scripts `test` (vitest run), `test:e2e` (playwright test), `typecheck` (tsc --noEmit), `lint`

- [ ] **Step 1: Scaffold.** Run `npx create-next-app@16.4.6 . --ts --app --tailwind --eslint --no-src-dir --import-alias "@/*" --use-npm`. If it refuses because `docs/` or `tasks/` exist, scaffold into a temp directory and move the files in. Then run `npm i -E convex@1.51.0 @clerk/nextjs@7.10.11` and `npm i -D -E vitest@5.1.2 convex-test@0.0.75 @edge-runtime/vm@5.0.0 @playwright/test@1.65.1 @clerk/testing@2.3.10`. Strip any `^` or `~` that `create-next-app` wrote.
- [ ] **Step 2: Connect Convex.** Run `docker compose exec convex-backend ./generate_admin_key.sh` and copy the key it prints. Then add `CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210` and `CONVEX_SELF_HOSTED_ADMIN_KEY=<key>` to `.env.local`. Copy the P5 `convex/auth.config.ts`, then run `npx convex dev --once`. Expected: `convex/_generated/` is created and the command reports no errors. Commit `_generated`.
- [ ] **Step 3: Write the failing headers test, `tests/e2e/headers.spec.ts`.** `test("baseline security headers on /")` asserts, for `GET /`:
  - `x-powered-by` is absent
  - `x-content-type-options` is `nosniff`
  - `referrer-policy` is `strict-origin-when-cross-origin`
  - `cross-origin-opener-policy` is `same-origin`
  - `x-frame-options` is `DENY`
  - `content-security-policy` contains `frame-ancestors 'none'`
  - `permissions-policy` contains `camera=()`

  `test("signed-in routes are no-store")` asserts that an unauthenticated `GET /tools` redirects to sign-in and that the response's `cache-control` contains `no-store`. Run `npx playwright test tests/e2e/headers.spec.ts` and expect FAIL.
- [ ] **Step 4: Implement the headers.**
  - In `next.config.ts`: `poweredByHeader:false`, and `headers()` sets the values above on `/(.*)`. Set `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`. For CSP, set only `frame-ancestors 'none'` for now; the full nonce-based CSP comes in Layer 4.
  - In `proxy.ts`: `clerkMiddleware` with `createRouteMatcher` for the protected prefixes, calling `auth.protect()`, and set `Cache-Control: no-store` on responses for those prefixes.
  - Next 16 calls this file `proxy.ts`. If `next build` doesn't list it, rename it to `middleware.ts`.
  - In `app/layout.tsx`: `<ClerkProvider><ConvexClientProvider>…`.
- [ ] **Step 5: Run the test.** Run `npx playwright test tests/e2e/headers.spec.ts`. Expected: PASS.
- [ ] **Step 6: Configure Vitest.** In `vitest.config.ts`, set `environment:"edge-runtime"` and `server:{deps:{inline:["convex-test"]}}`, with `include:["tests/unit/**/*.test.ts","tests/convex/**/*.test.ts"]`.
- [ ] **Step 7: Add the banned-API lint rule.** In `eslint.config.mjs`, add `no-restricted-syntax` banning the JSX attribute `dangerouslySetInnerHTML`, plus `no-eval` and `no-new-func` as errors. Run `npm run lint`. Expected: 0 errors.
- [ ] **Step 8: Commit.** `git commit -am "feat: Next.js + Clerk + Convex scaffold with baseline security headers"` (also add the new files).

---

### Task 4: Domain constants, dates and input validation (pure functions)

**Files:**
- Create: `convex/lib/domain.ts`, `convex/lib/dates.ts`, `convex/lib/validation.ts`, `convex/lib/errors.ts`
- Test: `tests/unit/dates.test.ts`, `tests/unit/validation.test.ts`

**Interfaces:**
- Produces:
```ts
// domain.ts
export const CATEGORIES = ["power_tools","hand_tools","garden","kitchen","camping","cleaning","other"] as const;
export const CONDITIONS = ["new","good","fair","worn"] as const;
export const LOAN_STATUSES = ["requested","approved","declined","cancelled","returned","notReturned"] as const;
export type Category = typeof CATEGORIES[number]; export type Condition = typeof CONDITIONS[number]; export type LoanStatus = typeof LOAN_STATUSES[number];
export const vLoanStatus /* v.union of v.literal per status */;
export const LIMITS = { nameMax: 80, descriptionMax: 500, reasonMax: 200, displayNameMax: 60, loanMaxDays: 30, bookAheadMaxDays: 90, pageMax: 50 } as const;
export const vCategory /* v.union of v.literal per category */; export const vCondition;
// errors.ts
export type ErrorCode = "UNAUTHENTICATED"|"NOT_PROVISIONED"|"ACCOUNT_SUSPENDED"|"FORBIDDEN"|"NOT_FOUND"|"INVALID_INPUT"|"CONFLICT"|"RATE_LIMITED";
export class AppError extends Error { constructor(public code: ErrorCode, public reason: string) }
export type Result<T> = { ok: true; data: T } | { ok: false; code: ErrorCode };
// dates.ts  (IsoDate = string "YYYY-MM-DD")
export function todayUtc(nowMs: number): string;
export function isIsoDate(s: string): boolean;          // strict format and a real calendar date
export function addDays(d: string, n: number): string;
export function daysBetween(a: string, b: string): number; // b − a, in days
export function rangesOverlap(aS: string, aE: string, bS: string, bE: string): boolean; // inclusive
// validation.ts (throws AppError("INVALID_INPUT", reason))
export function cleanText(s: string, opts: { min: number; max: number; multiline: boolean }): string;
export function validateToolInput(i: { name: string; category: string; condition: string; description: string }): { name: string; category: Category; condition: Condition; description: string };
export function validateLoanDates(start: string, end: string, today: string): void;
```

- [ ] **Step 1: Write the failing tests.**
  - `dates.test.ts`:
    - `todayUtc(Date.UTC(2026,11,10,23,59))` is `"2026-12-10"`
    - `isIsoDate("2026-02-30")` and `isIsoDate("2026-1-05")` are false, and `isIsoDate("2028-02-29")` is true
    - `addDays("2026-12-31",1)` is `"2027-01-01"`
    - `daysBetween("2026-12-01","2026-12-31")` is `30`
    - `rangesOverlap("2026-12-01","2026-12-05","2026-12-05","2026-12-09")` is true, and with the second range starting `"2026-12-06"` it's false
  - `validation.test.ts`, with today `"2026-12-10"`:
    - Dates:
      - `validateLoanDates("2026-12-10","2027-01-08",today)` passes (30 days, both ends counted)
      - ending `"2027-01-09"` throws INVALID_INPUT
      - starting `"2026-12-09"` throws
      - start `"2027-03-10"` (90 days ahead) passes, and `"2027-03-11"` throws
      - an end date before the start throws
    - Text:
      - `cleanText("  Drill  ",…)` returns `"Drill"`
      - `"Dr\u202Eill"`, `"Dr\u2066ill"` and `"Dr\u0007ill"` throw
      - `"Drill 🔧"` passes
      - `"e\u0301"` is normalized to `"\u00e9"`
      - `"\n"` is allowed only when `multiline:true`
    - Tool input:
      - an 81-character name throws
      - category `"weapons"` throws
      - an empty description throws
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run tests/unit`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.** `cleanText` does NFC normalize, then trim, then rejects `[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200B-\u200F]`; `\n` and `\r\n` are allowed only when `multiline` is set. Then it checks length in code points (`[...s].length`). Dates use UTC arithmetic on `Date.UTC`.
- [ ] **Step 4: Run them and confirm they pass.** Run `npx vitest run tests/unit`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add convex/lib tests/unit && git commit -m "feat: domain constants, UTC date rules and input validation"`.

---

### Task 5: Schema, audit log, function wrappers, user provisioning and the authorization matrix

**Files:**
- Create: `convex/schema.ts`, `convex/lib/log.ts`, `convex/lib/audit.ts`, `convex/lib/authz.ts`, `convex/lib/functions.ts`, `convex/lib/dto.ts`, `convex/users.ts`
- Test: `tests/convex/setup.ts`, `tests/convex/wrappers.test.ts`, `tests/convex/users.test.ts`, `tests/convex/no-raw-exports.test.ts`, `tests/authz/matrix.ts`, `tests/authz/render.ts`, `tests/convex/authz-matrix.test.ts`
- Create: `docs/security/authorization.md` (generated)

**Interfaces:**
- Consumes: Task 4's `AppError`, `Result`, `LIMITS`, `todayUtc`.
- Produces:
```ts
// schema.ts: tables and indexes exactly as spec §6.2, with these refinements:
// users: +clerkUserId (= identity.subject); index by_token ["tokenIdentifier"], by_email ["email"], by_clerk_id ["clerkUserId"];
//        email optional; anonymizedAt, suspendedAt, suspendedBy (Id<"users"> | "operator"), suspensionReason optional
// tools: index by_owner ["ownerId"], by_category ["category"], by_removed ["removedAt"]
// loans: status vLoanStatus (Task 4);
//        indexes by_tool_status ["toolId","status"], by_borrower ["borrowerId"], by_lender ["lenderId"], by_status_end ["status","endDate"]
// outbox: { eventKey, kind: NotificationKind, loanId, recipientId, status: "pending"|"delivered"|"dead"|"skipped",
//           attempts, nextAttemptAt, lastError? }  index by_eventKey, by_status_next ["status","nextAttemptAt"]
//   (references only; the PII payload is built at delivery time in Layer 2, which minimizes data at rest)
// auditEvents: { at, requestId, actorId?, actor: "user"|"operator"|"system", action, targetType, targetId?, decision: "allow"|"deny", reason? } index by_at
// reminders, automationEvents, usedNonces: per spec §6.2 (used in Layer 2)
export type NotificationKind = "request_created"|"request_approved"|"request_declined"|"request_auto_declined"
  |"request_cancelled"|"loan_cancelled"|"loan_cancelled_by_admin"|"overdue_escalation";
// log.ts
export function encodeLogValue(v: unknown): unknown;   // escapes C0/C1 control chars as \uXXXX, truncates strings > 500
export function log(level: "info"|"warn"|"error", event: string, fields: Record<string, unknown>): void; // one JSON line
// audit.ts
export async function writeAudit(db: DatabaseWriter, e: Omit<Doc<"auditEvents">,"_id"|"_creationTime"|"at">): Promise<void>;
// authz.ts
export async function getCaller(ctx: { auth: Auth; db: DatabaseReader }): Promise<Doc<"users">>; // UNAUTHENTICATED | NOT_PROVISIONED | ACCOUNT_SUSPENDED (suspendedAt set)
export function assertAdmin(u: Doc<"users">): void;                                  // FORBIDDEN
export function assertToolOwner(u: Doc<"users">, t: Doc<"tools"> | null): asserts t is Doc<"tools">;   // NOT_FOUND (also if removed)
export function assertLoanParty(u: Doc<"users">, l: Doc<"loans"> | null): asserts l is Doc<"loans">;  // NOT_FOUND
// functions.ts — the ONLY importer of query/mutation from _generated/server
type CheckCtx = { db: DatabaseReader; user: Doc<"users">; now: number; today: string };
type RunCtx   = { db: DatabaseWriter; user: Doc<"users">; now: number; today: string; scheduler: Scheduler };
export function publicQuery<A, R>(def: { args: A; handler: (ctx: { db: DatabaseReader; now: number; today: string }, args) => Promise<R> });
export function userQuery<A, R>(def: { args: A; handler: (ctx: CheckCtx, args) => Promise<R> });
export function adminQuery<A, R>(def: { action: string; args: A; handler: (ctx: CheckCtx, args) => Promise<R> }); // logs allow/deny, throws ConvexError({code}) on deny
export function userMutation<A, P extends { audit: { targetType: string; targetId?: string } }, O>(def: {
  action: string; args: A;
  check: (ctx: CheckCtx, args) => Promise<P>;     // read-only; throw AppError to deny
  run: (ctx: RunCtx, args, plan: P) => Promise<O>; // writes only; must not throw AppError
}): RegisteredMutation<"public", A, Promise<Result<O>>>;
export function adminMutation<…same…>(…);          // also runs assertAdmin before check
export function identityMutation<A, R>(def: { action: string; args: A;
  handler: (ctx: { db: DatabaseWriter; identity: UserIdentity; now: number }, args) => Promise<R> }); // identity required (else throws ConvexError UNAUTHENTICATED), users row not required; only users.ensure uses it
// users.ts
export const ensure: identityMutation  // args {}: upsert by tokenIdentifier; clerkUserId = identity.subject; displayName = cleaned identity.name || "Neighbor"; email = identity.email (optional); lastSeenAt; never sets role/trustedLender/suspension fields from identity; audit "user.first_seen" on insert
export const me: userQuery             // → { displayName, role, trustedLender, todayUtc }
```
- **Wrapper semantics** (they're the security core, so they're spelled out here):
  - A **mutation** first runs `getCaller` (and, for `adminMutation`, `assertAdmin`), then `check` with a reader-only db.
  - If either throws an `AppError`, it writes `writeAudit({decision:"deny", reason: err.reason, …})`, calls `log("warn","authz.deny",…)` and **returns** `{ok:false, code}`. Nothing else was written, because `check` couldn't write.
  - **Exception:** an `UNAUTHENTICATED` deny (no identity at all) is logged with `log(...)` only and writes **no** audit row. Otherwise anonymous callers could grow the audit table without limit before rate limiting exists. Logging the decision still satisfies 16.3.2.
  - Otherwise it runs `run`, then `writeAudit({decision:"allow", …plan.audit})`, and returns `{ok:true, data}`.
  - Non-`AppError` throws propagate, which rolls back the transaction, and the client sees a generic error.
  - A **query** catches an `AppError`, logs `authz.deny`, and throws `ConvexError({code})`. Queries can't write, so their decisions go to logs only (spec §6.3).

- [ ] **Step 1: Write `tests/convex/setup.ts`.** It exports:
  - `makeT()`, which returns `convexTest(schema, import.meta.glob("../../convex/**/*.ts"))`
  - `as(t, who: "owner"|"other"|"admin")`, which uses `t.withIdentity({subject, name, email})`
  - `seedUsers(t)`, which calls `users.ensure` for each identity, then promotes admin with `t.run(ctx => ctx.db.patch(adminId, {role:"admin"}))`. Task 8 switches this to the real `setRole`.
- [ ] **Step 2: Write the failing tests.**
  - `wrappers.test.ts` exercises the wrappers through real functions only, never test-only Convex functions:
    - `anonymous me throws UNAUTHENTICATED`
    - `identity without users row → NOT_PROVISIONED`
    - `deny writes audit row with decision deny and returns ok:false`, using `tools.update` on a missing id. Mark this one `it.todo` until Task 6 adds `tools.update`.
    - `anonymous mutation writes no audit row`: an anonymous `tools.create` returns `{ok:false, code:"UNAUTHENTICATED"}`, and the `auditEvents` count is unchanged. Mark it `it.todo` until Task 6.
  - `users.test.ts`:
    - `ensure creates user with role user`
    - `ensure twice keeps one row and updates lastSeenAt`
    - `ensure ignores role in identity claims`: a custom claim `role:"admin"` still gives `role:"user"`
    - `ensure tolerates missing name and email`: displayName is `"Neighbor"`, email is `undefined`
    - `me returns todayUtc`: with `vi.setSystemTime(Date.UTC(2026,11,10,23,30))` it's `"2026-12-10"`
    - `ensure stores clerkUserId from identity.subject`
    - `suspended user me throws ACCOUNT_SUSPENDED`: seed `suspendedAt` with `t.run`
    - `ensure does not clear suspension`: `suspendedAt` is unchanged after `ensure`
  - `no-raw-exports.test.ts`: read every `convex/**/*.ts` except `_generated/**` and `lib/functions.ts`, and assert that none matches `/import\s*{[^}]*\b(query|mutation|action)\b[^}]*}\s*from\s*["'][./]*_generated\/server["']/`.
  - `log` encoder: `encodeLogValue("a\nb\u0000")` is `"a\\u000ab\\u0000"`.
- [ ] **Step 3: Run them and confirm they fail.** Run `npx vitest run tests/convex`. Expected: FAIL.
- [ ] **Step 4: Implement `schema.ts`, `log.ts`, `audit.ts`, `authz.ts`, `functions.ts`, `dto.ts` (empty projection module for now) and `users.ts`, following the Interfaces above.** `requestId` comes from `crypto.randomUUID()` per invocation, and the same value is passed to the audit row and the log line. Run `npx convex dev --once` to regenerate types.
- [ ] **Step 5: Run the tests and confirm they pass.** Run `npx vitest run tests/convex tests/unit`. Expected: PASS (the `it.todo` stays pending).
- [ ] **Step 6: Build the authorization matrix harness.**
  - `tests/authz/matrix.ts` exports `MATRIX: Row[]`, where `Row = { fn: string; kind: "query"|"mutation"; rule: string; anonymous: Outcome; owner: Outcome; other: Outcome; admin: Outcome; invoke: (t, who, fx) => Promise<unknown> }` and `Outcome = "allow" | \`deny:${ErrorCode}\``.
  - Add rows for `users.ensure` and `users.me` now. Later tasks add their own rows.
  - `tests/authz/render.ts` exports `renderAuthzDoc(rows): string`, a Markdown table with columns `Function | Kind | Rule | Anonymous | Owner | Other user | Admin`.
  - `tests/convex/authz-matrix.test.ts`, for each row and each role:
    - `invoke` and assert the outcome. For mutations, `allow` means `ok:true` and `deny:X` means `{ok:false, code:X}`. For queries, `deny:X` means a `ConvexError` with `data.code === X`.
    - Assert that `docs/security/authorization.md` equals `renderAuthzDoc(MATRIX)`. When `UPDATE_DOCS=1` is set, write the file instead of comparing.
- [ ] **Step 7: Generate the doc and run the tests.** Run `UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts && npx vitest run`. Expected: PASS, and `docs/security/authorization.md` is created.
- [ ] **Step 8: Commit.** `git add convex tests docs/security && git commit -m "feat: schema, audited check/run wrappers, user provisioning, authz matrix harness"`.

---

### Task 6: Tools (F-01 public list, F-03 manage own, F-04 browse, F-08 my listings)

**Files:**
- Create: `convex/tools.ts`, `convex/lib/availability.ts`
- Modify: `convex/lib/dto.ts`, `tests/authz/matrix.ts`
- Test: `tests/convex/tools.test.ts`

**Interfaces:**
- Consumes: the Task 5 wrappers, `validateToolInput`, `LIMITS.pageMax`.
- Produces:
```ts
// availability.ts
export type Availability = { state: "available" } | { state: "on_loan"; until: string } | { state: "overdue" };
export async function getAvailability(db: DatabaseReader, toolId: Id<"tools">, today: string): Promise<Availability>;
//   overdue if any approved loan has endDate < today; else on_loan if one covers today; else available
// dto.ts
export type PublicToolDto = { name: string; category: Category };
export type ToolCardDto = { id: Id<"tools">; name: string; category: Category; condition: Condition; description: string;
  availability: Availability; owner: { displayName: string; trustedLender: boolean }; isMine: boolean };
export function toPublicTool(t: Doc<"tools">): PublicToolDto;
export async function toToolCard(db, t, caller, today): Promise<ToolCardDto>;
// tools.ts
export const listPublic: publicQuery  // args {} → PublicToolDto[]; non-removed AND availability "available"; newest 100
export const browse: userQuery        // args { category?: Category; paginationOpts } → PaginationResult<ToolCardDto>; numItems clamped to 50
export const mine: userQuery          // → ToolCardDto[] (newest 100, non-removed)
export const create: userMutation     // action "tools.create"; args { name, category, condition, description } → Result<{ id }>
export const update: userMutation     // action "tools.update"; args { toolId, name, category, condition, description } → Result<null>
export const remove: userMutation     // action "tools.delete"; args { toolId } → Result<null>; soft delete (removedBy = owner, removalReason "owner_deleted")
```
Decision (the owner can correct it): the public list shows only tools **currently available**, which is how this plan reads the posting's "list of available tools".

- [ ] **Step 1: Write the failing tests (`tools.test.ts`).**
  - `listPublic returns only name and category`: `Object.keys(item).sort()` equals `["category","name"]`.
  - `listPublic hides removed and on-loan tools`.
  - `browse never exposes email`: walk every key and value of the result, and assert there's no key `email` and no value containing the owner's email.
  - `browse clamps numItems 500 to 50`.
  - `browse with category filter and no matches returns empty page`.
  - `update by other user returns NOT_FOUND and writes deny audit`.
  - `update rejects unknown field ownerId`: it throws a validator error, and the stored `ownerId` is unchanged.
  - `remove with approved loan returns CONFLICT`: seed the loan with `t.run`.
  - `remove by owner soft-deletes`: `removedAt` is set, and the tool disappears from `browse` and `mine`.
  - `create with bidi name returns INVALID_INPUT`.
  - `tools of suspended owner are hidden from listPublic, browse and mine`. They appear again once `suspendedAt` is cleared.
  - Add the matrix rows for `tools.listPublic` (allow for all), `browse`/`mine`/`create` (anonymous is `deny:UNAUTHENTICATED`) and `update`/`remove` (owner allow, other `deny:NOT_FOUND`, admin `deny:NOT_FOUND`, because admins remove listings only through the admin function).
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run tests/convex/tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `availability.ts`, the DTOs and `tools.ts`.** In `remove.check`, use the `by_tool_status` index for `"requested"` and `"approved"`; any hit means `CONFLICT`. Turn Task 5's `it.todo` deny test into a real test.
- [ ] **Step 4: Run the tests.** Run `UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: tools — public list, browse with availability, owner CRUD"` (also add the new files).

---

### Task 7: Loan lifecycle (F-05 request/cancel, F-06 approve/decline, F-07 returned/not returned, F-08 views) and outbox enqueue

**Files:**
- Create: `convex/loans.ts`, `convex/lib/notify.ts`
- Modify: `convex/lib/dto.ts`, `tests/authz/matrix.ts`
- Test: `tests/convex/loans.test.ts`

**Interfaces:**
- Consumes: `validateLoanDates`, `rangesOverlap`, `getAvailability`, the wrappers, `NotificationKind`.
- Produces:
```ts
// notify.ts — Layer 2 adds delivery; Layer 1 only enqueues, inside the same transaction
export async function enqueueNotification(db: DatabaseWriter, n: { loanId: Id<"loans">; version: number; kind: NotificationKind; recipientId: Id<"users">; now: number }): Promise<void>;
//   eventKey = `${loanId}:v${version}:${recipientId}`; no-op if eventKey already exists; status "pending", attempts 0, nextAttemptAt = now
// dto.ts
export type LoanDto = { id: Id<"loans">; tool: { id: Id<"tools">; name: string }; counterparty: { displayName: string; trustedLender: boolean };
  startDate: string; endDate: string; status: Doc<"loans">["status"]; phase: "upcoming"|"on_loan"|"overdue"|null };
//   counterparty.displayName = "deleted user" when anonymizedAt is set
// loans.ts — every transition increments version and enqueues per spec §4.6
export const request: userMutation         // "loans.request"  { toolId, startDate, endDate } → Result<{ id }>
export const cancel: userMutation          // "loans.cancel"   { loanId } → Result<null>
export const approve: userMutation         // "loans.approve"  { loanId } → Result<{ autoDeclined: number }>
export const decline: userMutation         // "loans.decline"  { loanId } → Result<null>
export const markReturned: userMutation    // "loans.returned" { loanId } → Result<null>
export const markNotReturned: userMutation // "loans.notReturned" { loanId } → Result<null>
export const myRequests: userQuery         // { paginationOpts } → PaginationResult<LoanDto> (as borrower, newest first)
export const incoming: userQuery           // { paginationOpts } → PaginationResult<LoanDto> (as lender, newest first)
```
- **Transition rules.** They're from spec §4.1 and §4.2. Every `check` enforces them, and anything outside these rules returns `CONFLICT`:
  - **request**
    - Not allowed if the tool is missing or removed: `NOT_FOUND`.
    - Not allowed on your own tool: `FORBIDDEN`.
    - Dates must pass `validateLoanDates`.
    - The same borrower can't already have a `requested` loan for this tool with overlapping dates: `CONFLICT`.
  - **cancel**
    - The borrower can cancel a `requested` loan. The lender gets `request_cancelled`.
    - Either party can cancel an `approved` loan while `today < startDate`. The other party gets `loan_cancelled`.
  - **approve**
    - Only the lender, only a `requested` loan, and only while `startDate >= today`.
    - No other `approved` loan for the tool may overlap.
    - The tool may have no `approved` loan with `endDate < today`.
    - **run:** set `approved` and `decidedAt`, and notify the borrower with `request_approved`. Set every overlapping `requested` loan on the tool to `declined` and notify each of those borrowers with `request_auto_declined`.
  - **decline**
    - Only the lender, only a `requested` loan. The borrower gets `request_declined`.
  - **markReturned**
    - Only the lender, only an `approved` loan, only once `startDate <= today`.
  - **markNotReturned**
    - Only the lender, only an `approved` loan, only once `endDate < today`.
  - **Who may act:** someone who isn't a party gets `NOT_FOUND`. A borrower attempting a lender-only action gets `FORBIDDEN`.

- [ ] **Step 1: Write the failing tests (`loans.test.ts`).** Use `vi.setSystemTime(Date.UTC(2026,11,10,12))`, so today is `"2026-12-10"`.
  - `request on own tool returns FORBIDDEN`
  - `duplicate overlapping request by same borrower returns CONFLICT` (Review Focus 3)
  - `request with start 2026-12-09 returns INVALID_INPUT`
  - `request on a suspended owner's tool returns NOT_FOUND`
  - `suspended lender approve returns ACCOUNT_SUSPENDED with deny audit`
  - `approve auto-declines overlapping requests and notifies`. Two borrowers request overlapping dates. After the first is approved, the second is `declined`, and the outbox holds exactly 1 `request_approved` and 1 `request_auto_declined`, both with unique eventKeys.
  - `approve on non-requested loan returns CONFLICT` (Review Focus 2)
  - `approve blocked by overdue unreturned loan`. A seeded approved loan with end date `2026-12-08` makes approving a 12-20..12-22 request return `CONFLICT`. After `markNotReturned` on the old loan, the approval succeeds.
  - `approve with stale start date returns CONFLICT`: a requested loan seeded with start `2026-12-09`.
  - `borrower can cancel approved loan before start; CONFLICT on start day`
  - `markNotReturned when endDate == today returns CONFLICT; endDate yesterday ok`
  - `markReturned before startDate returns CONFLICT`
  - `non-party approve returns NOT_FOUND with deny audit`
  - `borrower approve returns FORBIDDEN`
  - `myRequests and incoming never expose email`
  - `phase is overdue for approved loan with past endDate`
  - Add matrix rows for every function in `loans.ts`. Here "owner" means the relevant party (lender or borrower, as the rule says) and "other" means a non-party.
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run tests/convex/loans.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `notify.ts`, the loan DTOs and `loans.ts`, following the rules above.**
- [ ] **Step 4: Run the tests.** Run `UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: loan lifecycle with atomic overlap and overdue checks, outbox enqueue"` (also add the new files).

---

### Task 8: Admin functions (F-09, without step-up) and operator commands, including anonymization

**Files:**
- Create: `convex/admin.ts`, `convex/internal/admin.ts`, `convex/lib/cascade.ts`
- Modify: `tests/authz/matrix.ts`, `tests/convex/setup.ts` (switch `seedUsers` to the real `setRole`)
- Test: `tests/convex/admin.test.ts`

**Interfaces:**
- Consumes: the wrappers, `enqueueNotification`, the DTOs.
- Produces:
```ts
// admin.ts (public; step-up assertion arg added in Layer 4)
export const removeListing: adminMutation    // "admin.tools.remove" { toolId, reason } → Result<{ declined: number; cancelled: number }>
export const listLoans: adminQuery           // "admin.loans.list" { status?: LoanStatus; paginationOpts } → PaginationResult<AdminLoanDto>
export const listUsers: adminQuery           // "admin.users.list" { paginationOpts } → PaginationResult<{ id; displayName; role; trustedLender; anonymized: boolean }>
export const setTrustedLender: adminMutation // "admin.users.setTrusted" { userId, trusted: boolean } → Result<null>
export const suspendUser: adminMutation      // "admin.users.suspend" { userId, reason } → Result<{ clerkUserId: string; declined: number; cancelled: number }>
                                             //   target must have role "user" and not be the caller (FORBIDDEN); already suspended → CONFLICT
export const unsuspendUser: adminMutation    // "admin.users.unsuspend" { userId } → Result<{ clerkUserId: string }>; not suspended → CONFLICT; target admin → FORBIDDEN
export const confirmSuspended: adminQuery    // "admin.users.confirmSuspended" { userId } → { clerkUserId: string; suspended: boolean } (used before a Clerk ban retry)
// lib/cascade.ts — shared by anonymizeUser and suspendUser (spec §4.8)
export async function closeOpenActivity(db: DatabaseWriter, userId: Id<"users">, o: { mode: "suspend" | "anonymize"; now: number; today: string }): Promise<{ declined: number; cancelled: number; removedTools: number }>;
//   suspend: hides listings via owner filter (removedTools = 0); anonymize: soft-removes listings with reason "account_anonymized"
// AdminLoanDto = { id; toolName; lenderDisplayName; borrowerDisplayName; startDate; endDate; status; phase }  — no emails
// internal/admin.ts (operator CLI: npx convex run internal/admin:<fn> '<json>')
export const setRole: internalMutation       // { email, role: "user"|"admin" } → { userId }; audit actor "operator"
export const anonymizeUser: internalMutation // { userId } → { declined; cancelled; removedTools }; audit actor "operator"
export const suspendUser: internalMutation   // { email, reason } → { userId; clerkUserId }; operator only, may target admins; audit actor "operator"
//   The Clerk ban for operator suspensions is a README step (dashboard, or `curl -X POST https://api.clerk.com/v1/users/<id>/ban`), not code
```
- **removeListing cascade.** It runs in one transaction:
  - `requested` loans on the tool become `declined`, and each borrower gets `request_auto_declined`.
  - `approved` loans with `today < startDate` become `cancelled`, and both parties get `loan_cancelled_by_admin`.
  - Loans already in progress are left unchanged.
  - The tool gets `removedAt`, `removedBy` and `removalReason` (the reason goes through `cleanText`, 1–200 characters).
- **anonymizeUser.** It runs in one transaction:
  - The user's own `requested` loans become `cancelled`, and each lender gets `request_cancelled`.
  - `requested` loans on the user's tools become `declined`, and each borrower gets `request_declined`.
  - Future `approved` loans where the user is either party become `cancelled`, and the counterparty gets `loan_cancelled`.
  - The user's tools are soft-removed with reason `"account_anonymized"`.
  - The user's `email` and `displayName` are cleared, and `anonymizedAt` is set.

- [ ] **Step 1: Write the failing tests (`admin.test.ts`).**
  - `non-admin removeListing returns FORBIDDEN with deny audit`
  - `non-admin listLoans throws ConvexError FORBIDDEN`
  - `revoked admin loses access immediately`: `setRole` back to `user`, and the very next `listLoans` is `FORBIDDEN` (ASVS 8.3.2)
  - `removeListing cascade`: seed one requested loan, one future approved loan and one in-progress approved loan. Afterwards they're `declined`, `cancelled` and still `approved`. The outbox has 1 `request_auto_declined` and 2 `loan_cancelled_by_admin`.
  - `removeListing reason empty returns INVALID_INPUT`
  - `listLoans never exposes email`
  - `setTrustedLender shows badge in browse`
  - `anonymizeUser wipes PII and shows deleted user`: after it runs, `email` and `displayName` are undefined, and `LoanDto.counterparty.displayName` is `"deleted user"` for the counterparty.
  - `anonymizeUser cascades open loans and listings`
  - Suspension (spec §4.8):
    - `suspendUser on self returns FORBIDDEN`
    - `suspendUser on an admin returns FORBIDDEN`
    - `suspendUser with empty or 201-char reason returns INVALID_INPUT`
    - `suspendUser twice returns CONFLICT`
    - `unsuspendUser on a non-suspended user returns CONFLICT`
    - `suspendUser cascade`: the same seed as the removeListing cascade, with the user as borrower in one loan and lender in another. Assert the declined and cancelled counts, the outbox kinds, and that the in-progress loan is untouched.
    - `suspended user is refused on their very next call`: `tools.create` returns `{ok:false, code:"ACCOUNT_SUSPENDED"}` and writes a deny audit row (ASVS 8.3.2)
    - `unsuspendUser restores access and listings`: cancelled loans stay cancelled
    - `suspend then the suspended lender's approve`: the approve returns `ACCOUNT_SUSPENDED`
    - `the lender's approve, then suspend of the borrower`: the approved loan, which is in the future, is cancelled by the suspend cascade
    - `listUsers shows suspended`
    - `internal suspendUser can target an admin`
  - Matrix rows for `suspendUser`, `unsuspendUser` and `confirmSuspended`: anonymous `deny:UNAUTHENTICATED`, owner and other `deny:FORBIDDEN`, admin `allow`.
  - Add matrix rows for all `admin.ts` functions: anonymous `deny:UNAUTHENTICATED`, owner and other `deny:FORBIDDEN`, admin `allow`.
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run tests/convex/admin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `admin.ts` and `internal/admin.ts`, and switch `setup.ts` to the real `setRole`.**
- [ ] **Step 4: Run the tests.** Run `UPDATE_DOCS=1 npx vitest run tests/convex/authz-matrix.test.ts && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: admin moderation, operator role management and user anonymization"` (also add the new files).

---

### Task 9: User interface

**Files:**
- Create:
  - pages and layouts: `app/page.tsx` (public), `app/(signed-in)/layout.tsx`, `app/(signed-in)/tools/page.tsx`, `app/(signed-in)/listings/page.tsx`, `app/(signed-in)/requests/page.tsx`, `app/(signed-in)/incoming/page.tsx`, `app/(signed-in)/admin/page.tsx`, `app/(signed-in)/admin/actions.ts`
  - error handling: `app/error.tsx`, `app/global-error.tsx`, `lib/errorMessages.ts`
  - components: `components/ToolForm.tsx`, `components/RequestForm.tsx`, `components/ToolCard.tsx`, `components/LoanRow.tsx`, `components/EnsureUser.tsx`, `components/ResultMessage.tsx`

**Interfaces:**
- Consumes: every public function from Tasks 5–8.
- Produces: `errorMessage(code: ErrorCode): string`, with exactly these messages:
  - UNAUTHENTICATED: "Please sign in again."
  - NOT_PROVISIONED: "Setting up your account — try again in a moment."
  - ACCOUNT_SUSPENDED: "Your account is suspended. Contact the LendLoop admin."
  - FORBIDDEN: "You can't do that."
  - NOT_FOUND: "That item isn't available."
  - INVALID_INPUT: "Please check the highlighted fields."
  - CONFLICT: "That changed since you loaded it — refresh and try again."
  - RATE_LIMITED: "Slow down a moment and try again."
  - anything else: "Something went wrong. Please try again."

- [ ] **Step 1: Build the public page.** `app/page.tsx` is a server component with `export const revalidate = 60` that calls `fetchQuery(api.tools.listPublic)`. It shows:
  - the heading "LendLoop"
  - the tagline "Borrow what you need. Lend what you don't."
  - a list of name and category only
  - `<SignInButton>` labelled "Sign in to lend or borrow"
  - an empty state, "No tools available right now."
- [ ] **Step 2: Build the signed-in layout.**
  - Navigation: Browse, My listings, My requests, Incoming, plus Admin only when `me.role === "admin"`. Hiding the link is UX only; Convex enforces access.
  - A `<UserButton>` with sign-out on every page (ASVS 7.4.4).
  - `<EnsureUser>`, which calls `users.ensure` once per session before rendering its children.
- [ ] **Step 3: Build the pages.**
  - **Browse:** a category filter (the select's options come from `CATEGORIES`, with readable labels), paginated `ToolCard`s showing the availability badge and a "Trusted Lender" badge, and a `RequestForm` with date inputs whose `min` is `me.todayUtc` (Review Focus 1).
  - **My listings:** `ToolForm` for creating and editing, and delete.
  - **My requests:** cancel where the rules allow it.
  - **Incoming:** approve, decline, mark returned, and mark not returned on overdue loans.
  - **Admin:** a loans table with a status filter, a users table with a trusted toggle, and remove listing with a reason field.
    - The users table also gets Suspend (with a reason field) and Unsuspend.
    - These call server actions in `app/(signed-in)/admin/actions.ts`:
      - `suspendUserAction(userId, reason)` calls `fetchMutation(api.admin.suspendUser, …, { token })` using the caller's own Clerk token. **Only if** it returns `ok:true` does it call `(await clerkClient()).users.banUser(data.clerkUserId)`.
      - `unsuspendUserAction(userId)` follows the same order with `unbanUser`.
      - `retryClerkBanAction(userId)` first calls `fetchQuery(api.admin.confirmSuspended, …)` and bans only if `suspended` is true.
    - Each action returns `{ ok, code?, clerk: "done"|"failed"|"skipped" }`.
    - When Clerk fails: log `clerk.ban.failed` and show "User is locked out of LendLoop, but the sign-in ban failed — Retry".
  - **Suspended account:** any `ACCOUNT_SUSPENDED` result replaces the signed-in content with the suspended message and a sign-out button.
  - Every mutation result goes through `ResultMessage`, which announces `errorMessage(code)` in an `aria-live="polite"` region.
  - Every input has a `<label>`. Every action button is disabled while its request is pending, which is the double-submit guard for Review Focus 3.
- [ ] **Step 4: Error boundaries.** `error.tsx` and `global-error.tsx` show the generic message and a "Try again" button, and never render `error.message` (ASVS 16.5.1, 16.5.4).
- [ ] **Step 5: Verify.** Run `npm run typecheck && npm run lint && npm run build`. Expected: all three exit 0.
- [ ] **Step 6: Commit.** `git add app components lib && git commit -m "feat: minimal accessible UI for public, member and admin views"`.

---

### Task 10: End-to-end tests

**Files:**
- Create: `tests/e2e/global-setup.ts`, `tests/e2e/flows.spec.ts`
- Modify: `playwright.config.ts`
- Install: `@axe-core/playwright`, pinning the exact version installed

**Interfaces:**
- Consumes:
  - **Sign-in method:** the one recorded by spike probe P9.
  - **Test users:** `e2e-lender`, `e2e-borrower` and `e2e-admin`. `global-setup.ts` creates them through Clerk's Backend API with `CLERK_SECRET_KEY`, then runs `npx convex run internal/admin:setRole '{"email":"<admin email>","role":"admin"}'`.

- [ ] **Step 1: Write the tests in `flows.spec.ts`.**
  - `public page shows tool name and category but not the owner`: the lender creates "Cordless Drill" (category power tools). After signing out, `/` contains "Cordless Drill" and doesn't contain the lender's display name.
  - `borrow flow`:
    - The borrower requests the tool from today to today+2.
    - The lender sees it under Incoming and approves it.
    - The borrower sees it as approved under My requests.
    - The lender marks it returned.
    - Finally the status reads returned.
  - `non-owner cannot edit through the API`: using `ConvexHttpClient`, with `setAuth` set to the borrower's token from `page.evaluate(() => window.Clerk.session.getToken())`, calling `tools.update` on the lender's tool returns `{ok:false, code:"NOT_FOUND"}`.
  - `non-admin cannot open admin data`: as the borrower, calling `admin.listLoans` through the client throws `FORBIDDEN`.
  - `concurrent approvals: exactly one wins`. This tests real Convex concurrency, which convex-test can't, because it runs mutations one at a time.
    - `global-setup.ts` creates 5 extra test borrowers, `e2e-borrower-1` to `e2e-borrower-5`. Each one calls `loans.request` through `ConvexHttpClient` for the same lender tool, with the same dates.
    - Fire `loans.approve` for all 5 at once with `Promise.all` through `ConvexHttpClient` as the lender, against the compose backend.
    - Assert exactly 1 result is `ok:true` and 4 are `{ok:false, code:"CONFLICT"}`.
    - This is the evidence that ASVS 15.4.2 and 2.3.4 are owned.
  - `suspension locks the user out`:
    - The admin suspends `e2e-borrower-1`, then the borrower's next `ConvexHttpClient` call returns `ACCOUNT_SUSPENDED`.
    - If spike P17 passed, a fresh sign-in as that borrower fails, and after unsuspend it succeeds.
  - `non-admin cannot use the suspend server action`:
    - Invoke `suspendUserAction` as the borrower. The result is `{ok:false, code:"FORBIDDEN"}`.
    - Assert, through Clerk's Backend API, that the target is **not** banned.
  - `no serious accessibility violations`: `AxeBuilder` on `/`, `/tools` and `/incoming` finds zero `serious` or `critical` violations.
- [ ] **Step 2: Run them.** Run `npx playwright test`. Expected: all pass, including `headers.spec.ts`.
- [ ] **Step 3: Commit.** `git add tests/e2e playwright.config.ts package*.json && git commit -m "test: end-to-end flows, API-level authz checks, a11y"`.

---

### Task 11: Close out Layer 1

**Files:**
- Create: `README.md` (setup only for now; Layer 3 completes it)
- Modify: `package.json` (add a `check` script), `tasks/todo.md`

- [ ] **Step 1: Add the `check` script.** `"check": "npm run lint && npm run typecheck && vitest run && playwright test"`. Running `npm run check` must exit 0.
- [ ] **Step 2: Write the README setup section.**
  - Prerequisites: Docker, Node 22, a Clerk dev app.
  - Run `scripts/gen-secrets.sh`, then `docker compose up -d --wait`.
  - Generate the admin key, fill in `.env.local`, then run `npx convex dev`.
  - Clerk dashboard steps: the Convex integration, and the session-token claims from P5.
  - Run `npx convex env set CLERK_JWT_ISSUER_DOMAIN …`.
  - Create the first admin with `npx convex run internal/admin:setRole`.
  - Run `npm run dev`.
  - Verify on a fresh clone by following the README word for word.
- [ ] **Step 3: Update the roadmap.** In `tasks/todo.md`, tick Layers 0–1 and add a Review section covering what changed from the plan and why.
- [ ] **Step 4: Commit.** `git commit -am "docs: README setup; close Layer 1"`. Then ask the owner to review before the Layer 2 plan gets written.
