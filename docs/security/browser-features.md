# Browser security features

What LendLoop expects a browser to support (ASVS 3.1.1), and what LendLoop does when a browser lacks a feature (ASVS 3.7.5). Each requirement's classification is in `docs/security/asvs-matrix.md`.

LendLoop is built for current versions of Chrome, Edge, Firefox and Safari. It checks for one feature, CSP support, through two stand-in tests, and warns when either fails. A page can't detect the others, so for those this document states what is lost and LendLoop does not warn. LendLoop blocks no browser: a user-agent check is trivial to fake, and the person a missing feature puts at risk is the user, who can act on a warning.

## The one check: CSP support

**Why it matters.** LendLoop's CSP is Clerk's strict policy: a per-response nonce with `'strict-dynamic'`. Its `script-src` also keeps Clerk's own defaults: `'self'`, `'unsafe-inline'`, `https://js.stripe.com`, `https://*.js.stripe.com`, `https://maps.googleapis.com` and `https://*.protect.clerk.com` (`node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#DEFAULT_DIRECTIVES`; strict mode removes only `http:` and `https:`). A browser that supports `'strict-dynamic'` ignores every one of those entries, which is why D2 accepted them. Two kinds of older browser don't:

- **Nonces but no `'strict-dynamic'`.** The nonce still works, and it turns `'unsafe-inline'` off, but the host list applies. A script from any listed host runs, and `maps.googleapis.com` serves JSONP, a known way to run attacker-chosen script past a CSP host list. This is the hole the warning is mainly for. Safari 10–15.3 and Chrome 41–51 are such browsers. They have `SecurityPolicyViolationEvent`, so that test alone misses them.
- **CSP Level 1 only.** The browser ignores the nonce, so `'unsafe-inline'` lets an injected inline script run.

**The check.** No page can test for `'strict-dynamic'` itself, so every page renders `components/BrowserSupportBanner.tsx#SecurityPolicyViolationEvent`, which tests two stand-ins after hydration. The server renders nothing, so no inline script is needed. When either test fails, the page shows a `role="status"` warning at the top: "This browser is missing security features LendLoop relies on. Please use a current version of Chrome, Edge, Firefox or Safari." The page is not blocked, though a browser this old may not run Clerk's script at all.

The two stand-ins, with versions from MDN's browser compatibility data (fetched 2026-12-03):

| Test | Arrived in | What its absence says |
|---|---|---|
| `SecurityPolicyViolationEvent` | Chrome 41, Edge 15, Firefox 63, Safari 10 | The browser predates CSP violation reporting. |
| `structuredClone` | Chrome 98, Firefox 94, Safari 15.4 | `'strict-dynamic'` arrived in Chrome 52, Firefox 52 and Safari 15.4, so in each engine `structuredClone` came with it or later. Without `structuredClone`, `'strict-dynamic'` can't be assumed. |

**Limits of the stand-ins.**
- **False alarms.** Chrome 52–97 and Firefox 63–93 enforce `'strict-dynamic'` but have no `structuredClone`, so they get the warning although their CSP holds.
- **No proof of enforcement.**
  - It tests that features exist, not that the policy is enforced. A browser could ship `structuredClone` and still ignore `'strict-dynamic'`; per MDN, none of the major engines does.
  - A script that defined `structuredClone` would hide the warning. LendLoop defines none, and an attacker who can already run script has beaten the CSP anyway.
- **Other browsers.** Engines and embedded webviews outside the four above follow their own timelines.

Tested in `tests/e2e/csp.spec.ts#a browser without SecurityPolicyViolationEvent sees the warning; a current one doesn't` and `tests/e2e/csp.spec.ts#a browser without structuredClone sees the warning`. Each deletes the feature from the page before any script runs.

`window.crossOriginIsolated` is not a usable check: it is true only with both COOP and COEP, and LendLoop sends no COEP, so it is false in every browser.

## Feature by feature

| Feature | What LendLoop sends | What a browser without it loses | What LendLoop does |
|---|---|---|---|
| HTTPS | Production must serve LendLoop over HTTPS only; locally it is plain http on `localhost` (matrix 4.1.2, a hosting gap). | A network attacker can read and change every request, including the `__session` cookie, which is not `Secure` on the dev instance (`docs/security/sessions.md#SameSite=Lax`). | Every browser supports HTTPS; this is a deployment requirement, not a browser check. No warning. |
| HSTS | `Strict-Transport-Security: max-age=31536000; includeSubDomains`, no preload (`next.config.ts#Strict-Transport-Security`). Browsers ignore it over plain http. | A first visit, or one typed without `https://`, can be downgraded to http by a network attacker. | A page can't tell whether the browser kept the policy. No warning. |
| Content Security Policy | A per-response nonce with `'strict-dynamic'`, `object-src 'none'`, `base-uri 'none'` and `frame-ancestors 'none'` (`proxy.ts#contentSecurityPolicy: { strict: true`, `lib/csp.ts#frame-ancestors`). `X-Frame-Options: DENY` is sent too, for framing (`next.config.ts#X-Frame-Options`). | Without CSP, an injected script runs. Without `'strict-dynamic'`, the host list Clerk's defaults keep applies, including `maps.googleapis.com`'s JSONP. With CSP Level 1 only, the `'unsafe-inline'` those defaults keep lets an injected inline script run (see above). | The warning above, from two stand-in tests with the limits stated there. |
| COOP | `Cross-Origin-Opener-Policy: same-origin` (`next.config.ts#Cross-Origin-Opener-Policy`). | A page that opens LendLoop, or that LendLoop opens, keeps a reference to its window, which allows tab-nabbing and cross-site leaks through that reference. | No warning. |
| CORP | `Cross-Origin-Resource-Policy: same-origin` (`next.config.ts#Cross-Origin-Resource-Policy`). | Another site can load LendLoop's responses into its own page as images or scripts, which side-channel attacks such as Spectre can read. | No warning. |
| Clear-Site-Data | `Clear-Site-Data: "cache", "storage"` on `/signed-out`, without `"cookies"` (D5; `app/signed-out/route.ts#Clear-Site-Data`). | After sign-out, cached pages and local and session storage stay in the browser. The full page load to `/signed-out` still drops the page's memory, and Clerk's sign-out still ends the session. | No warning; detail in `docs/security/sessions.md#Ending a session`. |
| SameSite cookies | Clerk sets them: `__session` is `SameSite=Lax` and `__client_uat` is `SameSite=Strict` on LendLoop's origin (read from a saved E2E session, 2026-12-03). | The cookies also go with requests other sites start. A server action still can't be triggered from another site. `proxy.ts` takes a POST only with a `Next-Action` header, which a cross-site form can't set (`proxy.ts#req.headers.has("next-action")`). A cross-site script that sets it must pass a CORS preflight first, and the proxy answers that `OPTIONS` with no `Access-Control-Allow-*` headers, so the browser never sends the POST. Next's own `Origin`/`Host` comparison (`node_modules/next/dist/docs/01-app/02-guides/data-security.md#Server Actions in Next.js also compare the`) lets through a request with no `Origin`, so it is a third layer, not the main one. Convex calls carry the token as a bearer value, not a cookie. | No warning. |

The baseline headers are asserted on every page in `tests/e2e/headers.spec.ts#baseline security headers on /`, and on refusals and 404s in the tests beside it.
