# Sessions

How a LendLoop session starts, how long it lasts, how it ends, and where it falls short of OWASP ASVS 5.0 V6 (Authentication) and V7 (Session Management). Clerk runs sign-in and holds the session. Convex holds no session and checks the token on every call. Each requirement's classification is in `docs/security/asvs-matrix.md`.

Evidence is cited as `path#needle`. Spike probes P5–P17 are in `docs/spike/layer0-results.md`. End-to-end evidence comes from Playwright in Chromium only.

## Session model

- **Clerk holds the session.** Signing in on Clerk's hosted pages creates a Clerk session. The browser carries it in the `__session` cookie: a JWT that lives 60 s (`exp − iat`, measured in P17), which Clerk's script refreshes about every 50 s ([Clerk: how Clerk works](https://clerk.com/docs/guides/how-clerk-works/overview)). On the dev instance over http the cookie is script-readable, `SameSite=Lax` and not `Secure` (P7).
- **Clerk's longer-lived credential.** In production this is the httpOnly `__client` cookie on Clerk's own domain, per the same Clerk page. The dev instance keeps a dev-browser JWT (`__clerk_db_jwt`) on localhost instead (P7). LendLoop's code reads neither.
- **Convex checks every call.** The Convex client sends the current session JWT with each call (`app/ConvexClientProvider.tsx#ConvexProviderWithClerk`). Convex verifies it against the issuer and audience in `convex/auth.config.ts#applicationID: "convex"`:
  - the signature, with RS256 or EdDSA keys taken from the issuer's OIDC discovery document;
  - `iss` and `aud`, which must match;
  - `exp`.

  Sources: [Convex docs](https://docs.convex.dev/auth/advanced/custom-auth), P5 and P17. The algorithm list (RS256 and EdDSA) comes from [Convex's backend source](https://github.com/get-convex/convex-backend/blob/d7c94a24a1a0ddfe5ab45b77df7338f24ffe30aa/crates/authentication/src/lib.rs) at `d7c94a2`. The absence of an `nbf` check comes from the verifier Convex uses there, [openidconnect-rs](https://github.com/ramosbugs/openidconnect-rs/blob/b83c7e2d0ed177f6126ae6c60dbda23e1b5bf51b/src/verification/mod.rs) at `b83c7e2`. The running backend was probed on 2026-12-03: it refuses `alg: "none"`, HMAC and attacker-key tokens, and does not check `nbf` (Auth probes (C1), below; matrix 9.1.2, 9.1.3, 9.2.1).
- **The Next.js server** checks the same cookie through Clerk's middleware to gate signed-in pages (`proxy.ts#await auth.protect()`). Server actions pass the user's own JWT on to Convex (`app/(signed-in)/admin/actions.ts#{ token }`).
- **Who manages sessions.** Clerk is the only system that holds LendLoop sessions.
  - Google sign-in, through Clerk's shared development OAuth client, only proves identity to Clerk. Clerk then starts its own session with its own lifetime.
  - Signing out of LendLoop does not sign the user out of Google, and Google's session does not end Clerk's. This is not tested.
  - Convex, the Next.js server and n8n keep no session. A Clerk session's end reaches Convex within one token lifetime, at most 60 s, because Clerk stops minting tokens (next sections).
- **Concurrent sessions.** No limit is set or decided.
  - Each browser that signs in gets its own Clerk session. E2E holds two sessions for one account at once: `tests/e2e/signout.spec.ts#a visit to /signed-out while signed in does not sign the user out` uses the stored session after the first test signed the same account in and out in another context.
  - Clerk documents no per-account cap ([Clerk: session options](https://clerk.com/docs/guides/secure/session-options)).
  - Whether this instance allows several accounts in one browser (multi-session) was not read.
  - Matrix 7.1.2 stays a gap until the owner sets a limit, or records "no limit" as a decision with what happens instead.

## Lifetime and inactivity

The project controller read these values from the development instance's Clerk Dashboard (Sessions page) on 2026-12-03, with the owner's OK. Nothing was changed.

| Setting | Value read | Note |
|---|---|---|
| Maximum session lifetime | 7 days | The toggle shows on but is locked: changing it is a Pro feature, and the instance is on the Hobby plan. 7 days is Clerk's default for new instances ([session options](https://clerk.com/docs/guides/secure/session-options)). |
| Inactivity timeout | off | A Pro feature. |
| Reverification window | 10 minutes | How long after a sign-in or reverification Clerk's own components allow sensitive account changes. |
| Native sessions | "Same as web" | |

Clerk's docs say both settings are free to use in development mode ([session options](https://clerk.com/docs/guides/secure/session-options)). The dashboard showed the lifetime locked and the inactivity timeout as a Pro feature anyway. This doc records what was observed.

**Against NIST.** Password plus TOTP is at most AAL2, because TOTP is not phishing-resistant. [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html) sets these reauthentication limits:

| | Overall timeout | Inactivity timeout |
|---|---|---|
| AAL2 | SHALL be set; SHOULD be at most 24 hours | SHOULD be at most 1 hour |
| AAL3 | SHALL be at most 12 hours | SHOULD be at most 15 minutes |

LendLoop deviates on both: 7 days, and no inactivity timeout.

**Why, and what limits the damage.**
- The values are the Hobby plan's, not a choice made from a risk analysis. They are not argued to fit a Level 3 bar, so matrix 7.1.1, 7.3.1 and 7.3.2 are gaps.
- What limits an abandoned or stolen session:
  - MFA at every user sign-in (below);
  - a 60 s session token;
  - sign-out and suspension end the session (next section);
  - Clerk's reverification before sensitive account changes once 10 minutes have passed.
- **Production.** Clerk Pro, then a lifetime of at most 24 hours (12 for AAL3) and an inactivity timeout of at most 1 hour (15 minutes for AAL3). This is tracked in the production note.

## Sign-in protection

The project controller read these values from the development instance's Clerk Dashboard on 2026-12-03, with the owner's OK. It was a read only, and the dialog was cancelled without saving.

| Page | Setting | Value read |
|---|---|---|
| Protect → Sign-in security | Device Trust | Active |
| | Lock accounts after failed sign-ins | Active: 10 failed attempts allowed, then locked for 1 hour (a time limit; the same applies when a user is locked from the dashboard) |
| | Prevent user enumeration | Active, at the Bulk level |
| User & authentication → Password | Sign-up with password | on |
| | Add password to account | on |
| | Reverification with password | on |
| | Minimum password length | 15 characters |
| | Reject compromised passwords | on |
| | Enforce minimum password strength | off |
| | Password rules (character composition) | none |

README §4 turns bot protection on (`README.md#Bot protection`). It was not read on 2026-12-03.

### How these defend against credential stuffing and brute force

This covers ASVS 6.1.1 and 6.3.1.

- **Credential stuffing.**
  - Clerk rejects a new or changed password found in HaveIBeenPwned's breach data.
  - A user whose correct password turns up there must reset it before sign-in completes. If the user has no way to reset it, the sign-in continues as normal ([Clerk: passwords](https://clerk.com/docs/guides/secure/password-protection-and-rules)).
  - A correct stolen password still needs the user's TOTP code or a backup code (see MFA enforcement).
- **Brute force.**
  - During sign-in, the lockout counts failed password attempts, password resets, backup-code requests, email and phone codes, and TOTP attempts ([Clerk: lockout](https://clerk.com/docs/guides/secure/user-lockout)). Reverification is not on that list.
  - After 10 failures the account is locked for an hour.
  - The 15-character minimum and the breach check rule out short and known passwords.
- **Enumeration.**
  - Clerk's bulk protection is always on and rate-limits checking many addresses ([Clerk: user enumeration protection](https://clerk.com/docs/guides/secure/user-enumeration-protection)).
  - This instance is at Bulk, not Strict. Clerk says that with Bulk "Targeted attacks against individual accounts are still possible" ([Clerk: user enumeration protection](https://clerk.com/docs/guides/secure/user-enumeration-protection)).
  - Strict hides whether an address has an account until the user proves who they are. Turning it on is an owner decision, tracked in Layer 4.
  - Strict has limits on combined sign-in-or-up flows: the instance must be in Open access mode, password can't be the starting strategy, and username identifiers aren't supported (same page).
  - Clerk's docs cover neither the forgot-password flow nor response timing (matrix 6.3.8).
- **Composition.** No character rules and no strength score are enforced. Any password of 15 or more characters that isn't breached is accepted (matrix 6.2.5).

### Malicious lockout is not prevented

This is matrix 6.1.1.

- Clerk tracks each user's failed attempts, so the lockout is per account. Anyone who knows an account's email address can lock it with 10 wrong passwords, and can do so again every hour.
- What bounds the harm:
  - the lock lifts by itself after an hour;
  - the attacker gains no access, only blocks sign-in;
  - bulk enumeration protection rate-limits finding addresses.
- Bot protection may raise the cost. Whether it covers sign-in attempts was not checked.
- Choosing lockout settings that weigh this is tracked in the production note.

## Ending a session

### Sign-out

- **Both buttons end on `/signed-out`.**
  - The user menu, through `app/layout.tsx#afterSignOutUrl="/signed-out"`.
  - The suspended panel's button, through its own prop, because `@clerk/react` defaults it to "/" (`components/EnsureUser.tsx#redirectUrl="/signed-out"`).
- **What `/signed-out` sends** (`app/signed-out/route.ts#Clear-Site-Data`):
  - a 200 HTML page with `Clear-Site-Data: "cache", "storage"` and `Cache-Control: no-store`;
  - not `"cookies"`, by owner decision D5: cookies aren't port-scoped, so on localhost it would also sign the reviewer out of n8n and the Convex dashboard (`app/signed-out/route.ts#cookies aren't port-scoped`).
  - Because the response is not an RSC payload, Next's router falls back to a full page load. That drops the JS heap and, with it, the Convex client's cached query results.
- **Evidence.** `tests/e2e/signout.spec.ts#signing out from the user menu clears site data and the page can't come back`:
  - Before sign-out, Clerk's Backend API `sessions.getToken(sessionId)` mints a token (the positive control).
  - After sign-out it answers 404 `resource_not_found`, and Clerk reports the session `removed`.
  - The test's localStorage entry, its Cache Storage entry and its heap marker are gone.
  - Going Back makes a fresh server round trip that ends on Clerk's sign-in. That says nothing about bfcache or the `"cache"` directive: Playwright runs Chromium without bfcache, and with no HTTP cache while routes are registered.
- **The suspended panel** is tested the same way (`tests/e2e/signout.spec.ts#the suspended panel's Sign out also clears site data`).
- **Other tabs.** One manual probe ran (Chromium, one run, not a committed test). About 200 ms after tab A signed out, tab B fully reloaded and landed on Clerk's hosted sign-in, and B's heap was gone. B's storage being cleared is inferred: Clear-Site-Data covers the whole origin.
- **Not tested:** the sign-out link on Clerk's MFA setup screen (`app/session-tasks/setup-mfa/page.tsx#TaskSetupMFA`). That session is pending, and Convex refuses pending tokens (see MFA enforcement).
- **Residual (matrix 7.4.1).**
  - A session JWT captured before sign-out stays valid at Convex until its `exp`, up to 60 s (P17).
  - Convex keeps no list of ended sessions.
  - A deny check in Convex would need Clerk's session events, and Clerk cloud can't call a local Convex (spec §3). So this is tracked in the production note.
- Whether sign-out clears what the browser holds is ASVS 14.3.1. It is classified with V14, not here.

### Suspension

Suspension is how an account is disabled.

- **The admin page** (`/admin`) runs a server action:
  1. It asks Convex first. Convex sets `suspendedAt`.
  2. The flag is authoritative. The user's very next call to any function is refused (`convex/lib/authz.ts#assertNotSuspended`, `tests/convex/admin.test.ts#suspended user is refused on their very next call`).
  3. Only after Convex returns ok, the action bans the user in Clerk (`app/(signed-in)/admin/actions.ts#users.banUser`). The ban stops token refresh and blocks sign-in (P17).
  4. If the Clerk call fails, the Convex change stands and the admin page offers a retry.
- **Why both layers.** A token minted before the ban stays valid at Convex for up to 60 s (P17). The Convex flag closes that window, because every call re-reads the user's row. For a suspended user, the flag is the per-user cutoff that ASVS 7.4.1 asks for.
- **Evidence end to end** (`tests/e2e/flows.spec.ts#suspension locks the user out`):
  - A token taken before the ban is refused with `ACCOUNT_SUSPENDED` while it is still within its `exp`.
  - Clerk reports the user banned, and a fresh sign-in fails with `user_banned`.
  - After unsuspending, sign-in works again.
- **The operator path** (`internal/admin:suspendUser`) sets the flag only. The Clerk ban is a manual dashboard step (`README.md#ban the user in the Clerk dashboard`).
- **Known: a direct call skips the ban.** An admin can call `admin.suspendUser` directly and skip the Clerk ban. The flag still locks the user out of LendLoop, but their Clerk session lives on. Step-up closes this in Layer 4 (`tasks/todo.md#and skip the Clerk ban; step-up closes this`).

### Admin termination (ASVS 7.4.5)

- An admin ends a user's sessions by suspending them. The ban revokes the sessions in Clerk, and the flag stops their tokens at Convex.
- It works one user at a time. There is no "end every session" control.
- The owner decided that suspension covers 7.4.5 (`tasks/todo.md#Covered in Layer 1 by account suspension through the Clerk ban`).

### Deletion

- Erasure starts by deleting the user in the Clerk dashboard (`README.md#Delete the user in the Clerk dashboard first`). `anonymizeUser` then closes the Convex row.
- **Deletion ends the user's Clerk sessions** (probed 2026-12-03, `tests/integration/auth-probes.int.test.ts#deleting the Clerk user ends its session`):
  - After `users.deleteUser`, Clerk answers 404 `resource_not_found` for the user's session and for a token request on it. The session is gone, not just ended.
  - A token minted before the deletion is still accepted at Convex until its `exp`, up to 60 s, as after sign-out.
  - The erasure's next step, `internal/admin:anonymizeUser`, makes every function that needs a `users` row refuse that token: it then gets `NOT_PROVISIONED`.
  - It does not close the window. Until the token's `exp`, the same token can still call `users.ensure`, which checks only the identity and `sts` and reactivates the anonymized row (`convex/users.ts#is reactivated with fresh data`). This is the erasure race, carry 38 (`docs/security/data-classification.md#An erasure race`); the closure plan's C5a fixes it.
- Matrix 7.4.2 stays a gap for both halves:
  - deletion: the token window and the erasure race above;
  - disabling: a direct `admin.suspendUser` call skips the Clerk ban (Suspension, above).

### Users ending their own sessions

- Clerk's account page (user menu, then "Manage account") lets the user revoke a session, behind reverification ([Clerk: reverification](https://clerk.com/docs/guides/secure/reverification)).
- The list of active devices, with sign-out offered for every session but the current one, comes from [Clerk's UI source](https://github.com/clerk/javascript/blob/a1d96f181f0d58d70e0bb2720f30f5bbf2e95a7b/packages/ui/src/components/UserProfile/ActiveDevicesSection.tsx) at `a1d96f1`. That commit was not matched to the build the app loads.
- Changing the password offers "sign out of all other devices", checked by default. This is from [Clerk's UI source](https://github.com/clerk/javascript/blob/63864a8a9262f24b15bd4626b1a49f1dbab83989/packages/ui/src/components/UserProfile/PasswordForm.tsx) at `63864a8`, also not matched.
- No Clerk docs page states the session list or the sign-out offer, and nothing shows an offer to end other sessions after a password reset or MFA recovery. So matrix 7.4.3 and 7.5.2 are gaps until an E2E check of the account page (Layer 4) shows them.

## MFA enforcement

- **Required in Clerk.**
  - README §4 turns on authenticator apps and backup codes, and "Require multi-factor authentication" (`README.md#Require multi-factor authentication`).
  - SMS is off. Email code and email link are off as sign-in factors.
  - As read on 2026-12-01, the instance offered:
    - first factors: password, the reset-password email code, Google and sign-in tickets;
    - second factors: TOTP and backup codes (`docs/spike/layer0-results.md#second_factors: [backup_code, totp]`).
- **Enforced at the Convex API, by session status.**
  - Clerk gives a session that has not finished MFA setup the status `pending`, and still issues it a token with `sts: "pending"`.
  - Convex lets through only `sts: "active"` (`convex/lib/authz.ts#isActiveSession`, fix `efff5d7`). So a pending token reaches no function (`tests/convex/wrappers.test.ts#session status: only an active (MFA-complete) session reaches the API`, `tests/e2e/flows.spec.ts#Convex rejects a pending (MFA not enrolled) session token`).
  - This checks Clerk's session status. It does not check that a second factor was used in this session; see the `fva` gap below.
- **Session tasks.** A new account's first session is pending, with the `setup-mfa` task.
  - The provider's `taskUrls` sends it to Clerk's setup screen (`app/layout.tsx#taskUrls`).
  - The proxy treats a pending session as signed out.
  - The app opens only after TOTP is enrolled (`tests/e2e/flows.spec.ts#MFA session task: a new user without TOTP lands on MFA setup and reaches no app until enrolled`).
- **Google sign-in.** Kept by owner decision.
  - Checked by hand on 2026-12-02 on the hosted sign-in page: a first Google sign-in stops at "Two-step verification setup", and cancelling it does not let the user in.
  - Sources: spec §6.10 and `README.md#check by hand that MFA is enforced for Google users`.
  - Google blocks automated sign-ins, so this path is not in the automated tests.

### Every way in

This covers ASVS 6.1.3 and 6.3.4.

| Pathway | Factors used | Where MFA is enforced |
|---|---|---|
| Password, then TOTP or a backup code | two | Clerk ("Require MFA") and Convex (`sts`) |
| Google, then TOTP or a backup code | two | Clerk; checked by hand only |
| Password reset by email code, then TOTP (P8 (c)) | email code and TOTP; the email code is matrix 6.3.6 | Clerk |
| New device, account with no TOTP yet: password, then a Device Trust email code (P8 (b)) | password and email code | The session stays pending until TOTP is enrolled, and Convex refuses it |
| Sign-in token (ticket) made with the Backend API, then TOTP (P9; the E2E setup) | TOTP; making the ticket needs `CLERK_SECRET_KEY` | Clerk asks for TOTP |
| Session made directly by the Backend API (`tests/integration/helpers.ts#clerk.sessions.createSession({ userId: u.id })`) | none; needs `CLERK_SECRET_KEY` | None. The session is active, and Convex can't tell. |

Operator access is separate from user sign-in:
- the Convex deployment admin key, for the CLI and the dashboard;
- n8n's owner account.

Neither creates a LendLoop session.

Strength is not enforced the same on every row: the last one reaches Convex with no factor at all. That is the `fva` gap.

## Step-up

- **Admin actions have no step-up yet.**
  - Suspend and unsuspend, remove a listing and set Trusted Lender need the admin role, read from the `users` table on every call, and an active session.
  - Spec §6.4's Clerk reverification plus a signed, single-use assertion is Layer 4 (`tasks/todo.md#Admin step-up (Clerk reverification plus a signed single-use assertion)`).
  - Matrix 7.5.3 is a gap.
- **Proven so far:** for a password-only user, Clerk's server-side check `has({ reverification: "strict" })` works, and Clerk's modal restores it (P6).
- **Unproven: TOTP step-up.**
  - With MFA required, Clerk asks a TOTP user for the authenticator code. P8 (d) shows only the challenge.
  - Completing it and then passing the check has not been run.
  - Layer 4 must prove it before step-up relies on it.
- **Clerk's own account pages** ask for reverification before these changes, at the "strongest available" level, once 10 minutes have passed since the last sign-in or reverification ([Clerk: reverification](https://clerk.com/docs/guides/secure/reverification)):
  - a password change;
  - adding or removing an email;
  - MFA changes;
  - revoking a session;
  - deleting the account.

  Whether that level means every factor was not checked. Reverification also offers the reset-password email code as a factor (P8 (d): Clerk accepted the `prepare` call; completing it was not tested). See matrix 7.5.1.

## The fva gap (R22)

**What ASVS asks (6.8.4, 6.3.3, 10.3.4).** An app that expects a given strength checks it from what the identity provider says. Otherwise it documents a fallback that assumes the weakest method was used.

**What Clerk provides.** Clerk records how long ago each factor was verified in its `fva` claim, as minutes since the first factor and since the second, with −1 for never (P5's claim list; P6). Convex drops `fva` from `getUserIdentity()`: observed on the running backend on 2026-12-03 (Auth probes (C1), below; [Convex docs](https://docs.convex.dev/auth/functions-auth)). So a Convex function cannot check that a second factor was used.

**What Convex checks instead:** `sts === "active"`.
- A session made through the Backend API is created without any factor (`tests/integration/helpers.ts#clerk.sessions.createSession({ userId: u.id })`), yet it is active. Its token's `fva` second-factor age is −1 (`tests/integration/auth-probes.int.test.ts#fva's second-factor age is -1`).
- Convex lets such a session through. That is how the integration suite signs in (`tests/integration/helpers.ts#its token carries sts "active"`).
- So the fallback is the opposite of what ASVS asks: Convex treats every active session as if MFA was completed.

**Compensating controls:**
1. Clerk requires MFA on every sign-in pathway a user can reach (the table above; README §4).
2. Convex refuses pending sessions, so an account without TOTP reaches nothing (the tests above).
3. The Backend API path needs `CLERK_SECRET_KEY`, which stays on the server and with the operator. Its holder can already turn MFA off, so a second-factor check would not stop them. What the check would add is independence from the dashboard's "Require MFA" toggle and from a Clerk MFA bug.
4. Session tokens live 60 s.

**Probed, and it stays.** The claim names that reach Convex were logged on the live backend on 2026-12-03 (`tasks/todo.md#probe: log the identity's claim names on the live backend`; Auth probes (C1), below). No second-factor claim is among them, so Convex has nothing to require today.
- **Untried.** The scalar custom claims `sts`, `sid` and `v` do pass. A scalar second-factor claim set through Clerk's session-token customization might pass too. Trying it needs an owner-approved Clerk dashboard change, tracked in Layer 4 (`tasks/todo.md#Left: try a scalar second-factor claim`).
- **The documented fallback.** ASVS 6.8.4 accepts a documented fallback that assumes the weakest method when the IdP's information doesn't arrive. Today's fallback assumes the opposite (above). Writing that fallback is a docs change in this repo, planned in the closure plan's C8a.

## Auth probes (C1)

Run on 2026-12-03 against the running stack by `tests/integration/auth-probes.int.test.ts`, with fresh `+clerk_test` users that the test deletes. Two facts needed a temporary, uncommitted change under `convex/`:
- the log line: deployed, exercised by one `users.me` call, reverted and redeployed;
- the `nbf` issuer: deployed, exercised with four tokens, reverted and redeployed.

Fresh calls afterwards showed both changes gone: no new log line, and `NoAuthProvider` for the test issuer. Tokens, `sid` values and keys were never printed.

### What reaches Convex

- **Claim names at Convex, observed 2026-12-03:** `email`, `issuer`, `name`, `sid`, `sts`, `subject`, `tokenIdentifier`, `v`.
  - Method: one temporary line in `resolveCaller` logged `Object.keys(identity).sort()`, names only, through the log encoder. It fired for one `users.me` call by a fresh user's Backend-API session, and `npx convex logs` was filtered to that line.
  - So `sid` reaches Convex.
  - `fva` does not, and nor does any registered claim except `iss` and `sub`, which arrive as `issuer` and `subject`.
- **The session token itself**, decoded in the test (`tests/integration/auth-probes.int.test.ts#the token carries sid, sts active, aud convex and fva`): `aud`, `email`, `exp`, `fva`, `iat`, `iss`, `jti`, `name`, `nbf`, `sid`, `sts`, `sub`, `v`.
  - A Backend-API session's token has no `azp`; a browser session's has one (P5).
  - Its `fva` second-factor age is −1: no second factor was used.
  - `nbf` is never after `iat`.
- **`sid` is stable.** It equals the Clerk session id, and two tokens minted 61 s apart, past the token lifetime, carry the same value. Only SHA-256 hashes were compared (`tests/integration/auth-probes.int.test.ts#sid is the Clerk session id and stays the same across a token refresh`).
- **What follows.**
  - No second-factor claim is visible at Convex today. A scalar one set through Clerk's session-token customization is untried (The fva gap, above; matrix 6.3.3, 6.3.4, 6.8.4, 10.3.4).
  - Convex can key per-session state on `sid` (matrix 7.1.1, 7.3.1, 7.3.2, 7.4.1).

### Forged tokens

Each forged token copies a fresh real token's claims (`iss`, `aud`, `sub`, `sid` and `sts: "active"`), with `exp` five minutes out, and is sent to `users.me`. In the same run the real token is accepted: the positive control. "Refused" means Convex answered with its own error code before any function ran.

| Token | Result |
|---|---|
| `alg: "none"`, empty signature | refused, `Unauthenticated` |
| `alg: "None"`, empty signature | refused, `InvalidAuthHeader` |
| HS256, keyed with Clerk's JWKS document | refused, `Unauthenticated` |
| HS256, keyed with Clerk's public key as PEM | refused, `Unauthenticated` |
| RS256 by an attacker key, under Clerk's `kid` | refused, `Unauthenticated` |
| RS256 by an attacker key, `jku` pointing at the attacker's JWKS | refused, `Unauthenticated` |
| RS256 by an attacker key, `x5u` pointing at the attacker's key | refused, `Unauthenticated` |
| RS256 by an attacker key, the attacker's key embedded as `jwk` | refused, `Unauthenticated` |

The test serves the `jku` and `x5u` URLs itself, and first fetches one with curl from inside the Convex container, so they were reachable. Convex never requested either. Evidence: `tests/integration/auth-probes.int.test.ts#every forged token is refused while a real token is accepted` (matrix 9.1.2, 9.1.3).

### nbf

- The Clerk tokens seen carry `nbf` no later than `iat`, which is what the test asserts. No Backend API call is known to set `nbf`; that is inferred, not checked. So the probe had no Clerk-signed token with a future `nbf` to send.
- Method: a temporary second provider in `convex/auth.config.ts`, an http issuer on the host with `applicationID: "convex"`, served by a throwaway local issuer (discovery and JWKS). Convex fetched both, so its tokens took the same OIDC provider path as Clerk's.
- Results:
  - `nbf` 5 s in the past: accepted (the control);
  - `nbf` 60 s and 1 h in the future: accepted;
  - `exp` 5 minutes past: refused, `Unauthenticated` (the second control).
- So Convex doesn't check `nbf` (matrix 9.2.1). The probe's issuer was http, Clerk's is https.
- After the revert and redeploy, the same tokens got `NoAuthProvider`, and Convex never contacted the issuer.

### Token types

On 2026-12-03 the instance has no JWT templates, no OAuth applications and no machines (`tests/integration/auth-probes.int.test.ts#no JWT template carries aud convex`). So that day, no template, OAuth or M2M token with `aud: "convex"` existed. The test fails if one appears, but it isn't run in CI. Session tokens get the audience from the session-token claims in README §4, and LendLoop lets through only `sts: "active"` (matrix 9.2.2).

### Deletion

See Deletion, above (matrix 7.4.2).

## Known gaps

- **`__session` is script-readable** by Clerk's design (P7; matrix 3.3.4). The same token goes to Convex as a bearer value. Its 60 s lifetime is the compensating control.
- **Inactivity timeout: off.** It needs Clerk Pro (matrix 7.3.1).
- **Maximum lifetime: 7 days**, locked on the Hobby plan (7.3.2). This and the inactivity timeout are in the production note.
- **A captured token outlives sign-out** by up to 60 s (7.4.1; production note).
- **Convex doesn't check `nbf`** (9.2.1; observed in Auth probes (C1)). The Clerk tokens seen carry `nbf` no later than `iat`, so the missing check doesn't touch them.
- **The `fva` gap** (above): Convex drops `fva` (observed in Auth probes (C1)). A scalar claim through Clerk's session-token customization is untried (Layer 4), and the documented minimum-strength fallback is planned for C8a.
- **No phishing-resistant factor.** TOTP and backup codes only, so 6.3.3's Level 3 clause is not met (production note).
- **Email still reaches authentication in five places** (P8; matrix 6.3.6). Each is inferred from Clerk accepting the `prepare` call on a test address:
  - sign-up verification;
  - Device Trust before TOTP is enrolled;
  - password reset;
  - adding or changing an email;
  - reverification by reset code.
- **No step-up for admin actions yet** (7.5.3; Layer 4). TOTP step-up is unproven (P6 covered only a password user).
- **No current password on change.**
  - Clerk's password form asks for the current password only when reverification is off. This is from Clerk's UI source at `63864a8`, not matched to the running build.
  - The flag the form reads is `useEnvironment().authConfig.reverification`. That it is on here is inferred: the dashboard shows a 10-minute reverification window and "Reverification with password: on" (read 2026-12-03), but neither was shown to be that flag.
  - So a password change within 10 minutes of sign-in asks for nothing more (6.2.3).
- **Malicious lockout is not prevented** (6.1.1; production note).
- **Clerk's password field is unverified.** That it is masked and allows paste is known only from Clerk's UI source at `f50f48c`, not matched to the running build (6.2.6, 6.2.7). An E2E check of the hosted form is tracked in Layer 4.
- **No concurrent-session limit** is defined (7.1.2).
