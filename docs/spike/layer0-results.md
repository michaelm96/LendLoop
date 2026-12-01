# Layer 0 spike results

Probes P1–P7 and P10–P16 ran on 2026-12-01 between 15:54Z and 16:15Z against the Task 1 stack, with no changes to the stack. Cleanup finished at about 16:25Z. The P5 re-run and the new P17 ran at 17:01–17:03Z, after the owner fixed the Clerk instance, and cleanup ran again afterwards. P8 and P9 ran at 17:14–17:18Z, after the controller changed the Clerk MFA and email settings with the owner's approval (listed below). Cleanup ran a third time afterwards.

- **Code:** branch `spike/layer0` (commits `7744960` for the probes, `63abd8d` for the cleanup-script fix, and `97030d4` for the P5 re-run and P17, and `d655be8` for P8 and P9; never merged), under `spike/`.
- **Stack:** self-hosted Convex backend `sha256:2b4141b9…`, n8n 3.4.1 with external runners, Mailpit v1.34.1.
- **Packages (exact):** convex 1.51.0, @convex-dev/rate-limiter 0.4.3, next 16.4.6, @clerk/nextjs 7.10.11, @clerk/testing 2.3.10, @playwright/test 1.65.1.
- **Clerk instance:** dev `ins_3MsUfJxWaFBl1oM6vJGMZpO05zK`, issuer `https://set-pheasant-2114.clerk.accounts.dev`. I changed no settings myself.
  - **For P8 and P9 the controller set:**
    - MFA required
    - authenticator app and backup codes on; SMS off
    - email code and email link off as sign-in factors
  - **Unchanged:**
    - email verification code at sign-up
    - Device Trust
    - password minimum 15 characters, with HIBP
    - Google OAuth enabled
  - **FAPI `/v1/environment` then showed:**
    - `first_factors: [oauth_google, password, reset_password_email_code, ticket]`
    - `second_factors: [backup_code, totp]`
    - `sign_up.mfa.required: true`
- **Throwaway users:**
  - `spike-1+clerk_test@example.com` (first name `Spike1`) for P5–P7
  - `spike-2+…` for the P5 re-run
  - `spike-3+…` for P17
  - `spike-10…17+…` for P8 (`spike-12` was created through sign-up)
  - `spike-20`/`spike-21+…` for P9

  Each had a random 32-character password, was created through the Backend API, and was deleted at the end.

## Summary

The table gives each result in brief. The detail sections below give the command and trimmed output for each probe.

| ID | result | evidence | consequence |
|---|---|---|---|
| P1 | PASS | The functions deployed at 15:54:48Z (second resolution). Cron rows landed at 15:54:48.803, 15:55:48.799 and 15:56:48.804, so 3 rows came within 3 minutes. The 4th, at 15:57:48.802, came at +3:00.8. | Crons work on self-hosted Convex. Keep the outbox sweep and retention crons. |
| P2 | PASS | `runAfter(0)` was scheduled at 15:55:12.479Z and the row was written at 15:55:12.488Z (9 ms). | The scheduler works. Outbox delivery can use `runAfter(0, …)`. |
| P3 | PASS | `POST /probe/hmac` returned `{"hex":"5bdcc146…ec3843","expected":true,"verifyOk":true,"verifyFlipped":false}`. | `crypto.subtle` HMAC sign and verify work in HTTP actions. The N2C verification design stands. |
| P4 | PASS | `limitTwice` returned `{"first":{"ok":true},"second":{"ok":false,"retryAfter":10469}}`. | The component installs and works on self-hosted Convex. No fallback limiter is needed. |
| P5 | **PASS** (re-run 17:01Z, spec OIDC path) | The re-run used the spec `auth.config.ts` (`{domain: process.env.CLERK_JWT_ISSUER_DOMAIN, applicationID: "convex"}`), i.e. OIDC discovery, with no `customJwt`. Through `ConvexProviderWithClerk` on `/`, `whoami` returned `{"email":"spike-2+clerk_test@example.com","name":"Spike2","tokenIdentifier":"https://set-pheasant-2114.clerk.accounts.dev\|user_3Msg0b3BV5ftZpUD5cXqcaeSSzx"}`. The session-token claim names were `aud, azp, email, exp, fva, iat, iss, jti, name, nbf, sid, sts, sub, v`. The first run (16:03Z) could not run: the instance then had no `aud`, `email` or `name` claims. | Clerk to self-hosted Convex identity works on the spec's OIDC-discovery path, so **P5 no longer points to topology B**. The spec `auth.config.ts` can be copied to Task 3 as is. The plan can rely on `identity.email` and `identity.name` from the session-token claims. |
| P6 | PASS | Right after sign-in the check returned `{"signedIn":true,"strict":true}` (fva `[0,0]`). After 11 min (16:15:04Z) it returned `{"signedIn":true,"strict":false}` (fva `[11,11]`). `useReverification()` opened Clerk's "Verification required" password modal. After the password was entered, the gated action returned `{"ok":true}`, and the check returned `{"signedIn":true,"strict":true}` (fva `[0,-1]`). | `has({ reverification })` works server-side in a server action, and Clerk's modal restores it, so **7.5.3 is not a gap for a password-only user**. Observed: a password-only reverification resets fva to `[0,-1]`. The case where the user has a second factor, which is P8's MFA setting, is not tested here. |
| P7 | PASS (recorded) | `__session` and its `__session_P6fPjTnE` variant: httpOnly=false, secure=false, sameSite=Lax. `__client_uat` and `__client_uat_P6fPjTnE`: httpOnly=false, secure=false, sameSite=Strict. No `__Host-` or `__Secure-` prefix. The full list is below. | These are **dev-instance values on http://localhost**, not production values. Clerk's `__session` is JS-readable by design. ASVS 3.3.4 (HttpOnly) is therefore a documented gap. The compensating control is a short-lived session JWT; Clerk's default is 60 s, not measured here but measured in P17 (`exp − iat` = 60 s). 3.3.1 (Secure) and the cookie prefix must be re-checked on a production instance. |
| P8 | RECORDED: 5 email paths remain | (a) **Sign-up:** `signUp.create` returned `missing_requirements` with `unverifiedFields:["email_address"]`. `email_link` was rejected (`form_param_value_invalid`). An `email_code` was prepared and `424242` gave `complete`; the session was then `pending` with task `setup-mfa`. (b) **New device:** a TOTP user's password sign-in gave `needs_second_factor`, `secondFactors:["totp"]`, then `complete`, with **no Device Trust step**. A user with no MFA yet got `needs_client_trust`, `secondFactors:["email_code"]`, then email code, then `complete`, and the session was `pending`/`setup-mfa`. `email_code` and `email_link` as first factors were rejected (`form_param_value_invalid`). (c) **Forgot password:** `firstFactors:["password","reset_password_email_code"]`. The reset code was prepared, and `424242` gave `needs_new_password`. `resetPassword` then gave `needs_second_factor ["totp"]`, then `complete`. (d) **Other:** adding an email address prepared an `email_code`, which reached `verified`. Reverification lists `reset_password_email_code` as a first factor, and preparing it was accepted. | Gap rows for **ASVS 6.3.6**, each inferred from Clerk accepting `prepare` on a `+clerk_test` address: (1) the sign-up verification code (2) the Device Trust email code for an account with no MFA enrolled yet (abandoned `setup-mfa`, or created by the Backend API) (3) the password-reset code, which is still followed by TOTP (4) verifying an added or changed email address (5) reverification's reset-password-code factor Once TOTP is enrolled, MFA **takes precedence over Device Trust**, as Clerk's docs claim. Clerk notification emails (such as a new-device notice) can't be observed with test addresses and are unverified. |
| P9 | PASS (same instance, MFA required) | `clerk.signIn({ page, emailAddress })` for a TOTP user threw `Clerk: Failed to sign in: Sign-in with ticket failed. Status: needs_second_factor`. **What worked:** (1) Backend `users.createUser({ …, totpSecret })` enrolls TOTP with no UI. (2) `signInTokens.createSignInToken({ userId })` → `signIn.create({ strategy: "ticket", ticket })` gave `needs_second_factor ["totp"]`. (3) `attemptSecondFactor({ strategy: "totp", code })`, with an RFC 6238 code from the secret, gave `complete`. (4) `setActive`, then `/`. `whoami` returned `{"email":"spike-20+clerk_test@example.com","name":"Spike20","tokenIdentifier":"…\|user_3Mshsn81…"}`. Password + TOTP also worked. For a user with no MFA, the helper signs in, but the session is `pending` (`setup-mfa`) and the app shows "signed out". After `user.createTOTP()` + `verifyTOTP()` in that session it became `active`, and `whoami` worked. | E2E keeps MFA required on this instance, with **no separate MFA-free instance**. The recipe for Task 10's `global-setup.ts` is under Carry-forward. |
| P10 | PASS | `npx convex run probe:callN8n '{"url":"http://n8n:5678/webhook/probe"}'` returned `{"status":200,"body":"{\"message\":\"Workflow was started\"}"}`. n8n execution 2 shows `webhook\|success`. | Self-hosted Convex can reach n8n over the compose network, with no private-address block. Topology A stands for C→N. |
| P11 | PASS (raw body) | n8n `n8nSha256`, Convex `sha256` and the host `shasum` all gave `af967276…ee0ac8`. Length 16 bytes, `contentType: application/json`. | The raw-body protocol is byte-exact. **No envelope is needed**, and §6.5 stays as written. The envelope variant was not run. |
| P12 | PASS | A valid `v1=` signature gave `{"valid":true}`. One byte changed (`evt-p12`→`evt-p13`) gave `{"valid":false}`. A missing header gave `{"valid":false}`. | The Webhook (raw body), Crypto HMAC (binary, credential) and Code `timingSafeEqual` chain works. The runner's `crypto` allow-list works. |
| P13 | PASS | Mailpit had 0 messages before. The same `{"eventId":"evt-p13-0001"}` was POSTed twice, and Mailpit then had exactly 1 message. | Remove Duplicates (across executions) works. **However,** the duplicate POST got **HTTP 500** `No item to return was found` when the webhook responds with the last node. See Finding 3. |
| P14 | PASS (after publishing the error workflow) | The first trigger (execution 9) failed after 3 tries, but n8n logged `Workflow "spikeWfP14err001" is not active and cannot be executed`, and no email arrived. After `publish:workflow` on the error workflow, execution 10 retried at 16:07:15.975, 17.000 and 18.017. Error execution 11 (mode `error`) emailed at 16:07:18.068. | Retries and the error workflow work. **On 3.4.1 the error workflow must be published (active)**, unlike older n8n. Layer 2 must publish it, and the workflow-import script must do the same. |
| P15 | PASS | `grep -r "Jefe" spike/export` gave 0 hits (exit 1). Nodes reference credentials only as `{"id":"spikeCredHmac001","name":"probe-hmac"}` and `{"id":"spikeCredSmtp001","name":"probe-smtp"}`. | Workflow exports carry credential IDs and names only, so they are safe to commit. Keep the CI grep. |
| P16 | PASS (source evidence) | Schedule Trigger 3.4.1 has `misfirePolicy` "If Execution Is Missed", with options including `Run the Most Recent Missed Execution` (`coalesce_owner`). It shows for `@version >= 1.4`, the node's versions are `[1,1.1,1.2,1.3,1.4]`, and the default is `skip`. | The option exists, but it **defaults to skip**, so Layer 2's Schedule Trigger must set `misfirePolicy: coalesce_owner` explicitly. The screenshot was replaced by source evidence per the controller's ruling. |
| P17 | PASS (ban works on the dev instance) | `@clerk/backend` 3.34.0 `users.banUser(id)` succeeded, with no plan or feature error, and returned `banned: true`. (a) `getUser(id).banned` is `true`. (b) A fresh sign-in while banned got through the password step (`needs_client_trust`), then failed on the client-trust step with `user_banned`: "You have been banned. If you think this was by mistake, please contact support." The existing session's next `getToken` also failed with `user_banned`. (c) A session token obtained **before** the ban was still accepted by Convex `whoami` immediately after the ban (0.0 s after it, 59.3 s before `exp`). 5 s after `exp` it was rejected with `Unauthenticated` ("Could not verify OIDC token claim…"). `unbanUser` returned `banned: false`, and sign-in and `whoami` worked again. | The Clerk ban is free on a dev instance, so F-15's second layer (blocking sign-in and revoking sessions, 7.4.2/7.4.5) is owned, not a gap. A token issued before the ban stays valid in Convex until its `exp`, up to 60 s (lifetime measured: `exp − iat` = 60 s). That confirms the **Convex suspension flag must be authoritative**. |

## Findings that change later layers

1. **Resolved for the re-run: the Clerk instance did not match the ledger (P5 first run).** The owner fixed it, and the P5 re-run passed (see the P5 row). The first-run facts below are kept as history.
   - Fresh session tokens carry only `azp, exp, fva, iat, iss, nbf, sid, sts, sub, v`. There is no `aud:"convex"`, `email` or `name`.
   - `GET /v1/jwt_templates` returns `[]`.
   - Either the Convex integration and session-token customization were applied to a different application or instance, or they were never saved.
   - The owner activated the Convex integration and set the session-token claims `{"aud":"convex","name":"{{user.first_name}}","email":"{{user.primary_email_address}}"}`.
2. **Clerk Client Trust is on in this instance and affects E2E.** It was first seen with default settings; P8 and P9 resolve how it behaves with MFA required.
   - A password sign-in from a new browser returns `status: "needs_client_trust"` with `supportedSecondFactors: ["email_code"]`.
   - So a new device gets an **email code even without MFA**. That is a remaining email path for the P8 gap list.
   - `@clerk/testing` 2.3.10's `clerk.signIn({ signInParams: { strategy: "password" } })` **ignores the status and silently leaves the page signed out**. Its source calls `setActive({ session: createdSessionId })` with `createdSessionId` null.
   - The working method was: `signIn.create(password)`, then `prepareSecondFactor` + `attemptSecondFactor({ strategy: "email_code", code: "424242" })` (the test code for `+clerk_test` addresses), then `setActive`.
   - E2E global setup (Task 10) must not trust the helper's password path.
   - **With MFA required (P8, P9):** a user with TOTP never sees the Device Trust step. Only accounts with no MFA enrolled still get the email code.
   - The helper's ticket path (`clerk.signIn({ page, emailAddress })`) **throws** for a TOTP user (`Status: needs_second_factor`).
   - A related trap: after a sign-in or sign-up completes, `Clerk.client.signIn` / `signUp` reset, so `createdSessionId` must come from the resource the final `attempt…` returned. Passing the reset value to `setActive` silently signs the page out.
3. **A duplicate drop returns HTTP 500 when the webhook responds "when last node finishes" (P13).**
   - The duplicate POST got `{"code":0,"message":"No item to return was found"}` with status 500, while the n8n execution itself is `success`.
   - The §6.6 outbox treats non-2xx as a failure. A redelivered event would therefore retry until it goes `dead`, raising a false automation error.
   - Layer 2 must give the dedup branch a 2xx: Remove Duplicates with "Always Output Data", or an explicit Respond to Webhook node, plus a test for the duplicate path.
4. **On 3.4.1 the error workflow must be published (P14).** An unpublished Error Trigger workflow is skipped with `Workflow "<id>" is not active and cannot be executed`. The workflow-import step must run `n8n publish:workflow --id=<errorWorkflowId>`.
5. **n8n CLI activation.**
   - `import:workflow --activeState=fromJson` is refused in regular mode: `can only be used when n8n is running in queue or multi-main mode`.
   - `publish:workflow --id=<id>` after a plain import works, and the running n8n registered the webhooks without a restart.
   - n8n 3.4.1 has no CLI to delete workflows or credentials (see Cleanup).
6. **The Schedule Trigger misfire option defaults to `skip` (P16).** Layer 2's daily overdue job must set `misfirePolicy: "coalesce_owner"` explicitly.
7. **With MFA required, a new account's first session is `pending` with task `setup-mfa` (P8a, P9).**
   - Clerk's client and `ConvexProviderWithClerk` treat a pending session as signed out, so the page shows "signed out".
   - The app must send pending sessions to Clerk's MFA-setup task UI (for example the `<SignIn />`/`<SignUp />` task routes), or new users will be stuck.
   - After `createTOTP` + `verifyTOTP` the session becomes `active` without signing in again.
8. **Step-up under MFA (P8d).** `session.startVerification({ level: "second_factor" })` gives `needs_second_factor ["totp"]` for a TOTP user, so F-09's `strict` reverification is **expected** to ask for the authenticator code rather than the password. **Unverified:** completing that TOTP step-up and then getting `has({ reverification: "strict" })` true. P8d only shows the challenge.

## Evidence detail

### P1 Convex cron
`convex/crons.ts`: `crons.interval("probe", { minutes: 1 }, internal.probe.tick, { source: "cron" })`. It was deployed with `npx convex dev --once` (✔ 23:54:48 local = 15:54:48Z).
```
$ npx convex run probe:rows        # at 2026-12-01T16:03:44Z
2026-12-01T15:54:48.803Z cron
2026-12-01T15:55:12.488Z scheduler@1796140512479
2026-12-01T15:55:48.799Z cron
2026-12-01T15:56:48.804Z cron
2026-12-01T15:57:48.802Z cron
... one per minute through 16:02:48.804Z
```

### P2 Scheduler
`probe:kick` calls `ctx.scheduler.runAfter(0, internal.probe.tick, { source: "scheduler@<ms>" })`. `spike/scripts/p2.mjs` polls for the row.
```
{"scheduledAt":"2026-12-01T15:55:12.479Z","rowAt":"2026-12-01T15:55:12.488Z","rowLatencyMs":9,"observedAfterMs":116}
```

### P3 Web Crypto HMAC in an HTTP action
```
$ curl -s -i -X POST http://127.0.0.1:3211/probe/hmac
HTTP/1.1 200 OK
{"hex":"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843","expected":true,"verifyOk":true,"verifyFlipped":false}
```
The first run printed `5adcc146…`. That was a bug in the probe: `new Uint8Array(sig)` is a view, so flipping a bit for the negative test mutated `sig` before it was hex-encoded (`0x5b ^ 1 = 0x5a`). The probe now hex-encodes before flipping and flips a copy. The output above is from the fixed run.

### P4 Rate-limiter component
`convex/convex.config.ts` has `app.use(rateLimiter)`, and the deploy logged `✔ Installed component rateLimiter.` and `✔ Installed component rateLimiter/batchWorker.` The limit is `{ kind: "fixed window", rate: 1, period: MINUTE }`, called twice in one mutation.
```
$ npx convex run probe:limitTwice '{"key":"p4"}'
{ "first": { "ok": true }, "second": { "ok": false, "retryAfter": 10469 } }
```

### P5 Clerk to Convex identity
**Re-run (17:01Z, after the owner's fix): PASS.**
- `convex/auth.config.ts` is unchanged from the spec: `{providers:[{domain: process.env.CLERK_JWT_ISSUER_DOMAIN, applicationID:"convex"}]}`. There is no `customJwt` provider.
- The functions were redeployed with `npx convex dev --once`.
- `spike/scripts/p5.mjs` signs in through the shared `scripts/signin.mjs` helper: password, then the `+clerk_test` client-trust code. It reads the claim names of one session token, then loads `/`, where `ConvexProviderWithClerk` → `useQuery(api.probe.whoami)` renders inside `<Authenticated>`.
```
2026-12-01T17:01:23.034Z sign-in {"steps":["needs_client_trust","complete","user-set"]}
2026-12-01T17:01:23.742Z P5 session-token claim names ["aud","azp","email","exp","fva","iat","iss","jti","name","nbf","sid","sts","sub","v"]
2026-12-01T17:01:24.698Z P5 whoami {"email":"spike-2+clerk_test@example.com","name":"Spike2","tokenIdentifier":"https://set-pheasant-2114.clerk.accounts.dev|user_3Msg0b3BV5ftZpUD5cXqcaeSSzx"}
```
The `customJwt` fallback was not needed, so it was not run again. The full log is `spike/evidence/p5-rerun.log` on `spike/layer0`.

**First run (16:03Z, before the fix): not run as specified.**
`convex/auth.config.ts` matches the brief. `npx convex env set CLERK_JWT_ISSUER_DOMAIN https://set-pheasant-2114.clerk.accounts.dev` printed `✔ Successfully set`. `spike/scripts/clerk-probes.mjs` signs in, and `/` renders `whoami` inside `<Authenticated>`.
```
P5 claims {"iss":"https://set-pheasant-2114.clerk.accounts.dev","aud":null,"email":null,"name":null,"fva":[0,0],"keys":"azp,exp,fva,iat,iss,nbf,sid,sts,sub,v"}
P5 whoami FAILED {"main":"signed out","convexTemplate":"ERR No JWT template exists with name: convex"}
GET https://api.clerk.com/v1/jwt_templates -> 200 []
```
`ConvexProviderWithClerk` (convex 1.51.0) sends the plain session token only when `sessionClaims.aud === "convex"`. Otherwise it asks for template `convex`, which doesn't exist, so Convex never gets a token.

The diagnostic below is **not** the P5 criterion. `spike/scripts/p5-diag.mjs` sends the plain session token directly to Convex with `ConvexHttpClient.setAuth`:
```
spec auth.config (applicationID "convex"):  whoami error: {"code":"NoAuthProvider","message":"No auth provider found matching the given token"}
+ temporary customJwt provider (issuer + JWKS, no aud):  whoami: {"email":null,"name":null,"tokenIdentifier":"https://set-pheasant-2114.clerk.accounts.dev|user_3MsYC2SsR9cO0dgV1cLpX0eCHDl"}
```
The temporary provider was removed and redeployed straight away, so `auth.config.ts` on the branch is the spec version.

### P6 Clerk re-verification in a server action
`app/reverify/actions.ts`:
- `checkStrict()` returns `{ signedIn, strict: (await auth()).has({ reverification: "strict" }) }`.
- `strictGated()` returns `reverificationError("strict")` when the check fails, and the page wraps it in `useReverification()`.

Before each check the script forces a fresh token, so the `__session` cookie is current. It runs headless Chromium in a single page kept open throughout.
```
2026-12-01T16:04:01.539Z P6 right-after-sign-in {"result":"check:{\"signedIn\":true,\"strict\":true}","claims":{"fva":[0,0]}}
2026-12-01T16:04:01.539Z P6 waiting minutes 11
2026-12-01T16:15:04.377Z P6 after-11min {"result":"check:{\"signedIn\":true,\"strict\":false}","claims":{"fva":[11,11]}}
2026-12-01T16:15:05.269Z P6 modal asks password
2026-12-01T16:15:06.261Z P6 gated-after-reverification gated:{"ok":true}
2026-12-01T16:15:08.616Z P6 after-useReverification {"result":"check:{\"signedIn\":true,\"strict\":true}","claims":{"fva":[0,-1]}}
Screenshot of the modal: spike/evidence/p6-modal.png (on spike/layer0). Full log: spike/evidence/p5-p6-p7.log.
```

### P7 Cookie attributes
`context.cookies()` was read after sign-in at 16:03:58Z. Only attributes were recorded, never values.

| name | domain | httpOnly | secure | sameSite | expires |
|---|---|---|---|---|---|
| `__session` | localhost | false | false | Lax | 2027-12-01 |
| `__session_P6fPjTnE` | localhost | false | false | Lax | 2027-12-01 |
| `__client_uat` | localhost | false | false | Strict | 2027-12-01 |
| `__client_uat_P6fPjTnE` | localhost | false | false | Strict | 2027-12-01 |
| `__clerk_db_jwt` | localhost | false | false | Lax | 2027-12-01 |
| `__clerk_db_jwt_P6fPjTnE` | localhost | false | false | Lax | 2027-12-01 |
| `clerk_active_context` | localhost | false | true | Lax | session |
| `__cf_bm` (×2) | .set-pheasant-2114.clerk.accounts.dev | true | true | None | +30 min |
| `_cfuvid` | .set-pheasant-2114.clerk.accounts.dev | true | true | None | session |

No cookie uses a `__Host-` or `__Secure-` prefix. The instance runs with `cookieless_dev: true`, so the FAPI-domain `__client` cookie of a production instance is absent; the dev-browser JWT (`__clerk_db_jwt`) sits on localhost instead.

### P8 Remaining email paths (MFA required, email factors off)
`spike/scripts/p8.mjs` and `spike/scripts/p8-reverify.mjs` drive Clerk's frontend API in a fresh browser context per path.
- Backend-created users: `spike-10` with `totpSecret`, `spike-11` without MFA.
- Sign-up user: `spike-12`.
- Codes: `424242`, Clerk's test code for `+clerk_test` addresses, so no real email was sent. "Email sent" here means Clerk accepted a `prepare…` call with an email strategy, which emails a real address.
```
setup: backend user with TOTP {"totpEnabled":true,"twoFactorEnabled":true}      setup: backend user without MFA {"totpEnabled":false,"twoFactorEnabled":false}
(a) signUp.create {"status":"missing_requirements","requiredFields":["email_address","password"],"missingFields":[],"unverifiedFields":["email_address"]}
(a) prepare email_link {"error":[{"code":"form_param_value_invalid","longMessage":"email_link does not match one of the allowed values for parameter strategy"}]}
(a) prepare email_code {"strategy":"email_code","status":"unverified"}
(a) attempt email_code 424242 {"status":"complete","unverifiedFields":[],"createdSessionId":"set"}
(a) setActive {"sessionStatus":"pending","currentTask":"setup-mfa","user":"set"}
(b1) MFA user password {"status":"needs_second_factor","firstFactors":["password","reset_password_email_code"],"secondFactors":["totp"]}
(b1) MFA user totp {"status":"complete"}   ->  setActive {"sessionStatus":"active","currentTask":null}
(b2) no-MFA user password {"status":"needs_client_trust","firstFactors":["password","reset_password_email_code"],"secondFactors":["email_code"]}
(b2) no-MFA user prepare email_code (2nd factor) {"secondFactorVerification":"email_code","status":"unverified"}
(b2) no-MFA user email_code 424242 {"status":"complete"}   ->  setActive {"sessionStatus":"pending","currentTask":"setup-mfa"}
(b3) identifier only {"status":"needs_first_factor","firstFactors":["password","reset_password_email_code"]}
(b3) prepare email_code first factor {"error":[{"code":"form_param_value_invalid","longMessage":"email_code does not match one of the allowed values for parameter strategy"}]}
(b3) prepare email_link first factor {"error":[{"code":"form_param_value_invalid","longMessage":"email_link does not match one of the allowed values for parameter strategy"}]}
(c) prepare reset_password_email_code {"firstFactorVerification":"reset_password_email_code","status":"unverified"}
(c) attempt 424242 {"status":"needs_new_password"}
(c) resetPassword {"status":"needs_second_factor","secondFactors":["totp"]}
(c) totp {"status":"complete"}   ->  setActive {"sessionStatus":"active"}
(d) add email: prepare email_code {"strategy":"email_code","status":"unverified"}   ->  attempt 424242 {"status":"verified"}
(d) reverification first_factor, MFA user {"status":"needs_first_factor","firstFactors":["password","reset_password_email_code"]}
(d) reverification second_factor, MFA user {"status":"needs_second_factor","secondFactors":["totp"]}
(d) reverification multi_factor, MFA user {"status":"needs_first_factor","firstFactors":["password","reset_password_email_code"]}
(d) reverification any level, no-MFA user (pending setup-mfa) {"status":"needs_first_factor","firstFactors":["password","reset_password_email_code"]}
(d) reverification: prepare reset_password_email_code, MFA user {"status":"needs_first_factor","verification":"reset_password_email_code","verificationStatus":"unverified"}
```
**Not tested:**
- whether `424242` on reverification's reset-password code would complete a step-up
- Clerk's notification emails, such as the new-device notice, which `@clerk/backend`'s `resetDeviceTrust` docs mention ("Clerk can email the user about the new device")
- the Google OAuth path

The full logs are `spike/evidence/p8.log` and `p8-reverify.log`.

### P9 E2E sign-in with MFA required
`spike/scripts/p9.mjs` uses `spike/scripts/totp.mjs`, an RFC 6238 SHA1/30 s/6-digit generator. It asserts the RFC 6238 Appendix B vectors on import (`94287082` at T=59, `07081804` at T=1111111109). `freshCode` waits for a new 30 s window, so no code is reused for the same user.
```
setup MFA user {"totpEnabled":true}            setup no-MFA user {"totpEnabled":false}
1 clerk.signIn({emailAddress}) MFA user THREW Failed to sign in with email spike-20+clerk_test@example.com: page.evaluate: Error: Clerk: Failed to sign in: Sign-in with ticket failed. Status: needs_second_factor
2 ticket {"status":"needs_second_factor","firstFactors":["password","reset_password_email_code"],"secondFactors":["totp"]}
2 ticket + totp {"status":"complete"}   ->  setActive {"sessionStatus":"active"}
2 RESULT {"whoami":{"email":"spike-20+clerk_test@example.com","name":"Spike20","tokenIdentifier":"https://set-pheasant-2114.clerk.accounts.dev|user_3Mshsn81v29poSNmqtYbXWsiKxz"}}
3 password {"status":"needs_second_factor","secondFactors":["totp"]}   ->  totp {"status":"complete"}
3 RESULT {"whoami":{"email":"spike-20+clerk_test@example.com","name":"Spike20",...}}
4 clerk.signIn({emailAddress}) no-MFA user {"ok":true,"sessionStatus":"pending","currentTask":"setup-mfa","user":"set"}
4 page before MFA setup {"page":"signed out"}
4 createTOTP secret returned (not logged)   ->  verifyTOTP {"verified":true,"sessionStatus":"active","currentTask":null}
4 RESULT after setup {"whoami":{"email":"spike-21+clerk_test@example.com","name":"Spike21",...}}
```
Not tested: whether Clerk rejects a TOTP code reused within the same window. The recipe avoids reuse. The full log is `spike/evidence/p9.log`.

### P10 Convex to n8n
```
$ npx convex run probe:callN8n '{"url":"http://n8n:5678/webhook/probe"}'
{ "body": "{\"message\":\"Workflow was started\"}", "status": 200 }
n8n execution_entity: 2|spikeWfP10probe1|webhook|success|2026-12-01 16:05:47.535+00
```

### P11 n8n to Convex, byte-exact raw body
The workflow `spike/n8n/spikeWfP11echo01.json` runs Webhook → Set (`body` = `{"b":"é","a":1}`) → Crypto (hash SHA256, hex) → HTTP Request (POST raw, `application/json`, body `={{ $json.body }}`) → Set (compare).
```
$ printf '%s' '{"b":"é","a":1}' | shasum -a 256
af967276e47b73a1f25f36eaf8cbaf73312d310d3e595313ef7461aa15ee0ac8  -     (16 bytes)
$ curl -s -X POST http://127.0.0.1:5678/webhook/probe-p11
{"sentString":"{\"b\":\"é\",\"a\":1}","n8nSha256":"af967276e47b73a1f25f36eaf8cbaf73312d310d3e595313ef7461aa15ee0ac8",
 "convex":{"sha256":"af967276e47b73a1f25f36eaf8cbaf73312d310d3e595313ef7461aa15ee0ac8","payloadSha256":null,"contentType":"application/json","length":16}}
```
All three hashes agree, so n8n did not re-serialize the string.

### P12 n8n inbound HMAC check
The credential `probe-hmac` (type `crypto`, `hmacSecret`) was imported with `n8n import:credentials`. The workflow `spike/n8n/spikeWfP12hmac01.json` runs Webhook (POST, `rawBody: true`, respond with last node) → Crypto (hmac SHA256, `binaryData: true`, `binaryPropertyName: data`, hex) → Code (`require('crypto').timingSafeEqual` on decoded hex, after a length check).
```
body  = {"v":1,"eventId":"evt-p12","note":"é"}
sig   = v1=1272aec84b246d2229bcb75881d8cd5506762e49fa9e1c2c9bddef1922b19d86   (openssl dgst -sha256 -hmac Jefe)
valid body + sig                       -> {"valid":true}
one byte changed (evt-p12 -> evt-p13)  -> {"valid":false}
no x-lendloop-signature header         -> {"valid":false}
```
The Code node runs in the external `n8n-runners` container (`N8N_RUNNERS_MODE=external`, with `NODE_FUNCTION_ALLOW_BUILTIN=crypto` in `infra/n8n/n8n-task-runners.json`). The runner logged `Runner process exited on idle timeout` at 16:06:18, about 15 s after the P12 calls. That it actually served these calls is inferred from the timing, not from a log line naming the task.

### P13 Deduplication across executions
The workflow `spike/n8n/spikeWfP13dedup1.json` runs Webhook → Remove Duplicates (`removeItemsSeenInPreviousExecutions`, `dedupeValue = {{ $json.body.eventId }}`) → Send Email (SMTP credential `probe-smtp` → `mailpit:1025`).
```
mailpit before: 0
POST 1 -> 200 {"accepted":["probe@lendloop.test"],...,"response":"250 2.0.0 Ok: queued as 6rBb3t5xVSWZvbxCnuFBaG",...}
POST 2 -> 500 {"code":0,"message":"No item to return was found"}
mailpit after: total=1
  2026-12-01T16:06:10.637Z P13 event evt-p13-0001 ['probe@lendloop.test']
n8n executions 7 and 8: spikeWfP13dedup1|webhook|success
```

### P14 Error workflow after retries run out
The workflow `spike/n8n/spikeWfP14fail01.json` runs Webhook → HTTP Request (GET `http://nowhere.invalid`, `retryOnFail`, `maxTries: 3`, `waitBetweenTries: 1000`, `onError: stopWorkflow`), with `settings.errorWorkflow = spikeWfP14err001`. The error workflow runs Error Trigger → Send Email. Mailpit was cleared before this probe.
```
run 1 (error workflow imported but not published):
  execution 9|spikeWfP14fail01|webhook|error|16:06:21.382 -> 16:06:23.493
  n8n log: Calling Error Workflow for "spikeWfP14fail01". Workflow "spikeWfP14err001" is not active and cannot be executed
  mailpit: 0 messages after 30 s
$ docker compose exec n8n n8n publish:workflow --id=spikeWfP14err001
run 2 (triggered 16:07:15.929Z):
  n8n log: getaddrinfo ENOTFOUND nowhere.invalid at 16:07:15.975, 16:07:17.000, 16:07:18.017   (3 tries, ~1 s apart)
  execution 10|spikeWfP14fail01|webhook|error|16:07:15.963 -> 16:07:18.018
  execution 11|spikeWfP14err001|error|success|16:07:18.037 -> 16:07:18.070
  mailpit: 2026-12-01T16:07:18.068Z | P14 error in spike P14 failing | execution=10 lastNode=HTTP Request error=The connection cannot be established, ... mode=webhook
```

### P15 Exports contain no secrets
```
$ docker compose exec n8n n8n export:workflow --all --separate --output=/tmp/export   -> Successfully exported 6 workflows.
$ docker compose cp n8n:/tmp/export ./spike/export
$ grep -r "Jefe" spike/export ; echo exit=$?
exit=1
$ grep -ric "secret\|password\|Jefe" spike/export/*.json   -> 0 for all 6 files
credential references: spikeWfP12hmac01 Crypto {"crypto":{"id":"spikeCredHmac001","name":"probe-hmac"}}
                       spikeWfP13dedup1 / spikeWfP14err001 Send Email {"smtp":{"id":"spikeCredSmtp001","name":"probe-smtp"}}
```
The export is committed on `spike/layer0` under `spike/export/`. The credential import file, which holds `Jefe`, was kept outside the repo and deleted from the container and the host after import.

### P16 Schedule catch-up
`n8n-nodes-base/dist/nodes/Schedule/ScheduleTrigger.node.js`, inside the 3.4.1 container:
```
430:                displayName: 'If Execution Is Missed',
431:                name: 'misfirePolicy',
433:                default: 'skip',
435:                    { name: 'Run the Most Recent Missed Execution Per Rule', value: 'coalesce' },
436:                    { name: 'Run the Most Recent Missed Execution', value: 'coalesce_owner' },
437:                    { name: "Don't Run Missed Executions", value: 'skip' },
...                 displayOptions: { show: { '@version': [{ _cnd: { gte: 1.4 } }] } }
node -e (description): {"version":[1,1.1,1.2,1.3,1.4],"defaultVersion":null,...}
```
The node declares no `defaultVersion`, so a new node gets the highest version (1.4), which is where the option shows. That a new node gets 1.4 is **inferred** from n8n's convention for versioned nodes. It was not checked in the editor, because there was no UI login.

### P17 Clerk ban on a dev instance
`spike/scripts/p17.mjs` does the following:
- It uses `createClerkClient({ secretKey })` from `@clerk/backend` 3.34.0, the same client that `@clerk/nextjs/server`'s `clerkClient()` wraps.
- It signs in the throwaway user `spike-3+clerk_test@example.com` in browser context A and keeps one session token `t0`.
- It bans the user, probes, waits for `t0` to expire, then unbans.
- `whoami` is called with `ConvexHttpClient.setAuth(token)` against the spec `auth.config.ts`.

Tokens are never printed.
```
17:01:39.935Z A sign-in (before ban) {"steps":["needs_client_trust","complete","user-set"]}
17:01:41.294Z t0 {"lifetimeS":60,"expiresAt":"2026-12-01T17:02:41.000Z"}
17:01:41.300Z whoami(t0) before ban {"email":"spike-3+clerk_test@example.com","name":"Spike3","tokenIdentifier":"…|user_3Msg0hdRzSJh3KE6laPyhzSo2vz"}
17:01:41.721Z banUser {"ok":true,"banned":true}
17:01:41.728Z (c) whoami(t0) after ban {"secondsAfterBan":0,"secondsBeforeExp":59.3,"result":{"email":"spike-3+clerk_test@example.com","name":"Spike3","tokenIdentifier":"…|user_3Msg0hdRzSJh3KE6laPyhzSo2vz"}}
17:01:42.055Z (a) getUser().banned true
17:01:42.514Z existing session after ban: getToken {"error":[{"code":"user_banned","message":"User banned"}]}
17:01:47.597Z (b) fresh sign-in while banned {"steps":["needs_client_trust"],"error":[{"code":"user_banned","message":"User banned","longMessage":"You have been banned. If you think this was by mistake, please contact support."}]}
17:02:46.011Z whoami(t0) after exp {"secondsAfterExp":5,"result":{"error":"{\"code\":\"Unauthenticated\",\"message\":\"Could not verify OIDC token claim. Check that the token signature is valid and the token hasn't expired.\"}"}}
17:02:46.693Z unbanUser {"ok":true,"banned":false}
17:02:52.230Z sign-in after unban {"steps":["needs_client_trust","complete","user-set"]}
17:02:53.786Z whoami(t1) after unban {"email":"spike-3+clerk_test@example.com","name":"Spike3","tokenIdentifier":"…|user_3Msg0hdRzSJh3KE6laPyhzSo2vz"}
```
**Notes:**
- **(b) Where the ban bites.** In (b), `signIn.create` with the password still returned `needs_client_trust`; the ban was enforced on the client-trust email-code step that follows. The log does not show whether the error came from `prepareSecondFactor` or `attemptSecondFactor`.
- **Unverified: a trusted device.** On a device that doesn't trigger Client Trust, the step where the ban bites was not tested.
- **(c) Width of the window.** It was measured once, right after the ban. Rejection after `exp` brackets it: the window is the remaining token lifetime, at most 60 s.
- **The full log** is `spike/evidence/p17.log` on `spike/layer0`.

## Deviations from the brief

- **P5:** the first run could not run as specified, because the precondition was missing. A diagnostic was added and labeled as such. The re-run after the owner's fix ran exactly as specified.
- **P17:** the ban was called through `@clerk/backend`'s `createClerkClient` from a plain Node script, not `@clerk/nextjs/server`'s `clerkClient()`. The dispatch allowed either, and the second wraps the first.
- **P6 and P7 sign-in:** the helper `clerk.signIn` (password) was replaced by a manual password + client-trust email-code (`424242`) sign-in, because the helper silently fails under Client Trust. Neither probe's criterion changed.
- **P11:** the envelope variant was not run, because the raw body passed.
- **P14:** the error workflow had to be published. Run 1 is recorded as it happened.
- **P16:** the screenshot was replaced by container source, per the controller's ruling.
- **Workflow activation:** `publish:workflow` instead of import-time activation, since import-time activation is refused in regular mode.
- **P8:** "sends an email" is inferred from Clerk accepting a `prepare…` call with an email strategy. Test addresses send nothing, and notification emails are unverified.
- **P9:** none. The helper's ticket path was tried first, exactly as the brief says, and recorded.
- **Branch tracking:** `spike/layer0` has no upstream (`git rev-parse @{u}` reports `no upstream configured`). It was not pushed, per the dispatch's never-push rule.

## Cleanup

Cleanup finished 2026-12-01 at about 16:25Z.

**Convex** (the shared self-hosted deployment, so Task 3 starts clean):
1. `npx convex run probe:clear` deleted 23 `probe` rows.
2. Deploying an empty `convex/` dir printed `✔ Unmounted component rateLimiter.` and `✔ Unmounted component rateLimiter/batchWorker.`
3. Both unmounted components and the `probe` table were deleted through the backend admin endpoints the dashboard uses: `POST /api/delete_component` ×2 and `POST /api/delete_tables` `{"tableNames":["probe"]}`. All returned 200.
4. The checks show it clean:
   - `npx convex data` prints `There are no tables in the database.`
   - `npx convex function-spec` prints `"functions": []`.
   - `_system/frontend/components:list` returns only the root component.
   - `POST :3211/probe/hmac` returns 404.
5. **Kept:** the env var `CLERK_JWT_ISSUER_DOMAIN`, which Task 3 needs.
6. The admin key generated for the spike existed only in the ignored `spike/.env.local`, which is now deleted. Self-hosted admin keys come from `INSTANCE_SECRET` and can't be revoked one at a time, so it was not revoked.

**n8n:**
1. `n8n unpublish:workflow --id=…` ran for all 6 spike workflows. `webhook_entity` and `workflow_published_version` are now empty, and `/webhook/probe` returns 404.
2. 3.4.1 has no CLI command to delete workflows or credentials, so they were deleted in one Postgres transaction:
   - `DELETE FROM workflow_entity WHERE id LIKE 'spikeWf%'` removed 6 rows.
   - `DELETE FROM credentials_entity WHERE id LIKE 'spikeCred%'` removed 2 rows.
3. FK cascades removed 11 executions, 1 `processed_data` row, and the `shared_workflow` and `shared_credentials` rows. Each table now counts 0. There were no workflows or credentials before the spike.
4. `docker compose restart n8n` dropped any cached state. n8n came back healthy, and `n8n list:workflow` is empty.
5. The temporary files `/tmp/export`, `/tmp/spike-wf` and `/tmp/spike-creds.json` were removed from the container. n8n's own event log (`/home/node/.n8n/n8nEventLog.log`) still holds the spike execution events; it was left as is.

**Clerk:**
- `DELETE /v1/users/user_3MsYC2SsR9cO0dgV1cLpX0eCHDl` returned 200, and a search for `spike-` now returns 0 users.
- The first delete attempt matched nothing, because Clerk's user search returns nothing for a query that contains `+`. The script was fixed in spike commit `63abd8d` and re-run.
- No Clerk settings were changed.

**Mailpit:** `DELETE /api/v1/messages` returned 200, and the total is 0. Mailpit was also cleared once between P13 and P14.

**Round 2 (P5 re-run and P17, about 17:03Z):**
- `probe:clear` deleted 3 rows.
- The empty-function-set deploy printed `✔ Unmounted component rateLimiter.` and `✔ Unmounted component rateLimiter/batchWorker.`
- Both components and the `probe` table were deleted with `/api/delete_component` ×2 and `/api/delete_tables`, all 200.
- Checks: `convex data` prints `There are no tables in the database.`, `function-spec` prints `"functions":[]`, and the component list holds the root only. `CLERK_JWT_ISSUER_DOMAIN` was kept.
- Clerk: `user_3Msg0hdRzSJh3KE6laPyhzSo2vz` (unbanned first) and `user_3Msg0b3BV5ftZpUD5cXqcaeSSzx` were deleted, both 200, and 0 `spike-` users remain.
- Mailpit was emptied (total 0). n8n was untouched and still has 0 workflows and 0 credentials.
- The Next dev server was stopped. The ignored `spike/` leftovers and the scratch password files were deleted.

**Round 3 (P8 and P9, about 17:19Z):**
- `probe:clear` deleted 7 rows.
- An empty-function-set deploy unmounted both components, and `/api/delete_component` ×2 and `/api/delete_tables` then deleted them and the table, all 200.
- Checks: no tables, `"functions":[]`, root component only. `CLERK_JWT_ISSUER_DOMAIN` was kept.
- Clerk: all 8 `spike-` users from round 3 were deleted (8 × 200, including the sign-up user `spike-12`), and 0 remain. Each P8/P9 user was deleted together with its TOTP enrolment.
- The earlier debug users from this round were deleted before the final run.
- Mailpit was emptied (total 0), and n8n still has 0 workflows and 0 credentials.
- The Next dev server was stopped, and the ignored `spike/` leftovers were removed.
- I did not revert the controller's Clerk settings; they are the intended configuration.

**Local:**
- The Next dev server was stopped.
- The ignored `spike/node_modules`, `spike/.next` and `spike/.env.local` were removed from the working tree.
- The scratch credential-import file and the test-user password file were deleted.
- Playwright's Chromium headless shell v1255 stays in `~/Library/Caches/ms-playwright`, because @playwright/test 1.65.1 (Task 10) uses it.

## Carry-forward for later plans

- **Clerk instance `set-pheasant-2114` (as tested):**
  - MFA required, with TOTP and backup codes
  - email code and email link off as sign-in factors
  - email code verification at sign-up
  - Device Trust on
  - password minimum 15 characters, with HIBP
  - Convex integration on, with session claims `{"aud":"convex","name":"{{user.first_name}}","email":"{{user.primary_email_address}}"}`
  - Google OAuth is still enabled. That was not tested; decide whether to keep it.
- **Convex (Task 3):**
  - Copy the spec `convex/auth.config.ts` unchanged. It works on the OIDC path (P5).
  - `CLERK_JWT_ISSUER_DOMAIN` is already set on the shared deployment.
  - Identity carries `email` and `name`.
- **E2E `global-setup.ts` (Task 10), the working recipe (P9):**
  1. Create each test user with `@clerk/backend` `users.createUser({ emailAddress: ["<role>+clerk_test@example.com"], password, firstName, totpSecret })`, where `totpSecret` is a fresh 160-bit base32 secret. Keep the secret in memory or in the ignored env only.
  2. Get `signInTokens.createSignInToken({ userId, expiresInSeconds: 300 })`.
  3. In the page, after `clerk.loaded`, run `const r1 = await Clerk.client.signIn.create({ strategy: "ticket", ticket })`. It returns `needs_second_factor`.
  4. Run `const r2 = await r1.attemptSecondFactor({ strategy: "totp", code })`, with the code from an RFC 6238 helper (SHA1, 30 s, 6 digits; never reuse a code within a window).
  5. Run `Clerk.setActive({ session: r2.createdSessionId })`, using the id from `r2`, never `Clerk.client.signIn.createdSessionId`.
  6. Save `storageState`, and assert `whoami` before the tests run.
  7. Use `setupClerkTestingToken` for bot protection.
  8. Don't use `clerk.signIn({ emailAddress })` (it throws under MFA) or the helper's password path (it silently fails under Device Trust).
- **App (Layers 1 and 3):**
  - Handle the pending `setup-mfa` session task (P8a, P9). Otherwise every new user appears signed out.
  - F-09 step-up (`has({ reverification: "strict" })` + `useReverification`, P6) works server-side for a password-only user. Under MFA it is expected to ask a TOTP user for the authenticator code; P8d shows only the challenge.
  - **Unverified:** completing a TOTP step-up, then `has({ reverification: "strict" })` returning true. P6 ran before MFA was required. Layer 1/3 E2E must cover it.
- **ASVS gap list:**
  - **6.3.6:** five email paths remain (P8). Only `+clerk_test` addresses were used, so no real email was observed:
    1. sign-up verification code: inferred from Clerk accepting `prepareEmailAddressVerification({ strategy: "email_code" })`
    2. Device Trust code before MFA enrolment: inferred from Clerk accepting `prepareSecondFactor({ strategy: "email_code" })` after `needs_client_trust`
    3. password-reset code: inferred from Clerk accepting `prepareFirstFactor({ strategy: "reset_password_email_code" })`
    4. add or change email code: inferred from Clerk accepting `prepareVerification({ strategy: "email_code" })`
    5. reverification reset code: inferred from Clerk accepting `prepareFirstFactorVerification({ strategy: "reset_password_email_code" })`
    - Clerk notification emails (such as a new-device notice) are unverified.
  - **3.3.x:** dev cookie values only. `__session` is not HttpOnly by Clerk's design (P7). Re-check Secure and the prefix in production.
- **Suspension F-15 (P17):**
  - The Clerk ban works on the dev instance; it blocks sign-in (`user_banned`) and stops token refresh.
  - Pre-ban tokens stay valid in Convex until `exp` (≤60 s), so the Convex flag stays authoritative.
- **n8n (Layer 2):**
  - Import, then `publish:workflow` each workflow, **including the error workflow** (P14).
  - Make the dedup branch return 2xx, via "Always Output Data" or Respond to Webhook (P13).
  - Set `misfirePolicy: "coalesce_owner"` on the Schedule Trigger (P16).
  - The raw-body HMAC protocol works byte-exact, with no envelope (P11, P12).
  - Exports carry credential IDs and names only (P15).
- **Convex ops:** the CLI can't drop tables or components. The admin endpoints `POST /api/delete_tables` and `/api/delete_component` (admin key) do it, as the cleanup did.

## Gate

I applied the brief's policy to P1–P17:
- **Topology B triggers:** P1, P2, P3 and P5 pass (P5 on the spec OIDC path), so B is not triggered.
- **STOP triggers:** P10, P12 and P14 pass; P14 needs its error workflow published.
- **Secrets:** P15 found none.
- **Fallbacks:** none apply.
  - P4 passed, so no table-based limiter.
  - P11 passed, so no envelope.
  - P13 passed, so no Convex-side dedup, but fix its HTTP 500.
- **P6** passed for a password-only user, so 7.5.3 is not a gap on that evidence. The TOTP step-up completion is unverified (see Carry-forward).
- **P9** passed, so E2E runs on this instance with MFA required, and no separate instance is needed.
- **Recorded findings, none of them stop conditions:**
  - P8's five email paths become 6.3.6 gap rows.
  - P7's values are evidence for 3.3.x.
  - P16 passes, with an explicit misfire setting.
  - P17 passes, and F-15 keeps both enforcement layers.

Gate: PROCEED

PROCEED assumes the carried-forward TOTP step-up check passes in Layer 1/3.
