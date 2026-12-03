// The ASVS 5.0 matrix (spec §7): every requirement classified for LendLoop. tests/unit/asvs-matrix.test.ts checks each
// row and renders docs/security/asvs-matrix.md from it. Authoring rules: owned only after seeing the control in the
// cited file; inherited needs a spike probe or a vendor doc URL; partial coverage is gap, saying what is covered and
// where the rest is tracked; N/A only when the feature is absent.
//
// Scope for V3 and V4: LendLoop's responses are the Next.js app's and the Convex backend's (its API and WebSocket, and
// the /n8n/* HTTP actions). Clerk's hosted pages and Frontend API are Clerk's; its cookies count, because they are set
// on LendLoop's origin. A conditional requirement whose condition is false here is N/A, and the reason says why.
export type Status = "owned" | "inherited" | "gap" | "N/A";
export type Row = { status: Status; reason: string; evidence: string[] }; // evidence: "path#needle" | "path" | "https://…"

export const MATRIX: Record<string, Row> = {
  // V1 Encoding and Sanitization
  "1.1.1": {
    status: "owned",
    reason:
      "Input is decoded and normalized once, before any check: n8n bodies are UTF-8-decoded (fatal) and JSON-parsed once, cleanText applies NFC before its length and character checks, and hasLink's NFKC pass works only on a copy used for matching.",
    evidence: [
      "convex/lib/functions.ts#fatal: true",
      "convex/lib/validation.ts#s.normalize(\"NFC\")",
      "tests/unit/validation.test.ts#length measured after trim and NFC",
    ],
  },
  "1.1.2": {
    status: "owned",
    reason:
      "Encoding happens at the point of output, for its interpreter: React escapes at render, n8n's Compose strips CR and LF as it builds each email, the log encoder escapes as it writes each line, and JSON is built with JSON.stringify.",
    evidence: [
      "convex/lib/log.ts#The single log encoder",
      "n8n/workflows/lendloop-notify.json#CR and LF are stripped from every",
      "eslint.config.mjs#dangerouslySetInnerHTML is banned",
    ],
  },
  "1.2.1": {
    status: "owned",
    reason:
      "HTML comes only from React, which escapes text and attributes, and lint bans dangerouslySetInnerHTML; the one hand-written page (/signed-out) holds no data; response headers carry fixed values or numbers; emails are plain text.",
    evidence: [
      "eslint.config.mjs#dangerouslySetInnerHTML is banned",
      "app/signed-out/route.ts#const HTML",
      "tests/unit/workflow-exports.test.ts#every Send Email is plain text from LendLoop",
    ],
  },
  "1.2.2": {
    status: "owned",
    reason:
      "No URL is built from user input: links are fixed paths, the one outbound URL is a checked env value (http, host n8n, no credentials, query or fragment), and user text is never made into a link, so no javascript: or data: URL can appear.",
    evidence: [
      "convex/lib/outbox.ts#export function webhookUrl",
      "tests/unit/outbox-backoff.test.ts#describe(\"webhookUrl\"",
      "app/(signed-in)/layout.tsx#const LINKS",
    ],
  },
  "1.2.3": {
    status: "owned",
    reason:
      "JSON is built only with JSON.stringify (HTTP replies, signed bodies, log lines), and no JavaScript is built from data: lint bans eval and new Function.",
    evidence: [
      "convex/lib/signing.ts#JSON.stringify({ ...env, ...payload })",
      "convex/lib/functions.ts#new Response(JSON.stringify(body)",
      "eslint.config.mjs#\"no-new-func\": \"error\"",
    ],
  },
  "1.2.4": {
    status: "owned",
    reason:
      "Convex has no query language: every read is a typed builder call (withIndex, eq, filter) that takes values as arguments, so no input is ever parsed as query syntax.",
    evidence: ["convex/loans.ts#withIndex(\"by_tool_status_end\"", "convex/tools.ts#withIndex(\"by_category\""],
  },
  "1.2.5": {
    status: "owned",
    reason:
      "No LendLoop runtime code runs an OS command (Convex runs in isolates, the Next server spawns nothing), n8n's Code nodes may require only crypto, and the operator scripts take no arguments, read only the operator's .env, pattern-check the keys and pipe Convex env values on stdin.",
    evidence: [
      "infra/n8n/n8n-task-runners.json#\"NODE_FUNCTION_ALLOW_BUILTIN\": \"crypto\"",
      "tests/unit/workflow-exports.test.ts#every Code node is JavaScript and requires nothing but crypto",
      "scripts/setup-automation.sh#each piped on stdin (never in argv)",
    ],
  },
  "1.2.6": { status: "N/A", reason: "No LDAP anywhere: users authenticate through Clerk and data lives in Convex.", evidence: [] },
  "1.2.7": { status: "N/A", reason: "No XPath or XML processing anywhere.", evidence: [] },
  "1.2.8": { status: "N/A", reason: "No LaTeX processor anywhere.", evidence: [] },
  "1.2.9": {
    status: "owned",
    reason:
      "No regular expression is built from data: every pattern in convex/, lib/ and the n8n Code nodes is a literal, and the one built at runtime (the log encoder's) joins constants only.",
    evidence: ["convex/lib/log.ts#const UNSAFE = new RegExp"],
  },
  "1.2.10": { status: "N/A", reason: "LendLoop exports no CSV or spreadsheet.", evidence: [] },
  "1.3.1": {
    status: "N/A",
    reason:
      "No HTML input: every user field (names, descriptions, reasons) is plain text, shown as React text and emailed as plain text; there is no WYSIWYG editor.",
    evidence: [],
  },
  "1.3.2": {
    status: "owned",
    reason:
      "Lint bans eval and new Function, the production CSP has no 'unsafe-eval' (asserted; only next dev adds it), and n8n's operator-written Code nodes run in a runner started with --disallow-code-generation-from-strings and treat payload values as data.",
    evidence: [
      "eslint.config.mjs#\"no-eval\": \"error\"",
      "tests/e2e/headers.spec.ts#not.toContain(\"'unsafe-eval'\")",
      "infra/n8n/n8n-task-runners.json#--disallow-code-generation-from-strings",
    ],
  },
  "1.3.3": {
    status: "owned",
    reason:
      "Text bound for risky sinks is restricted first: stored text refuses control, bidi and zero-width characters within length caps; emails strip CR and LF; log lines escape the same set and stop at 500 code points.",
    evidence: [
      "convex/lib/validation.ts#export const FORBIDDEN",
      "convex/lib/log.ts#MAX_CODE_POINTS = 500",
      "tests/unit/validation.test.ts#rejects bidi controls",
    ],
  },
  "1.3.4": { status: "N/A", reason: "No SVG or any other file is accepted from users; the only SVGs are the app's own in public/.", evidence: [] },
  "1.3.5": {
    status: "N/A",
    reason: "No user content is interpreted as Markdown, CSS, BBCode or a template: it renders as React text and goes into plain-text email.",
    evidence: [],
  },
  "1.3.6": {
    status: "owned",
    reason:
      "No user input reaches a URL: Convex's one outbound fetch targets a checked env value (http, host n8n, any port, no credentials, query or fragment) and refuses redirects; n8n calls only fixed Convex /n8n/ URLs, redirects off.",
    evidence: [
      "convex/lib/outbox.ts#export function webhookUrl",
      "convex/outbox.ts#redirect: \"manual\"",
      "tests/unit/workflow-exports.test.ts#never follows redirects",
    ],
  },
  "1.3.7": {
    status: "owned",
    reason:
      "No template is built from input: n8n's Compose fills fixed per-kind strings in a Code node, and Send Email takes the result through one fixed expression; the web tier renders React components, not templates.",
    evidence: [
      "n8n/workflows/lendloop-notify.json#const TEMPLATES",
      "tests/unit/workflow-exports.test.ts#has a plain-text template for each of the 9 kinds",
    ],
  },
  "1.3.8": { status: "N/A", reason: "No JNDI: nothing LendLoop runs is Java.", evidence: [] },
  "1.3.9": { status: "N/A", reason: "No memcache: Convex is LendLoop's only data store.", evidence: [] },
  "1.3.10": {
    status: "owned",
    reason:
      "Log lines are built with JSON.stringify and passed to console as one argument, which the console standard prints without format substitution; nothing else formats strings printf-style.",
    evidence: ["convex/lib/log.ts#One JSON line per call", "https://console.spec.whatwg.org/#logger"],
  },
  "1.3.11": {
    status: "owned",
    reason:
      "A recipient must be one address with no list or header syntax; every interpolated value has CR and LF stripped before it reaches a header or body, and Verify refuses control characters; emails are plain text.",
    evidence: [
      "convex/lib/email.ts#export const SINGLE_ADDRESS",
      "n8n/workflows/lendloop-notify.json#CR and LF are stripped from every",
      "tests/unit/workflow-exports.test.ts#strips CR and LF from every interpolated value",
    ],
  },
  "1.3.12": {
    status: "owned",
    reason:
      "Patterns run on untrusted input (hasLink, the address rule, the envelope checks) have no ambiguous nested quantifiers, and inputs are length-capped before matching: names at 80 code points, addresses at 254, n8n bodies at 16 KiB.",
    evidence: ["convex/lib/validation.ts#const LINK", "convex/lib/email.ts#v.length <= 254", "convex/lib/signing.ts#MAX_BODY_BYTES = 16384"],
  },
  "1.4.1": { status: "N/A", reason: "No unmanaged code: LendLoop is TypeScript on managed runtimes (Node for Next and n8n, Convex's V8 isolates).", evidence: [] },
  "1.4.2": {
    status: "owned",
    reason:
      "Numbers from callers are range-checked integers: n8n's attempt must be an integer from 1 to 6, page sizes are truncated and clamped to 1-50, and dates travel as validated ISO strings, not arithmetic on raw input.",
    evidence: [
      "convex/lib/routeFields.ts#Number.isInteger(v)",
      "convex/lib/domain.ts#export const clampPage",
      "tests/convex/loans.test.ts#page size is clamped to 1..50",
    ],
  },
  "1.4.3": { status: "N/A", reason: "No unmanaged code: memory is managed by the JavaScript runtimes, so there are no pointers to free.", evidence: [] },
  "1.5.1": { status: "N/A", reason: "No XML is parsed anywhere: what LendLoop reads is JSON, Convex function arguments or plain text.", evidence: [] },
  "1.5.2": {
    status: "owned",
    reason:
      "Untrusted data is only deserialized with JSON.parse into plain values, then held to a field allow-list that refuses unknown keys, __proto__ included; Convex validators refuse unknown argument fields.",
    evidence: [
      "convex/lib/signing.ts#no __proto__ assignment",
      "tests/unit/signing.test.ts#__proto__ and constructor in the payload are unknown_field",
      "tests/e2e/flows.spec.ts#unknown extra fields are rejected by the validator",
    ],
  },
  "1.5.3": {
    status: "owned",
    reason:
      "Convex and n8n parse the same signed bytes as UTF-8 JSON with the same field rules (tests hold n8n's Verify to parseSigned, duplicate keys included); hasLink reads names the way URL parsers do (NFKC, ignorables dropped).",
    evidence: [
      "tests/unit/workflow-exports.test.ts#envelope and payload: Verify agrees with parseSigned",
      "tests/unit/signing.test.ts#duplicate JSON keys collapse to the last value",
    ],
  },

  // V2 Validation and Business Logic
  "2.1.1": {
    status: "owned",
    reason:
      "The rules are written down by kind: lengths in spec §6.2, the category and condition values and the character rules in the Layer 0–1 plan, the date, reason and page-size rules in authorization.md, and the email address rule in README §8 (from email.ts).",
    evidence: [
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#Length limits: name 1–80, description ≤ 500",
      "docs/superpowers/plans/2026-12-01-lendloop-layer0-1.md#**Categories** (fixed list)",
      "docs/superpowers/plans/2026-12-01-lendloop-layer0-1.md#Hostile or odd text in tool names",
      "docs/security/authorization.md#Dates are validated (start today to 90 days ahead, at most 30 days)",
      "README.md#accepts exactly one plain mailbox",
      "convex/lib/email.ts#SINGLE_ADDRESS",
    ],
  },
  "2.1.2": {
    status: "owned",
    reason:
      "authorization.md defines how combined items must agree: start today to 90 days ahead, at most 30 days, no overlap with a booked loan or the borrower's own request, and no borrowing one's own tool.",
    evidence: ["docs/security/authorization.md#an overlapping requested loan by the same borrower on the tool is CONFLICT"],
  },
  "2.1.3": {
    status: "owned",
    reason:
      "README §8 documents the limits per user (the mutation buckets) and global (the / limit per IP, the n8n alarm bucket, retention and overdue-list caps); spec §6.6 adds the outbox and expiry caps per run.",
    evidence: [
      "README.md#Rate limits** (ASVS 2.4.1, 2.4.2)",
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#Per-run caps: outbox sweep 25 rows a minute",
    ],
  },
  "2.2.1": {
    status: "owned",
    reason:
      "All input is checked positively (Convex validators, enum allow-lists, cleanText's NFC, length and control, bidi and zero-width rules, the date window, n8n field lists), and by D3 (approved) soft hyphen, tag and variation-selector characters stay storable while hasLink drops them before matching.",
    evidence: [
      "convex/lib/validation.ts#export function validateToolInput",
      "convex/lib/routeFields.ts#strict positive checks",
      "convex/lib/validation.ts#Default_Ignorable_Code_Point",
      "tests/unit/validation.test.ts#a soft hyphen inside the TLD",
      "tests/unit/validation.test.ts#a supplementary variation selector inside the TLD",
    ],
  },
  "2.2.2": {
    status: "owned",
    reason:
      "Every rule runs server-side, in the Convex functions (and again in n8n's Verify); the forms' checks are for usability only, and E2E tests call the Convex API directly to show the server refuses bad input.",
    evidence: [
      "convex/tools.ts#validateToolInput",
      "tests/e2e/flows.spec.ts#request dates outside the limits are rejected",
      "tests/e2e/flows.spec.ts#non-owner cannot edit through the API",
    ],
  },
  "2.2.3": {
    status: "owned",
    reason:
      "Related items are checked together: start from today to 90 days ahead, end not before start, at most 30 days; a request may not overlap the borrower's own request or a booked loan, nor target the caller's own tool.",
    evidence: [
      "convex/lib/validation.ts#export function validateLoanDates",
      "tests/unit/validation.test.ts#end before start fails",
      "tests/convex/loans.test.ts#duplicate overlapping request by same borrower returns CONFLICT",
    ],
  },
  "2.3.1": {
    status: "owned",
    reason:
      "Loans move only along the state machine: each action checks the current status (approve only a requested loan, return only an approved one that has started), and a test runs every action on every status for every role.",
    evidence: ["convex/loans.ts#cannot approve a ${loan.status} loan", "tests/convex/loans.test.ts#covers 5 actions × 6 statuses × 4 roles"],
  },
  "2.3.2": {
    status: "owned",
    reason:
      "The documented limits are the enforced ones: README's buckets are RATE_LIMITS in limits.ts, applied by the wrappers, and the loan limits come from one LIMITS object; tests hit each bucket at its edge.",
    evidence: [
      "convex/lib/limits.ts#export const RATE_LIMITS",
      "convex/lib/domain.ts#loanMaxDays: 30",
      "tests/convex/limits.test.ts#an hour pass; the next is RATE_LIMITED with no audit row and no write",
    ],
  },
  "2.3.3": {
    status: "owned",
    reason:
      "Every action is one Convex mutation whose check, writes, outbox row and audit row commit or roll back together (Convex transactions); only the Clerk ban after a suspension is a separate, retryable step, and the Convex flag alone already locks the user out.",
    evidence: [
      "convex/lib/functions.ts#always rethrow: the transaction must roll back",
      "https://docs.convex.dev/functions/mutation-functions",
      "tests/convex/limits.test.ts#a limiter failure fails closed: the call throws, writes nothing",
    ],
  },
  "2.3.4": {
    status: "owned",
    reason:
      "Approve re-reads overlapping approved loans in the transaction that writes, and Convex's serializable transactions re-run a conflicting one, so a tool can't be booked twice; an E2E test races two approvals and exactly one wins.",
    evidence: [
      "convex/loans.ts#ASVS 2.3.4",
      "https://docs.convex.dev/database/advanced/occ",
      "tests/e2e/flows.spec.ts#concurrent approvals: exactly one wins",
    ],
  },
  "2.3.5": {
    status: "N/A",
    reason: "No high-value flow: loans move no money, and role grants are operator-only and out-of-band (spec §7).",
    evidence: ["docs/superpowers/specs/2026-12-01-lendloop-design.md#2.3.5 (multi-user approval). Judged N/A"],
  },
  "2.4.1": {
    status: "gap",
    reason:
      "Every user and admin mutation is limited per user and / per client IP, but queries are not (tools.listPublic is callable directly on Convex with no per-IP limit), nor is /n8n/*, public on hosted Convex (R47: an edge per-source limit), both tracked in the production note.",
    evidence: [
      "convex/lib/limits.ts#export const RATE_LIMITS",
      "lib/publicLimit.ts#shortcut: in-memory, per process",
      "tests/convex/limits.test.ts#serviceMutation, systemMutation, operatorMutation and queries never call the limiter",
      "README.md#on hosted Convex put a per-source limit at the edge",
    ],
  },
  "2.4.2": {
    status: "gap",
    reason:
      "Every user and admin mutation shares a humanTiming bucket (one a second after a burst of 10), so up to 10 near-instant submissions pass with no minimum interval between them, tracked in Layer 4 (a minimum interval, or an owner acceptance).",
    evidence: [
      "convex/lib/limits.ts#humanTiming: { kind: \"token bucket\", rate: 60, period: MINUTE, capacity: 10 }",
      "docs/superpowers/plans/2026-12-02-lendloop-layer2.md#10 in a burst are ok, the 11th is denied",
    ],
  },

  // V3 Web Frontend Security
  "3.1.1": {
    status: "gap",
    reason:
      "No document yet states the browser features LendLoop expects (HTTPS, HSTS, a nonce CSP, COOP, CORP) or what happens without them, though the headers exist (3.4.x); the statement is tracked in Layer 4.",
    evidence: [],
  },
  "3.2.1": {
    status: "gap",
    reason:
      "Responses the proxy skips carry a CSP with script-src 'none' (asserted for a JS chunk, /favicon.ico and the HTML 404; public SVGs only by the same /(.*) rule), but Convex's API and /n8n/* JSON have no nosniff, sandbox or Sec-Fetch check: Layer 4 (routes), production note (Convex's API).",
    evidence: ["next.config.ts#script-src 'none'", "tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff"],
  },
  "3.2.2": {
    status: "owned",
    reason: "User text is rendered only as React text nodes, which escape it, never as HTML: lint bans dangerouslySetInnerHTML, and no code writes innerHTML.",
    evidence: ["eslint.config.mjs#dangerouslySetInnerHTML is banned", "app/page.tsx#{t.name}"],
  },
  "3.2.3": {
    status: "owned",
    reason:
      "LendLoop's code is strict TypeScript in ES modules with no globals, never looks up document or window properties by name, and user text can't create elements (3.2.2), so there is no attacker-named element to clobber with.",
    evidence: ["tsconfig.json#\"strict\": true", "eslint.config.mjs#dangerouslySetInnerHTML is banned"],
  },
  "3.3.1": {
    status: "gap",
    reason:
      "Clerk sets the cookies, and on the dev instance over http __session and __client_uat lack Secure and use no __Host- or __Secure- prefix (P7); a production instance's values are unverified and tracked in the production note.",
    evidence: ["docs/spike/layer0-results.md#P7"],
  },
  "3.3.2": {
    status: "inherited",
    reason:
      "Clerk sets every cookie on LendLoop's origin (the app sets none): __session SameSite=Lax, which sign-in redirects need, and __client_uat Strict, as observed on the dev instance (P7); a production instance was not probed.",
    evidence: ["docs/spike/layer0-results.md#P7"],
  },
  "3.3.3": {
    status: "gap",
    reason:
      "No cookie uses the __Host- prefix on the dev instance (P7) and Clerk names its cookies itself; whether a production instance does is unverified and tracked in the production note.",
    evidence: ["docs/spike/layer0-results.md#No cookie uses a"],
  },
  "3.3.4": {
    status: "gap",
    reason:
      "__session is script-readable by Clerk's design (P7) and the same token goes to Convex as a bearer value, with its 60 s lifetime (P17) as the compensating control, a gap accepted with the choice of Clerk, which owns the cookies (spec §6.9).",
    evidence: [
      "docs/spike/layer0-results.md#P7",
      "docs/spike/layer0-results.md#P17",
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#any shortfall against 3.3.x is listed as **inherited/gap**",
    ],
  },
  "3.3.5": {
    status: "gap",
    reason:
      "LendLoop's code writes no cookie, and Clerk's largest, __session, measured about 1,000 bytes for the E2E users on the dev instance, but its name and email claims were not measured at their maximum (inherited, unverified), so the check is tracked in the production note.",
    evidence: [],
  },
  "3.4.1": {
    status: "gap",
    reason:
      "next.config.ts sets max-age=31536000; includeSubDomains for every Next.js response (asserted on pages, 404s and redirects; a no-op over plain http), but Convex's API and /n8n/* responses send none and a production Convex host's HSTS is unverified, tracked in the production note.",
    evidence: ["next.config.ts#max-age=31536000; includeSubDomains", "tests/e2e/headers.spec.ts#baseline security headers on /"],
  },
  "3.4.2": {
    status: "gap",
    reason:
      "Next.js sends no Access-Control-Allow-Origin, but Convex's API reflects any Origin with credentials allowed (seen with curl on the local backend), mitigated because its calls carry a bearer JWT, not a cookie; tracked in the production note.",
    evidence: [],
  },
  "3.4.3": {
    status: "owned",
    reason:
      "Proxied responses get Clerk's strict policy (fresh nonce, 'strict-dynamic', object-src and base-uri 'none'; D2 accepts Clerk's hosts and inline styles), skipped documents allow no script, Chromium refuses injected script, and Convex's JSON needs none (not a document, and 3.4.3 doesn't say all).",
    evidence: [
      "proxy.ts#contentSecurityPolicy: { strict: true",
      "lib/csp.ts#\"base-uri\": [\"none\"]",
      "app/layout.tsx#dynamic",
      "tests/e2e/headers.spec.ts#each response gets its own nonce",
      "tests/e2e/headers.spec.ts#every script tag carries the response's nonce",
      "tests/e2e/csp.spec.ts#an injected inline script is refused and seen by the guard",
    ],
  },
  "3.4.4": {
    status: "gap",
    reason:
      "next.config.ts sets nosniff for every Next.js response (asserted on pages, redirects, static files and 404s), but Convex's API and /n8n/* responses carry none, tracked in Layer 4 (the routes' own headers) and the production note (Convex's API).",
    evidence: ["next.config.ts#X-Content-Type-Options", "tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff"],
  },
  "3.4.5": {
    status: "owned",
    reason:
      "next.config.ts sets Referrer-Policy: strict-origin-when-cross-origin for every Next.js response (asserted on pages, 404s and redirects), so cross-origin requests carry only the origin, and Convex's responses render no documents that could send a Referer.",
    evidence: ["next.config.ts#strict-origin-when-cross-origin", "tests/e2e/headers.spec.ts#baseline security headers on a 404 path"],
  },
  "3.4.6": {
    status: "gap",
    reason:
      "Every Next.js response carries frame-ancestors 'none', in Clerk's nonce policy or the fallback (asserted on pages, 404s, redirects and static files), but Convex's API and /n8n/* responses carry no CSP, tracked in Layer 4 (the routes) and the production note (Convex's API).",
    evidence: ["lib/csp.ts#\"frame-ancestors\": [\"none\"]", "next.config.ts#frame-ancestors 'none'", "tests/unit/csp.test.ts#sets the 3.4.3 and 3.4.6 floor"],
  },
  "3.4.7": {
    status: "gap",
    reason:
      "The CSP names no report-to or report-uri, so real browsers report no violations (E2E tests catch them with a guard, in Chromium only), and violation reporting is tracked in Layer 4.",
    evidence: ["tests/e2e/harness.ts#cspViolations"],
  },
  "3.4.8": {
    status: "owned",
    reason: "Every Next.js response, documents included, carries Cross-Origin-Opener-Policy: same-origin (asserted on pages, redirects and 404s), and Convex serves no documents.",
    evidence: ["next.config.ts#Cross-Origin-Opener-Policy", "tests/e2e/headers.spec.ts#cross-origin-opener-policy"],
  },
  "3.5.1": {
    status: "inherited",
    reason:
      "The only cookie-authenticated actions are Next server actions, which take POST only and abort when Origin and Host differ (Next docs); Convex calls carry the Clerk JWT explicitly, never a cookie, and /n8n/* needs an HMAC.",
    evidence: [
      "https://nextjs.org/docs/app/guides/data-security",
      "app/ConvexClientProvider.tsx#ConvexProviderWithClerk",
      "convex/lib/functions.ts#verifySignature(key, body",
    ],
  },
  "3.5.2": {
    status: "N/A",
    reason:
      "LendLoop does not rely on CORS preflight to stop cross-origin use: Convex answers any origin (3.4.2), and forgery is stopped by credentials a foreign page can't attach instead (3.5.1).",
    evidence: [],
  },
  "3.5.3": {
    status: "owned",
    reason:
      "State changes are POST or Convex WebSocket calls (the /n8n/* routes are POST only, server actions POST per Next's docs), and the one GET with an effect, /signed-out, only clears this browser's LendLoop cache and storage and signs no one out.",
    evidence: [
      "convex/http.ts#method: \"POST\"",
      "https://nextjs.org/docs/app/guides/data-security",
      "tests/e2e/signout.spec.ts#a visit to /signed-out while signed in does not sign the user out",
    ],
  },
  "3.5.4": {
    status: "gap",
    reason:
      "Locally the app, Convex, its dashboard, n8n and Mailpit share 127.0.0.1 and differ only by port, and cookies ignore ports (D5), so separate hostnames are a production setting tracked in the production note.",
    evidence: ["app/signed-out/route.ts#cookies aren't port-scoped"],
  },
  "3.5.5": {
    status: "N/A",
    reason: "LendLoop's code registers no message listener and receives no postMessage; Clerk's scripts handle their own messages.",
    evidence: [],
  },
  "3.5.6": {
    status: "N/A",
    reason: "No JSONP anywhere: Next serves pages and route handlers, Convex serves JSON over HTTP and a WebSocket, and the /n8n/* routes take POST JSON.",
    evidence: [],
  },
  "3.5.7": {
    status: "owned",
    reason:
      "Signed-in data reaches the browser only as Convex query results over the WebSocket, never in a script file; Next's JS files are static build output, and CORP same-origin stops another site loading any Next response as a script.",
    evidence: ["app/(signed-in)/layout.tsx#useQuery(api.users.me)", "next.config.ts#Cross-Origin-Resource-Policy"],
  },
  "3.5.8": {
    status: "owned",
    reason:
      "Cookie-authenticated responses are Next's, and each carries Cross-Origin-Resource-Policy: same-origin and frame-ancestors 'none' (asserted), while Convex answers only to an explicit bearer JWT, so no page can load its data on a user's behalf.",
    evidence: [
      "next.config.ts#Cross-Origin-Resource-Policy",
      "tests/e2e/headers.spec.ts#cross-origin-resource-policy",
      "app/ConvexClientProvider.tsx#ConvexProviderWithClerk",
    ],
  },
  "3.6.1": {
    status: "gap",
    reason:
      "Clerk's scripts (clerk-js and its UI, by major-version tag) and its bot-protection challenge load from Clerk and Cloudflare without SRI, with no per-resource decision written down, tracked in Layer 4.",
    evidence: ["app/layout.tsx#<ClerkProvider"],
  },
  "3.7.1": {
    status: "owned",
    reason:
      "The client runs only current web platform code (React 19.3, Next 16.4, pinned, and Clerk's JS); no plugin technology such as Flash, applets or Silverlight is used, and the CSP sets object-src 'none'.",
    evidence: ["package.json#\"next\": \"16.4.6\"", "lib/csp.ts#\"object-src\": [\"none\"]"],
  },
  "3.7.2": {
    status: "owned",
    reason:
      "LendLoop redirects on its own only to its own paths or to its own Clerk sign-in host (auth.protect), and sign-in and sign-out return to fixed relative URLs; redirects on Clerk's hosted pages are Clerk's.",
    evidence: [
      "proxy.ts#await auth.protect()",
      "app/layout.tsx#afterSignOutUrl=\"/signed-out\"",
      "tests/e2e/headers.spec.ts#redirects to sign-in with no-store and baseline headers",
    ],
  },
  "3.7.3": {
    status: "N/A",
    reason: "LendLoop never sends a user to a URL outside its control: its only cross-host redirect is to its own Clerk sign-in, and user text is never made into a link.",
    evidence: [],
  },
  "3.7.4": {
    status: "gap",
    reason: "Preloading needs a production domain with HSTS on every subdomain and localhost can't be preloaded, so it is hosting-level and tracked in the production note.",
    evidence: [],
  },
  "3.7.5": {
    status: "gap",
    reason: "With no document stating what LendLoop expects of a browser (3.1.1) there is no documented behaviour to follow, and nothing warns a browser without CSP or COOP support; tracked in Layer 4.",
    evidence: [],
  },

  // V4 API and Web Service
  "4.1.1": {
    status: "gap",
    reason:
      "Next.js pages, /signed-out and the 429 send charset=utf-8 and JSON needs none (RFC 8259 defines no charset parameter), but public SVGs are served as image/svg+xml with no charset, and Convex's own API responses were not checked; tracked in Layer 4.",
    evidence: ["app/signed-out/route.ts#text/html; charset=utf-8", "public/next.svg"],
  },
  "4.1.2": {
    status: "gap",
    reason:
      "Locally everything is plain http with no redirects, and which endpoints redirect to HTTPS in production is a hosting setting (the Next host and Convex Cloud), tracked in the production note.",
    evidence: [],
  },
  "4.1.3": {
    status: "gap",
    reason:
      "The / limit keys on the first x-forwarded-for hop, which any client can set unless a proxy LendLoop controls overwrites it, and locally none does; tracked in the production note (carry 22).",
    evidence: ["lib/publicLimit.ts#x-forwarded-for is client-controlled", "tests/unit/public-limit.test.ts#without x-forwarded-for every request shares the"],
  },
  "4.1.4": {
    status: "gap",
    reason:
      "The /n8n/* routes take POST only (Convex answers other methods 404) and /signed-out answers 405 to all but GET, HEAD and OPTIONS, but Next pages render for POST, PUT, DELETE and PATCH (seen on next dev); tracked in Layer 4.",
    evidence: ["convex/http.ts#POST only", "app/signed-out/route.ts#export function GET"],
  },
  "4.1.5": {
    status: "gap",
    reason:
      "Convex and n8n sign every request to each other (HMAC-SHA256 over the raw body, a key per direction, nonce and time window), but the replies, such as /n8n/overdue's borrower list, are unsigned inside compose, tracked with the 12.3.x gap in the production note.",
    evidence: [
      "convex/lib/signing.ts#export async function verifySignature",
      "convex/lib/functions.ts#nothing touches the payload before the HMAC",
      "tests/unit/signing.test.ts#rejects a one-byte tamper",
    ],
  },
  "4.2.1": {
    status: "gap",
    reason:
      "Message framing is done by the platforms (Next's Node server, the Convex backend, n8n) and, in production, the hosting front, and none of their smuggling defences were verified (inherited, unverified); tracked in the production note.",
    evidence: [],
  },
  "4.2.2": {
    status: "gap",
    reason:
      "LendLoop never sets Content-Length or Transfer-Encoding itself, so responses and Convex's outbound fetch get their framing from the runtime, which was not verified (inherited, unverified); tracked in the production note.",
    evidence: [],
  },
  "4.2.3": {
    status: "gap",
    reason:
      "Locally every hop is HTTP/1.1, and HTTP/2 and 3 exist only at a production hosting front whose handling of connection-specific header fields is unverified (inherited, unverified); tracked in the production note.",
    evidence: [],
  },
  "4.2.4": {
    status: "gap",
    reason:
      "Locally every hop is HTTP/1.1, and HTTP/2 and 3 exist only at a production hosting front whose refusal of CR and LF in header fields is unverified (inherited, unverified); tracked in the production note.",
    evidence: [],
  },
  "4.2.5": {
    status: "owned",
    reason:
      "Every request LendLoop builds has a fixed URL, fixed header names with fixed-length values, and a body of length-capped fields, far below n8n's 64 KiB limit and Convex's 16 KiB route cap.",
    evidence: [
      "convex/lib/outbox.ts#export function webhookUrl",
      "convex/lib/signing.ts#MAX_BODY_BYTES = 16384",
      "tests/unit/n8n-payload-cap.test.ts#still accepts Convex's whole signed body",
    ],
  },
  "4.3.1": { status: "N/A", reason: "No GraphQL or other client-written query language: clients call fixed Convex functions.", evidence: [] },
  "4.3.2": { status: "N/A", reason: "No GraphQL.", evidence: [] },
  "4.4.1": {
    status: "gap",
    reason:
      "The Convex client's WebSocket is plain ws:// to self-hosted Convex locally (the CSP allows ws:// only for an http Convex URL), while Convex Cloud uses wss://, tracked in the production note.",
    evidence: ["lib/csp.ts#origin.replace(/^http/, \"ws\")", "tests/unit/csp.test.ts#wss://x.convex.cloud"],
  },
  "4.4.2": {
    status: "gap",
    reason:
      "Whether Convex's sync WebSocket checks Origin is unverified and its HTTP API reflects any Origin (3.4.2), though a foreign origin gains no user's access since auth is a JWT message, not a cookie; tracked in the production note.",
    evidence: [],
  },
  "4.4.3": {
    status: "N/A",
    reason: "No dedicated WebSocket token exists: the Convex client sends the same Clerk session JWT that Convex verifies on every call (ConvexProviderWithClerk, P5).",
    evidence: ["app/ConvexClientProvider.tsx#ConvexProviderWithClerk", "docs/spike/layer0-results.md#P5"],
  },
  "4.4.4": {
    status: "N/A",
    reason: "No dedicated WebSocket token exists to obtain: the WebSocket authenticates with the Clerk session JWT, which Clerk issues to the signed-in session (P5).",
    evidence: ["docs/spike/layer0-results.md#P5"],
  },

  // V5 File Handling: no file is accepted, stored or served from user data (spec §7).
  "5.1.1": { status: "N/A", reason: "LendLoop has no upload feature: no form, route or Convex function accepts a file.", evidence: [] },
  "5.2.1": { status: "N/A", reason: "No file is accepted anywhere: inputs are short text fields and dates.", evidence: [] },
  "5.2.2": { status: "N/A", reason: "No file is accepted anywhere, so there is no extension or content to check.", evidence: [] },
  "5.2.3": { status: "N/A", reason: "No compressed file is accepted or unpacked anywhere.", evidence: [] },
  "5.2.4": { status: "N/A", reason: "No file is stored for users: Convex file storage is unused.", evidence: [] },
  "5.2.5": { status: "N/A", reason: "No archive is accepted, so none can carry a symlink.", evidence: [] },
  "5.2.6": { status: "N/A", reason: "No image is accepted from users.", evidence: [] },
  "5.3.1": { status: "N/A", reason: "No uploaded or generated file is stored in a public folder: public/ holds only the app's own SVGs.", evidence: [] },
  "5.3.2": { status: "N/A", reason: "No file path is built from user data: LendLoop's server code does no file operations.", evidence: [] },
  "5.3.3": { status: "N/A", reason: "No server-side file processing or decompression.", evidence: [] },
  "5.4.1": { status: "N/A", reason: "No file is served for download, so no filename is taken from a user or set in Content-Disposition.", evidence: [] },
  "5.4.2": { status: "N/A", reason: "No file names are served: emails carry no attachments and responses no Content-Disposition.", evidence: [] },
  "5.4.3": { status: "N/A", reason: "No file from an untrusted source is stored or served.", evidence: [] },
};
