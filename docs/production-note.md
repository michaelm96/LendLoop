# Production note

LendLoop runs today on one machine. A Docker Compose stack holds self-hosted Convex, n8n and its task runners, Postgres, Mailpit, and two Caddy proxies. The Next.js app runs on the host, and sign-in is Clerk's development instance. This note lists what changes before real users arrive, why, and the OWASP ASVS 5.0 requirements each change bears on. It is a plan: none of it has been deployed or tested in production.

Every requirement is classified in `docs/security/asvs-matrix.md`, which is generated from `tests/security/asvs-matrix.ts`. Each gap row whose reason defers to the production note has its ID in this note, next to the change that addresses it, and `tests/unit/docs.test.ts` checks that. The matrix is a classification, not a claim that LendLoop meets ASVS at any level.

**Labels used below.**
- **Verified:** observed or tested in this repo, with the evidence cited.
- **Inferred:** follows from verified facts or vendor documentation, but was not observed.
- **Unverified:** nobody has checked it.
- **Accepted:** the owner decided to carry the gap, on the date given.

**The production shape this note assumes.** This is a choice made for the note; none of it is built.
- The Next.js app runs on a managed Node host, behind a CDN and WAF the operator controls.
- Convex Cloud replaces self-hosted Convex.
- n8n, its runners and a managed Postgres sit on a private network.
- A real SMTP provider replaces Mailpit.
- Clerk runs a production instance on LendLoop's own domain.

## Before launch

In order of risk. Each step links to its section below.
1. Move sign-in to a Clerk production instance on the Pro plan, with the app's own Google OAuth client. Set the session lifetime and inactivity limits there. Re-run the Clerk probes and the four pre-launch checks on that instance ([Identity](#identity), [Pre-launch checks](#pre-launch-checks)).
2. Serve HTTPS with HSTS on every public host. Convex Cloud speaks `wss://`, and every internal hop gets TLS ([Hosting and TLS](#hosting-and-tls)).
3. Put a per-source limit at the edge for `/` and `/n8n/*`, and make the edge's client-address header the only one the app trusts ([Edge controls](#edge-controls)).
4. Keep secrets in a vault or KMS, keep the Convex admin key off the app host, and put the rotation schedule in force ([Secrets](#secrets)).
5. Ship every log to Datadog ([Logging](#logging)).
6. Send mail through a real SMTP provider with SPF, DKIM and DMARC ([Email](#email)).
7. Write the backup and document-history periods into the erasure procedure ([Data](#data)).

## Hosting and TLS

**HTTPS on every public host, with no plain-HTTP fallback** (12.1.1, 12.1.2, 12.2.1, 12.2.2, 4.1.2, 11.6.2)
- **Today.** The browser reaches the app and Convex over plain `http` and `ws` on 127.0.0.1 (`.env.local.example#NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1`). The only TLS is to Clerk, which negotiated X25519 with ECDSA certificates (verified with `openssl s_client`, 2026-12-03).
- **Change.**
  - Serve the app and Convex over HTTPS only: TLS 1.2 and 1.3, forward-secret cipher suites, and certificates from a publicly trusted CA.
  - Only browser-facing pages redirect HTTP to HTTPS. API endpoints refuse plain HTTP rather than redirect to it.
  - Scan every public host with an external TLS scanner before launch, and again after any change at the front.
- **Why.** TLS versions, suites and certificates are the production hosts' settings, so a local stack can neither set nor verify them.

**HSTS on every host, then preload** (3.4.1, 3.7.4)
- **Today.** Every Next.js response sends `max-age=31536000; includeSubDomains`, and so does every reply the HTTP actions build (verified: `next.config.ts#max-age=31536000; includeSubDomains`, `tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers`). Browsers ignore HSTS over plain http. Convex's own API, and its own 405 and 500 responses, send none. Whether hosted Convex sends it is unverified.
- **Change.** Check Convex Cloud's responses for HSTS. Once every subdomain serves HTTPS, add `preload` and submit the domain to the browsers' preload list.
- **Why.** Preload binds every subdomain to HTTPS for months, and localhost can't be preloaded at all, so this waits for the production domain.

**Certificate revocation and Encrypted Client Hello** (12.1.4, 12.1.5)
- **Today.** No TLS is served locally, so neither applies. Both are on spec §7's known-gaps list.
- **Change.** Choose a front and a CA that provide revocation checking and support ECH:
  - 12.1.4 names OCSP stapling as the example. Some CAs have dropped OCSP, so check what the chosen CA offers.
  - ECH also needs an HTTPS record in DNS.
- **Why.** Both are settings of the front and of DNS.

**Convex over `wss://`** (4.4.1)
- **Today.** The Convex client's WebSocket is plain `ws://` to self-hosted Convex. The CSP derives the socket's origin from the Convex URL, so an `https` URL yields `wss://` (`lib/csp.ts#origin.replace(/^http/, "ws")`).
- **Change.** Point the app at a Convex Cloud deployment, which uses `wss://`. That rests on spec §7 and is inferred: it was not observed here.
- **Why.** The sync socket carries every query result and the session token.

**Separate hostnames** (3.5.4)
- **Today.** The app, Convex, its dashboard, n8n and Mailpit all share 127.0.0.1 and differ only by port. Cookies ignore ports (decision D5).
- **Change.** Give the app and Convex hostnames of their own, and keep n8n's editor and the Convex dashboard off public hostnames. Mailpit does not exist in production.
- **Why.** On a shared host, a cookie set by one service reaches all the others.

**TLS between services** (12.3.1, 12.3.3, 12.3.4, 12.3.5, 4.1.5)
- **Today.** Every internal hop is plaintext:
  - The Next.js server reaches Convex over plain HTTP.
  - Inside compose, Convex and n8n, n8n and Postgres (`ssl` off), n8n and Mailpit (SMTP), and the runners all talk in plaintext.

  Convex and n8n sign every request: HMAC-SHA256 with a key per direction, a nonce and a ±300 s window. Their replies are unsigned, though, including `/n8n/overdue`'s list of borrowers (verified: `docs/security/crypto-inventory.md#crosses compose as plain, unsigned HTTP (carry 19)`). Accepted: internal TLS is a gap at submission (`docs/superpowers/specs/2026-12-01-lendloop-design.md#Internal TLS (12.3.1) is listed as a gap at submission.`).
- **Change.**
  - With Convex Cloud, the hops between Convex and n8n cross the internet, so both use HTTPS with certificate checks.
  - n8n reaches a managed Postgres over TLS with certificate verification, and the mail provider over TLS.
  - The services keep authenticating each other with the HMAC signatures, now carried over TLS. Mutual TLS is an option where the network allows it (12.3.5).
  - Sign the replies too (closure task C4b, planned for Layer 4).
- **Why.** The borrower list and every notification payload hold personal data.

**Capacity and fairness** (15.4.4)
- **Today.** Per-user rate limits and per-run caps stop one user or one job from monopolizing Convex. How self-hosted Convex and n8n's runner share their threads between requests is undocumented and unprobed (unverified).
- **Change.**
  - On Convex Cloud, scheduling is the vendor's.
  - Set n8n's runner concurrency explicitly.
  - Before launch, load-test one heavy user while measuring another user's latency.
- **Why.** One noisy account should not stall everyone else.

## The public front: headers, framing, caching and builds

**Headers on Convex's own responses** (3.2.1, 3.4.4, 3.4.6, 3.4.1)
- **Today.** LendLoop's own responses carry the full header set: Next.js responses and the replies the HTTP actions build send `nosniff`, a CSP with `frame-ancestors 'none'`, and HSTS (verified: `tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff`, `tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers`). Convex builds some responses itself, and those carry none of them:
  - its own API;
  - its bare 405 for `TRACE`, `PROPFIND` or `CONNECT`;
  - its 500 on a platform failure.

  This is a vendor gap. It is inferred from the cases seen; not every one was observed.
- **Change.** Re-check these responses on Convex Cloud. If the headers are still missing, either serve Convex through a custom domain behind a proxy the operator controls, which adds them, or record the gap as a vendor residual.
- **Why.** LendLoop's code never builds these responses, so it can't add the headers.

**CORS and WebSocket origin on Convex** (3.4.2, 4.4.2)
- **Today.** Next.js sends no `Access-Control-Allow-Origin`. Convex's API reflects any `Origin` with credentials allowed (verified with curl on the local backend). Whether its sync WebSocket checks `Origin` is unverified. A foreign origin still gains no user's access, because Convex calls carry a bearer JWT, not a cookie (inferred).
- **Change.** Re-check both on Convex Cloud, and keep every Convex call on bearer tokens, never cookies.
- **Why.** The mitigation lasts only as long as no cookie authenticates a Convex call.

**Charset on Next.js payloads** (4.1.1)
- **Today.** Pages, `/signed-out` and the proxy's 404, 405 and 429 carry `charset=utf-8` (tested). Some Next.js responses carry no charset (vendor):
  - RSC and server-action payloads, sent as `text/x-component`;
  - its `TRACE` 500 and its 400 for an unknown action, sent as `text/plain`.
- **Change.** Nothing changes in LendLoop. Re-check after each Next.js upgrade.
- **Why.** Next.js builds these responses itself.

**Request framing at the front** (4.2.1, 4.2.2, 4.2.3, 4.2.4)
- **Today.** Message framing is done by the platforms (Next's Node server, the Convex backend and n8n), and every local hop is HTTP/1.1. None of their defences against request smuggling was verified (unverified).
- **Change.**
  - Use a front that rejects ambiguous framing: both `Content-Length` and `Transfer-Encoding`, or a duplicate `Content-Length`.
  - When it converts HTTP/2 or HTTP/3 to HTTP/1.1, it must refuse CR and LF in header fields, and connection-specific header fields.
  - Run a smuggling probe against the production front before launch.
- **Why.** If the front and the app disagree on where a request ends, an attacker can splice requests.

**Production builds and modes** (13.4.1, 13.4.2, 13.4.4, 13.4.6, 15.2.3)
- **Today.**
  - **What already holds.**
    - The production path is the build-output image, which adds only Next's build output: no `.git` and no sources (`Dockerfile#COPY --from=build /app/.next/standalone ./`). The app's runtime (the squashed filesystem) has no npm, corepack or yarn; their bytes remain in the base image's layers. It serves the app: its server reaches Convex by compose service name (`docker-compose.yml#CONVEX_SERVER_URL=http://convex-backend:3210`). The full E2E suite passed against the image on the test stack on 2026-12-07: 99 passed, 1 skipped (the opt-in probe), 0 failed (README, Tests), with the image built from the PR's sign-out fixes (commit 1e40bd5). `npm run start` stays the local way to run LendLoop from a checkout.
    - `.git` is never served, and Convex receives bundled functions only.
    - The image's server and `next start` serve no stack traces and no dev overlay (tested end to end against both).
    - Convex redacts errors to clients (`docker-compose.yml#REDACT_LOGS_TO_CLIENT: "true"`).
    - n8n's diagnostics are off.
  - **What doesn't, yet.**
    - The overdue workflow keeps a test Manual Trigger.
    - Mailpit is a development tool.
    - Next.js puts its version (16.4.6) in every page as `window.next.version`, and no setting removes it (vendor).
    - The Convex dashboard answers `TRACE` with 200 and its own page (vendor).
- **Change.**
  - Deploy the build-output image, with `CONVEX_SERVER_URL` set to the production Convex's address as the Next host reaches it.
  - Remove the Manual Trigger from the production overdue workflow, and drop Mailpit.
  - Keep the Convex dashboard and n8n's editor off public networks.
  - Check how the production front answers `TRACE`.
  - Keep Next.js inside the update time frames, since its version is public.
- **Why.** A source tree, development tools and version banners all widen what an attacker can read or try.

**Caching** (14.2.2, 14.2.5)
- **Today.** Signed-in pages and `/` are `no-store`, and a missing file answers 404 (tested with a missing script path). Nothing caches in front of the app. Convex keeps query results in its own server cache, which it purges by rules not checked here.
- **Change.** Configure the CDN so that it:
  - caches static assets only, chosen by path and content type;
  - honours `no-store`;
  - never caches signed-in routes or server-action responses.

  Before launch, fetch a signed-in page through the CDN to check.
- **Why.** A shared cache that stores a signed-in page serves one user's data to the next.

## Identity

**The app's own Google OAuth client and consent screen** (10.1.2, 10.2.1, 10.5.1, 10.5.2, 10.5.3, 10.5.4, 6.8.2)
- **Today.** "Sign in with Google" uses Clerk's shared development credentials (spec §6.10).
  - **The request.** It carries a fresh 40-character `state`, but no PKCE and no nonce.
  - **The state check.** Clerk checks the `state` and accepts it once, but does not bind it to the browser that presents it. Verified on the shared credentials: `tests/e2e/clerk-probes.spec.ts#10.1.2 and 10.2.1: Google sign-in's state is fresh, single-use and checked`.
  - **Undocumented.** How Clerk checks Google's ID token (its nonce, issuer metadata and audience) is undocumented (inherited, unverified).
  - **Account linking.** Clerk joins a Google sign-in to an existing account whose verified email matches (Clerk docs).
- **Change.**
  - Register LendLoop's own Google Cloud OAuth client and a verified consent screen, used by the Clerk production instance with its own callback host.
  - Re-run the Google probe there, along with the [pre-launch checks](#pre-launch-checks).
  - Decide whether automatic linking by email is acceptable, since an email address can be reassigned (10.5.2).
- **Why.** Production must not depend on a vendor's shared development client, and the probe may give a different result on the production instance's own client.

**Enterprise SSO as the B2B next step** (spec §6.10)
- **Today.** Users sign in only through Clerk's own sign-in.
- **Change.** Offer SAML or OIDC through each customer's identity provider. The customer's provider then sets MFA and offboarding for its own staff.
- **Why.** Business customers expect to manage access from their own directory.

**Clerk Pro for session lifetime and inactivity limits** (7.1.1, 7.3.1, 7.3.2)
- **Today.** Values read from the Clerk Dashboard on 2026-12-03 (`docs/security/sessions.md#Lifetime and inactivity`):
  - a 7-day maximum lifetime, locked on the Hobby plan;
  - no inactivity timeout, which is a Pro feature.

  Both exceed NIST SP 800-63B-4's AAL2 guidance of 24 hours and 1 hour.
- **Change.**
  - Move to Clerk Pro.
  - Set a lifetime of at most 24 hours (12 for AAL3) and an inactivity timeout of at most 1 hour (15 minutes for AAL3).
  - Record the values, and the risk reasoning behind them, in `docs/security/sessions.md`.

  If Clerk Pro is not bought, the alternative is an app-level limit keyed on the session id: `sid` reaches Convex (verified in the C1 probe).

  If the lifetime is ever set above 7 days, raise `CLERK_SESSION_LIFETIME_MS` in `convex/lib/retention.ts` with it first: retention deletes a session row 8 days after it ended or went idle, and a sid whose row is gone is accepted again while Clerk still honours it.
- **Why.** Today's values are a plan default, not a choice made from a risk analysis.

**Clerk's cookies on the production instance** (3.3.1, 3.3.3)
- **Today.** On the dev instance over http, `__session` and `__client_uat` lack `Secure` and carry no `__Host-` or `__Secure-` prefix (verified: `docs/spike/layer0-results.md#P7`). Clerk names and sets its own cookies.
- **Change.** On the production instance over HTTPS, read every cookie's attributes, record them in the matrix, and raise any missing `Secure` flag or prefix with Clerk.
- **Why.** LendLoop can't set the attributes of Clerk's cookies.

**A phishing-resistant factor** (6.3.3)
- **Today.** Every sign-in needs TOTP or a backup code, and neither is phishing-resistant. Convex drops Clerk's `fva` claim, so it can't see which factor a session used.
- **Change.** Turn on passkeys in the production instance; spec §6.10 lists them as an MFA option. Whether Clerk can require them for admins alone was not checked.
- **Why.** Level 3 asks for a phishing-resistant factor, and a TOTP code can be phished in real time.

**End captured tokens at sign-out** (7.4.1)
- **Today.** Sign-out removes the Clerk session (tested). A token captured before sign-out stays valid at Convex until it expires, at most 60 s later (P17).
- **Change.** Add a deny check at Convex, fed by Clerk's session-ended events: record each ended `sid` and refuse its tokens.
- **Why.** That closes the 60 s window for a stolen token.

**Bearer tokens and their checks** (10.3.5, 9.2.1, 14.2.1)
- **Today.**
  - **Bearer tokens.** Clerk's session JWT is bound to no sender and lives 60 s.
  - **`nbf`.** Convex refuses a token past `exp`, but accepted one whose `nbf` lay an hour ahead (verified in the C1 probe, with a test issuer on the same OIDC path). The Clerk tokens seen carry `nbf` no later than `iat`, so the missing check doesn't affect them.
  - **The token in a URL.** Clerk's handshake redirect puts the session token in a URL query (read from installed source; not probed in a browser).
- **Change.**
  - Re-probe `nbf` on Convex Cloud, and raise it upstream.
  - Re-check the handshake on the production instance, which keeps its long-lived credential in an httpOnly cookie on Clerk's own domain.
  - Whatever remains stays a vendor residual.
- **Why.** A token in a URL ends up in logs and browser history.

**What Clerk keeps in the browser** (14.3.3)
- **Today.** LendLoop's code writes no browser storage, and the Convex client keeps results in memory only. Clerk's script, though, keeps two values in localStorage, beside its session cookies: a bot-protection token, and a value inferred to be a persistent visitor id (seen in the E2E storage state: `docs/security/data-classification.md#Browser storage after sign-in`).
- **Change.**
  - Re-check what the production instance stores.
  - Name the visitor id in the privacy notice.
  - Keep sign-out's `Clear-Site-Data`, which covers the whole origin and so clears Clerk's entries too.
- **Why.** A persistent visitor id is personal data, and LendLoop doesn't control it.

**Clerk shortfalls the probes observed.** Each was verified on the dev instance on 2026-12-04, with a positive control in the same test (`docs/security/sessions.md#Clerk probes (C9)`).

| ID | Observed | In production |
|---|---|---|
| 6.2.8 | Sign-in ignores password input past 72 bytes: with a 72-byte password set, that password plus more characters signs in (`tests/e2e/clerk-probes.spec.ts#6.2.8: changed case or spacing is refused, but sign-in ignores whatever follows a 72-byte password`). | Re-run the probe, and raise it with Clerk. The 15-character minimum and the breach check still apply. |
| 6.2.9 | Passwords are capped at 72 UTF-8 bytes, so some 64-character passwords made of multi-byte letters are refused (`tests/e2e/clerk-probes.spec.ts#6.2.9: passwords of 64 ASCII characters are permitted`). | Re-run the probe, and raise it with Clerk. |
| 6.5.5 | TOTP codes from the neighbouring 30 s steps are accepted, so a code works for at least 60 s and up to 90 s (`tests/e2e/clerk-probes.spec.ts#6.5.5: Clerk accepts TOTP codes from neighbouring 30 s steps`). | Re-run the probe. Passkeys reduce reliance on TOTP. |
| 7.2.4 | Reverification keeps the same session id, so a session is not rotated when the user re-authenticates (`tests/e2e/clerk-probes.spec.ts#7.2.4: each sign-in makes a new session, but reverification keeps the same one`). | Re-run the probe, and raise it with Clerk. |
| 7.4.3 | A password change offers to sign out of other devices, checked by default. After an MFA change (adding backup codes) nothing is offered, and the other sessions stay (`tests/e2e/account-page.spec.ts#7.4.3: adding backup codes (an MFA change) offers no sign-out of other devices`). | Re-run the probe. Tell users that the account page ends other sessions. |
| 10.1.2 | There is no PKCE and no nonce. ASVS lets the `state` bind the flow, but Clerk's state is not bound to the presenting browser. Seen on the shared dev credentials only. | Re-check on the production instance with its own Google client. |

**Other Clerk residuals.** These are vendor gaps unless marked otherwise.

| ID | Today | In production |
|---|---|---|
| 6.1.1 | 10 failed sign-ins lock an account for an hour. The count is per account, so anyone who knows an address can lock it every hour (`docs/security/sessions.md#Malicious lockout is not prevented`). | Choose lockout settings that weigh denial of service against guessing, and watch Clerk's lockout events. |
| 6.2.3 | A password change within 10 minutes of sign-in asks for nothing more (observed 2026-12-04). | Re-check the production instance's reverification settings. |
| 6.2.11 | The context-specific word list is documented, but Clerk offers no way to enforce it (`docs/security/sessions.md#Context-specific words`). | Ask Clerk, or accept it: the 15-character minimum and the breach check stay. |
| 6.3.5, 6.3.7 | Clerk's docs say it emails the user after a sign-in from a new device; that was unobserved, because test addresses get no mail. Nothing reports failed attempts, and Clerk documents no notice after a password, email or MFA change. | Observe Clerk's emails with real mailboxes. If no notice arrives, have LendLoop send one from Clerk's events. |
| 6.3.6 | Email still reaches authentication in five places: the sign-up code, the Device Trust code before TOTP, the reset code, an email change and reverification by reset code. | Re-check which email paths the production instance allows. Email is a weak channel. |
| 6.3.8 | At Bulk, sign-in and sign-up tell a known address from an unknown one (verified). Keeping Bulk is accepted (D8, 2026-12-03). | Revisit Strict if enumeration comes to matter more than the sign-in flows Strict rules out. |
| 6.4.1, 6.5.3, 6.5.4 | Test addresses get a fixed code, so how real codes are generated, and how much entropy they carry, can't be seen. Backup codes are 8 lower-case letters and digits: about 41 bits, if drawn uniformly (inferred). | Observe real codes on the production instance, and ask Clerk about its generator. |
| 6.4.6 | LendLoop's admins can't start a password reset. The operator's Backend API sets a chosen password rather than starting a reset. | The operator never sets a password. The MFA reset in `docs/security/sessions.md#MFA reset by the operator` already forbids it. |
| 6.5.2 | How Clerk stores backup codes (hash, salt) is undocumented. | Ask Clerk. |
| 7.5.1 | Clerk asks for reverification before email, password and MFA changes once 10 minutes have passed, at the "strongest available" level. That level is not shown to cover every factor, and it offers the reset email code. | Re-check on the production instance. |
| 8.2.4 | No adaptive control exists. Clerk's bot protection runs at sign-up only (known gap, accepted in spec §6.3). | Consider risk signals from Clerk or the WAF at sign-in. |

## Pre-launch checks

The Clerk probes could not settle these four (`docs/security/sessions.md#Pre-launch checks the C9 probes could not settle`). Each needs the production instance, and a real mailbox or a real Google account; `+clerk_test` addresses can't settle any of them.
- **6.6.2, binding of email codes.** A reset code sent to a sign-in that never asked for one was refused. Whether a real code works only for its own request needs a real mailbox. Check that a code sent for one sign-in fails on another.
- **6.6.3, limits on out-of-band codes.**
  - **What was seen.** Ten wrong sign-in codes lock the account, but wrong reverification codes don't count. In a burst, a 429 came at request 6, about 6.3 s in. A paced run allowed about 0.15 guesses a second, with no cap on consecutive failures.
  - **What isn't known.** The limit's key and window were not measured.
  - **The check.** Measure the sustained rate, and whether the limit is per IP or per session. Raise it with Clerk if the rate holds.
- **10.2.1, Google sign-in with a real code.** Whether the presenting browser receives the starter's sign-in when the code is real is unobserved. Check with a real Google account.
- **Code injection.** A stolen Google code presented with the attacker's own `state` is untested. Only PKCE or a nonce would stop it, and Clerk's request carries neither. Check with a real code.

## Edge controls

**A per-source limit for `/` and `/n8n/*`** (2.4.1, 15.2.2)
- **Today.**
  - **What is limited.** User and admin mutations are limited per user. `/` is limited per client IP, in memory (`lib/publicLimit.ts#shortcut: in-memory, per process`).
  - **What isn't.** Queries are not limited, `tools.listPublic` among them, which anyone can call directly on Convex. Nor is `/n8n/*`, which is public on hosted Convex.
  - **Accepted.** Gating `tools.listPublic` behind a server-only key was declined (D15, owner decision 2026-12-03: `docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md#D15. 2.4.1, gating`). The project's review log tracks this as carries 20 and 22, and ruling R47.
- **Change.**
  - Put a per-source rate limit at the edge or WAF for `/`.
  - Do the same for Convex's public URL, which serves `/n8n/*` and anonymous queries. That needs a proxy in front of a custom domain, or Convex's own controls, which were not checked.
- **Why.** The in-memory limit is per process, and it trusts a header the client sets.

**Trust `x-forwarded-for` only from your own proxy** (4.1.3, 15.3.4, 16.2.1)
- **Today.**
  - The `/` limit keys on the first `x-forwarded-for` hop, which any client can set unless a proxy LendLoop controls overwrites it. Requests with no header share one bucket.
  - The proxy's refusal lines log a keyed tag of that hop. Convex's function logs hold no source address; only the backend's access log does.
- **Change.** The edge overwrites the client-address header rather than appending to it, or it sets its own header that only the app trusts. The app reads that header and no other, and the edge's logs record the real address.
- **Why.** Otherwise an attacker who sets the header chooses their own bucket and their own logged address.

## Network egress

**An egress allowlist** (13.2.4, 13.2.5, 15.3.2)
- **Today.**
  - **What already holds.** n8n, Postgres, the runners and Mailpit sit on internal networks with no route out (`docker-compose.yml#internal networks have no route out of the host and publish nothing`). Convex's delivery fetch reaches only n8n's webhook and refuses redirects, and n8n's HTTP nodes never follow them (tested).
  - **What doesn't.** The Convex backend, which fetches Clerk's keys, and the Next.js server have open egress. The Next.js server's Clerk and Convex SDK calls follow redirects.
- **Change.**
  - Let the Next.js host reach only Clerk's API and the Convex deployment.
  - Let n8n reach only the Convex deployment and the mail provider.
  - With Convex Cloud, n8n needs a route out that it doesn't have today, and Convex must be able to reach n8n's webhook. Expose only that webhook path through the edge, and keep the editor private (inferred from the topology).
- **Why.** Code an attacker gets running on a host should not be able to send data anywhere it likes.

## Secrets

**A vault or KMS** (13.3.1, 13.3.3, 13.3.2, 11.1.1, 15.2.5, 13.2.2)
- **Today.** Secrets sit in `secrets/compose.env` and `secrets/convex-admin.env` (mode 600, in `secrets/` at 700), `.env.local` (the Clerk secret key), the Convex env and n8n's encrypted credentials, and never in source.
  - Compose hands n8n, its runners and Postgres their secrets as files, but `secrets/compose.env` still holds every value those files copy, plus `INSTANCE_SECRET` and Mailpit's login (13.3.2).
  - Next.js loads none of them: compose reads its file through `scripts/compose`, the Convex CLI its admin key through `scripts/convex.sh`, and there is no root `.env` (`tests/unit/env-split.test.ts`). The HMAC keys leave the host once setup has installed them (11.1.1).
  - The Convex admin key and `CLERK_SECRET_KEY` each carry full rights (13.2.2).
  - Every key is used in ordinary process memory, not in a vault or HSM (13.3.3).
  - The secret-file modes were checked on Docker Desktop only. Native Linux hosts are untested.
- **Change.**
  - Keep every secret in the host's secret manager or a KMS, and inject each one into only the service that uses it.
  - Delete the `secrets/compose.env` copy once provisioning is done.
  - Keep the Clerk secret key on the Next.js host only, and the Convex admin key in the deploy pipeline only: never on the app host.
  - Check file owners and modes on the production host's operating system.
- **Why.** Today one host file holds every compose secret and another the Convex admin key, which runs anything on Convex. Next.js loads neither, but anyone who can read the host's `secrets/` holds them all.

**The rotation schedule** (13.2.1)
- **Today.** Nothing expires. Rotation is a manual cut-over (`docs/security/secrets-and-rotation.md#Rotating the signing keys`), and the HMAC key IDs are fixed, so an old key and a new one can't be valid at once.
- **Change.** Rotate on the schedule in `docs/security/secrets-and-rotation.md#Rotation schedule`:

  | Secret | Rotate |
  |---|---|
  | The two HMAC keys | Every 90 days, at once on suspected exposure, and when someone with access leaves |
  | `CLERK_SECRET_KEY` | Every 12 months, on exposure, and when someone with access leaves |
  | n8n's data encryption keys, the Postgres passwords and the runner token | Every 12 months, and on exposure |
  | `INSTANCE_SECRET` and Convex admin keys | On exposure or when an operator leaves, until a tested procedure exists |
  | `N8N_ENCRYPTION_KEY` | Only on exposure, by migration |

  Rotating without failed requests needs the previous-key window that comes with signing v2, listed under [Deferred to Layer 4](#deferred-to-layer-4).
- **Why.** Each period follows the secret's blast radius and how many places hold it.

## Cryptography held by vendors

LendLoop implements no cryptographic primitive of its own. Its own keys are 256 random bits, its HMAC checks run in constant time (`tests/unit/signing.test.ts#compares in constant time: crypto.subtle.verify, never a hex string compare`), and its signing fails closed. The rows below belong to the vendors. In production LendLoop can only re-check them, choose settings, or ask the vendor (`docs/security/crypto-inventory.md`).

| ID | Today | In production |
|---|---|---|
| 11.2.3, 11.3.1, 11.6.1 | Clerk signs the session JWTs that Convex accepts with RS256 and a 2048-bit RSA key (its JWKS, 2026-12-03). That is about 112 bits of strength, and PKCS#1 v1.5 padding, which ASVS Appendix C disallows. Clerk offered only RS256 here. | Check whether the production instance offers another algorithm. Convex's verifier also takes EdDSA, according to its source, which was not matched to the running image. |
| 11.4.1 | Clerk's TOTP uses HMAC-SHA1, and n8n's legacy CBC path derives keys with MD5. | Passkeys reduce reliance on TOTP. A fresh n8n database holds no legacy records (inferred). |
| 11.3.2, 11.3.3 | n8n stores credentials with AES-256-GCM, but keeps a callable AES-CBC path with no MAC for older records. | Start production n8n on a fresh database, so no credential uses the legacy path (inferred). |
| 11.4.2, 11.4.4 | n8n's Postgres client refuses SCRAM verifiers above 100,000 iterations, so n8n's role stays there, below Appendix C's 600,000; the superuser's verifier is at 600,000 (`docs/security/crypto-inventory.md#iteration count 600000 exceeds scramMaxIterations of 100000`). The role's password is 192 random bits. Clerk documents no password hashing. | The same cap applies with a managed Postgres until n8n's client allows more. The random password is the compensating control. |
| 11.2.1, 11.2.4, 11.2.5, 11.3.4, 11.3.5, 11.4.3, 11.5.1, 11.5.2 | Several things are undocumented: which library backs Convex's Web Crypto; its random generator; the cipher and MAC behind `INSTANCE_SECRET`; how it decrypts the pagination cursors members send; and the timing of Convex's admin-key check, n8n's runner token and sessions, and Postgres's SCRAM. | Convex Cloud holds its own instance secret. Ask Convex and n8n for their documentation, or keep these as vendor gaps. |
| 11.1.2 | The crypto inventory lists every key and algorithm found. What n8n's internal keys protect still needs a read of the running image, and Convex's `INSTANCE_SECRET` is undocumented. | Finish the inventory against the production images. |
| 11.7.1 | There is no memory encryption: keys and personal data sit in plain process memory on an ordinary Docker host (spec §7 known gap). | Confidential computing is a hosting choice, and none is planned. |
| 11.7.2 | Processing is minimized, but nothing is encrypted after use: Convex, Postgres and Mailpit store plain data. | Use managed services with encryption at rest (see [Data](#data)). |

## Logging

**Convex log streams to Datadog, plus n8n's logs** (16.4.3, 16.4.2, 16.2.4)
- **Today.** Every log stays on the host or inside the backend, and nothing ships it anywhere (`docs/security/logging-inventory.md#No separate log system`).
  - **Tamper resistance.** No function but the retention job changes an audit row (read from the code; no test enforces it). But anyone who holds the admin key or Docker access can edit or delete logs and audit rows.
  - **Formats.** LendLoop's Convex lines are one JSON object per line, and each shares a `requestId` with its audit row. n8n, Next.js and Convex's own error lines use other formats.
- **Change.**
  - Send Convex's function logs to Datadog through Convex log streams.
  - Ship the Next.js server's output, n8n's container output and event log, and the edge's logs to Datadog too, and parse each format there.
  - Give Datadog access to people other than those who hold the Convex admin key.
  - Alert on bursts of `authz.deny`, on the `n8n_auth_failures` event and on `retention.step_failed`.
- **Why.** A log on one host is lost with that host, and a log the operator can edit is no record against the operator.

**Clocks** (16.2.2)
- **Today.** Every timestamp LendLoop writes is UTC. The containers and Next.js take the host's clock, and whether it is synchronized is unchecked.
- **Change.** Run hosts with NTP, and check that it is on.
- **Why.** Events from several services are joined by time.

**Reads answered from cache** (16.3.2)
- **Today.** Every decision a function makes is recorded. But Convex answers cached queries without running them, so those reads leave no allow line (vendor).
- **Change.** None is possible in LendLoop, so this is accepted as a platform limit.
- **Why.** Convex decides when to serve from its cache.

## Email

**A real SMTP provider**
- **Today.** n8n sends through Mailpit, which catches every message on 127.0.0.1 and takes unauthenticated SMTP. So n8n's SMTP credential holds no password (`docs/security/secrets-and-rotation.md#holds no password, because Mailpit accepts unauthenticated SMTP`). Mailpit is for development only.
- **Change.**
  - Send through a transactional mail provider.
  - Publish SPF, DKIM and DMARC for the sending domain, with a DMARC policy that ends at reject.
  - Keep the SMTP credential in the vault, and reach the provider over TLS (12.3.1's SMTP hop, above).
  - Clerk's own emails come from the Clerk production instance, whose domain needs the DNS records Clerk asks for (inferred).
- **Why.** Unauthenticated mail from LendLoop's domain is easy to spoof and likely to be filtered.

## Data

**Backups, and how they meet erasure** (14.2.4)
- **Today.** No backups are taken locally (`docs/security/data-classification.md#None are taken locally.`).
- **Change.**
  - Back up Convex and n8n's Postgres, encrypted, and choose how long backups are kept.
  - A backup keeps erased data until it expires, so the erasure procedure states that period as the longest an erased person's data can survive.
  - A restore must re-apply every erasure made since the backup. One way is to keep the list of erased user ids outside the backups (inferred design).
- **Why.** An erasure that a restore quietly undoes is not an erasure.

**Convex document history**
- **Today.** The backend keeps earlier versions of every document for at least 14 days, wiped emails and names included. `DOCUMENT_RETENTION_DELAY` defaults to 14 days at the running image's revision and is not set (verified: `docs/security/data-classification.md#DOCUMENT_RETENTION_DELAY`).
- **Change.** Find Convex Cloud's history period for the deployment, and include it with the backup period in the erasure delay users are told about.
- **Why.** Erasure is complete only once both history and backups have aged out.

**Encryption at rest and access to stored personal data** (14.2.4, 11.7.2)
- **Today.** Retention and minimal payloads work as `docs/security/data-classification.md` sets them (tested), and Mailpit needs a login. But:
  - the Convex volume and Postgres are not encrypted at rest;
  - anyone with the Postgres password can read n8n's failed runs, which hold recipients' addresses for up to about 169 hours (accepted, decision D14).
- **Change.** Use managed services with encryption at rest, and limit the Postgres password to n8n and the vault.
- **Why.** The data-classification rules require Personal data to be encrypted at rest and readable only by the operator.

## Owner decisions

These are decisions, not oversights. Each is recorded in the matrix; internal TLS's is in spec §9 too.
- **7.1.2: no limit on concurrent sessions per account** (2026-12-03). People use a phone and a computer, and a cap can't tell the owner's session from a thief's. MFA and the lifetime limits bound sessions instead (`docs/security/sessions.md#Concurrent sessions: no limit`).
- **15.1.1: remediation deadlines** (2026-12-03). A critical advisory is fixed within 3 days of detection, a high one within 7, a moderate one within 30 and a low one within 90, and every component gets a monthly routine update (`docs/security/risky-components.md#Update and remediation time frames`).
- **Internal TLS (12.3.1, 12.3.3, 12.3.4, 12.3.5):** accepted as a gap at submission (spec §9; see [TLS between services](#hosting-and-tls)).
- **6.3.8: Clerk's enumeration protection stays at Bulk** (D8, 2026-12-03).
- **2.4.1: `tools.listPublic` stays ungated** (D15 declined, 2026-12-03). The edge limit is the production control.
- **14.2.6: n8n keeps failed runs for 168 hours** (D14, ruling R16), about 169 in practice.
- **3.3.4 and 10.1.1: `__session` is script-readable**, accepted along with the choice of Clerk (spec §6.9). Its 60 s lifetime is the compensating control.

## Deferred to Layer 4

These are already on the roadmap (`tasks/todo.md#Layer 4: L3 hardening`).
- **Admin step-up** (7.5.3, 8.4.2): Clerk reverification plus a signed, single-use assertion.
- **CSP violation reporting** (3.4.7).
- **Key rotation and signing v2** (11.2.2, 13.2.1, 13.3.4): a previous-key window, with the route inside the signed envelope.
- **Compose's secrets out of Next's environment** (13.3.2): compose's values in a file Next.js never loads, or only in `secrets/` and a vault.
- **The rest of supply-chain CI** (15.1.2, 15.2.4): done in Layer 4. CI's `supply-chain` job SBOMs the lockfile, the images and the Clerk scripts and gates their advisories (Syft and Grype, not osv-scanner), and the `convex codegen` drift check runs on the test stack before merging (README, Tests), because codegen needs a deployment.
- **The `fva` probe** (6.3.4, 10.3.4): try a scalar second-factor claim through Clerk's session-token customization (`tasks/todo.md#Left: try a scalar second-factor claim`).
- **Optional:** TLS between services inside compose, with a Caddy internal CA (`tasks/todo.md#Optional: TLS between services inside compose (Caddy internal CA)`).

## Moved to Layer 4

The owner moved these on 2026-12-04, to submit sooner; the decision is final. Each is a line in `tasks/todo.md#Layer 4: L3 hardening`, and every matrix row named here says Layer 4. The closure tasks named here are described in `docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md`.

**Level 1 rows still `gap (app)`:**
- 13.4.1: the build-output image (C7b): done in Layer 4; the image serves the app (README, Tests).
- 7.4.1: the ended-session list (part of C5b).
- 14.3.1: clearing client storage at every session end (C11). Still open after PR 1b: a session ended at Convex only (CLI suspension, the 50-row cap, an admin suspension whose Clerk ban failed) leaves the open tab's storage; planned for Layer 4 PR 2.
- 7.4.2: refusing to reactivate an operator-anonymized account (Layer 4 Task 7), and a suspension path that can't skip the Clerk ban, which also ends the user's sessions (Task 8): done; still a gap for a token minted before a Clerk deletion, up to 60 s, which the Clerk session events below would close (End captured tokens at sign-out).

**Level 2 work:**
- Client error reporting (C3; 16.3.4, 16.5.4).
- Signed service replies and the per-loan overdue loop (C4b; 4.1.5, 15.4.2).
- Protocol probes: request smuggling, logger escaping and fairness (C10; 4.2.1, 4.2.2, 15.4.4, 16.4.1).
- The rest of C5b: the D7 app-level session limits and the second-factor claim (7.1.1, 7.3.1, 7.3.2, 6.3.3, 6.3.4, 10.3.4).
- The rest of C5a: the retention erasure event and the redaction of audit reasons (14.2.7, 16.2.5).

**Product:**
- The rest of the UI pass: the other pages restyled, and the request disclosure on browse cards.
- A separate test stack, so tests never touch the dev stack (U1 in `docs/superpowers/plans/2026-12-04-lendloop-ui-and-test-stack.md`), then a one-off wipe of the dev Convex data (U2).
