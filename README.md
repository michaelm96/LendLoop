# LendLoop

A neighbourhood tool-lending app: neighbours list tools, request loans, approve or decline them, and get emailed about each step; admins can suspend users and remove listings. The security-relevant design decisions are written down and tested, with an OWASP ASVS 5.0 Level 3 bar as the target. Level 1 is not yet met: the matrix summary lists the open gaps at every level. This README claims no conformance: the [matrix](docs/security/asvs-matrix.md) records, requirement by requirement, what is owned, inherited, a gap or not applicable.

**Stack:** Next.js 16 (App Router) and React, Clerk (sign-in, MFA, sessions), self-hosted Convex (data and backend functions), n8n behind a Caddy proxy (notification and overdue-reminder workflows), Postgres (n8n's database), Mailpit (dev mail catcher), Docker Compose, Vitest and Playwright. The UI has a top bar, a card grid on home and browse, and light and dark themes.

**Fastest way to a running app:** Prerequisites, then sections 1 to 6. Section 3 (n8n and email) is needed for notifications and the full E2E suite, not to browse the app.

## Demo

Demo video: 

https://github.com/user-attachments/assets/37920389-64ba-4d0c-b4f6-25a9f48ff09c

## Documentation map

| Document | What it holds |
|---|---|
| [docs/security/asvs-matrix.md](docs/security/asvs-matrix.md) | Every ASVS 5.0 requirement, with its status and evidence (generated) |
| [docs/security/authorization.md](docs/security/authorization.md) | Who may call each function and route, and what each denial looks like |
| [docs/security/sessions.md](docs/security/sessions.md) | Sessions, MFA, suspension, sign-out, and the Clerk probes |
| [docs/security/data-classification.md](docs/security/data-classification.md) | Every stored field, its level, retention, and what erasure leaves |
| [docs/security/logging-inventory.md](docs/security/logging-inventory.md) | What is logged, where, and the single log encoder |
| [docs/security/connections.md](docs/security/connections.md) | Every connection, with its limits, timeouts and retries |
| [docs/security/secrets-and-rotation.md](docs/security/secrets-and-rotation.md) | Secrets, key IDs, rotation and revocation |
| [docs/security/crypto-inventory.md](docs/security/crypto-inventory.md) | Cryptography in use, and what was observed on the running stack |
| [docs/security/risky-components.md](docs/security/risky-components.md) | Third-party components, update time frames, dangerous functionality |
| [docs/security/browser-features.md](docs/security/browser-features.md) | Browser security features and the CSP support check |
| [docs/automation.md](docs/automation.md) | Notification delivery, failure modes and what is guaranteed |
| [docs/production-note.md](docs/production-note.md) | What a production deployment must change |

The design spec is `docs/superpowers/specs/2026-12-01-lendloop-design.md`.

## Architecture

```mermaid
flowchart LR
  B[Browser] -->|"Clerk-hosted UI, session cookie"| C[Clerk, cloud]
  B -->|"pages, nonce CSP"| N[Next.js :3000]
  B -->|"WebSocket, Clerk JWT"| V[Convex backend :3210]
  N -->|"fetchQuery, user JWT"| V
  V -->|"outbox delivery, HMAC key C2N"| W[n8n via Caddy proxy]
  W -->|"signed POST, HMAC key N2C"| H[Convex HTTP actions :3211]
  W -->|SMTP| M[Mailpit :8025]
  W -->|"error workflow, signed POST"| H
```

Trust boundaries and the control at each:

- **Browser to Next.js:** Clerk's middleware (`proxy.ts`) with a per-response nonce CSP; the public page has a per-IP limit.
- **Browser and Next.js to Convex:** a Clerk JWT, checked on every call, with the role and suspension flag read from the database; every argument is validated and every user and admin mutation is rate-limited.
- **Convex to n8n, and n8n to Convex:** an HMAC envelope over the body, one key per direction, with a key ID, a nonce per request (Convex stores n8n's and refuses a reuse) and a 300-second freshness window; a body over 16,384 bytes is refused before the signature is checked.
- **n8n to SMTP:** n8n holds the mail credential; the mail is plain text with references and display names only.
- **Everything to Clerk:** Clerk owns passwords, MFA and sessions; the app trusts only what the verified token says.

## Prerequisites

- Docker (Docker Desktop, OrbStack or Colima)
- Node 22
- openssl (`scripts/gen-secrets.sh` and `scripts/gen-automation-keys.sh`), curl and python3 (`scripts/smoke-infra.sh`)
- A Clerk **development** app (dashboard.clerk.com)

## 1. Install and start the stack

```bash
npm ci
bash scripts/gen-secrets.sh        # writes secrets/ (mode 700): compose.env with generated secrets, convex-admin.env, and the files compose hands n8n and Postgres; and .env.local from its example; every file you edit at mode 600; refuses to overwrite
bash scripts/gen-automation-keys.sh  # appends the Convex <-> n8n signing keys to secrets/compose.env (step 3)
scripts/compose up -d --wait
bash scripts/smoke-infra.sh        # checks every service is up, and the C6 and C6b hardening below
```

**Run every compose command on the dev stack as `scripts/compose`** (`scripts/compose ps`, `scripts/compose logs n8n`): it hands compose `secrets/compose.env`, which holds every value compose interpolates. Those values used to sit in the root `.env`, which Next.js loads too, so its server held every one of them (ASVS 13.3.2). A plain `docker compose` now refuses, changing nothing. Likewise, run the Convex CLI as `bash scripts/convex.sh` (step 2). Back up `secrets/` as a whole.

All ports bind to 127.0.0.1 only. `scripts/gen-secrets.sh` needs Docker running: it hashes Mailpit's password with the Caddy image the compose file pins.

The compose layout, from closure task C6:
- n8n logs in to Postgres as its own role, which is not a superuser and owns only its database (`infra/postgres/init.sql`). Its password verifier takes 100,000 SCRAM iterations, the most n8n's database client accepts; the superuser's takes 600,000.
- Postgres, the n8n task runners and Mailpit sit on internal networks, with no route out of the host.
- n8n's API keys and Swagger UI are off.
- Mailpit asks for a login, and a Caddy proxy in front of it marks every answer `Cache-Control: no-store`.

And from closure task C6b:
- n8n publishes no port and sits on internal networks only, so it has no route out of the host. A Caddy proxy serves it on 127.0.0.1:5678, as before: it answers 404 for n8n's public API (`/api`, whose OpenAPI file n8n serves without sign-in) and marks n8n's `/rest` answers `Cache-Control: no-store`.
- n8n, its task runners and Postgres read their secrets from files in `secrets/` (gitignored), which `scripts/gen-secrets.sh` copies byte for byte from `secrets/compose.env`; each container gets only its own.
- The files are mode 644 inside `secrets/` at 700: Postgres's first-start `init.sql` reads its file as uid 999 and n8n and its runners as uid 1000, so no single owner with mode 600 serves both, while the directory keeps other host users out. Native Linux is untested: this was checked on Docker Desktop only, which maps file owners for every container user.

**A stack set up before the secrets split** (compose's values in the root `.env`) moves with no data change: the split itself recreates no container. Dump n8n's database, then split, then apply the images and Convex functions this checkout pins:

```bash
(umask 077; mkdir -p backups && docker compose exec -T n8n-postgres pg_dump -U n8n -d n8n --format=custom > backups/n8n-before-split.dump)
bash scripts/migrate-env-split.sh --yes     # backs up .env and .env.local, moves the values to secrets/, removes .env
scripts/compose up -d --wait                # recreates the services whose pinned image changed: n8n and n8n-runners
bash scripts/smoke-infra.sh
bash scripts/gen-secrets.sh --add-missing   # adds ADMIN_ASSERTION_KEY to .env.local; setup-automation refuses without it
bash scripts/convex.sh dev --once           # pushes the functions and schema (the ended-session list, admin nonces)
bash scripts/setup-automation.sh            # installs the HMAC keys it finds, then removes them from the host; and ADMIN_ASSERTION_KEY in Convex
```

Then restart the app (section 6): the Next server reads the new `ADMIN_ASSERTION_KEY` only at start.

The `up` step is the one that moves n8n from 3.4.1 to 3.4.4, and it keeps n8n's Postgres volume (`n8n-db`), so its workflows, credentials and owner stay. `scripts/migrate-env-split.sh` checks that compose resolves exactly the configuration from `secrets/compose.env` that it did from `.env`, and puts every file back otherwise; its comment lists every step. It needs C6b's layout: a stack on C6's moves to C6b first, as below. Delete the dump and `backups/env-split-*` once the integration suite passes on the test stack and the smoke test on yours: they hold every secret.

**A stack already on the C6 layout** moves to C6b with no data migration, still on the root `.env`, then splits as above. Until then `docker compose up` refuses with "run scripts/gen-secrets.sh --add-missing":

Do it in one go, with nothing else running compose commands on the stack (no test run). In particular, no partial `up` (such as `docker compose up -d --wait n8n`) between these steps: it would recreate n8n without its proxy, and before Convex joins n8n's network. Dump n8n's database first.

```bash
(umask 077; mkdir -p backups && docker compose exec -T n8n-postgres pg_dump -U n8n -d n8n --format=custom > backups/n8n-before-c6b.dump)
LENDLOOP_ENV_FILE=.env bash scripts/gen-secrets.sh --add-missing   # writes secrets/ from .env's values and one marker line; changes no value
bash scripts/check-secret-files.sh          # each file against what the still-running containers hold; prints no value
docker compose up -d --wait                 # only if every line above said "same"
```

`scripts/gen-secrets.sh --add-missing` refuses, changing nothing, if a value in `.env` is not the plain hex it writes, if one of the stack's own keys is set more than once or not on one plain `KEY=value` line (`export`, an indent, spaces, `KEY: value`), or if a file in `secrets/` differs from `.env`. `scripts/check-secret-files.sh` then catches what `.env` can't show, such as a value compose took from the shell. If it says DIFFERS, don't run `up`: n8n's encryption key must stay exactly as it was, or n8n can't read its stored credentials (it refuses to start on a key that doesn't match its own copy). The way back changes no data either: check out the previous commit, then `docker compose up -d --wait --force-recreate --remove-orphans`, which also removes `n8n-proxy`, so n8n can publish port 5678 again.

**A stack set up before C6** needs a one-time migration, which recreates n8n's database. It was rehearsed with C6's own compose file (commit `cf6a4cb`), not with C6b's, so run it from that commit, then move to C6b as above:
- Run `bash scripts/migrate-c6.sh --yes` from the repo, with the stack still up as it was. Until it finishes, compose refuses the new file on that stack (`LENDLOOP_C6_LAYOUT` is not in `.env`), so nothing starts n8n on a new, empty database first.
- It backs up n8n's database to `backups/` first, and leaves the old volume in place.
- If a check fails, it stops n8n and prints the way back, which removes containers and never volumes, and how to try again. Its comment lists every step.
- After the way back, and until a retry finishes, every compose command on that stack needs `-f backups/docker-compose.pre-c6.yml --project-directory .`, since the current file refuses to run there.
- It runs only from the checkout the stack was started from, in a git checkout: the way back needs the compose file from before C6, which it saves from the history.
- Once `bash scripts/smoke-infra.sh` passes on the moved stack (after the C6b move and the split above), and `npm run test:integration` on the test stack, delete the backup and the old volume, as it says. Never run `docker compose down -v` on it: that removes the new volume, n8n's data from then on.

## 2. Configure Convex

The deployment admin key goes in `secrets/convex-admin.env`, which `scripts/gen-secrets.sh` made at mode 600 with the URL and an empty key. This writes the key there without showing it:

```bash
key=$(scripts/compose exec -T convex-backend ./generate_admin_key.sh | tail -n 1) && [ -n "$key" ] && (umask 077; printf 'CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=%s\n' "$key" > secrets/convex-admin.env); unset key
```

Never put the admin key in `.env.local`: Next.js loads that file, so its server would hold a key that runs any Convex function (ASVS 15.2.5). `bash scripts/convex.sh` takes the place of `npx convex` everywhere: it hands the CLI the file's URL and key, and refuses a missing file, one other users can read (`chmod 600` it), or an empty key.

`scripts/gen-secrets.sh` also made `.env.local` from `.env.local.example` at mode 600, readable by your user only; keep it that way (if you made it yourself with `cp`, run `chmod 600 .env.local`: it will hold the Clerk secret key). Add your Clerk keys to it (Clerk dashboard → API keys): `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Never commit them; `.env.local` is gitignored.

Then tell Convex which Clerk instance issues tokens, and push the functions (leave `convex dev` running while you develop):

```bash
printf 'https://<your-instance>.clerk.accounts.dev' | bash scripts/convex.sh env set CLERK_JWT_ISSUER_DOMAIN
bash scripts/convex.sh dev
```

## 3. Automation setup (n8n and email)

Convex hands each notification to n8n, which claims it from Convex, emails it and confirms it. n8n also runs the daily overdue reminders at 08:00 UTC. Every request between the two is HMAC-signed, with one key per direction.

The order, from a fresh checkout:

1. `bash scripts/gen-secrets.sh` (step 1).
2. `bash scripts/gen-automation-keys.sh` appends four values to `secrets/compose.env`. It refuses if a `LENDLOOP_C2N_*` or `LENDLOOP_N2C_*` value is already there, and never prints a key. The two keys stay there only until step 6 has installed them.

   | Name | Value |
   |---|---|
   | `LENDLOOP_C2N_KEY` | 64 hex characters: Convex signs, n8n verifies |
   | `LENDLOOP_N2C_KEY` | 64 hex characters: n8n signs, Convex verifies |
   | `LENDLOOP_C2N_KEY_ID` | `c2n-1` |
   | `LENDLOOP_N2C_KEY_ID` | `n2c-1` |

3. `scripts/compose up -d --wait` (step 1).
4. `bash scripts/convex.sh dev --once`, after `secrets/convex-admin.env` is set up (step 2).
5. Open http://127.0.0.1:5678 and create the n8n owner account yourself, with a password generated by your password manager. Until an owner exists, n8n shows its setup screen to whoever opens it first, and that visitor becomes its admin, able to use the LendLoop keys and the mail account. `scripts/setup-automation.sh` checks this first and refuses to change anything without an owner.
6. `bash scripts/setup-automation.sh`. It:
   - sets the Convex env: `N8N_WEBHOOK_BASE_URL=http://n8n:5678/webhook`, the four values above and `ADMIN_ASSERTION_KEY` from `.env.local` (made there by `scripts/gen-secrets.sh`; the Next server signs every admin mutation's assertion with it, and Convex verifies it), each piped on stdin; it refuses, naming `scripts/gen-secrets.sh --add-missing`, when `.env.local` holds no such key
   - imports the n8n credentials `lendloop-c2n`, `lendloop-n2c` and `lendloop-smtp` (Mailpit)
   - imports and publishes the three workflows in `n8n/workflows/`
   - waits until the notify webhook refuses an unsigned request with 401

   - once the webhook answers, removes both keys and their IDs from `secrets/compose.env`, so Convex and n8n are their only holders (ASVS 11.1.1); a failed run leaves them there for the next run

   It is safe to run again. Run it after every change to `n8n/workflows/`: re-importing unpublishes the workflows for a few seconds, and a notification sent in that window is retried. With no keys on the host, it first generates a new pair (`scripts/gen-automation-keys.sh`) and installs it on both sides, so every re-run rotates the keys: requests signed in the few seconds between the Convex and n8n updates get 401 and are retried.

Check it by hand: `curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:5678/webhook/lendloop-notify` prints `401`.

**Mail.** Every email goes to Mailpit: read it at http://127.0.0.1:8025, signed in as `lendloop` with the `MAILPIT_UI_PASSWORD` from `secrets/compose.env`. If n8n fails to report one of its own failed executions to Convex, it emails `ops@lendloop.test` instead, which also lands in Mailpit.

`ADMIN_ASSERTION_KEY` stays in `.env.local` as well, since the Next server signs with it: restart the Next server after it changes. A stack set up before it existed gets one with `bash scripts/gen-secrets.sh --add-missing`, then this step.

Once setup has run, the HMAC keys live only in the Convex env and n8n's encrypted credentials. On the test stack they also stay in `secrets-test/compose.env`, since the integration tests sign requests with them.

## 4. Clerk dashboard settings

1. **Integrations → Convex → Activate.**
2. **Sessions → Customize session token**, set the claims to
   `{"aud":"convex","name":"{{user.first_name}}","email":"{{user.primary_email_address}}"}`.
   The `aud` claim is managed by the integration.
3. **Multi-factor**: enable **Authenticator application** and **Backup codes**, and turn **ON "Require multi-factor authentication"**. This is free on development instances and paid in production.
4. **User & authentication → Email**: under **Sign-in with email**, turn **OFF** "Email verification code" and "Email verification link". Keep password sign-in on.
5. **User & authentication → Password**: minimum length **15** characters and **Reject compromised passwords** on, with no composition rules (no required digit, case or symbol). This policy is the evidence for ASVS V6.2.
6. **Attack protection → Bot protection**: on. Also read there on 2026-12-03, and left as they are: **account lockout** after **10** failed attempts for **1 hour**, and **user enumeration protection** at **Bulk** (owner decision; Strict would constrain sign-in flows).
7. Google sign-in stays enabled (owner decision). Automated tests cannot cover it, so check by hand that MFA is enforced for Google users (the same steps are under Manual checks, below):
   1. Sign in with Google on the hosted sign-in page.
   2. You must land on "Two-step verification setup".
   3. Cancel.
   4. Open `/user`. It must not let you in.
   5. Enroll with a **fresh** QR code. Never share or screenshot it.

## 5. Create the first admin

1. Run the app (step 6) and sign in once, so `users.ensure` creates your row.
2. Promote yourself:

```bash
bash scripts/convex.sh run internal/admin:setRole '{"email":"<your exact stored email>","role":"admin"}'
```

`REDACT_LOGS_TO_CLIENT=true` is set, so a failed `bash scripts/convex.sh run` prints only "Server Error". Read the real error code with `bash scripts/convex.sh logs`.

`setRole` and the other email-addressed operator commands match the email exactly as Clerk stored it, case included: copy it from the Clerk dashboard. If it doesn't match, the command prints only "Server Error". It also can't find a user whose stored email fails the address rule (section 8): for such a user, take the `userId` from the Convex dashboard and use the commands that take one.

Other operator commands (internal; only the deployment admin key can run them), used as `bash scripts/convex.sh run internal/admin:<name> '<args>'`:

| Command | Args | Effect |
|---|---|---|
| `setRole` | `{"email": "...", "role": "user" \| "admin"}` | Change a user's role |
| `suspendUser` | `{"email": "...", "reason": "..."}` | Suspend (may target an admin); returns `clerkUserId` |
| `unsuspendUser` | `{"email": "..."}` | Lift a suspension (admins included); returns `clerkUserId` |
| `anonymizeUser` | `{"userId": "<users id>"}` | Close open activity, remove listings, wipe personal fields. Refused while the user lends a loan in progress or overdue |
| `closeLoan` | `{"loanId": "<loans id>", "outcome": "returned" \| "notReturned"}` | Close a loan in progress for a lender who can't (suspended, or about to be anonymized). `notReturned` only once overdue |

After an operator suspension, also **ban the user in the Clerk dashboard** (use the returned `clerkUserId`), and unban on unsuspend. The Convex flag is authoritative; the ban blocks sign-in and revokes sessions.

**Erasure request** (spec §6.8), in this order:

1. Delete the user in the Clerk dashboard first, so they can't sign in and recreate their data mid-way. Then wait more than 60 seconds, the lifetime of a Clerk token, before step 4. `users.ensure` refuses a row `anonymizeUser` erased (`NOT_PROVISIONED`, an audit row with reason `operator_erased`), so a token up to 60 seconds old can no longer restore the profile; the wait is now only belt and braces. Rows anonymized before this change carry no marker and are refused too.
2. Find their `userId` in the Convex dashboard (http://127.0.0.1:6791, `users` table).
3. For each loan they **lend** that is in progress or overdue (`loans` table: `lenderId` = their id, `status` approved, `startDate` on or before today), run `closeLoan`. `anonymizeUser` refuses until none is left, and `bash scripts/convex.sh logs` lists the loan ids.
4. Run `anonymizeUser`.

Audit rows are append-only and keep their text: a suspension's `reason` stays in its audit row after anonymization, by design. Write reasons without personal details.

## 6. Run the app

```bash
npm run build && npm run start       # http://localhost:3000, the production build from your checkout: the local way to run and review LendLoop
npm run dev                          # development only
```

The production path is the app image below: the same build, from an image of build output only. `npm run start` runs it from the git checkout.

`npm run dev` is for development only: its error overlay shows stack traces and source, and its CSP allows `'unsafe-eval'`.

The production build **requires the Convex backend to be running**: `/` renders on every request (so its CSP nonce is per response, decision D1) and each render calls `tools.listPublic`.

### The production path: the app from an image of build output

The `app` service runs the app from an image that adds only Next's build output to its Node base: no `.git`, no sources and no secret (ASVS 13.4.1). The app's runtime (the image's squashed filesystem) has no npm, corepack or yarn, which the app never runs, and it starts as `node server.js` with no shell; their bytes remain in the base image's layers (15.2.1). It is how LendLoop is meant to be deployed (`docs/production-note.md`). It runs only under the compose profile `app`, so a plain `scripts/compose up` never starts it.

```bash
# Stop npm run start first: both use port 3000.
docker compose --env-file secrets/compose.env --env-file .env.local --profile app up -d --build app
scripts/compose --profile app stop app   # when done
```

- The two `NEXT_PUBLIC_*` values in `.env.local` become build arguments and are baked into the bundles; both are public. Rebuild (`--build`) after changing either.
- `CLERK_SECRET_KEY` and `ADMIN_ASSERTION_KEY` reach the container at run time only. Nothing else from `.env.local` is passed in.
- Stop the container before `npm run test:e2e`: Playwright builds and starts its own server on port 3000, against the test stack (section 7), and fails rather than test whatever already answers there.
- The browser reaches Convex at `NEXT_PUBLIC_CONVEX_URL`, but inside the container `127.0.0.1` is the container itself, so the app's server reaches Convex by its compose service name instead: `CONVEX_SERVER_URL=http://convex-backend:3210`, set in `docker-compose.yml` (`lib/convexServer.ts`).

## 7. Tests

- `npm test`: unit tests and the Convex function tests (Vitest, convex-test).
- `bash scripts/test-stack.sh up`: run it before `npm run test:e2e` or `npm run test:integration`. Both run only on the test stack, a second compose project (`lendloop-test`, `docker-compose.test.yml`) with its own containers, volumes, secrets (`secrets-test/`: `compose.env`, `convex-admin.env` and the compose secret files) and ports, all on 127.0.0.1: Convex on 13210, n8n on 15678, Mailpit on 18025. Your dev stack and its data are never touched. `up` generates the secrets (its own `ADMIN_ASSERTION_KEY` among them, which `playwright.config.ts` hands the E2E server over any key in `.env.local`), starts the stack, creates its n8n owner, deploys the Convex functions and sets up automation, then writes `.env.test.local` (URLs and the compose target, no secret), which both suites read; they reach the test Convex's CLI through `scripts/convex.sh` with `LENDLOOP_SECRETS_DIR=secrets-test`. Without that file, or with a URL on a dev stack port, they refuse to start, naming this command. A second `up` changes nothing; `status` shows whether the stack answers, and `down` stops it and keeps its volumes. The Clerk keys come from `.env.local`, shared with the dev stack, and nothing else from it.
- `npm run test:e2e`: Playwright, on the test stack (above). Needs `CLERK_SECRET_KEY` in `.env.local`, and the browsers once: `npx playwright install chromium firefox webkit` (`npx playwright install firefox webkit` if Chromium is already there; they go to your user cache, not Docker). Every spec runs in Chromium; `tests/e2e/signout.spec.ts` runs in Firefox and WebKit too, as projects `firefox` and `webkit` (`--project=chromium` runs Chromium alone). It builds the app into `.next-e2e` (your `.next` is left alone) and serves it on port 3000, so stop anything on 3000 first. It creates and deletes `+clerk_test` users in your Clerk dev instance. `tests/e2e/automation.spec.ts` follows each notification from the UI to its email in Mailpit, stopping n8n for one case, so it alone takes about 8 minutes, and the full run about 11 (measured 2026-12-07). Each run leaves one `n8n_error` automation event labelled `E2E seed` in the test stack's deployment, which shows under Automation health as noise; retention removes it after 90 days.
- `npm run test:integration`: the test stack's live services (`tests/integration`): both signed directions between Convex and n8n, the outbox and reminder paths, Mailpit, n8n or Convex down, and the auth probes (`tests/integration/auth-probes.int.test.ts`: forged tokens, Clerk token types and user deletion). Needs the test stack up, but not the app. It stops and starts services, clears Mailpit, seeds rows with `convex import` (through `scripts/convex.sh`) and removes them with `closeLoan` and `anonymizeUser`, and takes about 10 minutes. Run it on its own, never alongside Playwright. It is not part of `check`.
- E2E against the app image: build and start it on the test stack, then point Playwright at it. It serves on port 13000, built against the test Convex (`docker-compose.test.yml`), so port 3000 stays free:

  ```bash
  export COMPOSE_PROJECT_NAME=lendloop-test COMPOSE_FILE=docker-compose.yml:docker-compose.test.yml
  # .env.local first, so the test stack's ADMIN_ASSERTION_KEY (secrets-test/compose.env) wins over the dev one
  docker compose --env-file .env.local --env-file secrets-test/compose.env --profile app up -d --build --no-deps app
  # flows.spec.ts reads the server actions' ids from the build it tests: copy the image's into .next-e2e
  mkdir -p .next-e2e/server && docker compose --env-file secrets-test/compose.env cp app:/app/.next/server/server-reference-manifest.json .next-e2e/server/
  PLAYWRIGHT_BASE_URL=http://127.0.0.1:13000 npm run test:e2e
  ```

  With `PLAYWRIGHT_BASE_URL` set, Playwright starts no server, and the guard (`tests/test-stack.ts`) refuses any address but the image's: `http://127.0.0.1:13000` or `http://localhost:13000`. A later `npm run test:e2e` without it rebuilds `.next-e2e`. Stop the image with `docker compose --env-file secrets-test/compose.env --profile app stop app`, with the same two variables.
- `npm run check`: lint, typecheck, unit tests and E2E in one command.
- CI (`.github/workflows/ci.yml`) runs on every pull request to `master`, every push to `master`, and by hand and weekly. It runs four jobs: lint, typecheck and `npx vitest run`; `npm audit --audit-level=high` plus `npm audit signatures`; a gitleaks scan of the whole history with values redacted; and `supply-chain`, which makes a CycloneDX SBOM of the lockfile, every pinned image and the pinned Clerk scripts with Syft, matches each with Grype, and fails on any advisory that is not in `security/advisories.json` or is past its deadline there (`scripts/advisory-gate.mjs`; the time frames are in `docs/security/risky-components.md`). A new advisory gets a ledger entry with `firstSeen` set to the day CI first reported it, and then a fix, or an exception naming the vendor and an `until` date; the job's artifact holds the SBOMs and Grype's reports. **The exceptions expire in a staggered schedule, and the `supply-chain` job goes red on every run after each date unless the ledger is re-reviewed:** Critical and High by 2026-12-27, Medium by 2027-01-03, Low, Negligible and Unknown by 2027-01-05. The 193 Medium advisories without an exception pass their 30-day deadline on 2027-01-05 and need a fix or an exception before then. Vendor-wait policy the owner accepted: a Critical or High advisory fixed upstream but not in any stable image may be excepted up to 30 days at a time, renewed only after a recheck. `.gitleaksignore` lists the reviewed findings that are not secrets, one per commit, file and line; anything new still fails. CI holds no secrets and starts no services, so Playwright and the integration suite are not in it: run both on the test stack before merging. Nor is the `convex/_generated` drift check, because `npx convex codegen` pulls the deployment's state (the rate-limiter component); run it on the test stack before merging too: `LENDLOOP_SECRETS_DIR=secrets-test bash scripts/convex.sh codegen --typecheck disable && git diff --exit-code convex/_generated`.
- CI results are not enforced: `master` has no branch protection (checked 2026-12-07). The repository is public, so GitHub's branch protection is available without a paid plan; until a rule requires the checks, check the pull request's checks before merging. Any change to `.github/` or `.gitleaksignore` gets an explicit review before merge. CI also runs once a week (Monday, 03:17 UTC), which catches new advisories against unchanged dependencies. The weekly run uses `master`'s workflow file and code, so it starts only once this workflow is on `master`. A failed weekly run shows in the repository's Actions tab, and GitHub emails only the person who last edited the schedule line (if their notification settings allow it), so check the tab each week. If a scheduled workflow is disabled and later re-enabled, GitHub notifies whoever re-enabled it. "Explicit review" for `.github/` and `.gitleaksignore` is a process rule: no CODEOWNERS file enforces it.
- `package.json` overrides `ws` to 8.23.0 because `convex` pins an older `ws` affected by GHSA-37g9-w4hg-h9qr. Remove the override once `convex` depends on `ws` 8.23.0 or later.

Running the overdue workflow by hand, as the integration tests do (its Manual Trigger exists for this; n8n's own task broker port and runner are taken by the server, hence the overrides):

```bash
scripts/compose exec -T -e N8N_RUNNERS_MODE=internal -e N8N_RUNNERS_BROKER_PORT=5690 -e NODE_FUNCTION_ALLOW_BUILTIN=crypto \
  n8n n8n execute --id=lendloopOverdue1
```

If a run started this way fails, the CLI exits before its error workflow finishes, so nothing reaches Convex or `ops@lendloop.test`: check the exit code (1 on failure).

## 8. Limits, retention and the bad-signature alarm

What an operator needs to know about the Layer 2 controls. Numbers come from `convex/lib/limits.ts`, `convex/lib/retention.ts`, `convex/crons.ts`, `lib/publicLimit.ts` and `docker-compose.yml`.

**Rate limits** (ASVS 2.4.1, 2.4.2): the controls below are partial, and the matrix marks both rows a gap. Queries have no limit (second bullet below), and the per-user bucket allows a burst of 10 with no minimum interval between actions.

| What | Limit | Per |
|---|---|---|
| Public page `/` (and `HEAD /`) | 60 requests a minute | client IP |
| Any signed-in user or admin mutation | 60 a minute, burst of 10 | user |
| Create a tool | 10 an hour | user |
| Edit or remove a tool | 60 an hour | user |
| Request a loan | 20 an hour | user |
| Approve, decline, cancel, mark returned or not returned | 60 an hour, shared | user |
| Admin mutations | 120 an hour | admin |
| `users.ensure` (first sign-in sync) | 60 an hour | Clerk subject |
| `users.endSession` (sign-out), its own bucket | 60 an hour | Clerk session (sid) |

- Over the `/` limit the app answers `429 Too Many Requests` with `Retry-After: <seconds>` and `Cache-Control: no-store`. The `/` limit is in memory per Next process, so each process counts on its own and a restart resets it. It keys on the first `x-forwarded-for` hop, which a client can spoof unless a proxy you control overwrites it. Under `next start` Next fills that header from the socket when a request has none, so such a request is keyed by its connecting address. Production needs an edge or WAF limit.
- The `/` limit does not cover `tools.listPublic`: that query is callable directly on Convex, with no per-IP limit. It returns only tool names and categories. Gating it behind a server-only key was declined (owner decision D15), so an edge per-source limit is the fix (matrix 2.4.1).
- Over a function limit Convex refuses the call with `RATE_LIMITED` and the UI says "Slow down a moment and try again." The refusal is logged but writes no audit row. Windows are fixed with a random start per key, so up to twice the rate can pass across a boundary (the `/` limit's one-minute window too). `users.ensure` over its limit is not fatal.
- Not limited: operator commands, crons and the signed `/n8n/*` routes (see the alarm below).

**Retention** (ASVS 14.2.7). A cron runs daily at 03:00 UTC as a chain of steps, one table each, in this order:

| Table | Kept | Measured from |
|---|---|---|
| Closed loans (declined, cancelled, returned, not returned) | 180 days | `closedAt` (creation time for rows closed before Layer 2) |
| Reminders | 90 days | `recordedAt` |
| Automation events | 90 days | `at` |
| Outbox rows: delivered or skipped | 30 days | settle time |
| Outbox rows: dead | 90 days | settle time |
| Audit events | 365 days | `at` |
| Removed tools | 30 days, and only once no loan references the tool | `removedAt` |
| Session rows (ended-session list): ended | 8 days (Clerk's 7-day session lifetime plus a day) | `endedAt` |
| Session rows: any | 8 days | `lastActiveAt` |
| Users | anonymized after 365 days inactive, never deleted | `lastSeenAt` |

- Each table step deletes at most 500 rows per transaction. A step that deletes a full 500 runs again in the same run, up to 200 passes (100,000 rows per table per night). If pass 200 is still full, the run logs `retention.backlog` (warn) and the rest waits for the next night; a repeated `retention.backlog` means the table is growing faster than it is cleaned. A page of removed tools that holds a tool a loan still references is still handled, and only the passes after it stop for the night.
- Users: at most 100 anonymizations per run (and about 100 listings removed by them), single pass. Anything over waits for the next run.
- A user is anonymized only with no live listing and no requested or approved loan on either side. A suspended user's hidden listings do not block it.
- Used request nonces are purged hourly at minute 30, at most 1,000 a run. Other crons: the outbox sweep every minute, and the loan jobs (escalation and request expiry) daily at 00:15 UTC.
- A finished run writes one audit row, `retention.run`, with the counts. If a step fails the chain stops and writes no audit row: look for `retention.step_failed` in `bash scripts/convex.sh logs`.
- By hand: `bash scripts/convex.sh run retention:run '{}'`.

**The bad-signature alarm.** Requests to `/n8n/*` whose body is over 16,384 bytes or whose signature fails, both refused before the signature is verified, are counted in one global bucket of 10 a minute. The eleventh in one clock minute (a fixed UTC minute, not a rolling 60 seconds, so refusals that straddle a minute boundary can add up to twice the rate without raising it) writes one `n8n_auth_failures` automation event (detail `threshold=10 window=60s`), at most one per minute window. Nothing is blocked and the reply to the caller does not change. The cause of each refusal is also in `bash scripts/convex.sh logs` as `n8n.reject` with a categorical reason (ASVS 16.3.1, 16.3.3). An admin sees the event under **Automation health** on `/admin`. The routes are reachable by anyone who can reach Convex, so on hosted Convex put a per-source limit at the edge.

**n8n execution data.** n8n keeps each run's data, including recipient addresses, in its Postgres, so compose sets:

| Setting | Value | Why |
|---|---|---|
| `EXECUTIONS_DATA_SAVE_ON_SUCCESS` | `none` | successful runs are not saved |
| `EXECUTIONS_DATA_SAVE_ON_ERROR` | `all` | failed runs are kept for debugging |
| `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS` | `false` | editor runs are not kept as saved runs |
| `EXECUTIONS_DATA_PRUNE`, `EXECUTIONS_DATA_MAX_AGE` | `true`, 168 hours | failed runs are pruned after 7 days |
| `EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL` | 1 minute | how often n8n hard-deletes pruned runs (n8n's default is 15). A successful or editor run's data is gone within about a minute |
| `EXECUTIONS_DATA_HARD_DELETE_BUFFER` | 0 hours | how long a pruned run's data waits before the hard delete (n8n's default is 1 hour); owner decision D14 |
| `N8N_PAYLOAD_SIZE_MAX` | 0.0625 MiB (65,536 bytes) | bounds what an unauthenticated webhook body can make n8n store; it is global, so editor saves over 64 KiB fail with a 413 |

`anonymizeUser` does not reach n8n: erasure reaches it only through that maximum age, so a failed run that named the user can survive about 169 hours: 168 hours, up to an hour until n8n's next prune pass, then up to a minute to the next hard-delete tick (accepted, R16). Runs you annotate or vote on are never pruned. No execution timeout is set, because n8n cannot cancel a send in flight and a timeout would add unconfirmed sends.

**Mailpit** (dev only: it is the mail catcher, so nothing reaches a real inbox) keeps at most 500 messages (`MP_MAX_MESSAGES`) and nothing older than 7 days (`MP_MAX_AGE`). A real deployment needs a real SMTP provider with its own retention.

**Operator notes.**
- A notification goes out within about a minute of the action. A failed send retries after about 1 minute, 5 minutes, 30 minutes, 2 hours and 6 hours (give or take 10%), then the row is `dead` and counted under Automation health.
- Overdue reminders run daily at 08:00 UTC for loans 1 to 7 days overdue, at most 200 a run. A longer list writes an `overdue_capped` event. A loan more than 7 days overdue gets one escalation email to its lender. If the lender is suspended or anonymized it is skipped and shown as `escalation_skipped`, so close the loan with `closeLoan` (section 5).
- Suspended users still get notifications and reminders.
- `n8n` must have an owner account before `scripts/setup-automation.sh` runs (section 3), and `npm run check` stops n8n for one E2E case (section 7).
- A stored email that fails the shared address rule is treated as no email: no mail is sent to it, and `setRole` cannot find that user by it. The rule (`convex/lib/email.ts`) accepts exactly one plain mailbox: 3 to 254 characters, a single `@` with text on both sides, and no spaces, control or invisible formatting characters, or any of `<>()[]\,;:"`, so no address list or display name gets through.

## Environment variables

Names only; values never go in this file. "Set in": `secrets/compose.env` is read by compose through `scripts/compose` (gitignored, mode 600; never loaded by Next.js); `secrets/convex-admin.env` by the Convex CLI through `scripts/convex.sh` (gitignored, mode 600); `.env.local` by Next.js (gitignored, mode 600); "Convex env" is the deployment's environment (`bash scripts/convex.sh env set`, or `scripts/setup-automation.sh`); `secrets/` holds the files compose mounts into n8n and Postgres.

| Name | Set in | Secret | Purpose | Generated by |
|---|---|---|---|---|
| `INSTANCE_NAME` | `secrets/compose.env` | no | Convex backend's instance name | `scripts/gen-secrets.sh` |
| `INSTANCE_SECRET` | `secrets/compose.env` | yes | Convex backend's instance secret | `scripts/gen-secrets.sh` |
| `N8N_ENCRYPTION_KEY` | `secrets/compose.env`, its file in `secrets/` | yes | Encrypts n8n's stored credentials | `scripts/gen-secrets.sh` |
| `N8N_RUNNERS_AUTH_TOKEN` | `secrets/compose.env`, its file in `secrets/` | yes | n8n's task runners authenticate to it | `scripts/gen-secrets.sh` |
| `POSTGRES_PASSWORD` | `secrets/compose.env`, its file in `secrets/` | yes | n8n's database role | `scripts/gen-secrets.sh` |
| `POSTGRES_SUPERUSER_PASSWORD` | `secrets/compose.env`, its file in `secrets/` | yes | Postgres superuser, which n8n never gets | `scripts/gen-secrets.sh` |
| `MAILPIT_UI_PASSWORD` | `secrets/compose.env` | yes | Login for the Mailpit UI (user `lendloop`) | `scripts/gen-secrets.sh` |
| `MAILPIT_UI_AUTH` | `secrets/compose.env` | yes | Bcrypt hash of that password, which the proxy checks | `scripts/gen-secrets.sh` |
| `LENDLOOP_C6_LAYOUT` | `secrets/compose.env` | no | Marks a stack set up on the C6 layout; compose refuses to run without it | `scripts/gen-secrets.sh`, or `scripts/migrate-c6.sh` |
| `LENDLOOP_SECRET_FILES` | `secrets/compose.env` | no | Marks that `secrets/` holds the compose secret files (C6b) | `scripts/gen-secrets.sh` |
| `LENDLOOP_C2N_KEY` | Convex env, n8n credential (`secrets/compose.env` until setup installs it) | yes | HMAC key: Convex signs, n8n verifies | `scripts/gen-automation-keys.sh` |
| `LENDLOOP_N2C_KEY` | Convex env, n8n credential (`secrets/compose.env` until setup installs it) | yes | HMAC key: n8n signs, Convex verifies | `scripts/gen-automation-keys.sh` |
| `LENDLOOP_C2N_KEY_ID` | Convex env (`secrets/compose.env` until setup) | no | Key ID sent with Convex's requests (`c2n-1`) | `scripts/gen-automation-keys.sh` |
| `LENDLOOP_N2C_KEY_ID` | Convex env (`secrets/compose.env` until setup) | no | Key ID sent with n8n's requests (`n2c-1`) | `scripts/gen-automation-keys.sh` |
| `N8N_WEBHOOK_BASE_URL` | Convex env | no | Where Convex posts notifications (`http://n8n:5678/webhook`) | `scripts/setup-automation.sh` |
| `CLERK_JWT_ISSUER_DOMAIN` | Convex env | no | The Clerk instance whose tokens Convex accepts | You (section 2) |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | `.env.local` | no | Clerk publishable key; public by design, baked into the bundles | You (Clerk dashboard) |
| `CLERK_SECRET_KEY` | `.env.local` | yes | Clerk Backend API key; server only. E2E tests use it to make `+clerk_test` users | You (Clerk dashboard) |
| `ADMIN_ASSERTION_KEY` | `.env.local` (the test stack: `secrets-test/compose.env`), Convex env | yes | HMAC key for the admin assertion: the Next server signs one for every admin mutation, Convex verifies it (ASVS 7.4.2; `docs/security/secrets-and-rotation.md`). Server only, never `NEXT_PUBLIC_` | `scripts/gen-secrets.sh`; `scripts/setup-automation.sh` installs it in Convex |
| `NEXT_PUBLIC_CONVEX_URL` | `.env.local` | no | Convex address used by the browser, and by Next on the server unless `CONVEX_SERVER_URL` is set | You (section 2) |
| `CONVEX_SERVER_URL` | `docker-compose.yml` (the `app` service), `.env.test.local` | no | Convex address Next's server uses (`lib/convexServer.ts`): in the app image `http://convex-backend:3210`, as `127.0.0.1` inside the container is the container itself | `docker-compose.yml`, `scripts/test-stack.sh` |
| `NEXT_PUBLIC_CLERK_JS_VERSION` | `security/clerk-scripts.json`, set by `next.config.ts` over any other value | no | The exact `@clerk/clerk-js` version every build loads, not the `@6` tag; CI scans the same version (`scripts/clerk-script-versions.mjs`) | Committed; change it there |
| `NEXT_PUBLIC_CLERK_UI_VERSION` | `security/clerk-scripts.json`, as above | no | The exact `@clerk/ui` version every build loads, not the `@1` tag; CI scans the same version | Committed; change it there |
| `CONVEX_SELF_HOSTED_URL` | `secrets/convex-admin.env` | no | Convex address used by the Convex CLI | `scripts/gen-secrets.sh` |
| `CONVEX_SELF_HOSTED_ADMIN_KEY` | `secrets/convex-admin.env` | yes | Deployment admin key for the Convex CLI | `scripts/compose exec convex-backend ./generate_admin_key.sh` (section 2) |
| `COMPOSE_ENV_FILES`, `LENDLOOP_ENV_FILE`, `LENDLOOP_SECRETS_DIR` | `.env.test.local`, `scripts/test-stack.sh` | no | Point compose and the scripts at the test stack's `secrets-test/` | `scripts/test-stack.sh` |
| `PLAYWRIGHT_BASE_URL` | Your shell | no | E2E against the test stack's app image instead of a server Playwright builds and starts: `http://127.0.0.1:13000` only (section 7) | You |
| `NEXT_DIST_DIR` | Playwright config | no | Next's build directory. E2E only: `.next-e2e`, so the owner's `.next` is untouched | `playwright.config.ts` |

`docs/security/secrets-and-rotation.md` owns rotation and revocation.

## Security and data-minimization decisions

One line each; the linked document owns the detail and the evidence.

- **The public page shows `{name, category}` only.** `tools.listPublic` returns nothing else, to anyone ([authorization](docs/security/authorization.md)).
- **Email is in no DTO.** No query returns an address; the only copy that leaves Convex is the recipient's own, in the notification payload and the overdue-reminder list ([data classification](docs/security/data-classification.md)).
- **The outbox stores references only.** Rows hold ids and a kind; the payload is built at delivery, from current data, and n8n gets a minimal payload ([automation](docs/automation.md)).
- **Email is plain text.** The n8n send nodes use `emailFormat: text`, and a display name that looks like a link is sent as "Neighbor" ([automation](docs/automation.md)).
- **Roles are read from the database on every call,** never from the token, so a demotion or suspension applies on the next call ([authorization](docs/security/authorization.md)).
- **Suspension has two layers.** A Convex flag refuses the user's next call, and a Clerk ban ends sessions and blocks sign-in; the flag closes the 60-second token window ([sessions](docs/security/sessions.md)). Suspended users still get reminders and notifications (D4; [automation](docs/automation.md)).
- **Convex refuses pending sessions.** Convex refuses any session Clerk still marks pending (`sts` not `active`); with Require MFA on (section 4), that is every session that hasn't set up MFA. Convex can't see which factor a session used ([sessions](docs/security/sessions.md)).
- **Retention and anonymization.** A daily job deletes each table past its age and anonymizes users inactive for 365 days; the table is in section 8, and erasure requests follow section 5 ([data classification](docs/security/data-classification.md)).
- **Nonce CSP, per response.** `/` renders per request so each response carries a fresh nonce (D1), and Clerk's own CSP option builds the policy, which adds sources the app doesn't use (D2) ([browser features](docs/security/browser-features.md)).
- **Every session end the app sees clears the browser's storage in the app's own code first** (localStorage, sessionStorage, Cache Storage), then loads `/signed-out`, which also sends `Clear-Site-Data: "cache", "storage"`: WebKit was seen to skip the header. That covers Sign out, a sign-out in another tab, a Clerk ban, and a session that ended with no tab open (on the next load). A session ended at Convex only (an operator suspension, the 50-session cap) does not clear the open tab yet: matrix 14.3.1, planned for Layer 4 PR 2. The header leaves out `"cookies"` (D5): cookies are not port-scoped, so it would also sign the reviewer out of n8n and the Convex dashboard on localhost ([sessions](docs/security/sessions.md)).
- **Convex keeps its own record of each session** (keyed by Clerk's `sid`, with an end mark), so Sign out and a suspension refuse that session's token at once, not after its 60-second lifetime; at most 50 open sessions per user ([sessions](docs/security/sessions.md)).
- **Every admin mutation needs a server-minted, single-use assertion**: an HMAC over the action, a hash of its arguments (the target among them), the admin's Clerk id, a nonce and a 60-second expiry, spent once in `adminNonces`, made by a server action with `ADMIN_ASSERTION_KEY`, so an admin's token alone can't call an admin mutation ([authorization](docs/security/authorization.md); [secrets and rotation](docs/security/secrets-and-rotation.md)).
- **Odd Unicode stays allowed in names** (D3): U+00AD, tag characters and variation selectors are part of ordinary emoji, and `hasLink` strips default-ignorable characters before it matches, so they can't hide a link. Two names can look identical ([authorization](docs/security/authorization.md)).
- **`hasLink` has a known false positive** (R59, carry 32): a name with four dotted numbers after a space is refused as an IPv4 address. A rare tool name; accepted ([authorization](docs/security/authorization.md)).
- **Rate limits** per user and action, and per IP on `/` (section 8; [connections](docs/security/connections.md)), with the gaps named there.
- **Compose's secrets and the Convex admin key stay out of every file Next.js loads.** Compose reads `secrets/compose.env` through `scripts/compose`, and the Convex CLI reads `secrets/convex-admin.env` through `scripts/convex.sh`; there is no root `.env`, and `.env.local` holds only the Clerk keys, the public Convex URL and `ADMIN_ASSERTION_KEY`, which the Next server signs admin assertions with (`tests/unit/env-split.test.ts`). The HMAC keys leave the host once setup has installed them. The production note moves the rest to a vault (matrix 13.3.2, 15.2.5, 11.1.1; [secrets and rotation](docs/security/secrets-and-rotation.md); [production note](docs/production-note.md)).
- **No conformance claim.** The [matrix](docs/security/asvs-matrix.md) lists what is owned, inherited, a gap or not applicable, with evidence for each.

## Manual checks

Two checks that no automated test covers. Update the date when you redo one.

**Google sign-in two-factor.** Not automated because Google blocks automated sign-ins. Last done: 2026-12-04, by the owner (hosted sign-in page, Clerk's shared development OAuth credentials): the first Google sign-in stopped at authenticator setup, and the account page refused entry.

1. Sign in with Google on the hosted sign-in page, with a Google account that has no LendLoop account yet.
2. You must land on "Two-step verification setup / Add authenticator application", not in the app.
3. Cancel that step.
4. Open `/user`. It must not let you in.
5. Enroll an authenticator app with a **fresh** QR code. Never share or screenshot it.

**Sign-in page console.** With bot protection on (section 4), and again through the Google path, the browser console must show no `Content-Security-Policy` errors from LendLoop's policy. Last done: 2026-12-04, by the owner: none. The only violations in the console quoted `script-src 'unsafe-inline' 'unsafe-eval'` in report-only mode. That is Clerk's own policy on its hosted sign-in pages, not LendLoop's, which is an enforcing nonce policy.

1. Run the production build (section 6) and open http://localhost:3000 in a private window with browser extensions disabled (an extension's injected scripts can trip a policy) and the developer console open.
2. Click **Sign in**, wait for Clerk's page to load fully, and read the console.
3. Repeat, starting from "Sign in with Google".
4. Any line that says a resource was refused by a directive of LendLoop's policy is a failure: note the blocked source and compare it with the policy in `proxy.ts`. A report-only line from Clerk's hosted page, such as the one above, is Clerk's policy, not a failure.
