# Data classification

What LendLoop stores and sends, how sensitive each piece is, and the rules each level must meet (ASVS 14.1.1, 14.1.2). It covers every field in `convex/schema.ts`, the data Convex keeps beside them, the session token, what the browser keeps, n8n's run data, Mailpit's messages and what Clerk holds. Each requirement's classification is in `docs/security/asvs-matrix.md`.

Evidence is cited as `path#needle`. Spike probes are in `docs/spike/layer0-results.md`. What was read off the running stack is in [Observed on the running stack](#observed-on-the-running-stack-2026-12-03) at the end.

No privacy regulation is named for LendLoop in the spec or the posting, so none shaped these levels. Where LendLoop runs decides which law applies, and these levels would then be checked against it.

## Levels

| Level | What it covers |
|---|---|
| **Public** | Shown to anyone: the name and category of live, available tools on `/`, and the app's own pages and files. |
| **Internal** | Shown only to signed-in parties or the operator: loans, tool details, roles, flags, automation events, audit rows, and identifiers (Convex ids, Clerk user ids, `tokenIdentifier`). An identifier names no one by itself, but it links records to one person, so erasure lists where identifiers stay. |
| **Personal** | Identifies or describes a person: email, display name, and free text an admin writes about a person or listing (suspension and removal reasons). Clerk's profile data, the value Clerk's script keeps as `__clerk_protect_pid` (inferred from its name and shape to be a persistent visitor id), and client IP addresses. |
| **Secret** | Grants access: keys, passwords and their hashes, TOTP secrets, session and dev-browser tokens, Clerk's bot-protection token, request nonces before use. |

### Rules per level

| Rule | Public | Internal | Personal | Secret |
|---|---|---|---|---|
| In transit | HTTPS in production (HSTS). | HTTPS in production. | Encrypted on every hop in production, including inside the deployment. | Encrypted on every hop; sent only to the one service that uses it. |
| At rest, database level | None needed. | The host's volume encryption. | Encrypted at rest (volume or provider encryption). | An encrypted store (n8n encrypts its credentials; a vault in production, ASVS 13.3.1). |
| Integrity | Convex transactions. | Convex transactions; HMAC-signed when it crosses between Convex and n8n. | As Internal. | As Internal; the HMAC keys are what make the signatures checkable. |
| Retention | While listed. | The retention table below. | The retention table; anonymized after 365 days without activity, or on request. | Until rotated (`docs/security/secrets-and-rotation.md`). |
| Logging | May be logged. | Ids, actions and categorical reasons may be logged. | Never in a log line or an audit row. Known exceptions: n8n's failed runs, admin-written reasons, the n8n owner's own email in n8n's event log, client IP addresses in the Convex backend's access log, a pseudonymous tag of the client address in the Next server's refusal lines (an HMAC under a key that lives only in the running process, so it can't be linked back after a restart), and whatever a caller puts in arguments Convex's validator refuses (Convex echoes them). | Never logged in any form, hashed or masked included. |
| Who may read the logs that hold it | The operator. | The operator (Convex admin key). | The operator only; n8n's failed runs only the n8n owner. | Not applicable: never logged. |
| Shown to | Anyone. | The parties and admins, as `docs/security/authorization.md` sets. | The person, and the systems that mail them (n8n, the mail server). Admins and other users see display names, never an email. | Nobody; each service holds its own. |
| Privacy measures | None needed. | Pseudonymous ids in logs; the outbox stores references only. | Minimal payloads (below); email in no DTO (`convex/lib/dto.ts#Email is in no DTO`); anonymization. | Not applicable. |

**Where the rules are not met locally** (matrix 14.2.4):
- The Convex volume and Postgres are not encrypted at rest, and every hop inside compose is plain HTTP or SMTP (matrix 12.3.x). Both are tracked in the production note.
- The logging rules hold for LendLoop's own lines, not for everything the stack logs. Convex echoes the arguments of a call its validator refuses, so an admin's free-text reason sent with one stray field lands in the function log (matrix 16.2.5, Layer 4). Convex's own snapshot import puts an upload token in the URL, which the backend's access log records (below).
- The access rules are not met for one copy of Personal data: anyone with the Postgres password can read n8n's failed runs, not only the n8n owner (production note). Mailpit, the other copy, asks for its own login since closure task C6 (`docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth`); a stack set up before C6 lets anyone who can reach port 8025 read every email until `scripts/migrate-c6.sh` runs.

## Field inventory

"Operator" means whoever holds the Convex admin key (dashboard, `npx convex run`, `npx convex import`). Retention is by the job in `convex/retention.ts` unless the row says otherwise.

### Convex tables

| Field | Level | Who can read it | Sent to | Retention |
|---|---|---|---|---|
| `users.email` | Personal | The operator. No DTO returns it (`convex/schema.ts#PII: only ever sent to n8n as a recipient, never in a DTO`). | n8n, as the recipient of that user's own emails. | Wiped by anonymization. |
| `users.displayName` | Personal | Every signed-in user, for each owner of a live listing (on the browse cards); the user's loan counterparties; admins; the user. | n8n, in emails to the user and their counterparty. | Wiped by anonymization. |
| `users.suspensionReason` | Personal (admin free text) | The operator. | Nobody. | Wiped by anonymization; its audit row keeps a copy (see erasure). |
| `users.tokenIdentifier` | Internal | The operator. | Nobody. | Kept on the anonymized row. |
| `users.clerkUserId` | Internal | The operator; admins, from `admin.suspendUser`, `admin.unsuspendUser` and `admin.confirmSuspended`, which return it to the admin server action. The operator's `suspendUser` and `unsuspendUser` return it too. | Clerk, from the admin server action's ban and unban calls. It also appears in log lines as `subject`. | Kept on the anonymized row. |
| `users.role`, `trustedLender`, `suspendedAt`, `suspendedBy`, `anonymizedAt`, `createdAt`, `lastSeenAt` | Internal | Admins (role, badge, flags); the user (role, badge). | Nobody. | Kept; anonymization resets role and badge. |
| `sessions.*` (`sid`, `userId`, `firstSeenAt`, `lastActiveAt`, `endedAt`) | Internal: `sid` is the Clerk session id, an identifier, not a credential (`convex/schema.ts#the ended-session list`) | The operator. No DTO returns it. | Nobody. | Ended rows 8 days after `endedAt`; any row 8 days after `lastActiveAt` (Clerk's 7-day session lifetime plus a day). |
| `tools.name`, `tools.category` | Public while live and available, else Internal | Anyone on `/`; signed-in users. | n8n (tool name, in emails to the parties). | 30 days after removal, once no loan references the tool. |
| `tools.description`, `tools.condition`, `ownerId`, timestamps | Internal (user-written text can hold anything) | Signed-in users. | Nobody. | As the tool. |
| `tools.removalReason`, `tools.removedBy` | Personal (admin free text), Internal | The operator. | Nobody. | As the tool. |
| `loans.*` (parties, tool, dates, status, timestamps, `version`) | Internal | The two parties; admins. | n8n gets dates and status with each email. | 180 days after closing. |
| `outbox.*` | Internal: references only (`tests/convex/loans.test.ts#a whole lifecycle leaves unique eventKeys and no email or name in the outbox`) | The operator; admins see counts. | The payload is built at delivery (below). | Delivered or skipped 30 days, dead 90 days. |
| `reminders.*` | Internal | The operator. | Nobody. | 90 days. |
| `automationEvents.*` (`detail` is categorical) | Internal | Parties see three activity kinds; admins the failure kinds. | Nobody. | 90 days. |
| `auditEvents.*` | Internal, but `reason` is Personal when it is an admin's free text | The operator. | Nobody. | 365 days. |
| `retentionCursors.*`, `usedNonces.*`, `adminNonces.*` (spent admin assertion nonces and their `exp`) | Internal | The operator. | Nobody. | Cursors kept; nonces purged once expired (`convex/retention.ts#only adminNonces with exp < now go`). |
| The rate limiter's tables (`@convex-dev/rate-limiter`, not in `convex/schema.ts`) | Internal: keys are `users._id`, the Clerk subject for `users.ensure`, the Clerk session id (`sid`) for `users.endSession`, and one global key (`convex/lib/limits.ts#keyed by users._id`) | The operator. | Nobody. | Refilled per window; not deleted, except a `sid`'s `endSession` row, which retention deletes with that sid's session row (8 days after `endedAt` or `lastActiveAt`; `convex/retention.ts#endSession rate-limit bucket (keyed by sid) goes with it`). A sid that called `endSession` with no users row has no session row, so its limiter row is kept indefinitely. |
| Convex's scheduled-function records | Internal: arguments are ids, step names and counts | The operator. | Nobody. | 7 days after completion (`SCHEDULED_JOB_RETENTION`'s default, at the image revision below). |
| Convex's document history | Every earlier version of every row above | The backend (point-in-time reads); the operator. | Nobody. | At least 14 days (below). |

### Outside Convex

| Data | Level | Where | Who can read it | Sent to | Retention |
|---|---|---|---|---|---|
| Session JWT (`__session` cookie) | Secret; its `email` and `name` claims are Personal and only base64url-encoded, readable by anyone holding the token (claims in P5: `docs/spike/layer0-results.md#The session-token claim names were`) | The browser (script-readable, P7); sent to Next.js and Convex. | The user's own scripts; Next.js; Convex. | Next.js, Convex, Clerk. | 60 s (P17), refreshed by Clerk's script. |
| `__clerk_db_jwt` (dev instances only), `__client_uat`, `clerk_active_context` | Secret, Internal, Internal | Browser cookies on LendLoop's origin. | The page's scripts. | Clerk. | Until sign-out or expiry. |
| LendLoop's signed-in marker, `lendloop-session` in localStorage | Internal: the active Clerk session id (`sid`), an identifier, not a credential | The browser. | The page's scripts. | Nobody. | While that session is active in the browser; `leaveSession` clears it at a session end the tab sees, and `/signed-out`'s Clear-Site-Data does too (14.3.1 below; a Convex-only end leaves it). |
| Clerk's localStorage: `__clerk_environment`, `__clerk_protect_st:<host>`, `__clerk_protect_pid` | Public (the instance's public settings), Secret (a bot-protection token), Personal (a 26-character id, inferred to be a persistent visitor id) | The browser. | The page's scripts. | Clerk. | Until sign-out's Clear-Site-Data, which covers the whole origin (14.3.1 below). |
| Clerk's account data: email, name, password hash, TOTP secret, backup codes, sessions, devices | Personal, Secret | Clerk. | Clerk; the operator through the Clerk dashboard. | Google, for Google sign-in. | Until the user is deleted in Clerk. |
| Notification payload | Personal | In flight, Convex to n8n (below). | n8n. | n8n, then the mail server. | Not stored by Convex. |
| Overdue list | Personal | In flight, Convex to n8n. | n8n. | n8n, then the mail server. | Not stored by Convex. |
| n8n run data (`execution_data` in Postgres) | Personal: the payloads above | n8n's Postgres. | The n8n owner (editor), and anyone with the Postgres password. | Nobody. | Successful runs gone within about a minute, and editor runs too (inferred, not observed); failed runs up to about 169 hours (accepted, R16): 168 (`docker-compose.yml#EXECUTIONS_DATA_MAX_AGE: "168"`), plus up to an hour to the next prune pass and a minute to the next hard delete, with no hard-delete buffer (`docker-compose.yml#EXECUTIONS_DATA_HARD_DELETE_BUFFER: "0"`); annotated or voted runs never pruned. |
| n8n's event log files (`n8nEventLog*.log`) | Internal, and the n8n owner's own name and email (Personal) | n8n's data volume. | The host's Docker users. | Nobody. | Rotated by size (observed in `docs/security/logging-inventory.md#Observed on the running stack (2026-12-03)`). |
| The migration's copies of n8n's database (`scripts/migrate-c6.sh`): the `pg_dump` file and row counts in `backups/`, and the old volume `<project>_n8n-pg` | Personal: the same as n8n's run data, plus n8n's encrypted credentials | The host: `backups/` (gitignored, mode 600 files), and Docker's volume store. | The host user and the host's Docker users. | Nobody. | Until `npm run test:integration` passes on the moved stack; then deleted by hand, as the script's last lines say. Nothing deletes them on its own. |
| Mailpit messages | Personal: recipient address, names, tool, dates | Mailpit. | Whoever holds Mailpit's login (`MAILPIT_UI_PASSWORD` in `secrets/compose.env`), through its proxy on port 8025 (localhost only). | Nobody. | 7 days or 500 messages (`docker-compose.yml#MP_MAX_AGE: 7d`). |
| Container output | Personal for the client IP addresses in the backend's access log; Internal for the rest (method, path, user agent, admin-key acceptances). Locally the addresses are loopback and compose-network ones. In production the browser talks to Convex directly, so real users' addresses land there. | Docker's `local` log driver on the host. | The host's Docker users. | Nobody. | 100 MB per container (`docs/security/logging-inventory.md`). |
| Function logs | Internal: ids and categorical reasons; `session.evicted` also carries a Clerk session id (`sid`) | The Convex backend. | The operator. | Nobody. | A bounded window (`docs/security/logging-inventory.md`). |

## Retention

From spec §6.8 with ruling R75, as built in `convex/lib/retention.ts#export const RETENTION` and set out for operators in `README.md#**Retention** (ASVS 14.2.7)`. A daily cron at 03:00 UTC runs one step per table.

| Data | Deleted after | Measured from |
|---|---|---|
| Closed loans (declined, cancelled, returned, not returned) | 180 days | `closedAt` (creation time for rows closed before Layer 2) |
| Reminders | 90 days | `recordedAt` |
| Automation events | 90 days | `at` |
| Outbox rows, delivered or skipped | 30 days | settle time |
| Outbox rows, dead | 90 days | settle time |
| Expired nonces | once expired | `expiresAt` (hourly purge) |
| Removed tools | 30 days, and only once no loan references the tool | `removedAt` |
| Audit events | 365 days | `at` |
| Session rows (the ended-session list), ended | 8 days (Clerk's 7-day session lifetime plus a day) | `endedAt` |
| Session rows, any | 8 days (Clerk's 7-day session lifetime plus a day) | `lastActiveAt` |
| Users with no activity for 12 months, no open loan and no live listing | anonymized, never deleted | `lastSeenAt` |

R75: each step deletes at most 500 rows per transaction and runs again while a pass comes back full, up to 200 passes (100,000 rows per table per night); past that it logs `retention.backlog` and the rest waits for the next night. The users step runs once a night: at most 100 anonymizations, and it stops once about 100 listings have been removed. Every run writes one `retention.run` audit row with counts only.

## What erasure leaves

An erasure is `anonymizeUser` after the user is deleted in Clerk (README §5), or retention's anonymization of an inactive user. It closes open activity, soft-removes listings and wipes `email`, `displayName` and `suspensionReason` (`convex/lib/cascade.ts#the reason is free text and goes`). This is what stays.

- **Admin-written reasons in audit rows** (carry 8). A suspension's or listing removal's reason is free text, and its audit row keeps it for 365 days after the anonymization (`tests/convex/admin.test.ts#clears suspensionReason (personal text) but keeps the suspension; the suspension's audit row keeps its reason`). Only README guidance keeps personal details out of it (`README.md#Write reasons without personal details.`).
- **Identifiers.** The anonymized row keeps `clerkUserId` and `tokenIdentifier` and is never deleted. Loans, outbox rows and audit rows keep the user's Convex id until they age out. Function log lines, rate-limit keys and the admin server action's log lines carry the Clerk subject; `endSession`'s rate-limit keys carry the user's Clerk session ids until retention deletes their session rows, and a `session.evicted` log line carries one for the log window.
- **Removed tool text.** The user's listings are soft-removed, not deleted: their name and description stay until retention deletes the tool, 30 days after removal and only once no loan references it. A tool with a closed loan therefore stays until that loan's 180 days have passed, and a counterparty still sees its name on that loan meanwhile.
- **Convex's document history** (carry 3). The backend keeps earlier versions of every document, the wiped email and name included, for at least 14 days: `DOCUMENT_RETENTION_DELAY` defaults to 14 days at the running image's revision and is not set (probe below). "At least", because the backend deletes expired history in rate-limited batches. This replaces the "2 days" note in `tasks/todo.md`, which was never verified.
- **n8n** (carry 27). A failed run keeps its payload for up to about 169 hours (`tasks/todo.md#error runs keep personal data up to 7 days`; accepted, R16, owner decision D14): the 168-hour maximum age, up to an hour until n8n's next prune pass, then up to a minute to the next hard delete, since compose sets n8n's hard-delete buffer to 0 (`docs/automation.md#Observed on the running stack`). That payload holds the recipient's address and names, and, in a notification's `eventId`, the recipient's Convex user id. A run started in the editor keeps its data for about a minute (inferred from n8n's source, not observed). A run someone annotates or votes on in the editor is never pruned (`tasks/todo.md#annotated or voted runs are never pruned`; n8n's prune query skips them); none existed on 2026-12-03.
- **Mailpit** keeps delivered emails up to 7 days or 500 messages. A production mail server's copies are outside LendLoop.
- **Clerk.** The operator deletes the user in Clerk by hand first. Retention's automatic anonymization never touches Clerk, so an inactive user's Clerk account, with their email, name and factors, stays until someone deletes it.
- **Logs.** Container output and Convex's function log window age out on their own, and neither holds an email. Container output is capped at 100 MB per container, and its access log holds client IP addresses (Personal) until that rotation drops them.
- **Child rows of a deleted loan** (R62). Outbox rows, reminders and automation events hold only ids and age out on their own clocks, so an id-only reference lives at most 90 days.
- **A suspended user** (R65). Their hidden listings don't count as live, so a suspended, inactive user is anonymized after 365 days like anyone else.
- **Range budgets** (R61, R67). Each retention pass is sized to about 1,000 of Convex's 4,096 index ranges per transaction. The users step stops once about 100 listings have been removed; a suspended user with thousands of hidden listings would still push that one anonymization past the limit and stop that night's users step (accepted, R67). The one-time backfill of pre-marker escalations in `jobs.daily` uses up to about 3,402 of 4,096 ranges (accepted, R67).
- **An erasure race** (carry 38, closed). A Clerk session token minted before the Clerk deletion stays valid at Convex for up to 60 s (P17). `users.ensure` used to reactivate any anonymized row from such a token; it now reactivates only a row retention anonymized (`users.anonymizedBy`), and refuses an operator-anonymized row, or a legacy anonymized row with no marker, with `NOT_PROVISIONED` and a deny audit row (`convex/users.ts#An operator's erasure`, `tests/convex/users.test.ts#ensure refuses a row`). The README's 60-second wait stays as belt and braces.
- **Backups.** None are taken locally. A production backup would hold erased data until it expires (production note).

## Minimal payloads to n8n

Spec §6.7. Each is the minimum the email needs. Two Convex ids reach n8n:
- the loan's id, in every notification's `eventId` and in each overdue-list item;
- the recipient's user id, inside a notification's `eventId` (`${loanId}:v${version}:${recipientId}`, `convex/lib/notify.ts#const eventKey`), except for an escalation, whose key is `${loanId}:escalation`.

- **Notification** (`convex/outbox.ts#Exactly these fields reach n8n (ASVS 14.2.6)`): `kind`, `recipientEmail` (the recipient's own address, the only email), `recipientDisplayName`, `counterpartyDisplayName` ("deleted user" once anonymized), `toolName`, `startDate`, `endDate`, `status` and `attempt`, in a signed envelope whose `eventId` is the outbox key (loan id, version and, except for an escalation, the recipient's user id). Tested: `tests/convex/outbox.test.ts#with only the envelope and the 9 fields`.
- **Overdue list**: `loanId`, `borrowerEmail`, `borrowerDisplayName`, `toolName`, `endDate` (`tests/convex/n8n-routes.test.ts#items carry exactly the 5 fields`).
- **Error report** from n8n's error workflow back to Convex: workflow name, execution id, node name and error class, no payload (`tests/convex/n8n-routes.test.ts#records an n8n_error event whose detail has exactly the four fields`).
- Names that hold a link are mailed as "Neighbor" or "(name hidden)", never as written (R45).

## Client storage after a session ends (14.3.1)

Matrix 14.3.1 is a gap. The mechanism is in `docs/security/sessions.md#Other tabs.` and the sign-out section around it.

**Covered**
- **Our own code clears first.** Every session end the tab sees at Clerk goes through `leaveSession` (a session ended at Convex only does not: below) (`components/SessionEndWatcher.tsx#export async function leaveSession`): it clears `localStorage`, `sessionStorage` and Cache Storage in the browser, then replaces the page with `/signed-out`. So the clearing doesn't depend on `/signed-out` answering (it does need Clerk's sign-out to complete): with `/signed-out` unreachable, storage is still empty (`tests/e2e/signout.spec.ts#The server unreachable at sign-out (14.3.1)`).
- **Who calls it.** The app's Sign out control, in the top bar and in the suspended panel, hands it to Clerk's `signOut` in place of Clerk's own navigation (`components/SignOut.tsx#await signOut(leaveSession);`; the user menu's own sign-out item is hidden). `components/SessionEndWatcher.tsx` calls it when Clerk's state goes from signed in to signed out (a sign-out in another tab, a ban or a revocation found at the next token refresh, an expiry), and on a load that finds the signed-in marker of a session this tab never saw: signed out (it ended while no tab was open; cleared on the next app load) or signed in as another session.
- **Clerk's other sign-outs**, the MFA setup screen's link among them, follow `afterSignOutUrl` to `/signed-out` (`app/layout.tsx#afterSignOutUrl="/signed-out"`). For that link the clearing rests on `/signed-out`'s header alone: the watcher would catch the pending session's end only if Clerk's navigation hadn't unloaded the page first, which no test checks (no app data was loaded: Convex refuses pending sessions).
- **The second layer.** `/signed-out` sends `Clear-Site-Data: "cache", "storage"` (`app/signed-out/route.ts#Clear-Site-Data`), without `"cookies"` by decision D5, and forces a full page load. The load drops the JS heap and with it the Convex client's cached query results. WebKit did not apply the header in 1 of 4 diagnostic runs against the app image and once in the image E2E (2026-12-07, before `leaveSession` cleared anything itself; `docs/security/sessions.md#Who clears.`).
- **Proven in Chromium, Firefox and WebKit** (E2E, 2026-12-07), each with markers set first and storage read as the `/signed-out` document starts: the top-bar Sign out (localStorage, sessionStorage, Cache Storage and heap markers gone), the suspended panel, another tab's sign-out, a ban, a session ended while no tab was open (`tests/e2e/signout.spec.ts#a session that ended while no tab was open is cleared on the next load`), a load signed in as another session (`tests/e2e/signout.spec.ts#a load signed in as a session other than the marker's clears storage once, and stays signed in`), a sign-out with `/signed-out` unreachable, and the MFA setup link (Clerk's redirect, not the watcher).
- Clerk's own localStorage entries are in the same origin, so the same clearing removes them. Clerk writes a few back on the next signed-out page (its environment and bot-protection entries; 14.3.3).

**Not covered, or caveats.** Each is tracked in Layer 4.
- **A session ended at Convex only** leaves the open tab's storage: an operator suspension from the CLI, the 50-row cap's eviction (`convex/users.ts#session.evicted`), or an admin suspension whose Clerk ban failed. Clerk still says signed in, so neither the watcher nor the marker fires; Convex refuses the session, and the tab shows "Please sign in again" with `localStorage`, the marker and the Convex client's cached query results still there. Read from the code, a reload doesn't help: the marker still matches Clerk's session id. The storage stays until the user presses Sign out. The fix, planned for Layer 4 PR 2: when Convex refuses a call because the session ended there while Clerk is still active, sign out and clear (`signOut(leaveSession)`), without signing out on a transient expired-token refusal; with an E2E that suspends from the CLI and finds the open tab's storage empty.
- **Expiry** goes through the watcher's path for a ban, but no test waits out Clerk's 7-day session lifetime; shortening it is a Clerk Dashboard change that needs the owner's yes.
- **A protected page loaded signed out** goes to Clerk's sign-in before any of the app's code runs; the old session's storage stays until the first load back (signed out or as a new session), which clears it.
- **The `"cache"` directive's effect** was not measurable: Playwright disables the HTTP cache while routes are registered and runs Chromium without bfcache. Signed-in pages are `no-store` (14.3.2), so the HTTP cache should hold none of them. Layer 4: a test without route interception.
- **A cross-site link to `/signed-out`** clears LendLoop's storage and cache in the visitor's browser, but it cannot sign anyone out (`tests/e2e/signout.spec.ts#a visit to /signed-out while signed in does not sign the user out`). The cost is a nuisance: the next page load re-fetches what was cleared. Layer 4: send Clear-Site-Data only for a same-origin navigation (`Sec-Fetch-Site`).

## Observed on the running stack (2026-12-03)

Read-only reads against the local compose stack. Nothing secret was printed: environment variables by name only, storage entries by name and shape only.

- **Convex document history (carry 3).**
  - `docker compose exec convex-backend env`, cut to names and filtered for `retention` or `document`: no match, so `DOCUMENT_RETENTION_DELAY` is not set and its default applies.
  - The running image (`ghcr.io/convex/convex-backend@sha256:2b4141b9…`, the digest compose pins) carries the label `org.opencontainers.image.revision` = `4133a70fbe1fb3565c51e806a362d3c11a4afed4`. The label's repository field names github.com/convex/convex-backend; that commit exists in github.com/get-convex/convex-backend ("Release convex-rs 0.11.1"), committed at 2026-11-30T21:19:11Z, 13 minutes before the image's creation time (21:32:18Z). That match is what ties the source below to the running build.
  - At that commit, [`crates/common/src/knobs.rs`](https://github.com/get-convex/convex-backend/blob/4133a70fbe1fb3565c51e806a362d3c11a4afed4/crates/common/src/knobs.rs) sets `DOCUMENT_RETENTION_DELAY` to `60 * 60 * 24 * 14` seconds (14 days), and `SCHEDULED_JOB_RETENTION` to 7 days.
- **Browser storage after sign-in**, from the E2E storage state Playwright saved for each test user: cookies on `localhost` are `__session`, `__client_uat`, `__clerk_db_jwt` (each also with an instance suffix) and `clerk_active_context`; localStorage on the app's origin holds `__clerk_environment` (JSON of the instance's public settings), `__clerk_protect_st:<host>` (JSON with a `token` field) and `__clerk_protect_pid` (an opaque 26-character string). LendLoop's code wrote no browser storage then; since Layer 4 PR 1b it writes one entry, the signed-in marker `lendloop-session` (Outside Convex, above).
- **Tokens in URLs, from installed source.** Clerk's middleware in the installed `@clerk/backend` 3.34.0 redirects a page load whose session token needs refreshing to Clerk's handshake URL with the current session token in the query string, and on a development instance the dev-browser token too (`node_modules/@clerk/backend/dist/chunk-IC2F3MMT.mjs#url.searchParams.append(constants.QueryParameters.Session, this.authenticateContext.sessionToken);`). Not probed in a browser. Separately, the backend's access log shows Convex's own snapshot import (`npx convex import`, used by the integration tests) sending an `uploadToken` in the query string.
- **Clerk's development telemetry**, from installed source: Clerk's SDK sends SDK events and SDK log entries to `https://clerk-telemetry.com`, for development instances only (`node_modules/@clerk/shared/dist/_chunks/telemetry-DZp9OI1j.js#Clerk collects telemetry data from its SDKs when connected to development instances.`). No setting turns it off here.
- **Cache headers.** Mailpit's `/api/v1/messages`, which lists every message's recipients and subject, and n8n's `/rest/settings` sent no `Cache-Control`. n8n's editor page sent `no-cache, no-store, must-revalidate, proxy-revalidate`. Authenticated n8n API answers were not checked here; on the C6 throwaway stack they sent no `Cache-Control`, while every Mailpit answer, through its proxy, sent `no-store` (`docs/security/crypto-inventory.md#Observed on a throwaway stack built from this compose file (2026-12-03)`). Since closure task C6b, n8n's own proxy stamps `no-store` on every `/rest` answer, signed-in ones included (`docs/security/crypto-inventory.md#Observed on a throwaway stack moved to closure task C6b's layout (2026-12-04)`).
- **n8n run data.** `execution_entity` held 907 successful runs, all started before the save-on-success pin was deployed (the last at 2026-12-02 19:53Z; the pin's commit is 20:00Z and the container was created at 20:09Z), plus 76 failed and 25 crashed runs, each with its data. None is older than 7 days, so the prune has not yet had anything to remove. `execution_annotations` was empty.
