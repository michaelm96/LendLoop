# Browser security features

What LendLoop expects a browser to support (ASVS 3.1.1), and what LendLoop does when a browser lacks a feature (ASVS 3.7.5). Each requirement's classification is in `docs/security/asvs-matrix.md`.

LendLoop is built for current versions of Chrome, Edge, Firefox and Safari. It checks for one feature in the page and warns when it is missing. A page can't detect the others, so for those this document states what is lost and LendLoop does not warn. LendLoop blocks no browser: a user-agent check is trivial to fake, and the person a missing feature puts at risk is the user, who can act on a warning.

## The one check: CSP support

Every page renders `components/BrowserSupportBanner.tsx#SecurityPolicyViolationEvent`. When the browser has no `SecurityPolicyViolationEvent`, the page shows a `role="status"` warning at the top: "This browser is missing security features LendLoop relies on. Please use a current version of Chrome, Edge, Firefox or Safari." The page still works.

The event is the feature test because it is part of CSP's violation reporting, which every current browser implements. A browser without it is old enough that LendLoop can't assume it enforces the nonce policy below. The check runs in the browser after hydration; the server renders nothing, so no inline script is needed.

Tested in `tests/e2e/csp.spec.ts#a browser without SecurityPolicyViolationEvent sees the warning; a current one doesn't`, which deletes the event from the page before any script runs.

`window.crossOriginIsolated` is not a usable check: it is true only with both COOP and COEP, and LendLoop sends no COEP, so it is false in every browser.

## Feature by feature

| Feature | What LendLoop sends | What a browser without it loses | What LendLoop does |
|---|---|---|---|
| HTTPS | Production must serve LendLoop over HTTPS only; locally it is plain http on `localhost` (matrix 4.1.2, a hosting gap). | A network attacker can read and change every request, including the `__session` cookie, which is not `Secure` on the dev instance (`docs/security/sessions.md#SameSite=Lax`). | Every browser supports HTTPS; this is a deployment requirement, not a browser check. No warning. |
| HSTS | `Strict-Transport-Security: max-age=31536000; includeSubDomains`, no preload (`next.config.ts#Strict-Transport-Security`). Browsers ignore it over plain http. | A first visit, or one typed without `https://`, can be downgraded to http by a network attacker. | A page can't tell whether the browser kept the policy. No warning. |
| Content Security Policy | A per-response nonce with `'strict-dynamic'`, `object-src 'none'`, `base-uri 'none'` and `frame-ancestors 'none'` (`proxy.ts#contentSecurityPolicy: { strict: true`, `lib/csp.ts#frame-ancestors`). `X-Frame-Options: DENY` is sent too, for framing (`next.config.ts#X-Frame-Options`). | An injected script runs. In a browser that enforces only CSP Level 1, the policy's `'unsafe-inline'` fallback (kept because Clerk's strict mode adds it, D2) lets an injected inline script run. | The warning above. |
| COOP | `Cross-Origin-Opener-Policy: same-origin` (`next.config.ts#Cross-Origin-Opener-Policy`). | A page that opens LendLoop, or that LendLoop opens, keeps a reference to its window, which allows tab-nabbing and cross-site leaks through that reference. | No warning. |
| CORP | `Cross-Origin-Resource-Policy: same-origin` (`next.config.ts#Cross-Origin-Resource-Policy`). | Another site can load LendLoop's responses into its own page as images or scripts, which side-channel attacks such as Spectre can read. | No warning. |
| Clear-Site-Data | `Clear-Site-Data: "cache", "storage"` on `/signed-out`, without `"cookies"` (D5; `app/signed-out/route.ts#Clear-Site-Data`). | After sign-out, cached pages and local and session storage stay in the browser. The full page load to `/signed-out` still drops the page's memory, and Clerk's sign-out still ends the session. | No warning; detail in `docs/security/sessions.md#Ending a session`. |
| SameSite cookies | Clerk sets them: `__session` is `SameSite=Lax` and `__client_uat` is `SameSite=Strict` on LendLoop's origin (read from a saved E2E session, 2026-12-03). | The cookies also go with requests other sites start. Server actions still refuse them: Next compares the `Origin` and `Host` headers and aborts on a mismatch (`node_modules/next/dist/docs/01-app/02-guides/data-security.md#Server Actions in Next.js also compare the`). Convex calls carry the token as a bearer value, not a cookie. | No warning. |

The baseline headers are asserted on every page in `tests/e2e/headers.spec.ts#baseline security headers on /`, and on refusals and 404s in the tests beside it.
