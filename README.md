# LendLoop

A neighbourhood tool-lending app (Next.js 16, Clerk, Convex self-hosted, n8n). Built to an OWASP ASVS 5.0 Level 3 bar.

This README is the **setup section only**. Architecture, security decisions and the production note arrive with Layer 3.

## Prerequisites

- Docker (Docker Desktop, OrbStack or Colima)
- Node 22
- A Clerk **development** app (dashboard.clerk.com)

## 1. Install and start the stack

```bash
npm ci
bash scripts/gen-secrets.sh        # writes .env with generated secrets; refuses to overwrite an existing .env
bash scripts/gen-automation-keys.sh  # appends the Convex <-> n8n signing keys to .env (step 3)
docker compose up -d --wait
bash scripts/smoke-infra.sh        # checks every service is up
```

All ports bind to 127.0.0.1 only.

## 2. Configure Convex

```bash
docker compose exec convex-backend ./generate_admin_key.sh
```

Copy `.env.local.example` to `.env.local` and set these (the admin key is the output of the command above):

```
CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
CONVEX_SELF_HOSTED_ADMIN_KEY=<admin key>
NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210
```

Also add your Clerk keys (Clerk dashboard → API keys): `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Never commit them; `.env.local` is gitignored.

Then tell Convex which Clerk instance issues tokens, and push the functions (leave `convex dev` running while you develop):

```bash
npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-instance>.clerk.accounts.dev
npx convex dev
```

## 3. Automation setup (n8n and email)

Convex hands each notification to n8n, which claims it from Convex, emails it and confirms it. n8n also runs the daily overdue reminders at 08:00 UTC. Every request between the two is HMAC-signed, with one key per direction.

The order, from a fresh checkout:

1. `bash scripts/gen-secrets.sh` (step 1).
2. `bash scripts/gen-automation-keys.sh` appends four values to `.env`. It refuses if any `LENDLOOP_*` value is already there, and never prints a key.

   | Name | Value |
   |---|---|
   | `LENDLOOP_C2N_KEY` | 64 hex characters: Convex signs, n8n verifies |
   | `LENDLOOP_N2C_KEY` | 64 hex characters: n8n signs, Convex verifies |
   | `LENDLOOP_C2N_KEY_ID` | `c2n-1` |
   | `LENDLOOP_N2C_KEY_ID` | `n2c-1` |

3. `docker compose up -d --wait` (step 1).
4. `npx convex dev --once`, after `.env.local` is set up (step 2).
5. `bash scripts/setup-automation.sh`. It:
   - sets the Convex env: `N8N_WEBHOOK_BASE_URL=http://n8n:5678/webhook` and the four values above, each piped on stdin
   - imports the n8n credentials `lendloop-c2n`, `lendloop-n2c` and `lendloop-smtp` (Mailpit)
   - imports and publishes the three workflows in `n8n/workflows/`
   - waits until the notify webhook refuses an unsigned request with 401

   It is safe to run again. Run it after every change to `n8n/workflows/`: re-importing unpublishes the workflows for a few seconds, and a notification sent in that window is retried.

Check it by hand: `curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:5678/webhook/lendloop-notify` prints `401`.

**Mail.** Every email goes to Mailpit: read it at http://127.0.0.1:8025. If n8n fails to report one of its own failed executions to Convex, it emails `ops@lendloop.test` instead, which also lands in Mailpit.

The keys live only in `.env` (gitignored), the Convex env and n8n's encrypted credentials. Never commit `.env`.

## 4. Clerk dashboard settings

1. **Integrations → Convex → Activate.**
2. **Sessions → Customize session token**, set the claims to
   `{"aud":"convex","name":"{{user.first_name}}","email":"{{user.primary_email_address}}"}`.
   The `aud` claim is managed by the integration.
3. **Multi-factor**: enable **Authenticator application** and **Backup codes**, and turn **ON "Require multi-factor authentication"**. This is free on development instances and paid in production.
4. **User & authentication → Email**: under **Sign-in with email**, turn **OFF** "Email verification code" and "Email verification link". Keep password sign-in on.
5. **User & authentication → Password**: minimum length **15** characters and **Reject compromised passwords** on. This policy is the evidence for ASVS V6.2.
6. **Attack protection → Bot protection**: on.
7. Google sign-in stays enabled (owner decision). Automated tests cannot cover it, so check by hand that MFA is enforced for Google users:
   1. Sign in with Google on the hosted sign-in page.
   2. You must land on "Two-step verification setup".
   3. Cancel.
   4. Open `/user`. It must not let you in.
   5. Enroll with a **fresh** QR code. Never share or screenshot it.

## 5. Create the first admin

1. Run the app (step 6) and sign in once, so `users.ensure` creates your row.
2. Promote yourself:

```bash
npx convex run internal/admin:setRole '{"email":"<your exact stored email>","role":"admin"}'
```

`REDACT_LOGS_TO_CLIENT=true` is set, so a failed `npx convex run` prints only "Server Error". Read the real error code with `npx convex logs`.

`setRole` and the other email-addressed operator commands match the email exactly as Clerk stored it, case included: copy it from the Clerk dashboard. If it doesn't match, the command prints only "Server Error".

Other operator commands (internal; only the deployment admin key can run them), used as `npx convex run internal/admin:<name> '<args>'`:

| Command | Args | Effect |
|---|---|---|
| `setRole` | `{"email": "...", "role": "user" \| "admin"}` | Change a user's role |
| `suspendUser` | `{"email": "...", "reason": "..."}` | Suspend (may target an admin); returns `clerkUserId` |
| `unsuspendUser` | `{"email": "..."}` | Lift a suspension (admins included); returns `clerkUserId` |
| `anonymizeUser` | `{"userId": "<users id>"}` | Close open activity, remove listings, wipe personal fields. Refused while the user lends a loan in progress or overdue |
| `closeLoan` | `{"loanId": "<loans id>", "outcome": "returned" \| "notReturned"}` | Close a loan in progress for a lender who can't (suspended, or about to be anonymized). `notReturned` only once overdue |

After an operator suspension, also **ban the user in the Clerk dashboard** (use the returned `clerkUserId`), and unban on unsuspend. The Convex flag is authoritative; the ban blocks sign-in and revokes sessions.

**Erasure request** (spec §6.8), in this order:

1. Delete the user in the Clerk dashboard first, so they can't sign in and recreate their data mid-way.
2. Find their `userId` in the Convex dashboard (http://127.0.0.1:6791, `users` table).
3. For each loan they **lend** that is in progress or overdue (`loans` table: `lenderId` = their id, `status` approved, `startDate` on or before today), run `closeLoan`. `anonymizeUser` refuses until none is left, and `npx convex logs` lists the loan ids.
4. Run `anonymizeUser`.

Audit rows are append-only and keep their text: a suspension's `reason` stays in its audit row after anonymization, by design. Write reasons without personal details.

## 6. Run the app

```bash
npm run dev                          # http://localhost:3000
npm run build && npm run start       # production build
```

The production build **requires the Convex backend to be running**, because `/` is statically generated.

## 7. Tests

- `npm test`: unit tests and the Convex function tests (Vitest, convex-test).
- `npm run test:e2e`: Playwright. Needs the stack running, automation set up (section 3) and `CLERK_SECRET_KEY` in `.env.local`. It creates and deletes `+clerk_test` users in your Clerk dev instance. `tests/e2e/automation.spec.ts` follows each notification from the UI to its email in Mailpit, stopping n8n for one case, so the run takes about 8 minutes.
- `npm run test:integration`: the live compose stack (`tests/integration`): both signed directions between Convex and n8n, the outbox and reminder paths, and Mailpit, n8n or Convex down. Needs the same setup as the E2E tests, but not the app. It stops and starts services, clears Mailpit, seeds rows with `npx convex import` and removes them with `closeLoan` and `anonymizeUser`, and takes about 10 minutes. Run it on its own, never alongside Playwright. It is not part of `check`.
- `npm run check`: lint, typecheck, unit tests and E2E in one command.

Running the overdue workflow by hand, as the integration tests do (its Manual Trigger exists for this; n8n's own task broker port and runner are taken by the server, hence the overrides):

```bash
docker compose exec -T -e N8N_RUNNERS_MODE=internal -e N8N_RUNNERS_BROKER_PORT=5690 -e NODE_FUNCTION_ALLOW_BUILTIN=crypto \
  n8n n8n execute --id=lendloopOverdue1
```

If a run started this way fails, the CLI exits before its error workflow finishes, so nothing reaches Convex or `ops@lendloop.test`: check the exit code (1 on failure).
