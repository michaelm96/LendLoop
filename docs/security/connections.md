# Connections and limits

Every connection LendLoop makes or accepts (ASVS 13.1.1); for each one, how many may be open at once, what happens at that limit, its timeouts, its retries and how it is released (13.1.2, 13.1.3); and the functionality that costs the most time or resources, with its defence (15.1.3). Each requirement's classification is in `docs/security/asvs-matrix.md`. The signing on the Convex ↔ n8n hops is in `docs/security/crypto-inventory.md`, and how automation fails and retries is in `docs/automation.md`.

**Numbers live in one table**, "Settings" below. `tests/unit/connections.test.ts` pins every row to the value the code, `docker-compose.yml` or the workflow exports actually use, and a "not set" row to the setting's absence, so the table can't drift from them. Where LendLoop sets nothing and a vendor's default applies, this document names the vendor's page and does not copy its number. Evidence is cited as `path#needle`. "Inferred" marks a statement that follows from the code but was not observed.

## Communication needs

Ports are published on 127.0.0.1 only (`docker-compose.yml#127.0.0.1:3210:3210`). The test stack, compose project `lendloop-test`, where every E2E and integration run goes (`scripts/test-stack.sh#COMPOSE_PROJECT_NAME=lendloop-test`), publishes the same services on 127.0.0.1 at ports of its own: 13210 and 13211 for the Convex backend, 16791 for its dashboard, 15678 for n8n's proxy, 18025 for Mailpit's proxy and 13000 for the optional app (`docker-compose.test.yml#127.0.0.1:13210:3210`), with its own volumes and networks. Inside compose, services reach each other by service name, and only across a network they share. Since closure task C6b, n8n sits on internal networks only, which have no route out of the host (`docker-compose.yml#networks: [automation, db, runners, mail]`): Postgres, the task runners and Mailpit each share one with n8n alone (and, for Mailpit, its proxy), and `automation` joins n8n to its proxy and the Convex backend, which reach each other by service name both ways. n8n publishes no port; its proxy is the host's way in. The Convex backend and dashboard, both proxies and the optional app share the default network, which keeps a route out for the Convex backend's calls to Clerk (pinned by `tests/unit/compose-retention.test.ts#internal networks for Postgres, the task runners and Mailpit's backend side` and `tests/unit/compose-retention.test.ts#every network n8n joins is internal: no default network, no route out`).

| From | To | Protocol and address | Purpose | Who chooses the destination |
|---|---|---|---|---|
| Browser | Next.js | HTTP, the app's origin (`next start`, port 3000) | Pages and the admin server actions | The user, by opening LendLoop |
| Browser | Convex backend | WebSocket and HTTP to `NEXT_PUBLIC_CONVEX_URL` (`app/ConvexClientProvider.tsx#new ConvexReactClient(process.env.NEXT_PUBLIC_CONVEX_URL!)`) | Every query and mutation, with the user's Clerk session JWT | Configuration; the CSP names it as the only Convex origin (`lib/csp.ts#"connect-src": [origin, origin.replace(/^http/, "ws")]`), next to Clerk's default sources |
| Browser | Clerk Frontend API and Clerk's UI | HTTPS to the instance's Frontend API host | Sign-in, sign-up, MFA, the account pages and session token refresh | Configuration (the publishable key) |
| Browser | Clerk's Account Portal | HTTPS to Clerk's hosted sign-in and sign-up pages. Their host is the Frontend API host with `accounts.` in place of `clerk.`, so a different host from the Frontend API, under `accounts.dev` on a development instance (`node_modules/@clerk/shared/dist/buildAccountsBaseUrl.mjs#function buildAccountsBaseUrl`) | Signing in and up: `SignInButton` (`app/page.tsx#<SignInButton forceRedirectUrl="/tools">`) and `auth.protect()` on a protected page (`proxy.ts#await auth.protect();`) send the browser there, because LendLoop sets no sign-in URL of its own (`app/layout.tsx#<ClerkProvider`) | Clerk, from the publishable key |
| Browser | Google | HTTPS. Clerk's sign-in page redirects to Google's sign-in, and Google redirects back to the redirect URI Clerk gave it ([Clerk: Google](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/google)) | Google sign-in, an enabled first factor (`README.md#Sign in with Google on the hosted sign-in page`); on this development instance through Clerk's shared OAuth credentials (`docs/security/sessions.md#Clerk's shared development OAuth client`) | Clerk's configuration |
| Clerk | Google | HTTPS, server to server | Clerk, as the OAuth client, completes the Google sign-in. That leg is Clerk's and was not observed. | Clerk |
| Clerk | Users' mailboxes | Email, sent by Clerk | Verification codes and account notices, such as the reset-password email code (`docs/security/sessions.md#the reset-password email code`) | The address on the user's Clerk account |
| Browser | Third parties that Clerk's UI may load | HTTPS. Clerk's middleware adds them to the CSP by default: Cloudflare's challenge frame (bot protection), `img.clerk.com`, Clerk telemetry, `*.protect.clerk.com`, and Stripe and Google Maps sources (`node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#https://challenges.cloudflare.com`) | Clerk features | Clerk. Which ones a browser actually contacts depends on the features enabled in Clerk's dashboard; not traced. The Stripe and Google Maps entries are the accepted residual of owner decision D2. |
| Next.js server | Convex backend | HTTP, `fetchQuery` and `fetchMutation`, at `CONVEX_SERVER_URL` when set (the app image: `http://convex-backend:3210`, inside compose), else `NEXT_PUBLIC_CONVEX_URL` (`lib/convexServer.ts#process.env.CONVEX_SERVER_URL ?? process.env.NEXT_PUBLIC_CONVEX_URL`) | The public page's tool list (`app/page.tsx#fetchQuery(api.tools.listPublic, {}, convexServerOptions())`); the suspension actions, with the admin's JWT (`app/(signed-in)/admin/actions.ts#fetchMutation(api.admin.suspendUser`) | Configuration |
| Next.js server | Clerk Backend API | HTTPS | Session checks in Clerk's middleware (`proxy.ts#clerkMiddleware`), which fetches Clerk's signing keys when it needs them; the ban and unban calls (`app/(signed-in)/admin/actions.ts#users.banUser(r.data.clerkUserId)`) | Clerk's SDK, from the secret key's instance |
| Convex backend | Clerk | HTTPS to the issuer in `CLERK_JWT_ISSUER_DOMAIN` | OIDC discovery and the signing keys that check every session JWT (`convex/auth.config.ts#applicationID: "convex"`) | Configuration, in the Convex env |
| Convex backend | n8n webhook | HTTP POST to `lendloop-notify` at `http://n8n:5678`, on the internal `automation` network, not through n8n's proxy | Notification emails (`outbox.deliver`) | Configuration (`N8N_WEBHOOK_BASE_URL`), checked on every delivery: plain http to the host `n8n` only, no credentials, query or fragment (`convex/lib/outbox.ts#u.hostname === "n8n"`); a redirect is a failure, never followed (`convex/outbox.ts#redirect: "manual"`) |
| n8n | Convex HTTP actions | HTTP POST to `/n8n/*` on `convex-backend:3211`, on the internal `automation` network (`n8n/workflows/lendloop-overdue.json#http://convex-backend:3211/n8n/overdue`) | Claims, write-backs, the overdue list and error reports, each signed | Fixed in the workflow exports; no node follows a redirect (`n8n/workflows/lendloop-notify.json#"followRedirects": false`) |
| n8n | Mailpit | SMTP to `mailpit`, unencrypted (`scripts/setup-automation.sh#"host": "mailpit", "port": 1025, "secure": false`) | Sending every email | Fixed in the `lendloop-smtp` credential |
| n8n | Postgres | Postgres protocol to `n8n-postgres` (`docker-compose.yml#DB_POSTGRESDB_HOST: n8n-postgres`), as the role `n8n`, which is not a superuser | n8n's workflows, credentials and runs | Compose |
| n8n task runners | n8n task broker | HTTP and WebSocket (`docker-compose.yml#N8N_RUNNERS_TASK_BROKER_URI: http://n8n:5679`) | Running the Code nodes | Compose |
| Operator | Convex backend and dashboard, n8n editor, Mailpit UI | HTTP on 127.0.0.1; n8n's editor and Mailpit's UI and API through their proxies, Mailpit's with a login | `npx convex`, the dashboards, mail inspection | The operator |
| n8n's proxy (Caddy) | n8n | HTTP and WebSocket to `n8n:5678` on the internal `automation` network (`infra/n8n/Caddyfile#reverse_proxy n8n:5678`) | Forwarding the editor, its `/rest/push` websocket and `/webhook` calls from the host; answering 404 for n8n's public API (`/api`) and adding `Cache-Control: no-store` to `/rest` answers | Fixed in the Caddyfile |
| Mailpit's proxy (Caddy) | Mailpit | HTTP to `mailpit:8025` on the internal `mail` network (`infra/mailpit/Caddyfile#reverse_proxy mailpit:8025`) | Forwarding the operator's requests, adding `Cache-Control: no-store` | Fixed in the Caddyfile |
| Operator's machine | Image registries and the npm registry | HTTPS | Setup only: images by digest, packages from `package-lock.json` | `docker-compose.yml`, `package-lock.json` |

**Outbound calls turned off.** Convex's beacon (`docker-compose.yml#DISABLE_BEACON: "true"`), n8n's diagnostics, version notifications, templates and banners (`docker-compose.yml#N8N_DIAGNOSTICS_ENABLED: "false"`). n8n has no route out at all since closure task C6b, so whatever else it might call (its license server, community packages) fails at once. Not turned off: Clerk's SDK telemetry and the Next.js CLI's telemetry (neither `NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED` nor `NEXT_TELEMETRY_DISABLED` is in `.env.local.example`); what each sends is the vendor's. Calls the platform images might make on their own, beyond the flags above, were not traced.

**No destination comes from a user.** No user input names a host, URL or port that LendLoop then connects to: tool and profile text is never fetched, and text holding a link is refused (`convex/lib/validation.ts#hasLink`). Users do supply one thing that leaves the system, their email address, but only as a recipient: n8n always connects to the configured SMTP server (Mailpit locally), never to the recipient's mail host. In production that server is a mail provider that relays onward (production note).

## Limits, timeouts, retries and release per connection

The numbers are in "Settings" below.

**Convex → n8n webhook** (`outbox.deliver`, `docs/automation.md#1. Delivery model`).
- **Concurrency.** No limit of LendLoop's on open connections. The sweep starts a fixed number of attempts a minute (Settings: Attempts started), and each holds one connection until n8n answers or the request timeout fires, so the number open at once stays near a few sweeps' worth (inferred). n8n accepts them all: it has no production concurrency limit (Settings).
- **Timeout and release.** An `AbortController` and a timer cut the POST off at the request timeout, and the response body is never read (`convex/outbox.ts#One POST bounded by an AbortController`). The attempt lease keeps the next sweep off the row while an attempt runs; the send lease bounds how long n8n may hold a row it claimed.
- **Retries.** None inside an attempt. A failed attempt waits out the backoff, with jitter, and the last attempt marks the row `dead` with a `notification_dead` event.
- **Why the timeout isn't short.** n8n answers only after its whole notify run, which includes the claim, the SMTP send and the write-back. A shorter cut-off would end more attempts while their email is still being sent, which shows up as `send_unconfirmed` (`docs/automation.md#2. What is guaranteed`). ASVS 13.1.3 asks for short timeouts on synchronous calls; this one is not (matrix 13.1.3).

**n8n → Convex `/n8n/*`** (`docs/automation.md#4. Which calls retry`).
- **Concurrency.** An HTTP Request node sends one request per item, and no node sets n8n's batching option; how many of a node's requests n8n has open at once was not checked. The number of runs at once is not limited (Settings).
- **Timeout.** No HTTP Request node sets one, so n8n's default applies (Settings: Request timeout, from n8n's source, `docs/automation.md#Observed on the running stack`). It is longer than the freshness window, so a try that timed out is never followed by a useful retry: the retry resends the same body, which Convex refuses as stale (inferred, as in `docs/automation.md#A try that times out isn't followed by a useful retry (inferred).`).
- **Retries.** A fixed number of tries per node, a fixed wait between them and no backoff (Settings). The overdue Claim and every Send Email don't retry, because n8n's retry re-runs every item. The overdue Sent and Failed nodes do retry, and a retry replays the write-backs Convex already accepted, which come back refused as replays (`docs/automation.md#Overdue Sent and Failed retries replay accepted write-backs`).
- **At Convex's limits.** Convex documents its function concurrency and transaction limits for its hosted deployment classes only ([Convex limits](https://docs.convex.dev/production/state/limits)); none is documented for the self-hosted backend. A request Convex can't serve fails (a 5xx or a network error), retries per the table, then reaches the error workflow.

**n8n → Mailpit (SMTP).**
- **Concurrency.** LendLoop sets no limit. Each Send Email's options set nothing but the attribution flag, so no pool and no timeouts of LendLoop's (`n8n/workflows/lendloop-notify.json#"appendAttribution": false`). Mailpit's own connection limits were not checked.
- **Timeouts.** n8n 3.4.1's Send Email passes none to its mail library (`docs/superpowers/plans/2026-12-02-lendloop-layer2.md#Send Email node passes no timeouts to nodemailer`), so Nodemailer's defaults apply ([Nodemailer SMTP transport](https://nodemailer.com/smtp)). A hung SMTP server is handled by the leases above (`docs/automation.md#A hung SMTP server.`).
- **Retries.** None (R29, R23). A failed send waits for the outbox backoff, or for the next day's overdue run.

**n8n → Postgres.** LendLoop sets neither n8n's pool size nor its connection timeout, so n8n's defaults apply ([n8n database variables](https://docs.n8n.io/hosting/configuration/environment-variables/database/)), nor Postgres's connection limit, so Postgres's default applies; once only its reserved slots are left, it accepts superusers alone ([Postgres connection settings](https://www.postgresql.org/docs/17/runtime-config-connection.html)). Since closure task C6, n8n's database role is not a superuser (`infra/postgres/init.sql#CREATE ROLE n8n LOGIN NOSUPERUSER`), so that reserve holds n8n back too; on a stack not yet migrated it was a superuser and the reserve did not (`docs/security/crypto-inventory.md#Observed on the running stack (2026-12-03)`). n8n is the only client.

**n8n → task runners.** LendLoop sets neither the runner's concurrency nor its task timeout, so n8n's defaults apply ([n8n task runner variables](https://docs.n8n.io/hosting/configuration/environment-variables/task-runners/)). A task that runs too long is stopped and its runner restarted; a task that can't get a runner in time times out. Either way the Code node fails and the run takes that node's error path (inferred).

**Browser → Next.js.** The public page is limited per client IP; past the limit the answer is 429 with `Retry-After` (`proxy.ts#text(429, "Too Many Requests"`). The limiter is in memory and keyed by `x-forwarded-for`, which a client can spoof (`lib/publicLimit.ts#so this limit can be bypassed by spoofing the header`); production needs an edge or WAF limit (production note). LendLoop sets no connection limit on the Node server.

**Browser and Next.js → Convex.** Every user and admin mutation passes per-user buckets, and a refusal is a `RATE_LIMITED` error (`convex/lib/limits.ts#export const RATE_LIMITS`). Queries are not limited (matrix 2.4.1); paginated ones return at most one page size (`convex/lib/domain.ts#export const clampPage`). The Next.js server sets no timeout on its Convex calls. Connection and concurrency limits of the self-hosted backend are Convex's, and not documented (see above).

**Next.js → Clerk Backend API.** Clerk publishes per-instance rate limits for its Backend API and answers 429 with `Retry-After` past them ([Clerk system limits](https://clerk.com/docs/guides/how-clerk-works/system-limits)); LendLoop enforces none of its own. A ban or unban that fails leaves the Convex change in place and returns `clerk: "failed"`, and the admin retries it (`app/(signed-in)/admin/actions.ts#export async function retryClerkBanAction`). That retry passes no bucket of LendLoop's (see "Resource-heavy functionality"). LendLoop sets no timeout on these calls. The installed Clerk SDK (@clerk/backend 3.34.0) sets none on its signing-key fetch and wraps it in its own retry helper (read in the installed package).

**Convex → Clerk.** The backend's discovery and key fetches are Convex's own and not configurable from this repo.

## Settings

| Connection or function | Setting | Value | Source |
|---|---|---|---|
| Convex → n8n webhook | Request timeout | 60 s | `convex/lib/outbox.ts#export const FETCH_TIMEOUT_MS` |
| Convex → n8n webhook | Attempts per notification | 6 | `convex/lib/outbox.ts#export const MAX_ATTEMPTS` |
| Convex → n8n webhook | Backoff after a failed attempt | 1 min, 5 min, 30 min, 2 h, 6 h | `convex/lib/outbox.ts#export const BACKOFF_MS` |
| Convex → n8n webhook | Backoff jitter | ±10 % | `convex/lib/outbox.ts#export function retryDelay` |
| Convex → n8n webhook | Attempt lease | 120 s | `convex/lib/outbox.ts#export const LEASE_MS` |
| Convex → n8n webhook | Send lease | 600 s | `convex/lib/outbox.ts#export const SEND_LEASE_MS` |
| Convex → n8n webhook | Attempts started | at most 25 a minute | `convex/lib/outbox.ts#export const SWEEP_BATCH`, `convex/crons.ts#outbox-sweep` |
| Convex → n8n webhook | Body limit at n8n | 65,536 bytes | `docker-compose.yml#N8N_PAYLOAD_SIZE_MAX` |
| Convex → n8n webhook | Freshness window at n8n | ±300 s | `n8n/workflows/lendloop-notify.json#Math.abs(Date.now() - ms) > 300000` |
| n8n → Convex /n8n/* | Request timeout | 300 s | `docs/automation.md#with no timeout option, a request times out after` |
| n8n → Convex /n8n/* | Tries, notify Claim | 3 | `n8n/workflows/lendloop-notify.json#"maxTries"` |
| n8n → Convex /n8n/* | Tries, notify Sent and Failed | 5 | `n8n/workflows/lendloop-notify.json#"maxTries"` |
| n8n → Convex /n8n/* | Tries, overdue List overdue | 3 | `n8n/workflows/lendloop-overdue.json#"maxTries"` |
| n8n → Convex /n8n/* | Tries, overdue Claim | 1 | `n8n/workflows/lendloop-overdue.json#http://convex-backend:3211/n8n/reminders` |
| n8n → Convex /n8n/* | Tries, overdue Sent and Failed | 5 | `n8n/workflows/lendloop-overdue.json#"maxTries"` |
| n8n → Convex /n8n/* | Tries, errors Report | 3 | `n8n/workflows/lendloop-errors.json#"maxTries"` |
| n8n → Convex /n8n/* | Wait between tries | 5 s | `n8n/workflows/lendloop-notify.json#"waitBetweenTries"` |
| n8n → Convex /n8n/* | Body limit at Convex | 16,384 bytes | `convex/lib/signing.ts#export const MAX_BODY_BYTES` |
| n8n → Convex /n8n/* | Freshness window at Convex | ±300 s | `convex/lib/signing.ts#export const WINDOW_MS` |
| n8n → Mailpit SMTP | Tries per email | 1 | `n8n/workflows/lendloop-notify.json#n8n-nodes-base.emailSend` |
| n8n → Mailpit SMTP | Connection and socket timeouts | not set (nodemailer defaults) | `n8n/workflows/lendloop-notify.json#"appendAttribution": false`, [Nodemailer SMTP transport](https://nodemailer.com/smtp) |
| Mailpit | Messages kept | 500, none older than 7 days | `docker-compose.yml#MP_MAX_MESSAGES`, `docker-compose.yml#MP_MAX_AGE` |
| n8n | Concurrent production executions | not set (no limit) | `docker-compose.yml`, [n8n concurrency control](https://docs.n8n.io/hosting/scaling/concurrency-control/) |
| n8n | Execution timeout | not set (no timeout) | `tests/unit/workflow-exports.test.ts#no workflow sets an executionTimeout (R70)` |
| n8n → task runners | Concurrent tasks per runner | not set (n8n default) | `docker-compose.yml`, `infra/n8n/n8n-task-runners.json#"env-overrides"`, [n8n task runner variables](https://docs.n8n.io/hosting/configuration/environment-variables/task-runners/) |
| n8n → task runners | Task timeout | not set (n8n default) | `docker-compose.yml`, `infra/n8n/n8n-task-runners.json#"env-overrides"`, [n8n task runner variables](https://docs.n8n.io/hosting/configuration/environment-variables/task-runners/) |
| n8n → Postgres | Pool size | not set (n8n default) | `docker-compose.yml`, [n8n database variables](https://docs.n8n.io/hosting/configuration/environment-variables/database/) |
| n8n → Postgres | Connection timeout | not set (n8n default) | `docker-compose.yml`, [n8n database variables](https://docs.n8n.io/hosting/configuration/environment-variables/database/) |
| Postgres | Max connections | not set (Postgres default) | `docker-compose.yml`, [Postgres connection settings](https://www.postgresql.org/docs/17/runtime-config-connection.html) |
| Browser → Next.js public page | Requests per client IP | 60 a minute | `lib/publicLimit.ts#const MAX_PER_WINDOW`, `lib/publicLimit.ts#const WINDOW_MS` |
| Browser → Next.js public page | Client IPs tracked | 10,000 | `lib/publicLimit.ts#const MAX_KEYS` |
| Convex user functions | Bucket humanTiming | 60 a minute, bursts of 10 | `convex/lib/limits.ts#humanTiming:` |
| Convex user functions | Bucket toolCreate | 10 an hour | `convex/lib/limits.ts#toolCreate:` |
| Convex user functions | Bucket toolWrite | 60 an hour | `convex/lib/limits.ts#toolWrite:` |
| Convex user functions | Bucket loanRequest | 20 an hour | `convex/lib/limits.ts#loanRequest:` |
| Convex user functions | Bucket loanAction | 60 an hour | `convex/lib/limits.ts#loanAction:` |
| Convex user functions | Bucket adminAction | 120 an hour | `convex/lib/limits.ts#adminAction:` |
| Convex user functions | Bucket ensure | 60 an hour | `convex/lib/limits.ts#ensure:` |
| Convex user functions | Bucket endSession | 60 an hour | `convex/lib/limits.ts#endSession:` |
| Convex user functions | Page size | at most 50 | `convex/lib/domain.ts#pageMax:` |
| tools.listPublic | Tools returned | at most 100 | `convex/tools.ts#const LIST_MAX` |
| tools.listPublic | Tools read | at most 2,000 | `convex/tools.ts#export const PUBLIC_SCAN_LIMIT` |
| tools.listPublic | Owner and availability reads | at most 1,000 | `convex/tools.ts#export const PUBLIC_READ_LIMIT` |
| n8n.overdue | Loans listed | at most 200 | `convex/n8n.ts#const OVERDUE_MAX` |
| n8n.overdue | Loans read | at most 1,000 | `convex/n8n.ts#export const OVERDUE_SCAN_LIMIT` |
| jobs.daily | Escalations and request expiries | at most 200 each a run | `convex/jobs.ts#const CAP` |
| jobs.daily | Loans scanned for escalation | at most 1,000 | `convex/jobs.ts#export const ESCALATION_SCAN_LIMIT` |
| retention.run | Deletions per table per pass | at most 500 | `convex/lib/retention.ts#perTable:` |
| retention.run | Passes per step per run | at most 200 | `convex/lib/retention.ts#maxPasses:` |
| retention.run | Anonymizations a run | at most 100 | `convex/lib/retention.ts#anonymizations:` |
| retention.purgeNonces | Nonces deleted a run | at most 1,000 of each kind (n8n and admin assertion) | `convex/lib/retention.ts#nonces:` |
| admin.health | Rows counted per status | at most 1,000 | `convex/lib/dto.ts#export const HEALTH_COUNT_CAP` |
| Loan activity (convex/lib/dto.ts) | Events read per loan | at most 50 | `convex/lib/dto.ts#export const ACTIVITY_SCAN` |

## Resource-heavy functionality

What costs the most time, reads or connections, and what keeps each from taking LendLoop down (ASVS 15.1.3). Caps are in "Settings". Every Convex query and mutation runs as one transaction. Convex documents per-transaction limits on reads and execution time for its hosted deployments only ([Convex limits](https://docs.convex.dev/production/state/limits)). If the self-hosted backend enforces the same kind of limits, a function that reaches one ends with an error instead of running on, so a Convex response should not outlast its consumer's timeout: the browser's Convex client, the Next.js server (no timeout of its own) and n8n (its HTTP default). This is inferred and not tested on this backend. The retention steps and the scan ceilings are sized to the index-range limit (`convex/n8n.ts#export const OVERDUE_SCAN_LIMIT`, `convex/tools.ts#export const PUBLIC_READ_LIMIT`).

| Function | Why it costs | Defence | Status |
|---|---|---|---|
| `outbox.sweep` and `outbox.deliver` | Each delivery holds a Convex action and an n8n run open until n8n answers | A fixed number of attempts a minute; leases; the request timeout; the backoff (above) | Bounded |
| `n8n.overdue` (`/n8n/overdue`) | Reads approved loans in the overdue window, with a few reads for each | The list is capped at 200, and the scan at 1,000 loans read, skipped ones included: about 3,000 reads, under Convex's 4,096 index ranges a transaction (inferred). Past the scan ceiling the list stops early with a warn line, and the loans behind wait for a later list (`docs/automation.md#The overdue scan is bounded (carry 28).`) | Bounded |
| `tools.listPublic` | Anyone may call it, with no sign-in, through the page or directly on Convex's public API, where the per-IP limit doesn't apply (matrix 2.4.1). It reads live tools newest first, with each owner and the tool's approved loans, until enough qualify | The result is capped at 100. The scan stops at 1,000 owner and availability reads, a quarter of the 4,096 index ranges, with each owner read once, so a suspended lister's tools cost no reads; and at 2,000 tool documents, about 5 MiB at most, under a third of the 16 MiB a transaction may read (inferred). Only that many unavailable or hidden tools ahead of the qualifying ones leave the page short, silently (`convex/tools.ts#shortcut: reads newest-first until 100 qualify, 2,000 tools are read`) | Bounded per call; calls are not limited on Convex's API (matrix 2.4.1) |
| Paginated lists (`tools.browse`, `loans.myRequests`, `loans.incoming`, `admin.listLoans`, `admin.listUsers`) | Called often by signed-in users | One page per call, clamped (`convex/lib/domain.ts#export const clampPage`) | Bounded |
| `tools.mine` | A lender's own listings | Capped like the public list (`convex/tools.ts#.take(LIST_MAX)`) | Bounded |
| Loan requests and approvals | Read a tool's open loans to check overlaps (`convex/loans.ts#function loansOn`) | Per-user buckets; approved loans can't overlap and are capped in length, so few exist per tool (`convex/lib/availability.ts#Approved loans per tool are few`) | Bounded in practice (inferred) |
| `jobs.daily` | Escalations and request expiry over all loans | A scan cap and per-run caps; the rest wait for the next day (`docs/automation.md#6. Limits and scans`) | Bounded |
| `retention.run` and `retention.purgeNonces` | Deletes across every table | Per-pass and per-run caps sized to Convex's index-range limit (`convex/retention.ts#The chain, in order.`) | Bounded |
| Suspension and anonymization cascades (`convex/lib/cascade.ts`) and the retention eligibility check | Read all of one user's loans and listings | One user at a time; old loans are deleted by retention, which bounds the read (`convex/lib/cascade.ts#bounded by the 180-day loan retention`) | Bounded by retention (inferred) |
| `admin.health` and loan activity | Counts and recent events | Counts stop past their cap; activity reads a fixed number of events per loan | Bounded |
| Clerk's ban and unban calls from the admin page | A Backend API call per action | Suspending and unsuspending pass the `adminAction` bucket in Convex first. The retry (`retryClerkBanAction`) doesn't: its Convex step is a query (`convex/admin.ts#export const confirmSuspended = adminQuery`), and buckets apply only to mutations (`convex/lib/functions.ts#if (admin) await limit(ctx, "adminAction", user._id);`). So only Clerk's instance limit bounds it, and only an admin can call it | **Not bounded by LendLoop.** The fix is a bucket on the retry path (Layer 4) |

The unlimited ban retry is a Layer 4 item, recorded here and in matrix 15.1.3.
