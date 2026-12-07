# Risky components and dangerous functionality

The third-party components LendLoop leans on hardest and the parts of LendLoop that can do the most damage (ASVS 15.1.4, 15.1.5), with the update and remediation time frames every component is held to (15.1.1). Each requirement's classification is in `docs/security/asvs-matrix.md`.

Evidence is cited as `path#needle`. What was read off the running stack and the installed packages is in [Observed](#observed-2026-12-03) at the end.

## Update and remediation time frames

These apply to every third-party component: npm packages (direct and transitive), container images, and the Clerk scripts the browser loads. Time is counted from the day LendLoop first detects the advisory, which the ledger `security/advisories.json` records as `firstSeen`. Detection lags publication by up to a week (Detection, below); counting from publication would need an advisory feed watched daily.

| Severity (the advisory's CVSS rating) | Patched, mitigated or removed within |
|---|---|
| Critical | 3 days |
| High | 7 days |
| Moderate (Grype's Medium) | 30 days |
| Low, and Grype's Negligible and Unknown | 90 days, or the next routine update |

- **Routine updates:** once a month, every npm package and image is checked for a newer release and updated unless the release notes give a reason to wait. An update is not merged until lint, typecheck, the unit suites, Playwright and the integration suite pass on the running stack.
- **A component with no fix in time** gets a written exception on its ledger entry in `security/advisories.json`: `reason` (why it can't be fixed yet, and the compensating control), `vendor` (who has to ship the fix) and `until` (the review date, at most 30 days out; the gate refuses a later one as a malformed ledger). An exception is one of two kinds, or both when one entry covers a package in several images, held to the same 30-day cap:
  - **Vendor fix pending:** no release or image digest LendLoop can pin ships the fix yet. `vendor` names the publisher who must ship it; the reason says what is fixed where, and the entry is bumped when a pinnable digest ships it.
  - **Owner-deferred:** the fix is in LendLoop's hands, but taking it is a change the owner has put off: an upgrade off the publisher's stable channel (n8n 3.5.3, on its next channel: the owner decided on 2026-12-07 to stay on 3.4.4 until 3.5.x is stable), or a change to LendLoop's own files. Its `reason` starts with `Owner-deferred` and names the change and where it is planned; its `vendor` starts with `LendLoop`, who makes it. An entry that is both (one copy owner-deferred, another vendor-pending) is marked owner-deferred, and its reason says which copy is which; its `vendor` lists LendLoop first, then the publishers. The node base image's bundled npm was owner-deferred until Layer 4 (plan Part B, Task 5) dropped npm and corepack from the app image's runtime stage: it is now build stage only, vendor-pending on the npm that Node ships (Observed, 2026-12-07). ASVS 15.2.1 stays a gap while any such exception stands (`tests/unit/advisory-gate.test.ts#15.2.1 stays a gap while any exception is owner-deferred`).
- The gate fails the day after `until`, and as soon as Grype rates the advisory stricter than the severity the entry records, since the exception was granted at that one (`tests/unit/advisory-gate.test.ts#a re-rate upward fails, naming both`).
- **Detection, on every CI run** (every pull request, every push to `master`, by hand and weekly), so a new advisory against an unchanged component fails a run within a week:
  - `npm audit --audit-level=high` fails on a high or critical advisory in the lockfile (`.github/workflows/ci.yml#npm audit --audit-level=high`).
  - The `supply-chain` job makes a CycloneDX SBOM with Syft of the lockfile (dev dependencies included), of every pinned image (each compose `image:` and the Dockerfile's base, `linux/amd64`), of the app image's runtime stage and of the pinned Clerk script packages, and matches each with Grype (`.github/workflows/ci.yml#supply-chain:`). The runtime stage is the one image not read from a registry: the job builds it (`docker build --target runtime`, with dummy public build arguments) and Syft reads it from the Docker daemon. The base image stays in the list because the build stage's `npm ci` runs the npm it bundles; the runtime stage is what the app runs on: its squashed filesystem has no npm, corepack or yarn, though their bytes stay in the base image's layers, and the gate fails if its SBOM lists `npm`, `corepack` or `yarn` (`tests/unit/advisory-gate.test.ts#the app image's runtime stage holds no npm, corepack or yarn`), which the ledger, keyed by advisory and package, could not notice. Each image's SBOM is named by its repository and the first 12 hex of its digest, and the gate fails when the image SBOMs don't number the images CI pins, so no two images share one file (`tests/unit/advisory-gate.test.ts#fails unless there is one image SBOM per entry in CI's IMAGES list`). `scripts/advisory-gate.mjs` then fails the run on any advisory, at any severity, that is not in the ledger, is past its deadline from `firstSeen`, or is past its exception's `until` (`tests/unit/advisory-gate.test.ts#first seen %i days ago passes, and a day later fails`). A ledger entry no longer found is listed as removable, so the gate also fails on any SBOM that lists no package or has no Grype report, and on an image's SBOM with no operating-system component or report with no distro (Grype would match none of its OS packages): an empty scan would otherwise pass (`tests/unit/advisory-gate.test.ts#an image whose SBOM came back empty fails the run`). It fails, too, on a Grype report whose vulnerability database is missing, invalid, lists no providers, or was built more than 7 days before the run, and on one made with Grype's own age check off (`tests/unit/advisory-gate.test.ts#a report whose database was built more than 7 days before today fails`): a scan against no database would read every image as clean. CI updates the database in a step of its own before any scan, and runs Syft and Grype only with `security/syft.yaml` and `security/grype.yaml`; the test pins both files, the runtime stage's `docker build` line and every Syft and Grype line of the job verbatim (`tests/unit/advisory-gate.test.ts#every Syft and Grype line, and every loop over what they scan`). The SBOMs and Grype's reports are the run's artifact.
  - The Clerk scan covers advisories filed against `@clerk/clerk-js` and `@clerk/ui` themselves, at the pinned versions; Syft can't see the code bundled inside their browser builds, so an advisory against a library Clerk bundles is Clerk's to report.
  - Grype's database, not npm's advisory feed, decides the images' findings; it rates some advisories differently from their CVSS score, and the gate takes Grype's rating.
- **The CI results are not enforced** by branch protection (README §7), so a failing run has to be noticed.

## Risky components

### Clerk

- **Why:** hosted sign-in, MFA and sessions, so LendLoop stores no password and runs no authentication flow of its own.
- **Pin:** `@clerk/nextjs` 7.10.11 (`package.json#"@clerk/nextjs": "7.10.11"`), which brings `@clerk/backend` 3.34.0. The browser scripts are pinned to `@clerk/clerk-js` 6.50.1 and `@clerk/ui` 1.47.2 (`security/clerk-scripts.json`), the versions Clerk's host served for the `@6` and `@1` tags on 2026-12-06. `next.config.ts` sets both from that file for every build, `next dev`, `next build` and the app image's alike, over any value in the environment (`tests/unit/advisory-gate.test.ts#next.config.ts sets both names from that file`). Unpinned, the provider would fall back to the major-version tags, so Clerk could change the code in every page without a LendLoop release (`node_modules/@clerk/shared/dist/versionSelector.mjs#Fallback to the major version of`). The Clerk service itself is a development instance on the Hobby plan.
- **Risk:**
  - Clerk holds every account, password hash and second factor, and its script runs with full access to every page.
  - `__session` is readable by script (P7, matrix 3.3.4), and its handshake redirect puts the session token in a URL (`docs/security/data-classification.md#Tokens in URLs, from installed source.`).
  - The CSP must allow Clerk's default hosts, Stripe, Google Maps and Clerk's telemetry among them (decision D2).
  - The Hobby plan locks the session lifetime and has no inactivity timeout (`docs/security/sessions.md`).
  - If Clerk is down, nobody can sign in.
- **Mitigation:** MFA is required; Convex verifies every token's signature, issuer, audience and expiry on every call (60 s tokens); roles and suspension come from Convex, never from Clerk's claims; the CSP is nonce-based with `'strict-dynamic'`; the Clerk ban is called only after Convex approves (`app/(signed-in)/admin/actions.ts#Clerk is called only after Convex returns ok`).
- **Update policy:** the npm packages and the pinned scripts follow the time frames above; CI scans the scripts at the pinned versions (`scripts/clerk-script-versions.mjs`). A script update is a change to `security/clerk-scripts.json`, then a rebuild. Serving the scripts from LendLoop's own origin is production hardening (production note).

### Self-hosted Convex

- **Why:** database, functions, scheduler, crons and the token check, in one container.
- **Pin:** backend `docker-compose.yml#ghcr.io/convex/convex-backend@sha256:2b4141b9`, revision `4133a70` (matched in `docs/security/data-classification.md#Observed on the running stack (2026-12-03)`); dashboard `docker-compose.yml#ghcr.io/convex/convex-dashboard@sha256:50be3198`; client `convex` 1.51.0. Each digest was the `latest` tag on 2026-12-01.
- **Risk:**
  - Parity with Convex Cloud rests on one sentence of Convex's docs, "supports all the free-tier features" (`docs/superpowers/specs/2026-12-01-lendloop-design.md#The only parity evidence is one sentence`). The spike proved crons, the scheduler, components and Clerk auth (P1, P2, P4, P5); nothing else was compared.
  - Claims about its internals rest partly on source read at commits not matched to the running image (matrix 9.1.2, 9.2.1).
  - The admin key can do anything (below). Its API reflects any Origin with credentials allowed, its WebSocket is plain `ws://` locally, nothing is encrypted at rest, and it keeps document history for at least 14 days.
- **Mitigation:** the digest pin; ports bound to `127.0.0.1`; `REDACT_LOGS_TO_CLIENT`, `DISABLE_BEACON` and `DISABLE_METRICS_ENDPOINT` set; every function built by a wrapper (`tests/convex/no-raw-exports.test.ts`); calls carry a bearer JWT, not a cookie, so a foreign origin gains no user's access.
- **Update policy:** the time frames above. An image update also re-runs the integration suite, which exercises crons, the scheduler, HTTP actions and auth on the live backend.

### n8n 3.4.4 and its task runner

- **Why:** the posting asks for workflow automation; n8n sends the notification and reminder emails.
- **Pin:** `docker-compose.yml#docker.n8n.io/n8nio/n8n@sha256:239af82b` and `docker-compose.yml#n8nio/runners@sha256:0846ef45`, both 3.4.4 since 2026-12-06 (3.4.1 before: the patch release removes a critical and 15 high advisories the image scan found). Statements below about 3.4.1 were read or seen on 3.4.1. Its database is Postgres 17 (below).
- **Risk:**
  - It runs operator-written JavaScript on payload data (Code nodes, below) and holds the SMTP credential and both HMAC keys.
  - Failed runs keep recipients' addresses for about 169 h (accepted, R16).
  - Its editor page names its version (localhost only).
  - Whoever owns the n8n editor controls every workflow.
- **Mitigation:**
  - Code nodes run in a separate runner container, not in n8n's process (`docker-compose.yml#N8N_RUNNERS_MODE: external`). The runner starts Node.js with `--disallow-code-generation-from-strings` and `--disable-proto=delete`, passes it only a short allow-list of environment variables, and allows only the `crypto` built-in (`infra/n8n/n8n-task-runners.json#"NODE_FUNCTION_ALLOW_BUILTIN": "crypto"`); the Python runner allows no modules.
  - Code nodes can't read n8n's environment (`docker-compose.yml#N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"`, pinned by `tests/unit/compose-retention.test.ts#Code nodes cannot read the container's environment`).
  - The runner container sits alone with n8n on an internal network (`docker-compose.yml#networks: [runners]`), so code that escapes a Code node reaches no other service and nothing outside the host. Postgres is on an internal network of its own, shared only with n8n, and n8n's database role is not a superuser (`infra/postgres/init.sql#CREATE ROLE n8n LOGIN NOSUPERUSER`). All three are pinned by `tests/unit/compose-retention.test.ts#internal networks for Postgres, the task runners and Mailpit's backend side`.
  - n8n itself sits on internal networks only, so it has no route out of the host, and publishes no port (`tests/unit/compose-retention.test.ts#every network n8n joins is internal: no default network, no route out`). A Caddy proxy (below) is the host's only way in: it answers 404 for all of n8n's public API, `/api`, whose OpenAPI file n8n 3.4.1 serves to anyone whatever its settings, and stamps `Cache-Control: no-store` on the editor's `/rest` answers, which carry none (`infra/n8n/Caddyfile#header_down Cache-Control "no-store"`). n8n's API keys and Swagger UI are off as well (`docker-compose.yml#N8N_PUBLIC_API_DISABLED: "true"`).
  - n8n reads its encryption key, database password and runner token from compose secret files, not its environment (`docker-compose.yml#N8N_ENCRYPTION_KEY_FILE: /run/secrets/n8n-encryption-key`).
  - Diagnostics, templates and version notifications are off; payloads are capped at 64 KiB (`docker-compose.yml#N8N_PAYLOAD_SIZE_MAX: "0.0625"`); run data is pruned; every call between n8n and Convex is signed both ways (the `/n8n/overdue` reply is not; carry 19).
  - The workflows are committed, checked by `tests/unit/workflow-exports.test.ts` and re-imported by `scripts/setup-automation.sh`.
- **Update policy:** the time frames above. n8n and the runner image move together, at the same version. An update re-runs the workflow-export tests and the integration suite, and re-checks the environment pins, because n8n's settings have changed meaning between versions (R70: 3.4.1 dropped the inline binary mode).

### @convex-dev/rate-limiter 0.4.3

- **Why:** per-user and per-action limits inside Convex transactions (ASVS 2.4.1).
- **Pin:** `package.json#"@convex-dev/rate-limiter": "0.4.3"`, a pre-1.0 component.
- **Risk:** it runs inside the deployment with its own tables, and every user mutation calls it first, so a fault in it either stops all writes or lets floods through.
- **Mitigation:** spike P4 proved it on self-hosted Convex; LendLoop's wrappers fail closed if it throws (`tests/convex/limits.test.ts#a limiter failure fails closed and writes nothing`); the limits are tested per action.
- **Update policy:** the time frames above; a minor version may change its API, so an update re-runs `tests/convex/limits.test.ts`.

### Next.js 16.4.6

- **Why:** the web app: server rendering, the proxy that sets headers and gates signed-in pages, and the admin server actions.
- **Pin:** `package.json#"next": "16.4.6"`, with React 19.3.0. The app image, the production path, builds and runs on Node 22.23.5 on Alpine 3.25, `Dockerfile#node:22.23.5-alpine@sha256:4e5e4d77`, the multi-arch index digest as of 2026-12-06 (22.23.4 before: 22.23.5 is a Node security release, and the new base removes a critical and 25 high advisories, while busybox 1.38 brings 9 new high ones).
- **Risk:** a large framework in front of every page. It tells every page its version (`window.next.version`), its pages would render for any method (`proxy.ts` answers 405 to all but GET, HEAD, OPTIONS and server-action POSTs), and `next dev` shows stack traces in its overlay (the README runs `next start`).
- **Mitigation:** the proxy is not the only gate: Convex re-checks identity and role on every call; strict headers and a nonce CSP on every response; `poweredByHeader: false`.
- **Update policy:** the time frames above. Next.js advisories are frequent, so the weekly CI audit matters most here.

### Mailpit v1.34.1

- **Why:** a local mail server that catches every email, so nothing reaches a real inbox during development.
- **Pin:** `docker-compose.yml#axllent/mailpit@sha256:1c0beb8d`.
- **Risk:** it holds every email, with recipients' addresses, and its API sends no cache headers of its own.
- **Mitigation:**
  - Its UI and API ask for a login, whose bcrypt hash Mailpit reads from a compose secret (`docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth`). Its API docs and version are behind that login.
  - It publishes no port and sits on an internal network with n8n (SMTP) and its proxy only. The proxy, Caddy (below), is the host's only way in, on `127.0.0.1:8025`, and it marks every answer `Cache-Control: no-store`.
  - Messages are capped at 7 days and 500.
  - It is a development tool and not part of a production deployment, which sends through a real SMTP provider.
- **Update policy:** the time frames above.

### Caddy 2.11.9 (Mailpit's and n8n's proxies)

- **Why:** Mailpit sends no `Cache-Control`, so a proxy in front of its UI and API adds `no-store` (`infra/mailpit/Caddyfile#header_down Cache-Control "no-store"`). Since closure task C6b a second one, from the same image, fronts n8n: it refuses n8n's public API and adds `no-store` to its `/rest` answers (`infra/n8n/Caddyfile#respond 404`). `scripts/gen-secrets.sh` also runs the same image, with no network, to hash Mailpit's password.
- **Pin:** `docker-compose.yml#caddy@sha256:003a9780`, the multi-arch index digest of the `2-alpine` tag on 2026-12-03.
- **Risk:** it handles the login Mailpit checks and every email Mailpit serves, and n8n's editor session, workflows and webhooks.
- **Mitigation:** the admin API is off in both, they serve plain HTTP on `127.0.0.1:8025` and `127.0.0.1:5678` only, they drop the `Server` header, and each configuration is one committed file pinned by `tests/unit/compose-retention.test.ts#the Caddyfile forwards to Mailpit` and `tests/unit/compose-retention.test.ts#the Caddyfile: a 404 for /api, no-store on /rest`. Mailpit's is development-only, like Mailpit; n8n's goes wherever n8n does.
- **Update policy:** the time frames above.

### Postgres 17

- **Why:** n8n's database.
- **Pin:** `docker-compose.yml#postgres@sha256:97fb53376be3`.
- **Risk:** it holds n8n's workflows, encrypted credentials and failed runs' data; connections are unencrypted.
- **Mitigation:**
  - n8n logs in as a role that is not a superuser, can't create roles or databases, and owns only its database (`infra/postgres/init.sql#CREATE ROLE n8n LOGIN NOSUPERUSER`). The superuser `postgres` has its own password, which only the Postgres container gets.
  - n8n's verifier takes 100,000 SCRAM iterations (`docker-compose.yml#scram_iterations=100000`), the most n8n's pg client accepts, short of Appendix C's 600,000 (matrix 11.4.2). The superuser's takes 600,000 (`infra/postgres/init.sql#SET scram_iterations = 600000;`).
  - Its port is not published to the host, and it sits on an internal network that only n8n shares. Each password is random per install, and reaches Postgres as a compose secret file, not an environment variable (`docker-compose.yml#POSTGRES_PASSWORD_FILE: /run/secrets/postgres-superuser-password`).
  - A stack set up before closure task C6 still has the old layout until `scripts/migrate-c6.sh` runs.
- **Update policy:** the time frames above, within major version 17.

### The `ws` override (R79)

- **Why:** `convex` 1.51.0 depends on `ws` 8.21.0, which GHSA-37g9-w4hg-h9qr (high) affects (`tasks/todo.md#GHSA-37g9-w4hg-h9qr, high`).
- **Pin:** `package.json#"ws": "8.23.0"`, forced for every dependent.
- **Risk:** the override holds `ws` at 8.23.0 even if `convex` later needs something newer, and runs `convex` against a version it was not released with.
- **Mitigation:** the full suite, Playwright and integration included, passed with 8.23.0 in Layer 2.
- **Update policy:** remove the override once `convex` depends on `ws` 8.23.0 or later (`README.md#Remove the override once`).

## Dangerous functionality

### n8n Code nodes

Operator-written JavaScript that runs on each notification and reminder: it verifies Convex's signature, composes the email and signs n8n's replies.

- **Why dangerous:** code that reads payloads and holds keys, editable by whoever owns the n8n editor.
- **Protections:**
  - The runner container (above): no code generation from strings, no `__proto__`, only `crypto` (`NODE_FUNCTION_ALLOW_BUILTIN=crypto`), and no access to n8n's environment (`N8N_BLOCK_ENV_ACCESS_IN_NODE`). Only the compose pin and a source read cover that last setting on the external runner; a live probe is a Layer 4 item (`tasks/todo.md#on the external runner with a live probe`).
  - Every Code node is committed and pinned by `tests/unit/workflow-exports.test.ts`, which also holds the Verify and error-report character classes to Convex's.
  - A command-line run of the overdue workflow (README §7) uses n8n's internal runner instead, a child process inside the n8n container, with the same `crypto` allow-list passed on the command line. The external runner's isolation does not apply to that run.

### The admin key: `npx convex run`, the dashboard and `npx convex import`

- **Why dangerous:** the Convex admin key runs any function, internal ones included, as no user. Run that way, a service mutation skips the HMAC and freshness checks (`docs/security/authorization.md#skips the HMAC and freshness checks`). With the same key, the Convex dashboard and `npx convex import` can read, edit or delete any row, audit rows included, so the audit table is append-only to LendLoop's code but not to the key's holder.
- **Protections:** the key is generated inside the backend container and held in `secrets/convex-admin.env`, at mode 600 (`scripts/gen-secrets.sh#chmod 600 "$secrets/convex-admin.env"`), which only `scripts/convex.sh` reads, never a file the Next.js server loads (`tests/unit/env-split.test.ts#every script that runs npx convex loads secrets/convex-admin.env`); the backend's ports bind to `127.0.0.1`; the backend's container output records each admin key it accepts. There is no second approver, no step-up and no separate read-only key.

### Operator mutations

`setRole`, `suspendUser`, `unsuspendUser`, `anonymizeUser` and `closeLoan` (`docs/security/authorization.md#Operator-only functions`): role grants, suspensions of anyone (admins included), erasure, and closing loans for a lender.

- **Why dangerous:** each one changes another person's access or data, and `anonymizeUser` cannot be undone.
- **Protections:**
  - Internal only, so no session can call them; each is audited with actor `operator`.
  - `setRole`, `suspendUser` and `unsuspendUser` find their target by exact email and fail loudly on no match or on several.
  - `anonymizeUser` takes a `userId` and `closeLoan` a `loanId` (`convex/internal/admin.ts#args: { userId: v.id("users") }`). They act on whatever id the operator pastes, with no lookup to catch the wrong one. So the one irreversible command has no name check: the README erasure steps are the only guard.
  - The same state checks as the admin path apply: no double suspension, and `anonymizeUser` refuses while the user lends a loan in progress.

### The retention job's deletes

Seven per-table steps that hard-delete rows on a schedule, and anonymize inactive users (`convex/retention.ts`).

- **Why dangerous:** a wrong cutoff or index range deletes data for good, and nothing is backed up locally.
- **Protections:**
  - Every cutoff comes from the run's start time (`convex/retention.ts#Every pass takes its cutoffs from the run's start time.`), tested at each boundary (`tests/convex/retention.test.ts#every cutoff comes from the run's start, even in a step that runs later`).
  - Each pass deletes at most 500 rows in its own transaction; a hand run refuses a non-finite `at` and can't move a cutoff past its own clock (`tests/convex/retention.test.ts#a hand-run step can't move a cutoff past its own clock`).
  - A failing pass stops the chain and logs `retention.step_failed`; every run writes a `retention.run` audit row with its counts.

### The admin server action's Clerk calls

The suspend action bans the user in Clerk with `CLERK_SECRET_KEY`, which carries full rights over the Clerk instance.

- **Protections:** the action calls Clerk only after Convex has approved the admin and named the target (`app/(signed-in)/admin/actions.ts#Clerk is called only after Convex returns ok`), and asks Convex again before a retry.

## External scripts without SRI

ASVS 3.6.1 allows a script, stylesheet or font from another origin only if it is static, versioned and checked with Subresource Integrity (SRI). Otherwise each resource needs a written decision. These are the decisions.

LendLoop's own code loads nothing from another origin. Its scripts and styles are Next's build output, served from its own origin, and it uses no web fonts. The CSP also stops any stylesheet or font from another origin. `lib/csp.ts` adds no `style-src` or `font-src` (`lib/csp.ts#export function cspDirectives`). Clerk's defaults hold styles to the page's own origin and inline styles (`node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#"style-src": ["self", "unsafe-inline"]`). Fonts have no directive of their own, so they fall back to the page's own origin (`node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#"default-src": ["self"]`). So only scripts, frames and images come from elsewhere. Everything below comes with Clerk, and none of it carries an `integrity` attribute. The installed SDK writes none on the script tags it renders, and has no option for one (`node_modules/@clerk/nextjs/dist/esm/utils/clerk-script-tags.js#crossOrigin: "anonymous"`). Under the nonce CSP with `'strict-dynamic'`, anything a nonced Clerk script loads runs too, so the CSP doesn't narrow these hosts.

| Resource | Loaded from | Static and versioned? | Decision |
|---|---|---|---|
| `@clerk/clerk-js`: clerk.browser.js and the chunks it loads | The instance's Frontend API host, path `/npm/@clerk/clerk-js@6.50.1/`, by the script tag `<ClerkProvider dynamic>` renders with the response's nonce | Versioned, not hashed: pinned to 6.50.1 in every build (The pin, below) | Accepted, for three reasons. Clerk's SDK can't add a hash, even to a pinned version (The pin, below). Clerk already holds every account and factor (Clerk, above), so the script adds no new party to trust. Its own chunks and the UI script would not be covered by a hash on the first tag anyway. Serving it from LendLoop's own origin in production takes it out of 3.6.1's scope (production note). |
| `@clerk/ui`: ui.browser.js | The same host, path `/npm/@clerk/ui@1.47.2/`, preloaded by a `<link rel="preload">` tag and run by clerk-js | Versioned, not hashed: pinned to 1.47.2, as clerk-js | The same as clerk-js. |
| Clerk's abuse and fraud protection | `*.protect.clerk.com`, which Clerk lists for scripts and frames ([Clerk: CSP headers](https://clerk.com/docs/guides/secure/best-practices/csp-headers)) | Not documented | The same as clerk-js. Whether it loads on LendLoop's pages was not observed. |
| Cloudflare's bot challenge (Turnstile): a script and an iframe | `challenges.cloudflare.com` | No, by design. Cloudflare says proxying or caching its script breaks Turnstile at Cloudflare's next update ([Cloudflare: client-side rendering](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)), so no hash can hold | Accepted. Clerk runs it on sign-ups only, inside its sign-up form ([Clerk: bot protection](https://clerk.com/docs/guides/secure/bot-protection)). Both of LendLoop's sign-in buttons redirect to Clerk's hosted pages, so sign-up happens on Clerk's origin, which the matrix treats as Clerk's (`tests/security/asvs-matrix.ts#Clerk's hosted pages and Frontend API are Clerk's`). It would load on LendLoop's origin only if a Clerk sign-up form ran there, and LendLoop's pages render none. |
| Stripe's and Google Maps' scripts | Allowed by Clerk's CSP defaults (decision D2) | Not applicable | Not used by LendLoop. Whether clerk-js ever loads them here was not observed. |
| Clerk's images, such as avatars | `img.clerk.com`, which Clerk's defaults allow in `img-src` | Not applicable | Accepted. SRI covers scripts and stylesheets, not images, and an image can't run script. |

**The pin.** `@clerk/nextjs` 7.10.11 takes the versions from `NEXT_PUBLIC_CLERK_JS_VERSION` and `NEXT_PUBLIC_CLERK_UI_VERSION` (`node_modules/@clerk/nextjs/dist/esm/utils/mergeNextClerkPropsWithEnv.js#process.env.NEXT_PUBLIC_CLERK_JS_VERSION`). The matching `__internal_clerkJSVersion` and `__internal_clerkUIVersion` props exist, but `@clerk/react` leaves them out of `ClerkProvider`'s public props, so `app/layout.tsx` is unchanged. Since Layer 4, `next.config.ts` sets both to the exact versions in `security/clerk-scripts.json` (6.50.1 and 1.47.2), the versions Clerk's host redirected the `@6` and `@1` tags to on 2026-12-06, for every build and over any value in the environment or `.env.local`, so the versions CI scans are the ones every page loads. They are `NEXT_PUBLIC_` values, so a build bakes them in: rebuild after changing them. A pinned version is versioned, but still has no SRI.

**Residuals.**
- Serving Clerk's scripts from LendLoop's own origin is production hardening (production note).
- The resource list comes from the installed SDK and the CSP's sources, not from a network trace of a running page.

## Observed (2026-12-03)

- `npm audit` on the lockfile reported 0 vulnerabilities at every severity.
- All 540 packages in `package-lock.json` resolve to `https://registry.npmjs.org/` and carry an integrity hash; there is no `.npmrc`. CI also runs `npm audit signatures` on every run (`.github/workflows/ci.yml#npm audit signatures`).
- The installed `@clerk/shared` picks the browser script's version as the major version of its bundled default (6.48.0, so `@6`), unless the app sets one; LendLoop sets none.
- The seven compose images (Caddy since closure task C6), and the app image's Node base in `Dockerfile`, are pinned by digest; no image was scanned for known vulnerabilities.

## Observed (2026-12-06)

The first image and SBOM scan, run locally with Syft 1.57.2 and Grype 0.122.1 (each checked against its published SHA-256), with the CI job's commands, after the bumps below. It seeded the ledger, `security/advisories.json`.

- **Findings:** 1,103 advisories (one advisory on one package; the same npm package in two images is one entry): 7 critical, 288 high, 593 medium, 85 low, 120 negligible, 10 unknown. The lockfile (Syft read 534 packages from it, dev dependencies included) and the two Clerk packages had none.
- **Bumps, each within its major version:** n8n and its runner 3.4.1 to 3.4.4, and the app image's base to `node:22.23.5-alpine` (Node's security release). No newer same-major digest existed for Caddy (`2-alpine`), Postgres (`17`), Mailpit (`latest`) or either Convex image (`latest`): each pinned digest was already its tag's newest.
- **Exceptions, until 2026-12-27 (Critical, High), 2027-01-03 (Medium) or 2027-01-05 (Low, Negligible, Unknown):** every advisory with no fixed version (Grype's not-fixed, wont-fix or unknown), at every severity, names the vendor who would ship the fix; every critical and high one fixed upstream but in no image digest yet names the image's publisher, except two owner-deferred sets. Each reason names the compensating control.
  - The node base image's bundled npm (`/usr/local/lib/node_modules/npm`: `cross-spawn`, `tar`, `pacote`, `sigstore`, `brace-expansion`, `picomatch`, `ip-address`; one critical, 32 high) was owner-deferred to the Layer 4 plan's Part B, Task 5, Step 3, which was to drop npm and corepack from the app's runtime and have CI scan the built runtime stage beside the base image. That step landed on 2026-12-07 (Observed, below). The bytes stay in the base image's layers, so what it changes is that the app's runtime has no npm, not that the image contains none. `tar` 7.5.22 (21 entries, 20 excepted) is also in n8n and both Convex images, where it is vendor-pending.
  - One high, GHSA-37g9-w4hg-h9qr (`ws` 8.21.1 in n8n and its runner), is fixed only by n8n 3.5.3, on n8n's next (beta) channel. The owner decided (2026-12-07) to stay on n8n 3.4.4 until n8n 3.5.x reaches the stable channel, so it stays owner-deferred.
  - The three Critical Go-stdlib entries in the Postgres image's gosu stay vendor-pending: the owner decided (2026-12-07) to stay on the current Postgres major and recheck at each same-major digest bump.
- **What comes due:** Critical and High exceptions expire after 2026-12-27, Medium after 2027-01-03, Low, Negligible and Unknown after 2027-01-05; the 193 medium advisories without an exception pass their 30 days on 2027-01-05. The gate fails from the day after each date until each is re-reviewed, fixed or given a new exception. Vendor-wait policy the owner accepted: a Critical or High advisory fixed upstream but in no stable image may be excepted up to 30 days at a time, renewed only after a recheck.
- CI's first passing run of the `supply-chain` job, the same day, found the same 1,103 and nothing removable (https://github.com/michaelm96/LendLoop/actions/runs/47626709147). With one ledger entry dropped, it failed naming that advisory (https://github.com/michaelm96/LendLoop/actions/runs/47627022154).
- CycloneDX loses nothing Grype needs: for the Convex backend, matching its SBOM and matching the image directly found the same 156 advisories.

## Observed (2026-12-07)

The app image's runtime stage, after the Dockerfile dropped npm, corepack and yarn (Layer 4 plan, Part B, Task 5, Step 3, and its review) and set `ENTRYPOINT ["node", "server.js"]`, with the CI job's `docker build` line, Syft 1.57.2 and Grype 0.122.1 (each checked against its published SHA-256) and the database built 2026-12-06. Run on an arm64 Mac, so its Alpine packages carry `arch=aarch64` where CI's carry `x86_64`.

- **The runtime stage:** 73 npm packages (Next's standalone `node_modules`, `next/dist/compiled` among them), 19 Alpine packages and no `npm`, `corepack` or `yarn` in its squashed filesystem; their bytes remain in the base image's layers. An earlier build that kept `yarn` 1.22.22 showed 74, and Grype matched nothing in `yarn`. Its Alpine package database is byte for byte the node base image's (same `md5sum` of `/lib/apk/db/installed`), so CI's amd64 scan finds the base image's Alpine advisories there too.
- **Findings:** 9, all high: CVE-2026-38753, -38754 and -38755 in `busybox`, `busybox-binsh` and `ssl_client` 1.38.0-r9, each already in the ledger under the node base image. Grype's descriptions: heap overflows in ash's `ifsbreakup()` and `evalcommand()` (38754, 38755) and a use-after-free in awk's `awk_sub()` (38753), each a denial of service on crafted input. The app starts as `node server.js` with no shell in its start path (the base image's entrypoint script, docker-entrypoint.sh, is a `#!/bin/sh` script, which the exec-form `ENTRYPOINT` replaces), so the reasons now say inferred unreachable; no new ledger entry. Grype matched none of the runtime's npm packages.
- **The ledger:** the node base image's 33 npm entries (one critical, 32 high) are no longer owner-deferred: build stage only, vendor-pending on the npm that Node and its Docker official image ship, each keeping its "Fixed in" version. `ws` GHSA-37g9-w4hg-h9qr is the one owner-deferred exception left, so 15.2.1 stays a gap.
- **Controls:** the gate passed on the runtime stage's SBOM and report (with the purls' arch set to CI's); with `npm` added to that SBOM it failed, naming it; and on the node base image's own SBOM the runtime check names `pkg:npm/corepack@0.36.0` and `pkg:npm/npm@10.9.9`, the names Syft gives them.

