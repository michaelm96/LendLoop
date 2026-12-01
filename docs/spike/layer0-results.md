# Layer 0 spike results (part 1)

Probes P1–P7 and P10–P16 ran on 2026-12-01 between 15:54Z and 16:15Z against the Task 1 stack, with no changes to the stack. Cleanup finished at about 16:25Z. The P5 re-run and the new P17 ran at 17:01–17:03Z, after the owner fixed the Clerk instance, and cleanup ran again afterwards. P8 and P9 are deferred to part 2, because they need the owner to change Clerk settings.

- **Code:** branch `spike/layer0` (commits `7744960` for the probes, `63abd8d` for the cleanup-script fix, and `97030d4` for the P5 re-run and P17; never merged), under `spike/`.
- **Stack:** self-hosted Convex backend `sha256:2b4141b9…`, n8n 3.4.1 with external runners, Mailpit v1.34.1.
- **Packages (exact):** convex 1.51.0, @convex-dev/rate-limiter 0.4.3, next 16.4.6, @clerk/nextjs 7.10.11, @clerk/testing 2.3.10, @playwright/test 1.65.1.
- **Clerk instance:** dev `ins_3MsUfJxWaFBl1oM6vJGMZpO05zK`, issuer `https://set-pheasant-2114.clerk.accounts.dev`, with its settings untouched.
- **Throwaway users:**
  - `spike-1+clerk_test@example.com` (first name `Spike1`) for P5–P7
  - `spike-2+…` for the P5 re-run
  - `spike-3+…` for P17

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
| P6 | PASS | Right after sign-in the check returned `{"signedIn":true,"strict":true}` (fva `[0,0]`). After 11 min (16:15:04Z) it returned `{"signedIn":true,"strict":false}` (fva `[11,11]`). `useReverification()` opened Clerk's "Verification required" password modal. After the password was entered, the gated action returned `{"ok":true}`, and the check returned `{"signedIn":true,"strict":true}` (fva `[0,-1]`). | `has({ reverification })` works server-side in a server action, and Clerk's modal restores it, so **7.5.3 is not a gap**. Observed: a password-only reverification resets fva to `[0,-1]`. The case where the user has a second factor, which is P8's MFA setting, is not tested here. |
| P7 | PASS (recorded) | `__session` and its `__session_P6fPjTnE` variant: httpOnly=false, secure=false, sameSite=Lax. `__client_uat` and `__client_uat_P6fPjTnE`: httpOnly=false, secure=false, sameSite=Strict. No `__Host-` or `__Secure-` prefix. The full list is below. | These are **dev-instance values on http://localhost**, not production values. Clerk's `__session` is JS-readable by design. ASVS 3.3.4 (HttpOnly) is therefore a documented gap. The compensating control is a short-lived session JWT; Clerk's default is 60 s, which was not measured here. 3.3.1 (Secure) and the cookie prefix must be re-checked on a production instance. |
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
2. **Clerk Client Trust is on in this instance (settings at defaults) and affects E2E (feeds P8 and P9).**
   - A password sign-in from a new browser returns `status: "needs_client_trust"` with `supportedSecondFactors: ["email_code"]`.
   - So a new device gets an **email code even without MFA**. That is a remaining email path for the P8 gap list.
   - `@clerk/testing` 2.3.10's `clerk.signIn({ signInParams: { strategy: "password" } })` **ignores the status and silently leaves the page signed out**. Its source calls `setActive({ session: createdSessionId })` with `createdSessionId` null.
   - The working method was: `signIn.create(password)`, then `prepareSecondFactor` + `attemptSecondFactor({ strategy: "email_code", code: "424242" })` (the test code for `+clerk_test` addresses), then `setActive`.
   - E2E global setup (Task 10) must not trust the helper's password path.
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

**Local:**
- The Next dev server was stopped.
- The ignored `spike/node_modules`, `spike/.next` and `spike/.env.local` were removed from the working tree.
- The scratch credential-import file and the test-user password file were deleted.
- Playwright's Chromium headless shell v1255 stays in `~/Library/Caches/ms-playwright`, because @playwright/test 1.65.1 (Task 10) uses it.

## Gate reading so far (provisional)

- **STOP-class probes:** P1, P2, P3, P5 (re-run on the spec OIDC path), P10, P12 and P14 all **passed**. Nothing points to topology B, and topology A stands on direct evidence.
- **Fallback-class probes:**
  - P4 passed, so no table-based limiter is needed.
  - P11 passed on the raw body, so no envelope is needed.
  - P13 passed, so no Convex-side dedup fallback is needed. It does carry the HTTP 500 caveat in Finding 3.
  - P6 passed, so 7.5.3 is not a gap.
- **Secrets:** P15 found none, so no STOP.
- **P17 (suspension, not in the original gate policy):** the Clerk ban works on the dev instance.
  - F-15 keeps both layers: the Convex flag is authoritative, and the Clerk ban blocks sign-in and revokes sessions.
  - Blocking sign-in is **not** a gap.
  - The measured window, a pre-ban token accepted until its `exp` (at most 60 s), is the one the Convex flag closes.
- **Outstanding:** P8 and P9 (part 2), which need the owner to switch on required MFA and turn off email factors. P5, P6 and P7 do not need re-running for that.

Gate: PENDING (P8, P9 outstanding)
