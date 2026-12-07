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
- **The Next.js server** checks the same cookie through Clerk's middleware to gate signed-in pages (`proxy.ts#await auth.protect()`). Server actions pass the user's own JWT on to Convex (`app/(signed-in)/admin/actions.ts#convexServerOptions(token)`).
- **Who manages sessions.** Clerk is the only system that holds LendLoop sessions.
  - Google sign-in, through Clerk's shared development OAuth client, only proves identity to Clerk. Clerk then starts its own session with its own lifetime.
  - Signing out of LendLoop does not sign the user out of Google, and Google's session does not end Clerk's. This is not tested.
  - The Next.js server and n8n keep no session. Convex keeps a list of the Clerk sessions it has seen (`sessions`, keyed by the token's `sid`) only to refuse ended ones: a sign-out through the app's Sign out control reaches Convex at once (Sign-out, below). Any other end of a Clerk session reaches Convex within one token lifetime, at most 60 s, because Clerk stops minting tokens.
- **Concurrent sessions: no limit** (ASVS 7.1.2; owner decision, 2026-12-03). One account may hold any number of sessions at once.
  - Each browser that signs in gets its own Clerk session. E2E holds two sessions for one account at once: `tests/e2e/signout.spec.ts#a visit to /signed-out while signed in does not sign the user out` uses the stored session after the first test signed the same account in and out in another context.
  - Clerk documents no per-account cap ([Clerk: session options](https://clerk.com/docs/guides/secure/session-options)), and LendLoop adds none.
  - Whether this instance allows several accounts in one browser (multi-session) was not read.
  - **At a new sign-in** nothing happens to the account's other sessions: there is no maximum to reach, so a new session neither ends nor is refused because of the others.
  - **Why no limit.** People use LendLoop on a phone and a computer. A cap counts sessions; it doesn't tell the owner's from a thief's, and ending the oldest could sign out the owner instead. What bounds a session is MFA at every sign-in and the lifetime limits (Lifetime and inactivity, below); a captured token is bounded by its 60 s lifetime.
  - **How sessions end instead:** the user signs other devices out on Clerk's account page (Users ending their own sessions, below; tested 2026-12-04, matrix 7.5.2); an admin suspends the user, which ends every session (Suspension, below); and, once closure task C5b lands in Layer 4, Convex refuses a session idle for 30 minutes or older than 12 hours (`docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md#C5b: Sessions at Convex`).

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
  - During sign-in, the lockout counts failed password attempts, password resets, backup-code requests, email and phone codes, and TOTP attempts ([Clerk: lockout](https://clerk.com/docs/guides/secure/user-lockout)). Reverification is not on that list, and a probe on 2026-12-04 found wrong reverification codes don't count; a short-window rate limit was seen instead (Clerk probes (C9), below).
  - After 10 failures the account is locked for an hour.
  - The 15-character minimum and the breach check rule out short and known passwords.
- **Enumeration.**
  - Clerk's bulk protection is always on and rate-limits checking many addresses ([Clerk: user enumeration protection](https://clerk.com/docs/guides/secure/user-enumeration-protection)).
  - This instance is at Bulk, not Strict. Clerk says that with Bulk "Targeted attacks against individual accounts are still possible" ([Clerk: user enumeration protection](https://clerk.com/docs/guides/secure/user-enumeration-protection)).
  - Strict hides whether an address has an account until the user proves who they are. The owner decided on 2026-12-03 to keep Bulk (decision D8).
  - Strict has limits on combined sign-in-or-up flows: the instance must be in Open access mode, password can't be the starting strategy, and username identifiers aren't supported (same page).
  - Clerk's docs cover neither the forgot-password flow nor response timing (matrix 6.3.8). What Bulk reveals was probed on 2026-12-04: sign-in and sign-up both tell a known address from an unknown one (Enumeration at Bulk, below).
- **Composition.** No character rules and no strength score are enforced. Any password of 15 or more characters that isn't breached is accepted (matrix 6.2.5).

### Context-specific words

This covers ASVS 6.1.2. These words make a LendLoop password easy to guess:

| Kind | Words |
|---|---|
| Product | lendloop, also written "lend loop" or "lend-loop" |
| Organization | fluence (LendLoop is a take-home for Fluence International) |
| System names | moonjelly (the local compose project), convex, clerk, n8n, mailpit, postgres |
| Roles | admin, administrator, operator, user, lender, borrower, trusted lender |
| Features | tools, listings, requests, incoming, loans, automation |
| Tool categories | power tools, hand tools, garden, kitchen, camping, cleaning |
| Default display name | neighbor, neighbour |
| The account itself | its email address, the part before the @, and its display name |

**The rule.** Refuse a new or changed password that, ignoring case and the usual substitutions (0 for o, 1 for i or l, 3 for e, 4 or @ for a, 5 or $ for s, 7 for t), is made only of these words, digits, spaces and punctuation. "LendLoopAdmin2026!" is refused. A passphrase that merely contains one of these words is not.

**Not enforced yet.** Clerk's password docs offer no custom word list ([Clerk: passwords](https://clerk.com/docs/guides/secure/password-protection-and-rules)), so today only the 15-character minimum and the breach check stand between these words and a password (matrix 6.2.11).

### Malicious lockout is not prevented

This is matrix 6.1.1.

- Clerk tracks each user's failed attempts, so the lockout is per account. Anyone who knows an account's email address can lock it with 10 wrong passwords, and can do so again every hour.
- What bounds the harm:
  - the lock lifts by itself after an hour;
  - the attacker gains no access, only blocks sign-in;
  - bulk enumeration protection rate-limits finding addresses.
- Bot protection doesn't raise the cost: Clerk runs it on sign-ups only, never on a sign-in ([Clerk: bot protection](https://clerk.com/docs/guides/secure/bot-protection)).
- Choosing lockout settings that weigh this is tracked in the production note.

## Ending a session

### Sign-out

- **One sign-out control,** `components/SignOut.tsx`, in the top bar on every signed-in page (outside EnsureUser, so it stays while the page errors) and in the suspended panel (`components/EnsureUser.tsx#<SignOut />`).
  1. It calls `users.endSession` (`convex/users.ts#export const endSession`), which sets `endedAt` on the caller's own `sessions` row, found by the token's `sid` (ASVS 7.4.1).
  2. Then Clerk's `signOut(leaveSession)`: once Clerk's sign-out is complete it calls `leaveSession` (`components/SessionEndWatcher.tsx#export async function leaveSession`) in place of its own navigation. If `endSession` fails it still signs out, and it logs nothing in the browser.
- **Convex refuses an ended `sid` on every call** (`convex/lib/authz.ts#checkSession`): queries, user and admin mutations, and `users.ensure` get `UNAUTHENTICATED` (reason `session_ended`), before any users row is read; only `users.endSession` lets it through, so a second sign-out is a no-op. A token with no `sid` is refused too (`no_sid`). Other sessions of the same user keep working (`tests/convex/sessions.test.ts#another sid of the same user keeps working after one sid ends`).
- **The user menu's own sign-out is hidden** (`app/(signed-in)/layout.tsx#userButtonPopoverActionButton__signOut`), so it can't skip `endSession`; the menu still opens Clerk's account page.
- **Where it lands.** `leaveSession` clears `localStorage`, `sessionStorage` and Cache Storage in the app's own code, then replaces the page with `/signed-out` (once per page: a second navigation would cancel the first). `components/SessionEndWatcher.tsx` (mounted once in `app/layout.tsx`) calls it too:
  - when Clerk's state goes from signed in (a pending session counts) to signed out: another tab's sign-out, a ban or revocation found at the next token refresh, an expiry;
  - on a load that finds the signed-in marker (`lendloop-session` in `localStorage`, the session id, written while signed in) of another session: signed out, a session that ended while no tab was open; signed in, a new session in a browser that still holds an old one's data. A browser that was never signed in has no marker, so a first load while signed out does nothing.
- **Who clears.** `leaveSession` does, before any request: the storage is empty even if `/signed-out` never answers (`tests/e2e/signout.spec.ts#The server unreachable at sign-out (14.3.1)`). `/signed-out`'s `Clear-Site-Data` is the second layer. On 2026-12-07, before `leaveSession` cleared anything itself, WebKit kept `localStorage` and `sessionStorage` through a `/signed-out` load: in the image E2E's top-bar test once, and in 1 of 4 diagnostic runs against the app image, where the test's marker was still on `/` 2 s later, so the header was not applied late but not at all. In that run the `/signed-out` request went through Clerk's handshake redirect (Clerk's testing helper logged it); the three that cleared logged none.
- **What `/signed-out` sends** (`app/signed-out/route.ts#Clear-Site-Data`):
  - a 200 HTML page with `Clear-Site-Data: "cache", "storage"` and `Cache-Control: no-store`;
  - not `"cookies"`, by owner decision D5: cookies aren't port-scoped, so on localhost it would also sign the reviewer out of n8n and the Convex dashboard (`app/signed-out/route.ts#cookies aren't port-scoped`).
  - Because the response is not an RSC payload, Next's router falls back to a full page load. That drops the JS heap and, with it, the Convex client's cached query results.
- **Evidence at Convex** (E2E, Chromium, on the test stack): `tests/e2e/signout.spec.ts#a token captured before sign-out is refused by Convex at once`. A session token taken from the page with at least 20 s left is accepted by `users.me` before sign-out (the positive control); after the Sign out control, the same token gets `UNAUTHENTICATED` from `users.me` and from `users.ensure` within 5 s, while still unexpired. `tests/e2e/signout.spec.ts#signing back in after sign-out gives a working session` checks that a new sign-in gets a new `sid` that works, and the old token stays refused.
- **Evidence of the clean-up.** `tests/e2e/signout.spec.ts#signing out from the Sign out control clears site data and the page can't come back`:
  - Before sign-out, Clerk's Backend API `sessions.getToken(sessionId)` mints a token (the positive control).
  - After sign-out it answers 404 `resource_not_found`, and Clerk reports the session `removed`.
  - The test's localStorage entry, its Cache Storage entry and its heap marker are gone.
  - Going Back lands on `/`, signed out: `leaveSession` replaced the signed-in page's history entry with `/signed-out`. Before, Clerk's own push to `/signed-out` raced the watcher's replace, so the entry was kept or not (history length 4 or 3 in 8 image runs), and the image run's Chromium Back step timed out waiting for Clerk's sign-in. That says nothing about bfcache or the `"cache"` directive: Playwright runs Chromium without bfcache, and with no HTTP cache while routes are registered.
- **The suspended panel** is the same control, tested with its own storage markers (`tests/e2e/signout.spec.ts#the suspended panel's Sign out also clears site data`).
- **A session that ended while no tab was open** (revoked at Clerk, its last token dropped as an expiry would): the next load of `/` goes to `/signed-out` with storage cleared (`tests/e2e/signout.spec.ts#a session that ended while no tab was open is cleared on the next load`). A load signed in as another session than the marker's clears storage once and stays signed in (`tests/e2e/signout.spec.ts#a load signed in as a session other than the marker's clears storage once, and stays signed in`). A signed-out load of a protected page goes to Clerk's sign-in before any of the app's code runs; the clearing then happens on the first load back, signed out or signed in.
- **Other tabs.** A sign-out in tab A sends tab B to `/signed-out` itself: B's own load with the headers, its sessionStorage (per tab) and heap marker gone (`tests/e2e/signout.spec.ts#signing out in one tab sends the other tab to /signed-out with storage cleared`).
- **A ban** (Clerk's Backend API) sends the open tab to `/signed-out` at the next token refresh, within seconds in each browser on 2026-12-07 (`tests/e2e/signout.spec.ts#a ban sends the signed-in tab to /signed-out within one token refresh`).
- **The sign-out link on Clerk's MFA setup screen** (`app/session-tasks/setup-mfa/page.tsx#TaskSetupMFA`) lands on `/signed-out` with storage cleared (`tests/e2e/signout.spec.ts#the MFA-setup page's sign-out link lands on /signed-out with storage cleared`). It passed before the watcher was mounted: Clerk's link follows `afterSignOutUrl`, so it is evidence for that redirect, not for the watcher's handling of a pending session, which no test drives. That session is pending, and Convex refuses pending tokens (see MFA enforcement).
- **No refresh after a session change** (`app/layout.tsx#__internal_invokeMiddlewareOnAuthStateChange={false}`). Clerk's `router.refresh()` after a session ends fetched the page as RSC; the proxy's cross-origin redirect to Clerk's sign-in failed that fetch, and Next's fallback navigation cancelled the watcher's `/signed-out` load in Firefox and WebKit (seen 2026-12-07). The prop is internal to Clerk and left out of the server `ClerkProvider`'s type (`@ts-expect-error`), so every Clerk upgrade rechecks it; the three-browser sign-out tests fail if it stops working.
- **All of the above run in Chromium, Firefox and WebKit** (`playwright.config.ts#projects`; Firefox and WebKit run this spec only, D11). "Storage cleared" is read by a script that runs before the `/signed-out` document's own markup: `localStorage` and `sessionStorage` both empty.
- **Expiry** (Clerk's 7-day lifetime) runs the watcher's path for a ban, but no test drives it: shortening the lifetime to test it is a Clerk Dashboard change that needs the owner's yes.
- **Not cleared: a session ended at Convex only** (an operator suspension from the CLI, the 50-row cap's eviction, an admin suspension whose Clerk ban failed). Clerk still says signed in, so neither the watcher nor the marker fires: the open tab shows "Please sign in again" and keeps its storage, even after a reload (the marker still matches Clerk's session id; read from the code, not tested), until the user presses Sign out. The fix is planned for Layer 4 PR 2: on a Convex refusal for a session ended there while Clerk is still active, `signOut(leaveSession)`, but not on a transient expired-token refusal. Matrix 14.3.1.
- **Residual (matrix 7.4.1).**
  - Only the app's Sign out control and a suspension write to the list (and `users.ensure` ending a user's least recently active open row past 50, below). A session ended anywhere else stays usable at Convex with a token captured before, until its `exp`, up to 60 s (P17): Sign out of device and the password change's sign-out of other devices on Clerk's account page (Users ending their own sessions, below), the sign-out link on Clerk's MFA setup screen (a pending session, which Convex refuses anyway), Clerk user deletion, and a ban made in Clerk only (an admin suspension's Convex flag refuses at once). A suspension, admin or operator, ends every open row of the user through `endSessionsOf` (`convex/lib/cascade.ts#export async function endSessionsOf`, `tests/convex/admin.test.ts#suspension ends every open session of the target`), so their captured tokens are refused at once.
  - Feeding the list from Clerk's session events would cover the rest, but Clerk cloud can't call a local Convex (spec §3). So this is tracked in the production note.
  - A sign-out whose `users.endSession` is refused (its own `endSession` limit, 60 an hour per session id, spent; a spent `ensure` limit does not matter) or fails still signs out of Clerk, with the old 60 s window. The limit is keyed by the sid, so another session of the same user, a stolen one ended and replayed, can't spend this one's sign-out.
  - **Open rows per user are capped at 50** (`convex/lib/cascade.ts#OPEN_SESSIONS_MAX`): a new sid at the cap ends the user's least recently active open row (the oldest on a tie) and logs `session.evicted` with the subject and the evicted sid, so a suspension's `endSessionsOf` writes at most 50 rows in its transaction, well under Convex's per-transaction write limit (`tests/convex/sessions.test.ts#a user has at most`, `tests/convex/sessions.test.ts#the cap ends the least recently active open row`). A real user's open rows are a few devices: rows close at sign-out, suspension or 8 idle days. The eviction is at Convex only: that device's Clerk session stays signed in, and its open tab keeps its storage (14.3.1; the fix is planned for Layer 4 PR 2). A user who already had more than 50 open rows before the cap keeps them until idle retention: `ensure` reads only the first 50 by creation, picks the least active of those, and evicts one per new sid.
  - Retention deletes an ended row 8 days after `endedAt` (`convex/retention.ts#Ended 8 days ago`), the idle cutoff: Clerk's 7-day session lifetime plus a day (`convex/lib/retention.ts#CLERK_SESSION_LIFETIME_MS`; if that lifetime is ever raised, raise the constant with it, or an ended sid is accepted again once its row is gone), by which time Clerk has stopped honoring the session whether or not its `signOut` ran. Before that, a row is what keeps a sid Clerk never revoked refused: a sid with no row passes, and `users.ensure` re-inserts it open. Two cases where Clerk may not have: SignOut's `endSession` succeeds but Clerk's `signOut` then fails and the user leaves; and rows ended by `endSessionsOf` for an operator suspension, which skips the Clerk ban (the suspension flag still refuses that user).
- Whether sign-out clears what the browser holds is ASVS 14.3.1. It is classified with V14, not here.

### Suspension

Suspension is how an account is disabled.

- **The admin page** (`/admin`) runs a server action:
  1. It asks Convex first, with an assertion only the Next server can mint (below). Convex sets `suspendedAt` and ends every open session of the user (ASVS 7.4.2, `convex/lib/cascade.ts#ends its sessions at once`).
  2. The flag is authoritative. A token the user already holds is refused `UNAUTHENTICATED` (`session_ended`), and a new sign-in, if Clerk still allowed one, gets `ACCOUNT_SUSPENDED` on its first call (`convex/lib/authz.ts#assertNotSuspended`, `tests/convex/admin.test.ts#suspended user is refused on their very next call`).
  3. Only after Convex returns ok, the action bans the user in Clerk (`app/(signed-in)/admin/actions.ts#users.banUser`). The ban stops token refresh and blocks sign-in (P17).
  4. If the Clerk call fails, the Convex change stands and the admin page offers a retry.
- **Why both layers.** A token minted before the ban stays valid at Convex for up to 60 s (P17). The Convex flag closes that window, because every call re-reads the user's row. For a suspended user, the flag is the per-user cutoff that ASVS 7.4.1 asks for.
- **Evidence end to end** (`tests/e2e/flows.spec.ts#suspension locks the user out`):
  - A token taken before the ban is refused with `UNAUTHENTICATED` (its session ended) while it is still within its `exp`.
  - Clerk reports the user banned, and a fresh sign-in fails with `user_banned`.
  - After unsuspending, sign-in works again.
- **The operator path** (`internal/admin:suspendUser`) sets the flag and ends the sessions, as the admin path does (`tests/convex/admin.test.ts#the operator's suspension ends the target's sessions too`). The Clerk ban is a manual dashboard step (`README.md#ban the user in the Clerk dashboard`).
- **A direct call is refused** (Layer 4, Task 8). Every admin mutation needs an assertion that only the admin page's server actions mint on the Next server: HMAC-signed with `ADMIN_ASSERTION_KEY`, for that admin, that action and exactly those args, valid 60 s and spent once (`convex/lib/assertion.ts`, `docs/security/crypto-inventory.md#Admin assertion, Next server → Convex`). An admin's own session token can't call `admin.suspendUser` from the browser (`tests/e2e/flows.spec.ts#an admin calling admin.suspendUser straight from the browser is refused`), so an admin suspension always goes through the action that bans in Clerk. It is not a step-up: it proves where the call came from, not a fresh authentication.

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
  - It does not close the window. Until the token's `exp`, the same token can still call `users.ensure`, which checks only the identity and `sts`. For a row the operator anonymized it now refuses (`convex/users.ts#An operator's erasure`), so the erasure race (carry 38, `docs/security/data-classification.md#An erasure race`) is closed; the token itself still works until `exp` for anything that needs no users row.
- Matrix 7.4.2 stays a gap for deletion only: a token minted before the Clerk deletion works until its `exp`, up to 60 s, until `anonymizeUser` runs. Disabling is covered: a suspension ends the user's sessions in Convex at once, and an admin's always bans in Clerk (Suspension, above).

### Users ending their own sessions

Checked on Clerk's account page (user menu, then "Manage account") on 2026-12-04 by `tests/e2e/account-page.spec.ts` (Clerk probes (C9), below):
- **The session list.** Security, then Active devices, lists each of the user's sessions, with the current one marked This device. Sign out of device ends another session, and Clerk mints no more tokens for it (matrix 7.5.2).
- **Re-authentication first.** Clerk asks for reverification before revoking a session once 10 minutes have passed since the last sign-in or reverification ([Clerk: reverification](https://clerk.com/docs/guides/secure/reverification)). The probe ran inside that window, so it saw no prompt; the prompt itself is from Clerk's docs.
- **After a password change or reset,** Clerk offers Sign out of all other devices, checked by default, and it ends the other sessions.
- **After an MFA change,** nothing is offered, and other sessions stay signed in (matrix 7.4.3).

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
  - Checked by hand on 2026-12-02, and again by the owner on 2026-12-04, on the hosted sign-in page: a first Google sign-in stops at "Two-step verification setup", and cancelling it does not let the user in.
  - Sources: spec §6.10 and `README.md#check by hand that MFA is enforced for Google users`.
  - Google refuses sign-in from browsers "controlled through software automation rather than a human" ([Google Account Help: couldn't sign you in](https://support.google.com/accounts/answer/7675428)), so this path is not in the automated tests.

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

## MFA reset by the operator

This covers ASVS 6.4.4: when a second factor is lost, identity is proven as strongly as at enrolment. LendLoop has no reset of its own. Clerk holds the factors, and LendLoop's admins can't change them.

**What enrolment proved.** TOTP is enrolled in a pending session (MFA enforcement, above). To reach that session:
- a password user signed up with an email code sent to the address, and chose the password at that moment (P8 (a)), so sign-up proved only control of the address;
- a Google user signed in through Google.

So enrolment rests on control of the account's verified email address, or on the Google account.

**Self-service first.** A user who still has a backup code signs in with it, then enrols a new authenticator on Clerk's account page (user menu, then "Manage account", then Security) ([Clerk: MFA recovery](https://clerk.com/docs/guides/secure/mfa-recovery)). Backup codes were issued at enrolment, so this keeps enrolment strength.

**The operator's reset,** for a user with neither the authenticator nor a backup code. Only the operator does it, with Clerk dashboard access or `CLERK_SECRET_KEY`.
1. Find the account in the Clerk dashboard. From here on, use the verified email address Clerk holds for it, never an address or phone number given in the request.
2. Send a one-time code to that address. Generate it with Node's CSPRNG, which the project already needs: `node -e 'console.log(require("node:crypto").randomInt(10000000, 100000000))'` prints 8 random digits. Send it by hand from the operator mailbox (`ops@lendloop.test` on this stack, where Mailpit catches all mail; a real, monitored address in production), never through Clerk or n8n. The message says it is for an MFA reset on LendLoop, and that the owner should report it if they didn't ask. The requester reads the code back within 10 minutes. It is used once: a wrong or late code ends the attempt, and a new attempt sends a new code. This proves control of the address, as the sign-up code did.
3. Remove every second factor: in the dashboard, remove the authenticator app (removing the last factor also deletes the backup codes), or call the Backend API's `users.disableUserMFA(userId)` (same Clerk page). Don't change or set the password, and never send one.
4. Revoke the user's sessions, in the dashboard or with the Backend API's `sessions.getSessionList` and `sessions.revokeSession`. Clerk's reset doesn't revoke them (same page), and a session on a lost phone stays active for up to 7 days.
5. The user signs in again: a password user with the password, or after resetting it by email code, plus Device Trust's email code on a new device; a Google user through Google. With "Require multi-factor authentication" on, Clerk asks the user to enrol again (same page), and until then the session is pending, which Convex refuses (MFA enforcement, above).

**What the reset rests on: control of the verified address, as enrolment did.** Step 2 checks it, and for a password user it is also enough on its own. Once step 3 removes TOTP, whoever controls the mailbox can reset the password by email code, which Clerk offers as a first factor (P8 (c)), and enrol their own authenticator. That is inferred: P8 tried reset-then-TOTP only for a user with TOTP enrolled. So enrolment and the reset match, at a weak level: email is a weak channel (matrix 6.3.6). A Google user signs in through Google after the reset, as at enrolment.

**Tested in part, on 2026-12-04.** Steps 3 to 5 ran end to end on a `+clerk_test` user (`tests/e2e/clerk-probes.spec.ts#6.4.4: the operator's MFA reset removes the factors`; Clerk probes (C9), below): the factors were gone, the old session was revoked, and the next sign-in met Device Trust and stayed pending until a new authenticator is enrolled, which Convex refuses. Step 2, the code sent by hand, is not automated. No LendLoop audit row records a reset, because it happens in Clerk. Clerk's own logs are in `docs/security/logging-inventory.md#Summary`.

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

  Whether that level means every factor was not checked. Reverification also offers the reset-password email code as a factor (P8 (d)). On 2026-12-04 it completed with the test code and a new password; the same code without one was refused (`form_conditional_param_missing`), so this reverification resets the password too (`tests/e2e/clerk-probes.spec.ts#without a password shows that the code only counts together with one`). See matrix 7.5.1.

## The fva gap (R22)

**What ASVS asks (6.8.4, 6.3.3, 10.3.4).** An app that expects a given strength checks it from what the identity provider says. Otherwise it documents a fallback that assumes the weakest method was used.

**What Clerk provides.** Clerk records how long ago each factor was verified in its `fva` claim, as minutes since the first factor and since the second, with −1 for never (P5's claim list; P6). Convex drops `fva` from `getUserIdentity()`: observed on the running backend on 2026-12-03 (Auth probes (C1), below; [Convex docs](https://docs.convex.dev/auth/functions-auth)). So a Convex function cannot check that a second factor was used.

**What Convex checks instead:** `sts === "active"`.
- A session made through the Backend API is created without any factor (`tests/integration/helpers.ts#clerk.sessions.createSession({ userId: u.id })`), yet it is active. Its token's `fva` second-factor age is −1 (`tests/integration/auth-probes.int.test.ts#fva's second-factor age is -1`).
- Convex lets such a session through. That is how the integration suite signs in (`tests/integration/helpers.ts#its token carries sts "active"`).
- So `sts` says nothing about factors: Convex can't tell such a session from one that used MFA. How LendLoop counts it is The minimum-strength fallback, below.

**Compensating controls:**
1. Clerk requires MFA on every sign-in pathway a user can reach (the table above; README §4).
2. Convex refuses pending sessions, so an account without TOTP reaches nothing (the tests above).
3. The Backend API path needs `CLERK_SECRET_KEY`, which stays on the server and with the operator. Its holder can already turn MFA off, so a second-factor check would not stop them. What the check would add is independence from the dashboard's "Require MFA" toggle and from a Clerk MFA bug.
4. Session tokens live 60 s.

**Probed, and it stays.** The claim names that reach Convex were logged on the live backend on 2026-12-03 (`tasks/todo.md#probe: log the identity's claim names on the live backend`; Auth probes (C1), below). No second-factor claim is among them, so Convex has nothing to require today.
- **Untried.** The scalar custom claims `sts`, `sid` and `v` do pass. A scalar second-factor claim set through Clerk's session-token customization might pass too. Trying it needs an owner-approved Clerk dashboard change, tracked in Layer 4 (`tasks/todo.md#Left: try a scalar second-factor claim`).
- **The documented fallback.** ASVS 6.8.4 accepts a documented fallback that assumes the weakest method when the IdP's information doesn't arrive. LendLoop's is the next section.

## The minimum-strength fallback

This covers ASVS 6.8.4. No claim that says which factors a session used reaches Convex (The fva gap, above). So LendLoop assumes the weakest method: **every session that reaches Convex counts as signed in with one factor (a password, or Google)**, whatever Clerk asked for at sign-in.
- **What `sts: "active"` means here:** Clerk considers the session complete. LendLoop reads nothing about factors from it.
- **No Convex function is granted on the strength of MFA.** Every rule in `docs/security/authorization.md` rests on the caller's identity, role, ownership and suspension, read from the token's subject and the `users` table, never on which factors the caller used.
- **What that implies today.** Admin actions (suspending, removing a listing, setting Trusted Lender) run on what Convex must count as one factor. Nothing asks for more yet: there is no step-up (Step-up, above). Admin step-up, Clerk's reverification plus a signed, single-use assertion, is Layer 4 (matrix 7.5.3).
- **MFA still guards sign-in.** Clerk requires it on every way in a user can reach (Every way in, above). That is Clerk's control, and Convex can't check it.
- **Below even this:** a session made through the Backend API used no factor at all. It needs `CLERK_SECRET_KEY`, whose holder controls the Clerk instance anyway (Compensating controls, above).
- **What would change it:** a second-factor claim that reaches Convex, untried (Layer 4). Until then, a function that needs more than one factor must get it from step-up, not from the session.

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

## Clerk probes (C9)

Run on 2026-12-04 against the development instance by `tests/e2e/clerk-probes.spec.ts` and `tests/e2e/account-page.spec.ts`, in Chromium.
- Each test creates its own `+clerk_test` users and deletes them afterwards. None is an E2E run user.
- Every refusal has a positive control in the same test: the right password or code is accepted.
- No Clerk setting was changed. Passwords, codes, secrets, tokens and session ids were never printed; the tests compare statuses, Clerk's error codes, lengths and hashes.
- A test that shows Clerk falling short asserts what Clerk did and says so in a comment.

**What test addresses hide.** A `+clerk_test` address gets Clerk's fixed code instead of an email (P8). So for email codes these probes see the lifetime Clerk issues, single use and the limits on wrong tries. They cannot see how real codes are generated, how much entropy they carry, or whether a real code works only for the request it was sent for (matrix 6.4.1, 6.5.4, 6.6.2).

### Passwords

| Probe | Observed | Matrix |
|---|---|---|
| Length cap, set through the user's own password change | 72 UTF-8 bytes. 73 ASCII characters are refused with `form_password_size_in_bytes_exceeded`. 64 ASCII characters are set and then sign in. A 64-character password with nine two-byte letters (73 bytes) is refused; with eight (72 bytes) it is set. | 6.2.9: gap (vendor) |
| Input past the cap at sign-in | With a 72-byte password set, that password plus one character, and plus 28 characters, both sign in. Changing its 72nd byte is refused. So Clerk cuts sign-in input to 72 bytes before checking it (bcrypt's limit, inferred). | 6.2.8: gap (vendor) |
| Other changes at sign-in | Swapped case, a double space collapsed to one, a leading space and a trailing space are each refused with `form_password_incorrect`; the exact password signs in. | 6.2.8 |
| The hosted sign-in field | `type=password`. Show password turns it to `text`, and Hide password back. A password put on the clipboard and pasted with the paste shortcut fills the field, and Clerk then asks for the authenticator code, so it was accepted. The field has no `autocomplete` attribute, so autofill is not turned off. No real password manager was run. | 6.2.6, 6.2.7: inherited |
| The hosted sign-up field | `type=password`; Show password and Hide password toggle it, as at sign-in. Nothing was submitted. | 6.2.6 |
| The hosted reset form | New password and confirm are `type=password` (the 7.4.3 reset test). | 6.2.6 |
| The account page's password form | New password and confirm are `type=password`. No current-password field is shown (6.2.3, below). | 6.2.6 |

### One-time codes

| Probe | Observed | Matrix |
|---|---|---|
| TOTP window | Codes from the step before and the step after the current one are accepted; two steps away they are refused (`form_code_incorrect`); the current code is accepted. Each offset used its own user. Clerk's clock was within 3 s of ours (its `Date` header), and each code was sent at least 4 s into its step and 6 s before the step's end, so Clerk saw the same step. So a code is accepted for up to 90 s. | 6.5.5: gap (vendor) |
| TOTP reuse | After a code completes a sign-in, the same code is refused in the same 30 s step and in the next one, where Clerk still takes that step's codes. The next step's new code is accepted. | 6.5.1 |
| Backup codes | `createBackupCode` returns 10 distinct codes of 8 characters, lower-case letters and digits: about 41 bits each if drawn uniformly, which is inferred. A used code is refused (`form_code_incorrect`); another code still signs in. | 6.5.1, 6.5.4 |
| Email codes: lifetime and single use | The sign-up code and the sign-in reset code are each issued for 600 s (the verification's `expireAt`, as Clerk returned it; waiting 10 minutes to see a late code refused was not run). A wrong code is refused. After the right code, the same code is refused (`client_state_invalid` for the finished sign-up, `verification_not_sent` for the reset). | 6.4.1, 6.5.1, 6.5.5 |
| Email codes: binding | A reset code sent to a sign-in that never asked for one is refused (`verification_not_sent`). With one fixed code for every request, nothing more can be seen: whether a real code works only for its own request needs a real mailbox, which this project's `+clerk_test`-only rule rules out here. | 6.6.2: gap (unverified) |
| Wrong email codes | A reverification code takes three wrong tries; the next answer is `verification_failed`, and a new code must be sent. At sign-in the first two codes did the same; near the lock a third code took a fourth wrong try (observed in the test's record, not asserted). At sign-in, ten wrong reset codes lock the account (the last ones carry `account_lockout_warning`, then `user_locked`), and the right password is then refused with `user_locked`. Eleven wrong reverification codes (Clerk's step-up), paced, neither warn nor lock, and the password still works. Sent unpaced instead, the fourth attempt drew a 429 (below). | 6.6.3: gap (unverified) |

So the lockout doesn't count reverification codes, as Clerk's lockout page suggests by leaving reverification off its list. A short-window rate limit was seen instead. The opt-in burst probe (`tests/e2e/clerk-probes.spec.ts#6.6.3 burst (opt-in, run alone)`) ran once, alone, on 2026-12-04, with no other test run active: started a reverification, sent a code, then wrong codes back to back. Three wrong codes were refused, and the fourth attempt drew a 429, 6 s and 6 requests in. The paced calls that followed, 11 s apart, drew three more 429s before the right code completed the positive control. The limit's window, and whether it is keyed per IP or per session, were not measured. The paced run shows the other side: at one call per 4 s, eleven wrong reverification codes and the new codes they needed drew no 429 and no lock. That pace is about 0.15 guesses a second (5 requests per new code, 3 guesses each), with no cap on consecutive failures, against a million possible 6-digit codes. Reverification needs a live session, and each new code is emailed to the user. So 6.6.3 stays a gap until the limit's key and sustained rate are known: a pre-launch check. The burst test now asserts that a 429 came and waits 45 s before its positive control; both were added after the one run and have not been run since.

### Enumeration at Bulk

| Call | Known address | Unknown address |
|---|---|---|
| Sign-in with the address only | `needs_first_factor` | `form_identifier_not_found` |
| Sign-in with a wrong password | `form_password_incorrect` | `form_identifier_not_found` |
| Sign-up with the address | `form_identifier_exists` | `missing_requirements` |

The reset starts from the same sign-in lookup, so it reveals the same (inferred: the reset itself was not probed for an unknown address). Response times were not measured. Positive control: the right password reaches `needs_second_factor`. Keeping Bulk is the owner's decision D8 (matrix 6.3.8).

### Sessions

- **New session at sign-in, not at re-authentication** (7.2.4: gap (vendor)).
  - Signing in, out and in again in one browser gives a new session id, and the old session is `removed`.
  - Reverification with the password completes (the positive control), but the session id stays the same, on the client and in the `sid` of a token minted afterwards. This reads the session id as ASVS's "session token": the JWTs are re-minted about every 50 s anyway, and Convex checks each one on its own until its `exp`, so a JWT minted before re-authentication says nothing about it.
  - The dev-browser token (`__clerk_db_jwt`) does not change at sign-in. That is a development-instance cookie; production's `__client` cookie can't be seen here.
- **Cookie size** (3.3.5: inherited). Clerk's caps, from Backend API refusals the test asserts: first name 256 UTF-8 bytes (257 `<` refused, and 65 four-byte characters, only 130 UTF-16 units, refused too), email address 254 characters (255 refused). Two users at both caps signed in: one with 256 `<` and an `&`-padded address, which a JSON encoder escaping HTML characters writes six bytes each, and one with 64 four-byte characters, which an encoder escaping non-ASCII would write twelve bytes each. Each `__session` carried both claims in full. The largest cookie on localhost, a `__session`, was 3,528 bytes (name and value) for the first and 1,795 for the second, so Clerk's encoder escapes `<` and `&` but not four-byte characters.
- **The account page lists sessions and ends them** (7.5.2). With one user signed in in two browsers, Active devices shows two entries, one marked This device. Sign out of device on the other one ends it: Clerk reports it `revoked`, and the Backend API mints no token for it (404), while the current session still gets one.
- **Ending other sessions after a factor changes** (7.4.3: gap (vendor)).
  - Password change on the account page: Sign out of all other devices is shown and checked by default. Saving with it checked ends the other session (`ended`), keeps the current one, and the new password signs in while the old one is refused.
  - Password reset on the hosted sign-in (email code, new password, then the authenticator code): the same checkbox, checked by default. The other session ends (`ended`), and the new password signs in.
  - MFA change: with MFA required and one authenticator, the account page offers no way to remove it (its row has no menu). Adding backup codes, the change it does offer, shows no offer to end other sessions (neither the offer's text, which the password-change test shows matches Clerk's wording, nor its checkbox), and the other browser stays `active`.
- **MFA reset by the operator, steps 3 to 5** (6.4.4). Before: a password sign-in asks for TOTP.
  - After `disableUserMFA`, the user has no TOTP, no backup codes and no second factor.
  - Revoking the one active session leaves the lost device's session `revoked`.
  - A new password sign-in then meets Device Trust (`needs_client_trust`). The email code leads to a session that is `pending` with the `setup-mfa` task, and Convex refuses its token (`UNAUTHENTICATED`).
  - Step 2, the code the operator sends by hand, is not automated.

### Google sign-in (10.1.2, 10.2.1)

Started from Clerk's hosted sign-in in separate browsers. Every request to `accounts.google.com` was caught and aborted, so nothing reached Google and no Google account was used.
- **The authorization request.** A code flow (`response_type=code`) with Clerk's shared development client, whose `redirect_uri` is on `clerk.shared.lcl.dev`. It carries a 40-character `state`, different each time, and no `code_challenge` (PKCE) and no `nonce`; its parameters are `access_type`, `claims`, `client_id`, `prompt`, `redirect_uri`, `response_type`, `scope` and `state`. ASVS accepts a checked `state` in place of PKCE (10.2.1), and lets the `state` bind the flow to the browser (10.1.2), so the missing PKCE and nonce are no shortfall in themselves.
- **The state at Clerk's callback.** Each probe presents a state with a junk code, as Google's redirect would, on a tab of its own, which it closes once that navigation returns. Playwright can't intercept the target of a redirect, so the callback's 303 does load Clerk's hosted sso-callback page there. Closing the tab stops what that page does next, but a request to Clerk it had already sent can still land server-side; if that changed what the probe reads, the probe would fail loudly:
  - Control: a browser presenting its own state is sent on (303), and its own sign-in then shows `oauth_token_exchange_error`: Clerk tried the code for that sign-in.
  - Another browser presenting the first browser's state is also sent on (303). The first browser's sign-in, which carried no error just before, then shows `oauth_token_exchange_error`. The presenting browser shows no sign-in, but that can't tell what a real code would do: it never had a sign-in, and its tab was closed as soon as the hosted sso-callback page loaded. With the junk code, both 303s (own and forged) went to the same place: the instance's hosted `/sign-in/sso-callback`, with only `redirect_url`, `sign_in_force_redirect_url` and `sign_up_fallback_redirect_url` as parameters, and no fragment. So no handoff token was seen, but what the redirect carries after a successful exchange is unobserved (recorded by the test on 2026-12-04, not asserted).
  - The same state presented again, and an unknown state, are refused: a 301, then 403 with `err_code=authorization_invalid`.
- **What that shows.** The state is checked and used once, and the exchange is recorded on the sign-in of the browser that started it. So a victim's browser made to present an attacker's state and code is not signed in (login CSRF; inferred: whether the presenting browser receives that sign-in when the code is real is unobserved, so matrix 10.2.1 stays unverified, a pre-launch check). But the callback doesn't check which browser presents the state: another browser's request used up the starter's state and ran its exchange for the starter's sign-in. So whoever holds a live sign-in's state can feed a code of their choosing into that sign-in, which the starting browser may then complete with that code's account (inferred: only a junk code was tried). ASVS 10.1.2 asks the client to accept the code only from the user agent session that started the flow, so that row stays a gap (vendor).
- The junk code went from Clerk to Google's token endpoint. All of this ran on Clerk's shared development credentials; a production instance uses the app's own Google client and callback host.
- **Not tested: code injection.** A stolen code presented with the attacker's own `state` passes a state check; only PKCE or a nonce would stop it, and Clerk's request carries neither. This needs a real Google code, so it is a pre-launch check in the production note.

## Known gaps

- **`__session` is script-readable** by Clerk's design (P7; matrix 3.3.4). The same token goes to Convex as a bearer value. Its 60 s lifetime is the compensating control.
- **Inactivity timeout: off.** It needs Clerk Pro (matrix 7.3.1).
- **Maximum lifetime: 7 days**, locked on the Hobby plan (7.3.2). This and the inactivity timeout are in the production note.
- **A captured token outlives a sign-out made outside the app's Sign out control** by up to 60 s: Clerk's account page, a password change, user deletion, the ban (7.4.1; production note). The app's own sign-out ends the session at Convex at once.
- **Convex doesn't check `nbf`** (9.2.1; observed in Auth probes (C1)). The Clerk tokens seen carry `nbf` no later than `iat`, so the missing check doesn't touch them.
- **The `fva` gap** (above): Convex drops `fva` (observed in Auth probes (C1)). A scalar claim through Clerk's session-token customization is untried (Layer 4). Until one arrives, Convex counts every session as single-factor (The minimum-strength fallback, above).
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
  - So a password change within 10 minutes of sign-in asks for nothing more (6.2.3). Observed on 2026-12-04: the account page's password form showed no current-password field and saved the change without asking for anything (Clerk probes (C9)).
- **Malicious lockout is not prevented** (6.1.1; production note).
- **Clerk shortfalls the C9 probes observed** (Clerk probes (C9), above; each tracked in the production note):
  - sign-in cuts password input to 72 bytes, so the set password plus anything after it signs in (6.2.8);
  - passwords are capped at 72 UTF-8 bytes, so some 64-character passwords are refused (6.2.9);
  - TOTP codes from the neighbouring steps are accepted, so a code lives up to 90 s (6.5.5);
  - reverification keeps the same session id (7.2.4);
  - nothing offers to end other sessions after an MFA change (7.4.3);
  - at Bulk, sign-in and sign-up tell a known address from an unknown one (6.3.8, kept by owner decision D8);
  - Google sign-in's callback, on the shared development credentials, doesn't check which browser presents the `state`: a code presented from another browser is exchanged for the sign-in that made the state (10.1.2; PKCE and nonce absent; ASVS lets the state bind the flow, but Clerk's state is not bound to the presenting browser).
- **Pre-launch checks the C9 probes could not settle** (Clerk probes (C9), above; each in the production note):
  - whether an email code works only for its own request (6.6.2): test addresses get one fixed code, so this needs a real mailbox;
  - the key and sustained rate of the limit on reverification codes, which the lockout doesn't count (6.6.3);
  - whether a Google sign-in's presenting browser receives the starter's sign-in when the code is real (10.2.1);
  - whether a stolen Google code presented with the attacker's own `state` is accepted (code injection; no PKCE or nonce).
- **No concurrent-session limit**, by design (7.1.2; Concurrent sessions, above).
