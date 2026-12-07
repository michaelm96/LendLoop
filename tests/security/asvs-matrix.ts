// The ASVS 5.0 matrix (spec §7): every requirement classified for LendLoop. tests/unit/asvs-matrix.test.ts checks each
// row and renders docs/security/asvs-matrix.md from it. Authoring rules: owned only after seeing the control in the
// cited file; inherited needs a spike probe or a vendor doc URL; partial coverage is gap, saying what is covered and
// where the rest is tracked; N/A only when the feature is absent.
//
// Scope for V3 and V4: LendLoop's responses are the Next.js app's and the Convex backend's (its API and WebSocket, and
// the /n8n/* HTTP actions). Clerk's hosted pages and Frontend API are Clerk's; its cookies count, because they are set
// on LendLoop's origin. A conditional requirement whose condition is false here is N/A, and the reason says why.
export type Status = "owned" | "inherited" | "gap" | "N/A";
// A gap's primary cause, the first that applies: app (a change in this repo closes some of it), unverified (a probe or
// test written here would settle it), vendor (Clerk, Convex, n8n, Next.js, Mailpit or Postgres), hosting (production).
export type Cause = "app" | "unverified" | "vendor" | "hosting";
export type Row = { status: Status; reason: string; evidence: string[]; cause?: Cause }; // evidence: "path#needle" | "path" | "https://…"

// Vendor sources for V6–V10, each fetched on 2026-12-03 to confirm the claim it backs. Source files are pinned to a
// commit; the self-hosted Convex image and the Clerk UI build the app loads were not matched to those commits, so a
// reason citing source says so, and no owned or inherited row rests on source alone.
const CONVEX_AUTH_SRC =
  "https://github.com/get-convex/convex-backend/blob/d7c94a24a1a0ddfe5ab45b77df7338f24ffe30aa/crates/authentication/src/lib.rs";
const OIDC_VERIFIER_SRC =
  "https://github.com/ramosbugs/openidconnect-rs/blob/b83c7e2d0ed177f6126ae6c60dbda23e1b5bf51b/src/verification/mod.rs";
const CONVEX_IDENTITY = "https://docs.convex.dev/auth/functions-auth";
const CONVEX_CUSTOM_AUTH = "https://docs.convex.dev/auth/advanced/custom-auth";
const CLERK_PASSWORD_FORM_SRC =
  "https://github.com/clerk/javascript/blob/63864a8a9262f24b15bd4626b1a49f1dbab83989/packages/ui/src/components/UserProfile/PasswordForm.tsx";
const CLERK_HOW = "https://clerk.com/docs/guides/how-clerk-works/overview";
const CLERK_FIXATION = "https://clerk.com/docs/guides/secure/best-practices/fixation-protection";
const CLERK_SESSION_OPTIONS = "https://clerk.com/docs/guides/secure/session-options";
const CLERK_REVERIFICATION = "https://clerk.com/docs/guides/secure/reverification";
const CLERK_PASSWORDS = "https://clerk.com/docs/guides/secure/password-protection-and-rules";
const CLERK_LOCKOUT = "https://clerk.com/docs/guides/secure/user-lockout";
const CLERK_ENUMERATION = "https://clerk.com/docs/guides/secure/user-enumeration-protection";
const CLERK_LINKING = "https://clerk.com/docs/guides/configure/auth-strategies/social-connections/account-linking";
const CLERK_SOCIAL = "https://clerk.com/docs/nextjs/guides/configure/auth-strategies/social-connections/overview";
const CLERK_MFA_RECOVERY = "https://clerk.com/docs/guides/secure/mfa-recovery";
const CLERK_USER = "https://clerk.com/docs/js-frontend/reference/objects/user";
const CLERK_USER_BUTTON = "https://clerk.com/docs/nextjs/reference/components/user/user-button";
const CLERK_UPDATE_USER = "https://clerk.com/docs/reference/backend/user/update-user";
const CLERK_NEW_DEVICE = "https://clerk.com/docs/guides/secure/best-practices/unauthorized-sign-in";
const CLERK_CODES = "https://clerk.com/docs/guides/configure/auth-strategies/sign-up-sign-in-options";
const CLERK_FAPI_ERRORS = "https://clerk.com/docs/guides/development/errors/frontend-api";
const NIST_800_63B = "https://pages.nist.gov/800-63-4/sp800-63b.html";
// C9: probes of Clerk's behaviour on the dev instance (E2E, 2026-12-04), cited by test title; write-up in sessions.md.
const PROBES = "tests/e2e/clerk-probes.spec.ts";
const ACCOUNT_PAGE = "tests/e2e/account-page.spec.ts";
const C9 = "docs/security/sessions.md#Clerk probes (C9)";

// Needles used by several V6–V10 rows.
const FIRST_FACTORS = "docs/spike/layer0-results.md#first_factors: [oauth_google, password, reset_password_email_code, ticket]";
const SECOND_FACTORS = "docs/spike/layer0-results.md#second_factors: [backup_code, totp]";
const PASSWORD_POLICY = "docs/spike/layer0-results.md#password minimum 15 characters, with HIBP";
const AUD_CONVEX = "convex/auth.config.ts#applicationID: \"convex\"";
const FORGED = "tests/integration/auth-probes.int.test.ts#every forged token is refused while a real token is accepted";
const FACTOR_CLAIM_TODO = "tasks/todo.md#Left: try a scalar second-factor claim";
const NOT_AS = "docs/superpowers/specs/2026-12-01-lendloop-design.md#V10.4 and 10.6 (we're not an authorization server or OpenID provider)";
const ADAPTIVE_GAP = "docs/superpowers/specs/2026-12-01-lendloop-design.md#Adaptive or contextual controls (8.1.3, 8.1.4, 8.2.4)";

// Sources and needles used by several V11–V13 rows. Algorithm ratings come from ASVS 5.0 Appendix C at the 5.0.0 release tag.
const APPENDIX_C = "https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x92-Appendix-C_Cryptography.md";
const N8N_KEY_DOC = "https://docs.n8n.io/hosting/configuration/configuration-examples/encryption-key/";
const N8N_ROTATE_DOC = "https://docs.n8n.io/deploy/host-n8n/configure-n8n/security/rotate-encryption-keys";
const PG_IMAGE_DOC = "https://github.com/docker-library/docs/blob/master/postgres/content.md";
const SPEC = "docs/superpowers/specs/2026-12-01-lendloop-design.md";
const INV = "docs/security/crypto-inventory.md";
const SECRETS = "docs/security/secrets-and-rotation.md";
const INV_RS256 = `${INV}#RS256, that is RSASSA-PKCS1-v1_5 with SHA-256, with one 2048-bit RSA key`;
const INV_GCM = `${INV}#HKDF-SHA256 derives that record's key and IV from a data encryption key (DEK)`;
const INV_CBC = `${INV}#whose key and IV come from MD5 over the key and a salt and which has no MAC`;
const INV_CONVEX = `${INV}#Whatever else Convex derives from the secret, and with which cipher or MAC, is undocumented`;
const INV_CARRY19 = `${INV}#crosses compose as plain, unsigned HTTP (carry 19)`;
const OBSERVED = `${INV}#Observed on the running stack (2026-12-03)`;
// Closure task C6's compose layout, observed on a throwaway project built from this compose file (owner decision D13);
// the owner's running stack keeps the older layout until scripts/migrate-c6.sh runs.
const OBSERVED_C6 = `${INV}#Observed on a throwaway stack built from this compose file (2026-12-03)`;
const C6_PINS = "tests/unit/compose-retention.test.ts";
// Closure task C6b's layout (n8n behind a proxy, no route out, compose secret files), observed on a throwaway project
// moved to it from C6's layout with scripts/gen-secrets.sh --add-missing and docker compose up -d.
const OBSERVED_C6B = `${INV}#Observed on a throwaway stack moved to closure task C6b's layout (2026-12-04)`;
const N8N_PROXY_PINS = `${C6_PINS}#the Caddyfile: a 404 for /api, no-store on /rest`;
const N8N_NO_ROUTE = `${C6_PINS}#every network n8n joins is internal: no default network, no route out`;
const CURSOR = "convex/lib/domain.ts#export const clampPage";
const KEY_ROTATION = "tasks/todo.md#- [ ] Key rotation";
const CADDY = "tasks/todo.md#Optional: TLS between services inside compose (Caddy internal CA)";
const TLS_INSIDE = `${SPEC}#12.3.x (TLS between services inside compose)`;
// Owner decision recorded in spec §9; the closure plan rules 12.3.1, 12.3.3, 12.3.4 and 12.3.5 accepted, cause hosting.
const TLS_ACCEPTED = `${SPEC}#Internal TLS (12.3.1) is listed as a gap at submission.`;

// Docs and needles used by several V14–V17 rows.
const DC = "docs/security/data-classification.md";
const LOGS = "docs/security/logging-inventory.md";
const RISKY = "docs/security/risky-components.md";
const NO_DTO_EMAIL = "convex/lib/dto.ts#Email is in no DTO";
const NO_PII_LOGS = "tests/convex/outbox.test.ts#success, failure, skip, 502, timeout and config paths never log an email or a display name";
const LOG_AT = "convex/lib/log.ts#const at = new Date().toISOString();";
const CONVEX_ECHO = `${LOGS}#outside LendLoop's encoder`;
const ROLLBACK = "convex/lib/functions.ts#always rethrow: the transaction must roll back";
const GENERIC_N8N = "tests/convex/n8n-routes.test.ts#the generic body, one reject line, nothing written";
const NO_WEBRTC = `${SPEC}#V17 (no WebRTC)`;
const webrtc = (what: string): Row => ({ status: "N/A", reason: `LendLoop has no WebRTC (spec §7), so there is no ${what}.`, evidence: [NO_WEBRTC] });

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
      "No LendLoop runtime code runs an OS command (Convex runs in isolates, the Next server spawns nothing), n8n's Code nodes may require only crypto, and the operator scripts take only fixed flags, matched literally, read files under secrets/, pattern-check the keys and pipe Convex env values on stdin.",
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
  "1.3.4": { status: "N/A", reason: "No SVG or any other file is accepted from users, and the app serves no SVG.", evidence: [] },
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
    cause: "hosting",
    reason:
      "User and admin mutations are limited per user and / per client IP, but queries, tools.listPublic among them (callable directly on Convex), and /n8n/* (public on hosted Convex, R47) are not: D15 declined (owner decision 2026-12-03), so an edge per-source limit closes it; production note.",
    evidence: [
      "convex/lib/limits.ts#export const RATE_LIMITS",
      "lib/publicLimit.ts#shortcut: in-memory, per process",
      "tests/convex/limits.test.ts#serviceMutation, systemMutation, operatorMutation and queries never call the limiter",
      "README.md#on hosted Convex put a per-source limit at the edge",
      "docs/superpowers/plans/2026-12-03-lendloop-layer3-closure.md#D15. 2.4.1, gating",
    ],
  },
  "2.4.2": {
    status: "gap",
    cause: "app",
    reason:
      "Every user and admin mutation shares a humanTiming bucket (one a second after a burst of 10), so up to 10 near-instant submissions pass with no minimum interval between them, tracked in Layer 4 (a minimum interval, or an owner acceptance).",
    evidence: [
      "convex/lib/limits.ts#humanTiming: { kind: \"token bucket\", rate: 60, period: MINUTE, capacity: 10 }",
      "docs/superpowers/plans/2026-12-02-lendloop-layer2.md#10 in a burst are ok, the 11th is denied",
    ],
  },

  // V3 Web Frontend Security
  "3.1.1": {
    status: "owned",
    reason:
      "browser-features.md states the features LendLoop expects (HTTPS, HSTS, the nonce CSP, COOP, CORP, Clear-Site-Data, SameSite cookies), what a browser without each loses, and what LendLoop does: a warning when CSP support is missing, no warning for the rest, which a page can't detect.",
    evidence: ["docs/security/browser-features.md#Feature by feature", "docs/security/browser-features.md#The one check: CSP support"],
  },
  "3.2.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Skipped Next.js responses carry a CSP with script-src 'none' and every reply the HTTP actions build nosniff and a sandbox CSP, 404s included (tested live), but Convex's API, the backend's 405 for TRACE, PROPFIND or CONNECT and its own 500 on a platform failure carry neither; production note.",
    evidence: [
      "next.config.ts#script-src 'none'",
      "tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff",
      "convex/lib/functions.ts#default-src 'none'; frame-ancestors 'none'; sandbox",
      "convex/http.ts#pathPrefix: \"/\"",
      "tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers",
    ],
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
    cause: "vendor",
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
    cause: "vendor",
    reason:
      "No cookie uses the __Host- prefix on the dev instance (P7) and Clerk names its cookies itself; whether a production instance does is unverified and tracked in the production note.",
    evidence: ["docs/spike/layer0-results.md#No cookie uses a"],
  },
  "3.3.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "__session is script-readable by Clerk's design (P7) and the same token goes to Convex as a bearer value, with its 60 s lifetime (P17) as the compensating control, a gap accepted with the choice of Clerk, which owns the cookies (spec §6.9).",
    evidence: [
      "docs/spike/layer0-results.md#P7",
      "docs/spike/layer0-results.md#P17",
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#any shortfall against 3.3.x is listed as **inherited/gap**",
    ],
  },
  "3.3.5": {
    status: "inherited",
    reason:
      "LendLoop writes no cookie; with the name and email claims at Clerk's caps (256 bytes, 254 characters, both asserted), in the characters JSON escapes longest, Clerk's largest cookie on its origin, __session, measured 3,528 bytes (E2E probe, 2026-12-04), under 4096.",
    evidence: [`${PROBES}#3.3.5: Clerk's cookies stay under 4096 bytes`, C9],
  },
  "3.4.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Every Next.js response and every reply the HTTP actions build send max-age=31536000; includeSubDomains (tested; a no-op over http), but Convex's API, the backend's 405 for TRACE, PROPFIND or CONNECT and its 500 on a platform failure send none, and hosted Convex's HSTS is unverified; production note.",
    evidence: [
      "next.config.ts#max-age=31536000; includeSubDomains",
      "tests/e2e/headers.spec.ts#baseline security headers on /",
      "convex/lib/functions.ts#\"strict-transport-security\": \"max-age=31536000; includeSubDomains\"",
      "convex/http.ts#pathPrefix: \"/\"",
      "tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers",
    ],
  },
  "3.4.2": {
    status: "gap",
    cause: "vendor",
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
    cause: "vendor",
    reason:
      "next.config.ts sets nosniff on every Next.js response (asserted, 404s included) and respond() on every reply the HTTP actions build (tested live), but Convex's API, the backend's 405 for TRACE, PROPFIND or CONNECT and its 500 on a platform failure carry none; production note.",
    evidence: [
      "next.config.ts#X-Content-Type-Options",
      "tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff",
      "convex/lib/functions.ts#\"x-content-type-options\": \"nosniff\"",
      "convex/http.ts#pathPrefix: \"/\"",
      "tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers",
    ],
  },
  "3.4.5": {
    status: "owned",
    reason:
      "next.config.ts sets Referrer-Policy: strict-origin-when-cross-origin for every Next.js response (asserted on pages, 404s and redirects), so cross-origin requests carry only the origin, and Convex's responses render no documents that could send a Referer.",
    evidence: ["next.config.ts#strict-origin-when-cross-origin", "tests/e2e/headers.spec.ts#baseline security headers on a 404 path"],
  },
  "3.4.6": {
    status: "gap",
    cause: "vendor",
    reason:
      "Every Next.js response carries frame-ancestors 'none' (Clerk's nonce policy or the fallback) and every reply the HTTP actions build has it in respond()'s CSP (tested), but Convex's API, the backend's 405 for TRACE, PROPFIND or CONNECT and its 500 on a platform failure don't; production note.",
    evidence: [
      "lib/csp.ts#\"frame-ancestors\": [\"none\"]",
      "next.config.ts#frame-ancestors 'none'",
      "tests/unit/csp.test.ts#sets the 3.4.3 and 3.4.6 floor",
      "convex/lib/functions.ts#default-src 'none'; frame-ancestors 'none'; sandbox",
      "tests/integration/automation.int.test.ts#every HTTP-action reply carries the service headers",
    ],
  },
  "3.4.7": {
    status: "gap",
    cause: "app",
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
    cause: "hosting",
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
    status: "owned",
    reason:
      "SRI isn't possible for Clerk's scripts (its SDK sets no integrity, even on the pinned versions) or Cloudflare's challenge, so risky-components.md records a decision for each external resource; the CSP lets no external stylesheet or font load.",
    evidence: [
      "docs/security/risky-components.md#External scripts without SRI",
      "lib/csp.ts#export function cspDirectives",
      "node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#\"style-src\": [\"self\", \"unsafe-inline\"]",
      "node_modules/@clerk/nextjs/dist/esm/server/content-security-policy.js#\"default-src\": [\"self\"]",
      "app/layout.tsx#<ClerkProvider",
    ],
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
    cause: "hosting",
    reason: "Preloading needs a production domain with HSTS on every subdomain and localhost can't be preloaded, so it is hosting-level and tracked in the production note.",
    evidence: [],
  },
  "3.7.5": {
    status: "owned",
    reason:
      "As browser-features.md states, every page warns (role=status) without SecurityPolicyViolationEvent or structuredClone, its stand-in for 'strict-dynamic' with stated limits, and is silent in a current browser (E2E tested); for features a page can't detect, the documented behaviour is no warning.",
    evidence: [
      "components/BrowserSupportBanner.tsx#structuredClone",
      "tests/e2e/csp.spec.ts#a browser without SecurityPolicyViolationEvent sees the warning; a current one doesn't",
      "tests/e2e/csp.spec.ts#a browser without structuredClone sees the warning",
      "docs/security/browser-features.md#Limits of the stand-ins",
    ],
  },

  // V4 API and Web Service
  "4.1.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Pages, /signed-out, the proxy's 404, 405 and 429 (tested) and Convex's text bodies (observed) carry charset=utf-8, and JSON needs none, but Next.js sends RSC and server-action payloads as text/x-component, and its TRACE 500 and unknown-action 400 as text/plain, with no charset; production note.",
    evidence: [
      OBSERVED,
      "app/signed-out/route.ts#text/html; charset=utf-8",
      "proxy.ts#\"Content-Type\": \"text/plain; charset=utf-8\"",
      "tests/e2e/headers.spec.ts#files outside the extension allow-list answer the proxy's 404",
      "node_modules/next/dist/server/app-render/flight-render-result.js#contentType: _approuterheaders.RSC_CONTENT_TYPE_HEADER",
    ],
  },
  "4.1.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "Locally everything is plain http with no redirects, and which endpoints redirect to HTTPS in production is a hosting setting (the Next host and Convex Cloud), tracked in the production note.",
    evidence: [],
  },
  "4.1.3": {
    status: "gap",
    cause: "hosting",
    reason:
      "The / limit keys on the first x-forwarded-for hop, which any client can set unless a proxy LendLoop controls overwrites it, and locally none does; tracked in the production note (carry 22).",
    evidence: ["lib/publicLimit.ts#x-forwarded-for is client-controlled", "tests/unit/public-limit.test.ts#without x-forwarded-for every request shares the"],
  },
  "4.1.4": {
    status: "owned",
    reason:
      "proxy.ts lets pages take GET, HEAD, OPTIONS (204) and POST as a server action only, and answers 405 with Allow to the rest before auth (tested); /n8n/* takes POST only, Convex's API 405s PUT and DELETE, and TRACE gets Next's 500.",
    evidence: [
      "proxy.ts#const ALLOW = \"GET, HEAD, OPTIONS\"",
      "tests/unit/proxy.test.ts#method allow-list",
      "tests/e2e/headers.spec.ts#on a page answers 405 with Allow",
      "convex/http.ts#POST only",
      OBSERVED,
    ],
  },
  "4.1.5": {
    status: "gap",
    cause: "app",
    reason:
      "Convex and n8n sign every request to each other (HMAC-SHA256 over the raw body, a key per direction, nonce and time window), but the replies, such as /n8n/overdue's borrower list, are unsigned inside compose; signing them is Layer 4, and the 12.3.x gap is in the production note.",
    evidence: [
      "convex/lib/signing.ts#export async function verifySignature",
      "convex/lib/functions.ts#nothing touches the payload before the HMAC",
      "tests/unit/signing.test.ts#rejects a one-byte tamper",
    ],
  },
  "4.2.1": {
    status: "gap",
    cause: "unverified",
    reason:
      "Message framing is done by the platforms (Next's Node server, the Convex backend, n8n) and, in production, the hosting front, and none of their smuggling defences were verified (inherited, unverified); a probe is planned for Layer 4, and the hosting front is in the production note.",
    evidence: [],
  },
  "4.2.2": {
    status: "gap",
    cause: "unverified",
    reason:
      "LendLoop never sets Content-Length or Transfer-Encoding itself, so responses and Convex's outbound fetch get their framing from the runtime, which was not verified (inherited, unverified); a probe is planned for Layer 4; production note.",
    evidence: [],
  },
  "4.2.3": {
    status: "gap",
    cause: "hosting",
    reason:
      "Locally every hop is HTTP/1.1, and HTTP/2 and 3 exist only at a production hosting front whose handling of connection-specific header fields is unverified (inherited, unverified); tracked in the production note.",
    evidence: [],
  },
  "4.2.4": {
    status: "gap",
    cause: "hosting",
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
    cause: "hosting",
    reason:
      "The Convex client's WebSocket is plain ws:// to self-hosted Convex locally (the CSP allows ws:// only for an http Convex URL), while Convex Cloud uses wss://, tracked in the production note.",
    evidence: ["lib/csp.ts#origin.replace(/^http/, \"ws\")", "tests/unit/csp.test.ts#wss://x.convex.cloud"],
  },
  "4.4.2": {
    status: "gap",
    cause: "vendor",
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
  "5.3.1": { status: "N/A", reason: "No uploaded or generated file is stored in a public folder: the app has no public/ folder.", evidence: [] },
  "5.3.2": { status: "N/A", reason: "No file path is built from user data: LendLoop's server code does no file operations.", evidence: [] },
  "5.3.3": { status: "N/A", reason: "No server-side file processing or decompression.", evidence: [] },
  "5.4.1": { status: "N/A", reason: "No file is served for download, so no filename is taken from a user or set in Content-Disposition.", evidence: [] },
  "5.4.2": { status: "N/A", reason: "No file names are served: emails carry no attachments and responses no Content-Disposition.", evidence: [] },
  "5.4.3": { status: "N/A", reason: "No file from an untrusted source is stored or served.", evidence: [] },

  // V6 Authentication. Clerk runs sign-in on its hosted pages, so most rows rest on Clerk: inherited needs a spike
  // probe, a Clerk docs page or Clerk's UI source; anything else is gap, "inherited, unverified". Gap trackers: Layer 4
  // for work in this repo (reading and recording Clerk settings, probes, documents); the production note for Clerk
  // behaviour or plan limits that can't be changed here. docs/security/sessions.md holds the narrative.
  "6.1.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "sessions.md now states Clerk's controls and values (Clerk Dashboard, read 2026-12-03: lockout after 10 failures for 1 hour, breach check, MFA), but the lockout counts per account, so anyone who knows an address can lock it hourly: malicious lockout is not prevented; production note.",
    evidence: ["docs/security/sessions.md#Malicious lockout is not prevented", CLERK_LOCKOUT],
  },
  "6.1.2": {
    status: "owned",
    reason:
      "sessions.md lists LendLoop's context-specific words (product, organization, system, role, feature and category names, the default display name, the account's own email and name) and the rule for refusing them; enforcing it is 6.2.11.",
    evidence: ["docs/security/sessions.md#Context-specific words", "docs/security/sessions.md#is made only of these words, digits, spaces and punctuation"],
  },
  "6.1.3": {
    status: "owned",
    reason:
      "sessions.md lists every way in (password, Google, reset, Device Trust, sign-in tickets, Backend API sessions) with the factors each uses and where MFA is enforced, including the Backend API path that uses none.",
    evidence: ["docs/security/sessions.md#Every way in", "tests/integration/helpers.ts#clerk.sessions.createSession({ userId: u.id })"],
  },
  "6.2.1": {
    status: "inherited",
    reason:
      "Clerk enforces a minimum length of 15 characters (Clerk Dashboard, read 2026-12-03; also recorded by the spike on 2026-12-01, and set by README §4).",
    evidence: [PASSWORD_POLICY, CLERK_PASSWORDS, "docs/security/sessions.md#Minimum password length"],
  },
  "6.2.2": {
    status: "inherited",
    reason:
      "Users change their password on Clerk's account page, which the user menu on every signed-in page opens ('Manage account'), and Clerk's prebuilt components put the change behind reverification (Clerk docs).",
    evidence: [CLERK_USER_BUTTON, CLERK_REVERIFICATION, "app/(signed-in)/layout.tsx#<UserButton appearance={userButtonAppearance} />"],
  },
  "6.2.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk's password form asks for the current password only while its reverification flag is off (source at 63864a8, not matched to the running build); the flag being on here is inferred from the Clerk Dashboard (read 2026-12-03), so a change soon after sign-in needs neither; production note.",
    evidence: [CLERK_PASSWORD_FORM_SRC, CLERK_REVERIFICATION, "docs/security/sessions.md#No current password on change"],
  },
  "6.2.4": {
    status: "inherited",
    reason:
      "Clerk rejects a new or changed password found in HaveIBeenPwned's breach corpus (common passwords among them, inferred); the check is on (Clerk Dashboard, read 2026-12-03; README §4) and the minimum length is 15.",
    evidence: [PASSWORD_POLICY, CLERK_PASSWORDS, "docs/security/sessions.md#Reject compromised passwords"],
  },
  "6.2.5": {
    status: "inherited",
    reason:
      "Any composition is allowed: the Clerk Dashboard, read 2026-12-03, shows no password rules and minimum-strength enforcement off, so the only limits are the 15-character minimum and the breach check.",
    evidence: [CLERK_PASSWORDS, "docs/security/sessions.md#Password rules (character composition)"],
  },
  "6.2.6": {
    status: "inherited",
    reason:
      "Clerk's hosted sign-in and sign-up password fields are type=password with a Show button that turns them to text and back, and the account page's and reset's password fields are type=password (E2E probes, 2026-12-04); the reverification field is inferred.",
    evidence: [
      `${PROBES}#6.2.6 and 6.2.7: the hosted password field is masked`,
      `${PROBES}#6.2.6: the hosted sign-up password field is masked too`,
      `${ACCOUNT_PAGE}#newPassword: "password"`,
      `${ACCOUNT_PAGE}#fields: { password: "password", confirmPassword: "password"`,
      C9,
    ],
  },
  "6.2.7": {
    status: "inherited",
    reason:
      "A password pasted through the clipboard into Clerk's hosted field fills it and signs in, and the field sets no autocomplete attribute, so autofill is not turned off (E2E probe, 2026-12-04); a real password manager was not run.",
    evidence: [`${PROBES}#takes a pasted password and does not turn autofill off`, C9],
  },
  "6.2.8": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk refuses changed case or spacing, but at sign-in it ignores input past 72 bytes: with a 72-byte password set, that password plus more characters signs in (E2E probe, 2026-12-04), so the input is cut before it is checked; tracked in the production note.",
    evidence: [
      `${PROBES}#6.2.8: changed case or spacing is refused, but sign-in ignores whatever follows a 72-byte password`,
      C9,
    ],
  },
  "6.2.9": {
    status: "gap",
    cause: "vendor",
    reason:
      "64 ASCII characters are permitted, but Clerk caps passwords at 72 UTF-8 bytes, so a 64-character password with nine two-byte letters is refused (form_password_size_in_bytes_exceeded; E2E probe, 2026-12-04); tracked in the production note.",
    evidence: [
      `${PROBES}#6.2.9: passwords of 64 ASCII characters are permitted`,
      C9,
      CLERK_FAPI_ERRORS,
    ],
  },
  "6.2.10": {
    status: "inherited",
    reason:
      "No rotation is forced: README §4's Clerk settings set length and the breach check only, and Clerk asks for a new password when a correct one turns up in breach data at sign-in (Clerk docs).",
    evidence: ["README.md#Reject compromised passwords", CLERK_PASSWORDS],
  },
  "6.2.11": {
    status: "gap",
    cause: "vendor",
    reason:
      "The context-specific word list (6.1.2) is documented but not enforced: Clerk's password docs offer no way to enforce one beyond the breach check (inherited, unverified); tracked in the production note.",
    evidence: [CLERK_PASSWORDS, "docs/security/sessions.md#Not enforced yet."],
  },
  "6.2.12": {
    status: "inherited",
    reason:
      "Clerk checks every new or changed password against HaveIBeenPwned and rejects a breached one, and makes a user whose correct password turns up there reset it; the check is on (Clerk Dashboard, read 2026-12-03; README §4).",
    evidence: [PASSWORD_POLICY, CLERK_PASSWORDS, "docs/security/sessions.md#Reject compromised passwords"],
  },
  "6.3.1": {
    status: "inherited",
    reason:
      "The controls sessions.md documents are on (Clerk Dashboard, read 2026-12-03): a lockout after 10 failed attempts for 1 hour, counting passwords, codes and TOTP (Clerk docs), the breach check, and MFA on every user sign-in.",
    evidence: [CLERK_LOCKOUT, CLERK_PASSWORDS, "docs/security/sessions.md#How these defend against credential stuffing and brute force", "README.md#Require multi-factor authentication"],
  },
  "6.3.2": {
    status: "owned",
    reason:
      "No account exists by default: users come only from Clerk (sign-up, or the Backend API for test users), users.ensure creates each row with role user and never changes a role, the first admin is promoted by the operator's setRole, and the operator creates n8n's owner account with a generated password.",
    evidence: [
      "README.md#Promote yourself",
      "README.md#create the n8n owner account yourself",
      "docs/security/authorization.md#never changes an existing row's role, trustedLender or suspension fields",
    ],
  },
  "6.3.3": {
    status: "gap",
    cause: "unverified",
    reason:
      "Every sign-in needs TOTP or a backup code (README §4, P9), but neither is the phishing-resistant hardware factor L3 needs (production note), and Convex drops fva (C1 probe); a scalar factor claim via Clerk session-token customization is untried, needing an owner-approved dashboard change (Layer 4).",
    evidence: [
      "README.md#Require multi-factor authentication",
      "docs/spike/layer0-results.md#P9",
      "convex/lib/authz.ts#isActiveSession",
      "docs/security/sessions.md#The fva gap",
      "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03",
      FACTOR_CLAIM_TODO,
    ],
  },
  "6.3.4": {
    status: "gap",
    cause: "unverified",
    reason:
      "sessions.md documents every pathway, but a Backend-API session is active with no factor (fva second-factor age -1), yet Convex, which drops fva (C1 probe), lets it in (R22); a scalar factor claim via Clerk session-token customization is untried, needing an owner-approved dashboard change (Layer 4).",
    evidence: [
      "docs/security/sessions.md#Every way in",
      "tests/integration/helpers.ts#its token carries sts \"active\"",
      "tests/integration/auth-probes.int.test.ts#fva's second-factor age is -1",
      "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03",
      FACTOR_CLAIM_TODO,
    ],
  },
  "6.3.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk emails the account owner after a sign-in from an unrecognized device (Clerk docs; unobserved, as test addresses get no mail, P8), but nothing reports failed or one-factor attempts; tracked in the production note.",
    evidence: [CLERK_NEW_DEVICE, "docs/spike/layer0-results.md#Clerk notification emails"],
  },
  "6.3.6": {
    status: "gap",
    cause: "vendor",
    reason:
      "Email still reaches authentication in five places (sign-up code, Device Trust code before TOTP, reset code, email change, reverification by reset code), each inferred from Clerk taking the prepare call on a test address (P8); production note.",
    evidence: ["docs/spike/layer0-results.md#five email paths remain", "docs/security/sessions.md#Email still reaches authentication in five places"],
  },
  "6.3.7": {
    status: "gap",
    cause: "vendor",
    reason:
      "No notice after a password, email or MFA change is documented by Clerk (its new-device email covers sign-ins) or sent by LendLoop, and Clerk's emails can't be observed with test addresses (P8); tracked in the production note.",
    evidence: [CLERK_NEW_DEVICE, "docs/spike/layer0-results.md#Clerk notification emails"],
  },
  "6.3.8": {
    status: "gap",
    cause: "vendor",
    reason:
      "At Bulk, Clerk answers known and unknown addresses differently at sign-in, after a wrong password and at sign-up, so reset too (inferred) (E2E probe, 2026-12-04); keeping Bulk is accepted by owner decision 2026-12-03 (D8); timing was not measured; production note.",
    evidence: [
      `${PROBES}#6.3.8: what Bulk enumeration protection reveals about an address`,
      CLERK_ENUMERATION,
      "docs/security/sessions.md#This instance is at Bulk, not Strict",
    ],
  },
  "6.4.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop issues no initial passwords; Clerk's sign-up code is issued for 600 s and refused once used (E2E probe, 2026-12-04), but test addresses get a fixed code, so how real codes are generated can't be seen from this repo; production note.",
    evidence: [
      `${PROBES}#email codes are issued for 10 minutes, and a used code is not accepted again`,
      C9,
      CLERK_CODES,
    ],
  },
  "6.4.2": {
    status: "inherited",
    reason:
      "No hints or secret questions exist: the instance's factors are password, the reset email code, Google and sign-in tickets, then TOTP or backup codes (FAPI environment, 2026-12-01), and LendLoop stores no recovery data.",
    evidence: [FIRST_FACTORS, SECOND_FACTORS],
  },
  "6.4.3": {
    status: "inherited",
    reason:
      "Clerk's reset (email code, then a new password) still asks a TOTP user for the authenticator code before sign-in completes (P8 (c)), so it doesn't bypass MFA; the email code itself is the 6.3.6 gap.",
    evidence: ["docs/spike/layer0-results.md#P8"],
  },
  "6.4.4": {
    status: "owned",
    reason:
      "sessions.md sets the operator's MFA reset: a one-time code to the verified address, then factors removed and sessions revoked; it rests on control of that address, as enrolment did (P8); steps 3 to 5 are tested end to end, and the code step is by hand.",
    evidence: [
      "docs/security/sessions.md#MFA reset by the operator",
      `${PROBES}#6.4.4: the operator's MFA reset removes the factors`,
      "docs/spike/layer0-results.md#P8",
      CLERK_MFA_RECOVERY,
    ],
  },
  "6.4.5": {
    status: "N/A",
    reason: "No authenticator expires: passwords stay valid until found breached (6.2.10), and LendLoop configures no expiry for TOTP or backup codes, so nothing needs renewing.",
    evidence: [],
  },
  "6.4.6": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's admins can't start a password reset at all, and the operator's Backend API sets a chosen password (updateUser takes one) rather than starting a reset; tracked in the production note.",
    evidence: [CLERK_UPDATE_USER],
  },
  "6.5.1": {
    status: "inherited",
    reason:
      "Each is usable once (E2E probes, 2026-12-04): a used TOTP code is refused in its own step and the next, a used backup code is refused while another works, and a used email code is refused by its verification; reuse on a later request is 6.6.2's blind spot.",
    evidence: [
      `${PROBES}#6.5.1: a TOTP code is accepted once`,
      `${PROBES}#6.5.1 and 6.5.4: backup codes are single-use`,
      `${PROBES}#email codes are issued for 10 minutes, and a used code is not accepted again`,
      C9,
    ],
  },
  "6.5.2": {
    status: "gap",
    cause: "vendor",
    reason: "Backup codes are lookup secrets that Clerk stores, and how (hash, salt) is undocumented (inherited, unverified); LendLoop stores none; tracked in the production note.",
    evidence: [],
  },
  "6.5.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk generates backup codes, email codes and TOTP seeds and does not document its generator (inherited, unverified); LendLoop's own TOTP seeds, for test users only, come from Node's randomBytes; production note.",
    evidence: ["tests/e2e/harness.ts#base32(randomBytes(20))"],
  },
  "6.5.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk's backup codes are 8 lower-case letters and digits, about 41 bits if drawn uniformly (inferred), and its email codes 6 digits (inferred from the test code), but test addresses get a fixed code and neither generator can be observed from this repo; production note.",
    evidence: [
      `${PROBES}#6.5.1 and 6.5.4: backup codes are single-use`,
      C9,
      "docs/spike/layer0-results.md#P8",
    ],
  },
  "6.5.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk accepts TOTP codes from the steps before and after the current one, each sent well inside its step with clocks within 3 s, so a code works for up to 90 s, not 30 s (E2E probe, 2026-12-04); email codes are issued for 600 s; production note.",
    evidence: [
      `${PROBES}#6.5.5: Clerk accepts TOTP codes from neighbouring 30 s steps`,
      `${PROBES}#email codes are issued for 10 minutes`,
      C9,
    ],
  },
  "6.5.6": {
    status: "inherited",
    reason:
      "Each factor can be revoked: users can remove their authenticator and regenerate backup codes, the operator can remove MFA in Clerk's dashboard or Backend API, and a password is replaced by a reset (Clerk docs).",
    evidence: [CLERK_USER, CLERK_MFA_RECOVERY],
  },
  "6.5.7": {
    status: "N/A",
    reason: "No biometric factor exists: the instance offers no passkeys, only password, Google and tickets, then TOTP or backup codes (FAPI environment, 2026-12-01).",
    evidence: [FIRST_FACTORS, SECOND_FACTORS],
  },
  "6.5.8": {
    status: "inherited",
    reason: "Clerk checks TOTP codes on its own servers: the sign-in call sends only the code, never a client time (P9's attemptSecondFactor), so the time source is Clerk's.",
    evidence: ["docs/spike/layer0-results.md#attemptSecondFactor({ strategy: \"totp\", code })"],
  },
  "6.6.1": {
    status: "inherited",
    reason: "No phone or SMS factor is offered, as L3 requires: SMS is off and the instance's second factors are TOTP and backup codes only (FAPI environment, 2026-12-01; README §4).",
    evidence: ["docs/spike/layer0-results.md#authenticator app and backup codes on; SMS off", SECOND_FACTORS],
  },
  "6.6.2": {
    status: "gap",
    cause: "unverified",
    reason:
      "A reset code is refused by a sign-in that hasn't sent one (E2E probe, 2026-12-04); whether a real code works only for its own request needs a real mailbox, which this project's +clerk_test-only rule rules out here; a pre-launch check in the production note.",
    evidence: [
      `${PROBES}#email codes are issued for 10 minutes, and a used code is not accepted again`,
      C9,
    ],
  },
  "6.6.3": {
    status: "gap",
    cause: "unverified",
    reason:
      "Ten wrong sign-in codes lock the account; reverification codes don't count, and a short-window limit drew a 429 at request 6, 6.3 s into a burst, but paced use got about 0.15 guesses/s with no cap on failures; its key and window unmeasured (E2E, 2026-12-04); pre-launch check, production note.",
    evidence: [
      `${PROBES}#6.6.3: a code takes three wrong tries`,
      `${PROBES}#6.6.3 burst (opt-in, run alone)`,
      CLERK_LOCKOUT,
      C9,
    ],
  },
  "6.6.4": {
    status: "N/A",
    reason: "No push-notification factor exists: the instance's second factors are TOTP and backup codes (FAPI environment, 2026-12-01).",
    evidence: [SECOND_FACTORS],
  },
  "6.7.1": {
    status: "N/A",
    reason: "No cryptographic authenticator (passkey, security key or smart card) is offered, so no certificate verifies an authentication assertion (FAPI environment, 2026-12-01).",
    evidence: [FIRST_FACTORS, SECOND_FACTORS],
  },
  "6.7.2": {
    status: "N/A",
    reason: "No cryptographic authenticator exists to send a challenge nonce to: the instance offers no passkeys or security keys (FAPI environment, 2026-12-01).",
    evidence: [FIRST_FACTORS, SECOND_FACTORS],
  },
  "6.8.1": {
    status: "inherited",
    reason:
      "LendLoop sees one identity provider, Clerk, and keys users on its issuer and subject; Clerk joins a Google sign-in to an existing account only when both emails are verified, or after verifying it (Clerk docs).",
    evidence: ["convex/lib/authz.ts#identity.tokenIdentifier", CLERK_LINKING],
  },
  "6.8.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex validates every Clerk JWT against the JWKS from Clerk's discovery (Convex docs; source at d7c94a2, not matched to the running image), but how Clerk checks Google's assertions is undocumented and untested (inherited, unverified); production note.",
    evidence: [CONVEX_CUSTOM_AUTH, CONVEX_AUTH_SRC, "docs/spike/layer0-results.md#Could not verify OIDC token claim"],
  },
  "6.8.3": { status: "N/A", reason: "No SAML anywhere: Clerk's tokens are JWTs and Google sign-in is OAuth.", evidence: [] },
  "6.8.4": {
    status: "owned",
    reason:
      "No factor claim reaches Convex (C1 probe), so sessions.md's documented fallback counts every session as one factor (a password, or Google): no Convex function is granted on MFA, and admin actions run at that strength until step-up (7.5.3, Layer 4).",
    evidence: [
      "docs/security/sessions.md#The minimum-strength fallback",
      "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03",
      "convex/lib/authz.ts#isActiveSession",
      CONVEX_IDENTITY,
      FACTOR_CLAIM_TODO,
    ],
  },

  // V7 Session Management. Clerk holds the session; Convex holds none and checks the JWT on every call. The session
  // values (7 days, no inactivity timeout, 10-minute reverification) were read in the Clerk Dashboard on 2026-12-03 and
  // are recorded in docs/security/sessions.md, not here.
  "7.1.1": {
    status: "gap",
    cause: "app",
    reason:
      "sessions.md states both values against NIST SP 800-63B-4, but 7 days and no inactivity timeout are a Clerk plan limit, not a risk-based choice; sid reaches Convex (C1 probe), so app-level limits can key on it (Layer 4); Clerk Pro is tracked in the production note.",
    evidence: ["docs/security/sessions.md#Lifetime and inactivity", NIST_800_63B, "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03"],
  },
  "7.1.2": {
    status: "owned",
    reason:
      "sessions.md defines no limit on concurrent sessions per account (owner decision, 2026-12-03), with the reason and what happens: a new sign-in neither ends nor is refused by the others; sessions end by the user's revocation, suspension or, once Layer 4 adds them, idle and age limits.",
    evidence: [
      "docs/security/sessions.md#Concurrent sessions: no limit",
      "tests/e2e/signout.spec.ts#a visit to /signed-out while signed in does not sign the user out",
    ],
  },
  "7.1.3": {
    status: "owned",
    reason:
      "sessions.md names every system with a part in a session (Clerk, which alone holds it; Google, which only proves identity to Clerk; Convex and the Next server, which check each token) and how lifetimes and sign-out relate.",
    evidence: ["docs/security/sessions.md#Who manages sessions"],
  },
  "7.2.1": {
    status: "inherited",
    reason:
      "Tokens are checked only on servers: Convex validates every Clerk JWT on each call (Convex docs, P5, P17; detail from source at d7c94a2, not matched to the running image), and the Next server gates pages through Clerk's middleware.",
    evidence: [AUD_CONVEX, CONVEX_CUSTOM_AUTH, CONVEX_AUTH_SRC, "docs/spike/layer0-results.md#P5", "proxy.ts#await auth.protect()"],
  },
  "7.2.2": {
    status: "inherited",
    reason:
      "The session token is a JWT Clerk mints per session and refreshes about every 50 s, living 60 s (Clerk docs; exp − iat measured in P17); no static key stands for a user.",
    evidence: [CLERK_HOW, "docs/spike/layer0-results.md#P17"],
  },
  "7.2.3": {
    status: "N/A",
    reason:
      "No reference token represents a session: the session is a self-contained JWT (P5's claim list), and Clerk's longer-lived client cookie is a Clerk-signed JWT that only Clerk checks (Clerk docs).",
    evidence: ["docs/spike/layer0-results.md#P5", CLERK_HOW],
  },
  "7.2.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "Each sign-in makes a new Clerk session and sign-out removes the old one, but reverification (re-authentication) keeps the same session id, read here as the session token since JWTs re-mint every 50 s anyway (E2E probe, 2026-12-04); production note.",
    evidence: [
      `${PROBES}#7.2.4: each sign-in makes a new session, but reverification keeps the same one`,
      CLERK_FIXATION,
      C9,
    ],
  },
  "7.3.1": {
    status: "gap",
    cause: "app",
    reason:
      "There is no inactivity timeout: it is off and needs Clerk Pro (Clerk Dashboard, read 2026-12-03; sessions.md); sid reaches Convex (C1 probe), so an app-level idle limit can key on it (Layer 4); Clerk Pro with at most 1 hour (NIST AAL2) is tracked in the production note.",
    evidence: ["docs/security/sessions.md#Inactivity timeout", CLERK_SESSION_OPTIONS, "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03"],
  },
  "7.3.2": {
    status: "gap",
    cause: "app",
    reason:
      "A 7-day absolute lifetime is in force (Clerk Dashboard, read 2026-12-03), but it is Clerk's locked Hobby default, not set by risk analysis, and above NIST AAL2's 24 h; sid reaches Convex (C1 probe), so an app-level limit can key on it (Layer 4); production note: Clerk Pro.",
    evidence: ["docs/security/sessions.md#Maximum session lifetime", CLERK_SESSION_OPTIONS, "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03"],
  },
  "7.4.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "The app's Sign out ends the session at Convex (by sid): a token captured before it is refused at once (E2E 2026-12-07), as after a suspension. Ended elsewhere (Clerk account page, password change, deletion, Clerk-only ban), a captured token works ≤60 s (P17); production note: Clerk events.",
    evidence: [
      "convex/lib/authz.ts#checkSession",
      "convex/users.ts#export const endSession",
      "components/SignOut.tsx#endSession()",
      "tests/convex/sessions.test.ts#a query or mutation from an ended sid is refused UNAUTHENTICATED with reason session_ended",
      "tests/e2e/signout.spec.ts#a token captured before sign-out is refused by Convex at once",
      "convex/lib/cascade.ts#await endSessionsOf(db, u._id, c.now)",
      "tests/e2e/signout.spec.ts#Revoked (7.4.1): Clerk mints no new token for the session",
      "docs/spike/layer0-results.md#P17",
      "docs/security/sessions.md#Only the app's Sign out control and a suspension write to the list",
      "tests/integration/auth-probes.int.test.ts#sid is the Clerk session id and stays the same across a token refresh",
    ],
  },
  "7.4.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "Disabling: a suspension ends every Convex session at once and an admin's also bans in Clerk, retried if that fails (a direct admin.suspendUser call lacks the assertion). Deleting a Clerk user removes its sessions (C1), but a token minted before works ≤60 s (P17); production note: Clerk events.",
    evidence: [
      "convex/lib/cascade.ts#await endSessionsOf(db, u._id, c.now)",
      "tests/convex/admin.test.ts#suspension ends every open session of the target",
      "tests/convex/admin.test.ts#the operator's suspension ends the target's sessions too",
      "tests/e2e/flows.spec.ts#suspension locks the user out",
      "app/(signed-in)/admin/actions.ts#users.banUser",
      "convex/lib/functions.ts#async function spendAssertion",
      "tests/convex/admin.test.ts#an admin mutation without a valid assertion is refused FORBIDDEN and audited",
      "tests/convex/admin.test.ts#a replayed assertion is refused assertion_replayed",
      "tests/e2e/flows.spec.ts#an admin calling admin.suspendUser straight from the browser is refused",
      "README.md#Delete the user in the Clerk dashboard first",
      "tests/integration/auth-probes.int.test.ts#deleting the Clerk user ends its session",
      "convex/users.ts#An operator's erasure",
      "tests/convex/users.test.ts#ensure refuses a row",
      "docs/security/data-classification.md#An erasure race",
    ],
  },
  "7.4.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "After a password change on the account page or a hosted reset, Clerk offers Sign out of all other devices, checked by default, and it ends them; after an MFA change (adding backup codes) nothing is offered and they stay (E2E probes, 2026-12-04); production note.",
    evidence: [
      `${ACCOUNT_PAGE}#7.4.3: changing the password offers to sign out of other devices`,
      `${ACCOUNT_PAGE}#7.4.3: the hosted password reset offers to sign out of other devices`,
      `${ACCOUNT_PAGE}#7.4.3: adding backup codes (an MFA change) offers no sign-out of other devices`,
      C9,
    ],
  },
  "7.4.4": {
    status: "owned",
    reason:
      "Every signed-in page carries the app's Sign out button in the layout's header, outside EnsureUser, so it stays reachable while suspended or on an error (the suspended panel has one too); E2E signs out through it.",
    evidence: [
      "app/(signed-in)/layout.tsx#sign-out stays reachable on every page",
      "app/(signed-in)/layout.tsx#<SignOut />",
      "tests/e2e/signout.spec.ts#signing out from the Sign out control clears site data and the page can't come back",
    ],
  },
  "7.4.5": {
    status: "owned",
    reason:
      "Covers ending an individual user's sessions: suspension (the Convex flag stops their tokens at once) plus the Clerk ban (revokes their sessions), by owner decision 2026-12-02; LendLoop has no all-users termination; a direct admin.suspendUser call is refused (no server-minted assertion).",
    evidence: ["tasks/todo.md#Covered in Layer 1 by account suspension through the Clerk ban", "app/(signed-in)/admin/actions.ts#users.banUser", "tests/e2e/flows.spec.ts#suspension locks the user out"],
  },
  "7.5.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk's account page asks for reverification before email, password and MFA changes at the 'strongest available' level once 10 minutes have passed (Clerk docs), but that is not shown to be every factor, and it offers the reset email code (P8); production note.",
    evidence: [CLERK_REVERIFICATION, "docs/spike/layer0-results.md#P8"],
  },
  "7.5.2": {
    status: "inherited",
    reason:
      "Clerk's account page lists the user's active sessions and signs another one out, which ends it (E2E probe, 2026-12-04); Clerk asks for reverification first once 10 minutes have passed since the last verification (Clerk docs), and nothing more inside that window.",
    evidence: [
      `${ACCOUNT_PAGE}#7.5.2: the account page lists the user's active sessions`,
      CLERK_REVERIFICATION,
      C9,
    ],
  },
  "7.5.3": {
    status: "gap",
    cause: "app",
    reason:
      "Admin actions (suspend, remove a listing, Trusted Lender) need the admin role, an active session and a server-minted single-use assertion, but no step-up: Clerk reverification is Layer 4, and TOTP step-up is unproven (P6 covered only a password user).",
    evidence: ["tasks/todo.md#Admin step-up (Clerk reverification plus a signed single-use assertion)", "docs/spike/layer0-results.md#P6"],
  },
  "7.6.1": {
    status: "inherited",
    reason:
      "A Clerk session's end reaches Convex within one 60 s token, as sessions.md says: after a ban or sign-out Clerk mints no token, and Convex refuses one past exp (P17, sign-out E2E); Clerk's 7-day expiry was not observed.",
    evidence: [
      "docs/spike/layer0-results.md#P17",
      "tests/e2e/signout.spec.ts#Revoked (7.4.1): Clerk mints no new token for the session",
      CLERK_SESSION_OPTIONS,
    ],
  },
  "7.6.2": {
    status: "inherited",
    reason:
      "A user's session starts only from an explicit sign-in on Clerk's hosted pages ending in their TOTP code (P9), and a signed-out visit is sent there; the one exception, a Backend API session, needs CLERK_SECRET_KEY (tests, operator).",
    evidence: ["docs/spike/layer0-results.md#P9", "proxy.ts#await auth.protect()", "tests/integration/helpers.ts#clerk.sessions.createSession({ userId: u.id })"],
  },

  // V8 Authorization
  "8.1.1": {
    status: "owned",
    reason:
      "authorization.md defines, for every function, who may call it by role and by ownership of the tool or loan, with the deny code each other caller gets, and the authorization matrix test asserts every cell.",
    evidence: ["docs/security/authorization.md#Every cell below is asserted by", "tests/convex/authz-matrix.test.ts#describe.each(MATRIX)"],
  },
  "8.1.2": {
    status: "owned",
    reason:
      "authorization.md's rules name the fields each function returns and may write, and the status they depend on: for example users.ensure never changes an existing row's role, trustedLender or suspension fields, and no result a user or admin can call carries email.",
    evidence: ["docs/security/authorization.md#never changes an existing row's role, trustedLender or suspension fields", "docs/security/authorization.md#(never email)"],
  },
  "8.1.3": {
    status: "owned",
    reason:
      "authorization.md lists each contextual attribute in a security decision: the client address (the / limit), method and file extension, the token's iat, nbf and exp, its sts and sid (an ended session is refused), per-user call rates and the n8n envelope's time; no time of day, location or device.",
    evidence: ["docs/security/authorization.md#Contextual attributes", "proxy.ts#allow(clientIp(", "lib/publicLimit.ts#export function allow"],
  },
  "8.1.4": {
    status: "owned",
    reason:
      "authorization.md gives each attribute's threshold and decision (allow, 429 with Retry-After, 405, 404, UNAUTHENTICATED, RATE_LIMITED, 401, sign-in redirect), states that LendLoop makes no challenge or step-up (Layer 4), and names Clerk's own.",
    evidence: [
      "docs/security/authorization.md#Contextual attributes",
      "tests/unit/public-limit.test.ts#GET / passes 60 a minute per IP, then answers 429 with Retry-After and no-store",
      "tests/unit/proxy.test.ts#a 405 writes one line: requestId, event, path, method, client; never the address",
    ],
  },
  "8.2.1": {
    status: "owned",
    reason:
      "Every public function is built by a wrapper that applies its rule before acting (admin wrappers read the role from the users table; the anonymous publicQuery only on an allow-list), a test fails any raw export, and the matrix test runs each function as all four roles.",
    evidence: [
      "convex/lib/authz.ts#export function assertAdmin",
      "tests/convex/no-raw-exports.test.ts#every registered function in convex/ (public, internal or http) is built by a wrapper",
      "tests/convex/authz-matrix.test.ts#publicQuery is allowed only on the explicit allow-list",
      "tests/convex/authz-matrix.test.ts#describe.each(MATRIX)",
    ],
  },
  "8.2.2": {
    status: "owned",
    reason:
      "Tools and loans are reached only through ownership checks (assertToolOwner, assertLoanParty) that answer NOT_FOUND to anyone else, an admin included; the matrix test and E2E calls straight to the API show it.",
    evidence: [
      "convex/lib/authz.ts#export function assertToolOwner",
      "convex/lib/authz.ts#export function assertLoanParty",
      "tests/e2e/flows.spec.ts#non-owner cannot edit through the API",
    ],
  },
  "8.2.3": {
    status: "owned",
    reason:
      "User and admin reads return DTOs built field by field (no email in any; a counterparty is a display name and trustedLender), and writes take only validated arguments, so an extra field such as role is refused (E2E).",
    evidence: [
      "convex/lib/dto.ts#export function toPublicTool",
      "docs/security/authorization.md#(never email)",
      "tests/e2e/flows.spec.ts#unknown extra fields are rejected by the validator",
    ],
  },
  "8.2.4": {
    status: "gap",
    cause: "hosting",
    reason:
      "No adaptive control exists: the stack has no device posture or location signal, a gap accepted in spec §6.3 and on spec §7's known-gaps list for the production note; Clerk's bot protection is the only such signal, at sign-up only.",
    evidence: [ADAPTIVE_GAP, "docs/superpowers/specs/2026-12-01-lendloop-design.md#8.2.4 (adaptive authorization)"],
  },
  "8.3.1": {
    status: "owned",
    reason: "Every rule runs in Convex functions on the server; the UI only hides what the server refuses (the Admin link is UX only), and E2E calls the Convex API directly to show the refusals.",
    evidence: ["app/(signed-in)/layout.tsx#The Admin link is UX only; Convex enforces the role", "tests/e2e/flows.spec.ts#non-owner cannot edit through the API"],
  },
  "8.3.2": {
    status: "owned",
    reason:
      "Role and suspension are read from the users table on every call, never from token claims, so a change applies on the next call: a revoked admin and a suspended user are refused at once (tests).",
    evidence: [
      "convex/lib/authz.ts#never from token claims (ASVS 8.3.2)",
      "tests/convex/admin.test.ts#revoked admin loses access immediately",
      "tests/convex/admin.test.ts#suspended user is refused on their very next call",
    ],
  },
  "8.3.3": {
    status: "owned",
    reason:
      "Convex decides on the user's own JWT, which server actions pass on (no service token); n8n's routes act for no user; and the Clerk ban uses the secret key only after Convex approved the admin and named the target (E2E: a non-admin bans no one).",
    evidence: [
      "app/(signed-in)/admin/actions.ts#Clerk is called only after Convex returns ok",
      "tests/e2e/flows.spec.ts#non-admin cannot use the suspend server action",
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#**Service subject (8.3.3).**",
    ],
  },
  "8.4.1": { status: "N/A", reason: "LendLoop is single-tenant: one community shares one deployment, with no tenant boundary to cross.", evidence: [] },
  "8.4.2": {
    status: "gap",
    cause: "app",
    reason:
      "Admin functions need the database admin role and an active session (sts) on every call, but no step-up (Layer 4), device posture or contextual risk (accepted in spec §6.3); the Convex dashboard and n8n editor listen on localhost only.",
    evidence: [
      "convex/lib/authz.ts#export function assertAdmin",
      "tasks/todo.md#Admin step-up (Clerk reverification plus a signed single-use assertion)",
      "tasks/todo.md#ports bound to localhost only",
      ADAPTIVE_GAP,
    ],
  },

  // V9 Self-contained Tokens. The tokens LendLoop accepts are Clerk's session JWTs, verified by Convex through
  // convex/auth.config.ts (inherited). The admin step-up assertion (spec §6.4) is not built: it is Layer 4, with its V9
  // tests. The Convex–n8n envelope is request signing (4.1.5), not a token.
  "9.1.1": {
    status: "inherited",
    reason:
      "Convex's docs say Convex 'ensures that the token is valid' using the issuer's JWKS; on the running backend it refused an expired token (P17) and every forged signature, including an attacker key under Clerk's kid, while accepting a real token (C1 probe, 2026-12-03).",
    evidence: [CONVEX_CUSTOM_AUTH, "docs/spike/layer0-results.md#Could not verify OIDC token claim", FORGED, CONVEX_AUTH_SRC, "convex/auth.config.ts#CLERK_JWT_ISSUER_DOMAIN"],
  },
  "9.1.2": {
    status: "inherited",
    reason:
      "Convex refused alg none and None, and HS256 tokens keyed with Clerk's JWKS or public key, while accepting a real Clerk token in the same run (C1 probe, 2026-12-03); its OIDC verifier allows only RS256 and EdDSA (source at d7c94a2, not matched to the running image).",
    evidence: [FORGED, "docs/security/sessions.md#Forged tokens", CONVEX_AUTH_SRC, OIDC_VERIFIER_SRC],
  },
  "9.1.3": {
    status: "inherited",
    reason:
      "Keys come only from the issuer in auth.config.ts: Convex refused tokens signed by an attacker key named by jku, x5u or an embedded jwk, and never fetched the reachable jku or x5u URL, while accepting a real token (C1 probe, 2026-12-03).",
    evidence: ["convex/auth.config.ts#CLERK_JWT_ISSUER_DOMAIN", FORGED, "docs/security/sessions.md#Convex never requested either", CONVEX_CUSTOM_AUTH],
  },
  "9.2.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex refuses a JWT past exp (P17), but accepted a token with nbf 1 h ahead from a temporary test issuer on the same OIDC path (C1 probe, 2026-12-03); the Clerk tokens seen carry nbf no later than iat, so the missing check doesn't touch them; production note: an upstream nbf check.",
    evidence: [
      "docs/spike/layer0-results.md#P17",
      "docs/security/sessions.md#So Convex doesn't check",
      "tests/integration/auth-probes.int.test.ts#its nbf is never after iat",
      OIDC_VERIFIER_SRC,
    ],
  },
  "9.2.2": {
    status: "inherited",
    reason:
      "Convex takes only tokens from Clerk's issuer with aud 'convex', and LendLoop only sts 'active'; on 2026-12-03 the instance had no JWT templates, OAuth applications or machines (C1 probe, which fails if one appears; not in CI); session tokens get the audience from README §4's claims.",
    evidence: [AUD_CONVEX, "convex/lib/authz.ts#isActiveSession", "tests/integration/auth-probes.int.test.ts#no JWT template carries aud convex", "README.md#{\"aud\":\"convex\""],
  },
  "9.2.3": {
    status: "inherited",
    reason:
      "Convex accepts only tokens whose aud equals the applicationID 'convex' in auth.config.ts (Convex docs; P5: a token without it got NoAuthProvider; source at d7c94a2 agrees, not matched to the running image); step-up token: Layer 4.",
    evidence: [AUD_CONVEX, CONVEX_CUSTOM_AUTH, "docs/spike/layer0-results.md#No auth provider found matching the given token", CONVEX_AUTH_SRC],
  },
  "9.2.4": {
    status: "inherited",
    reason:
      "Clerk signs the instance's tokens with one key set, and the session token carries aud 'convex' (README §4's claims; P5's claim list), so a service expecting another audience refuses it; the step-up token is Layer 4.",
    evidence: ["README.md#{\"aud\":\"convex\"", "docs/spike/layer0-results.md#P5"],
  },

  // V10 OAuth and OIDC. LendLoop runs no OAuth flow of its own. Two relationships are classified: Convex verifies
  // Clerk's session JWT as an OIDC token (convex/auth.config.ts), and Clerk is Google's OAuth client for Google sign-in,
  // on Clerk's shared development credentials. Clerk's side of the Google flow is neither documented for social
  // connections nor probed, so rows resting on it are gap, with the production note (the app's own Google client).
  // LendLoop is not an authorization server or OpenID provider: 10.4, 10.6 and 10.7 are N/A.
  "10.1.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop sends the Clerk JWT only to the Next server (cookie) and Convex (bearer) and can't fetch Google's tokens (shared dev credentials), but the JWT is script-readable, the 3.3.4 gap accepted with the choice of Clerk (spec §6.9).",
    evidence: [
      "docs/spike/layer0-results.md#P7",
      CLERK_SOCIAL,
      "docs/superpowers/specs/2026-12-01-lendloop-design.md#any shortfall against 3.3.x is listed as **inherited/gap**",
    ],
  },
  "10.1.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "PKCE and nonce absent; ASVS lets the state bind the flow, but Clerk's state is not bound to the presenting browser: on the shared dev credentials a state presented from another browser is still exchanged for the sign-in that made it (E2E probe, 2026-12-04); production note.",
    evidence: [
      `${PROBES}#10.1.2 and 10.2.1: Google sign-in's state is fresh, single-use and checked, but not bound to the browser that presents it`,
      C9,
      CLERK_SOCIAL,
    ],
  },
  "10.2.1": {
    status: "gap",
    cause: "unverified",
    reason:
      "PKCE and nonce absent; Clerk's state is validated and single-use, and the exchange is recorded on the starting browser's sign-in, but whether the presenting browser receives that sign-in on a real code is unobserved (E2E probe, 2026-12-04, shared dev credentials); pre-launch check, production note.",
    evidence: [
      `${PROBES}#10.1.2 and 10.2.1: Google sign-in's state is fresh, single-use and checked, but not bound to the browser that presents it`,
      C9,
      CLERK_SOCIAL,
    ],
  },
  "10.2.2": {
    status: "N/A",
    reason: "Clerk talks to one authorization server only: Google is the instance's only OAuth sign-in (FAPI first factors, 2026-12-01), so there is no second server to mix up.",
    evidence: [FIRST_FACTORS],
  },
  "10.2.3": {
    status: "inherited",
    reason: "On Clerk's shared development credentials Clerk asks Google only for its preset essential scopes (basic profile and email), and no others can be added (Clerk docs); sign-in needs exactly those.",
    evidence: [CLERK_SOCIAL],
  },
  "10.3.1": {
    status: "inherited",
    reason:
      "Convex, the resource server, accepts only tokens whose aud equals the applicationID 'convex' in auth.config.ts (Convex docs; P5: a token without it got NoAuthProvider; source at d7c94a2 agrees, not matched to the running image).",
    evidence: [AUD_CONVEX, CONVEX_CUSTOM_AUTH, "docs/spike/layer0-results.md#No auth provider found matching the given token", CONVEX_AUTH_SRC],
  },
  "10.3.2": {
    status: "owned",
    reason:
      "Decisions use the token's subject: the caller is found by tokenIdentifier (issuer and subject), and role and ownership come from Convex data; Clerk's session token has no scope or authorization_details claim to honour (P5).",
    evidence: ["convex/lib/authz.ts#identity.tokenIdentifier", "docs/spike/layer0-results.md#P5"],
  },
  "10.3.3": {
    status: "owned",
    reason:
      "Users are found by tokenIdentifier, which Convex builds from the token's issuer and subject (Convex docs), on a unique index; no other token claim, such as email or name, is used to find a user.",
    evidence: ["convex/lib/authz.ts#identity.tokenIdentifier", CONVEX_IDENTITY],
  },
  "10.3.4": {
    status: "gap",
    cause: "unverified",
    reason:
      "LendLoop requires MFA, but Convex drops Clerk's fva claim (C1 probe), so a function sees only that the session is active; scalar custom claims (sts, sid, v) pass, but a scalar factor claim via Clerk session-token customization is untried, needing an owner-approved dashboard change (Layer 4).",
    evidence: ["convex/lib/authz.ts#isActiveSession", CONVEX_IDENTITY, "docs/security/sessions.md#The fva gap", "docs/security/sessions.md#Claim names at Convex, observed 2026-12-03", FACTOR_CLAIM_TODO],
  },
  "10.3.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk's session JWT is a bearer token, bound to no sender by DPoP or mTLS; its 60 s lifetime (P17) limits replay, and the residual is tracked in the production note.",
    evidence: ["docs/spike/layer0-results.md#P17"],
  },
  "10.4.1": { status: "N/A", reason: "LendLoop is not an authorization server: it registers no clients and checks no redirect URIs (spec §7).", evidence: [NOT_AS] },
  "10.4.2": { status: "N/A", reason: "LendLoop issues no authorization codes; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.3": { status: "N/A", reason: "LendLoop issues no authorization codes, so none has a lifetime (spec §7).", evidence: [NOT_AS] },
  "10.4.4": { status: "N/A", reason: "LendLoop allows no grants to any OAuth client; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.5": { status: "N/A", reason: "LendLoop issues no refresh tokens; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.6": { status: "N/A", reason: "LendLoop issues no codes, so it has no PKCE to require; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.7": { status: "N/A", reason: "LendLoop offers no dynamic client registration; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.8": { status: "N/A", reason: "LendLoop issues no refresh tokens to expire (spec §7).", evidence: [NOT_AS] },
  "10.4.9": { status: "N/A", reason: "LendLoop issues no refresh or reference access tokens to revoke (spec §7).", evidence: [NOT_AS] },
  "10.4.10": { status: "N/A", reason: "LendLoop has no token, PAR or revocation endpoint for a confidential client to call (spec §7).", evidence: [NOT_AS] },
  "10.4.11": { status: "N/A", reason: "LendLoop assigns no scopes to OAuth clients; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.4.12": { status: "N/A", reason: "LendLoop takes no authorization requests, so it checks no response_mode (spec §7).", evidence: [NOT_AS] },
  "10.4.13": { status: "N/A", reason: "LendLoop takes no code-grant requests, so it needs no PAR (spec §7).", evidence: [NOT_AS] },
  "10.4.14": { status: "N/A", reason: "LendLoop issues no access tokens; Clerk issues the session JWT (spec §7).", evidence: [NOT_AS] },
  "10.4.15": { status: "N/A", reason: "LendLoop takes no authorization requests carrying authorization_details (spec §7).", evidence: [NOT_AS] },
  "10.4.16": { status: "N/A", reason: "LendLoop authenticates no OAuth clients; it is not an authorization server (spec §7).", evidence: [NOT_AS] },
  "10.5.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Clerk's check of the nonce in Google's ID token is undocumented and unprobed (inherited, unverified; production note), and Clerk's session JWT carries no nonce, so a captured one replays at Convex until exp, up to 60 s (P17).",
    evidence: [CLERK_SOCIAL, "docs/spike/layer0-results.md#P17"],
  },
  "10.5.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop keys users on the issuer and subject of Clerk's token, but Clerk joins a Google sign-in to an existing account by a matching verified email (Clerk docs), a claim that can be reassigned; tracked in the production note.",
    evidence: ["convex/lib/authz.ts#identity.tokenIdentifier", CLERK_LINKING],
  },
  "10.5.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex requires each token's iss to equal the configured domain and finds keys through its discovery (Convex docs; source at d7c94a2, not matched to the running image), but how Clerk loads Google's metadata is undocumented (inherited, unverified); production note.",
    evidence: ["convex/auth.config.ts#CLERK_JWT_ISSUER_DOMAIN", CONVEX_CUSTOM_AUTH, CONVEX_AUTH_SRC],
  },
  "10.5.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex requires aud to equal its applicationID 'convex' (Convex docs; P5), but whether Clerk checks the aud of Google's ID tokens against its client ID is undocumented (inherited, unverified); tracked in the production note.",
    evidence: [AUD_CONVEX, CONVEX_CUSTOM_AUTH, "docs/spike/layer0-results.md#P5"],
  },
  "10.5.5": { status: "N/A", reason: "No OIDC back-channel logout is used: LendLoop receives no logout token from Clerk or anyone else.", evidence: [] },
  "10.6.1": { status: "N/A", reason: "LendLoop is not an OpenID provider: Clerk issues the identity tokens, and Google runs its own provider (spec §7).", evidence: [NOT_AS] },
  "10.6.2": { status: "N/A", reason: "LendLoop is not an OpenID provider, so it receives no relying party's logout requests (spec §7).", evidence: [NOT_AS] },
  "10.7.1": {
    status: "N/A",
    reason: "LendLoop is not an authorization server and asks no user for OAuth consent; the consent screen for Clerk's Google client is Google's.",
    evidence: [],
  },
  "10.7.2": { status: "N/A", reason: "LendLoop shows no OAuth consent prompt; it is not an authorization server.", evidence: [] },
  "10.7.3": { status: "N/A", reason: "LendLoop grants no OAuth consents for users to review or revoke; it is not an authorization server.", evidence: [] },

  // V11 Cryptography. Judged across the cryptography the deployment uses: LendLoop's own request signing
  // (convex/lib/signing.ts and the n8n workflows) and the platform cryptography it relies on (Clerk's session JWT and
  // TOTP, n8n's credential store, Convex's INSTANCE_SECRET, Postgres). Algorithm status follows ASVS 5.0 Appendix C.
  // Facts read from the running images on 2026-12-03 are recorded in docs/security/crypto-inventory.md; no vendor
  // document backs them, so no inherited row rests on them, and an undocumented platform internal is "inherited, unverified".
  "11.1.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "secrets-and-rotation.md runs each key through SP 800-57's lifecycle and names its holders; the HMAC keys leave the host after setup, so only Convex and n8n hold them, but the host is a third holder of compose's shared secrets (the secrets/ files, plus redundant compose.env copies); production note.",
    evidence: [
      `${SECRETS}#runs its own keys through the key lifecycle of`,
      "tests/unit/env-split.test.ts#setup-automation removes the HMAC keys from the host after installing them on the dev stack, and keeps them on the test stack",
      "tests/unit/env-split.test.ts#re-running setup on the dev stack with no keys on the host generates a fresh pair and installs it on both sides in the same run",
      `${SECRETS}#four of them as the files compose hands n8n, its runners and Postgres; both are holders`,
      `${SECRETS}#This is the cut-over the scripts allow today`,
      "https://csrc.nist.gov/pubs/sp/800/57/pt1/r5/final",
    ],
  },
  "11.1.2": {
    status: "gap",
    cause: "unverified",
    reason:
      "crypto-inventory.md lists every key, algorithm and certificate found, each LendLoop key's allowed uses and protected data, an update rule and monthly review, but what n8n's internal keys protect needs a read of the running image and Convex's INSTANCE_SECRET is undocumented; Layer 4, production note.",
    evidence: [
      `${INV}#For LendLoop's own keys it also gives what each key may and may not be used for and what it protects`,
      `${INV}#Update this table in the same change that adds, removes or alters any cryptographic use or key.`,
      `${INV}#review the whole inventory at each monthly update round`,
      `${INV}#Settling it needs a read of the running image's source (matrix 11.1.2).`,
      INV_CONVEX,
      `${INV}#Supply-chain hashes and signatures`,
      "tests/unit/crypto-inventory.test.ts#every cryptographic call is in a docs/security/crypto-inventory.md row that cites its file",
    ],
  },
  "11.1.3": {
    status: "gap",
    cause: "app",
    reason:
      "crypto-inventory.test.ts fails on a new file or a new kind of crypto call (an API, a Web Crypto method, an n8n Crypto node's action and algorithm) in LendLoop's code, scripts and workflows that the inventory doesn't list; dependencies, platform images and YAML aren't scanned (Layer 4).",
    evidence: [
      "tests/unit/crypto-inventory.test.ts#every cryptographic call is in a docs/security/crypto-inventory.md row that cites its file",
      "tests/unit/crypto-inventory.test.ts#control: a call in a file no inventory row cites fails",
      "tests/unit/crypto-inventory.test.ts#control: a new Web Crypto method in a cited file fails",
      "tests/unit/crypto-inventory.test.ts#control: a new n8n Crypto node action or algorithm in a cited workflow fails",
      `${INV}#An automated discovery over dependencies and images is a Layer 4 item`,
    ],
  },
  "11.1.4": {
    status: "owned",
    reason:
      "crypto-inventory.md's migration plan names what starts a move (NIST IR 8547's post-quantum dates, Appendix C, vendor changes), when it is checked, and each algorithm's target and owner; LendLoop's HMAC moves through the signed v field, the platforms' algorithms with their vendors.",
    evidence: [
      `${INV}#How LendLoop moves to new cryptographic standards, post-quantum ones included`,
      "convex/lib/signing.ts#export type Envelope = { v: 1; keyId: string",
      "https://csrc.nist.gov/pubs/ir/8547/final",
    ],
  },
  "11.2.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop implements no primitive: it calls Web Crypto in Convex, Node's crypto in n8n and the openssl CLI, but which library backs Convex's Web Crypto is undocumented (inherited, unverified; P3 shows only correct HMAC results); tracked in the production note.",
    evidence: ["convex/lib/signing.ts#crypto.subtle.importKey", "docs/spike/layer0-results.md#P3", "scripts/gen-secrets.sh#openssl rand -hex 32"],
  },
  "11.2.2": {
    status: "gap",
    cause: "app",
    reason:
      "Signed bodies carry a version and key ID, and n8n can rotate its data keys, but the key IDs are fixed (c2n-1, n2c-1) and only the current key verifies, and changing the algorithm means changing Convex and every workflow at once; key rotation and signing v2 are tracked in Layer 4.",
    evidence: ["scripts/setup-automation.sh#The workflows pin these IDs", "tasks/todo.md#signing v2 with key rotation", N8N_ROTATE_DOC],
  },
  "11.2.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's HMAC keys carry 256 bits and its nonces 128, and n8n uses AES-256, but Clerk signs the session JWTs Convex accepts with a 2048-bit RSA key (its JWKS, 2026-12-03), about 112 bits where 11.2.3 asks RSA 3072 for 128; tracked in the production note.",
    evidence: [INV_RS256, APPENDIX_C],
  },
  "11.2.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's own checks compare in constant time (crypto.subtle.verify in Convex, timingSafeEqual in n8n, both pinned by tests), but Convex's admin-key check, n8n's runner token and sessions, Postgres SCRAM and the primitives have undocumented timing (inherited, unverified); production note.",
    evidence: [
      "convex/lib/signing.ts#crypto.subtle.verify is the constant-time comparison",
      "tests/unit/signing.test.ts#compares in constant time: crypto.subtle.verify, never a hex string compare",
      "n8n/workflows/lendloop-notify.json#crypto.timingSafeEqual(",
      "tests/unit/workflow-exports.test.ts#the comparison is timingSafeEqual on equal-length buffers",
    ],
  },
  "11.2.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's signing fails closed (an empty key or bad header verifies false; callers get generic replies), but members can send Convex chosen pagination cursors that it decrypts under its instance key, and Convex's and n8n's failure handling is undocumented (inherited, unverified); production note.",
    evidence: [
      CURSOR,
      "convex/retention.ts#the instance key that encrypts",
      "convex/lib/signing.ts#empty key = unconfigured secret: fail closed instead of throwing",
      "tests/unit/signing.test.ts#rejects the wrong key and an empty key",
      "convex/outbox.ts#Validated on every delivery, before signing",
      "convex/lib/functions.ts#Callers only ever get a generic body (ASVS 16.5.1)",
      "n8n/workflows/lendloop-notify.json#return fail('error');",
    ],
  },
  "11.3.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop encrypts nothing and uses no ECB, but the session JWTs Convex accepts are RS256, whose PKCS#1 v1.5 padding Appendix C disallows (Clerk offers only RS256 here), and the mode and padding of Convex's instance-key cipher are undocumented (inherited, unverified); production note.",
    evidence: [INV_RS256, APPENDIX_C, AUD_CONVEX, INV_CONVEX],
  },
  "11.3.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "n8n stores LendLoop's credentials with AES-256-GCM (running image, 2026-12-03), but keeps a callable AES-CBC path, legacy in Appendix C, for older records, and the cipher behind Convex's INSTANCE_SECRET is undocumented (inherited, unverified); tracked in the production note.",
    evidence: [INV_GCM, INV_CBC, INV_CONVEX, "convex/retention.ts#the instance key that encrypts", N8N_KEY_DOC, APPENDIX_C],
  },
  "11.3.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "n8n's credential records use AES-256-GCM, which is authenticated (running image, 2026-12-03), but its legacy CBC path has no MAC, and how Convex protects what it derives from INSTANCE_SECRET is undocumented (inherited, unverified); tracked in the production note.",
    evidence: [INV_GCM, INV_CBC, INV_CONVEX],
  },
  "11.3.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "n8n derives each credential record's GCM key and IV with HKDF from a fresh random salt (running image, 2026-12-03), but Convex's use of INSTANCE_SECRET is undocumented (inherited, unverified), tracked in the production note; LendLoop's own nonces are replay tokens, not IVs.",
    evidence: [INV_GCM, INV_CONVEX],
  },
  "11.3.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "Every encryption seen is AEAD rather than an encryption-plus-MAC pair (n8n's credentials and Next's Server Actions key use AES-GCM), but whether Convex's instance-key cipher pairs encryption with a MAC, and in which order, is undocumented (inherited, unverified); production note.",
    evidence: [INV_GCM, `${INV}#for the arguments Next.js binds into server actions' closures`, INV_CONVEX],
  },
  "11.4.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's HMAC and n8n's key derivation use SHA-256, but Clerk's TOTP is HMAC-SHA1 (Appendix C: legacy, not for HMAC) and n8n's legacy CBC path still derives keys with MD5, which no cryptographic use may; both vendor code, tracked in the production note.",
    evidence: [
      "convex/lib/signing.ts#{ name: \"HMAC\", hash: \"SHA-256\" }",
      "tests/e2e/harness.ts#RFC 6238 TOTP (SHA1, 30 s, 6 digits",
      INV_CBC,
      APPENDIX_C,
    ],
  },
  "11.4.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop stores no password; Mailpit's login is bcrypt at cost 10 and Postgres's superuser verifier takes 600,000 iterations, but n8n's role takes 100,000, the most n8n's pg client accepts (192-bit random password), and Clerk documents no hashing (inherited, unverified); production note.",
    evidence: [
      CLERK_PASSWORDS,
      "docker-compose.yml#scram_iterations=100000",
      `${C6_PINS}#the server makes SCRAM verifiers with 100,000 iterations, the most n8n's pg client accepts`,
      "infra/postgres/init.sql#SET scram_iterations = 600000;",
      `${INV}#Mailpit's login (development only)`,
      OBSERVED_C6,
      APPENDIX_C,
    ],
  },
  "11.4.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "Every hash seen in signatures and integrity checks is SHA-256 (LendLoop's HMAC, Clerk's RS256, n8n's HKDF and key wrap, image digests), but how Convex authenticates what it derives from INSTANCE_SECRET is undocumented (inherited, unverified); production note.",
    evidence: ["convex/lib/signing.ts#{ name: \"HMAC\", hash: \"SHA-256\" }", INV_RS256, INV_CONVEX],
  },
  "11.4.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's keys are 256 random bits, not derived from passwords, but Postgres SCRAM derives n8n's login keys from its 192-bit random password with PBKDF2-HMAC-SHA-256 at 100,000 iterations, below Appendix C's 600,000, because n8n's pg client refuses more; production note.",
    evidence: [
      "scripts/gen-secrets.sh#n8n_encryption_key=$(openssl rand -hex 32)",
      "docker-compose.yml#scram_iterations=100000",
      `${INV}#its pg client (pg 8.21.0,`,
      OBSERVED_C6,
      APPENDIX_C,
    ],
  },
  "11.5.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's keys come from openssl rand (192 to 256 bits), n8n's nonces from Node's randomBytes and Clerk's CSP nonce from getRandomValues (16 bytes each), but Convex's generator and the secrets n8n and Clerk mint (session and signing keys) are undocumented (inherited, unverified); production note.",
    evidence: [
      "convex/lib/signing.ts#crypto.getRandomValues(new Uint8Array(16))",
      "tests/unit/signing.test.ts#newNonce is 32 lowercase hex and unique over 1000 calls",
      "n8n/workflows/lendloop-overdue.json#crypto.randomBytes(16)",
      "scripts/gen-secrets.sh#postgres_password=$(openssl rand -hex 24)",
      `${INV}#Request IDs correlate log lines and audit rows; they are not secrets.`,
    ],
  },
  "11.5.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Nonces and keys come from OpenSSL's generator (n8n's randomBytes, the openssl CLI) and the Convex runtime's getRandomValues, but which generator backs Convex's is undocumented and none was checked under heavy demand (inherited, unverified); production note.",
    evidence: ["convex/lib/signing.ts#crypto.getRandomValues(new Uint8Array(16))"],
  },
  "11.6.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Keys come from openssl rand, an approved generator, but the only signatures LendLoop relies on, the session JWTs Convex accepts, are RS256 (RSASSA-PKCS1-v1_5, 2048-bit key), which Appendix C disallows; Clerk offers only RS256 here, tracked in the production note.",
    evidence: [INV_RS256, APPENDIX_C, "scripts/gen-automation-keys.sh#c2n_key=$(openssl rand -hex 32)"],
  },
  "11.6.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "LendLoop runs no key exchange of its own and nothing local uses TLS; the only TLS, to Clerk, negotiated X25519 with ECDSA certificates (openssl s_client, 2026-12-03), and production TLS parameters are a hosting setting, tracked in the production note.",
    evidence: [`${INV}#negotiated X25519`],
  },
  "11.7.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "No memory encryption: keys and personal data sit in plain process memory in Convex, n8n and Node.js on an ordinary Docker host; confidential computing is a hosting choice, on spec §7's known-gaps list for the production note.",
    evidence: [`${SPEC}#11.7.1 (memory encryption)`],
  },
  "11.7.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "Processing is minimized (n8n gets only the fields each email needs, the overdue reply five fields, and successful n8n runs are not kept), but nothing is encrypted after use: Convex, Postgres and Mailpit store plain data; tracked in the production note.",
    evidence: [
      `${SPEC}#**Notification payload to n8n** carries only what's needed`,
      "docker-compose.yml#EXECUTIONS_DATA_SAVE_ON_SUCCESS: none",
      `${INV}#No encryption at rest of LendLoop's own.`,
    ],
  },

  // V12 Secure Communication. Locally every hop is plain HTTP, WebSocket or SMTP and every published port binds to
  // 127.0.0.1; the only TLS is to Clerk. Production TLS is a hosting setting (production note). TLS inside compose is
  // spec §7's 12.3.x gap, accepted at submission (spec §9); a Caddy internal CA stays optional in Layer 4.
  "12.1.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "LendLoop serves no TLS: the app, Convex and n8n answer plain HTTP on 127.0.0.1, so TLS versions are the production hosts' setting (the Next.js host and Convex), unverified and tracked in the production note.",
    evidence: ["README.md#All ports bind to 127.0.0.1 only.", "docker-compose.yml#CONVEX_CLOUD_ORIGIN: http://127.0.0.1"],
  },
  "12.1.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "No TLS is served locally, so no cipher suites are configured; suite choice, order and forward secrecy at L3 depend on the production hosts (the Next.js host and Convex), unverified and tracked in the production note.",
    evidence: ["README.md#All ports bind to 127.0.0.1 only."],
  },
  "12.1.3": {
    status: "N/A",
    reason: "No mTLS anywhere: no service accepts a client certificate, and services authenticate to each other with HMAC signatures, a password or a shared token.",
    evidence: [`${INV}#No certificate or TLS key of LendLoop's own.`],
  },
  "12.1.4": {
    status: "gap",
    cause: "hosting",
    reason: "No TLS is served locally, so there is nothing to staple; OCSP stapling is a hosting setting, on spec §7's known-gaps list for the production note.",
    evidence: [`${SPEC}#12.1.4 and 12.1.5 (OCSP stapling and ECH; hosting-level)`],
  },
  "12.1.5": {
    status: "gap",
    cause: "hosting",
    reason: "No TLS is served locally; Encrypted Client Hello is a hosting and DNS setting, on spec §7's known-gaps list for the production note.",
    evidence: [`${SPEC}#12.1.4 and 12.1.5 (OCSP stapling and ECH; hosting-level)`],
  },
  "12.2.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "Locally the browser reaches the app and Convex over plain http and ws on 127.0.0.1, with HTTPS only to Clerk; HTTPS with no fallback (and HSTS, 3.4.1) is the production hosts' job, tracked in the production note.",
    evidence: ["lib/csp.ts#origin.replace(/^http/, \"ws\")", "README.md#All ports bind to 127.0.0.1 only."],
  },
  "12.2.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "LendLoop has no certificate locally; Clerk's hosts present publicly trusted ECDSA certificates (Google Trust Services, openssl s_client 2026-12-03), and the app's and Convex's production certificates are hosting settings, tracked in the production note.",
    evidence: [`${INV}#presented ECDSA certificates from Google Trust Services`],
  },
  "12.3.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "Calls to Clerk use HTTPS, but the Next.js server reaches Convex over plain HTTP, and inside compose Convex and n8n, n8n and Postgres (ssl off), n8n and Mailpit (SMTP) and the runners use plaintext; /n8n/overdue's reply is unsigned too (carry 19); accepted, spec §9; production note.",
    evidence: [INV_CARRY19, ".env.local.example#NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1", "n8n/workflows/lendloop-overdue.json#http://convex-backend:3211/n8n/overdue", "scripts/setup-automation.sh#\"secure\": false", TLS_ACCEPTED, CADDY, TLS_INSIDE],
  },
  "12.3.2": {
    status: "gap",
    cause: "unverified",
    reason:
      "The Next.js server reaches Clerk with Node's fetch and nothing in the repo turns off certificate checks, but whether the Convex backend validates Clerk's certificate when it loads the JWKS is unverified (inherited, unverified); a probe is tracked in Layer 4.",
    evidence: ["convex/auth.config.ts#CLERK_JWT_ISSUER_DOMAIN"],
  },
  "12.3.3": {
    status: "gap",
    cause: "hosting",
    reason:
      "Every internal HTTP hop is plain: Convex to the n8n webhook, n8n to Convex's /n8n/* routes (signed requests, unsigned replies such as /n8n/overdue's borrower list, carry 19); spec §7's 12.3.x gap, accepted, spec §9; production note.",
    evidence: ["convex/lib/outbox.ts#plain http to the host", INV_CARRY19, TLS_ACCEPTED, CADDY, TLS_INSIDE],
  },
  "12.3.4": {
    status: "gap",
    cause: "hosting",
    reason:
      "No internal TLS exists, so no internal certificate is trusted or pinned; spec §7's 12.3.x gap, accepted, spec §9; the production setup goes in the production note.",
    evidence: [TLS_ACCEPTED, CADDY, TLS_INSIDE],
  },
  "12.3.5": {
    status: "gap",
    cause: "hosting",
    reason:
      "Convex and n8n authenticate each request with HMAC per direction plus a nonce and ±300 s window (Convex stores nonces), but with shared keys, not PKI or TLS client auth; Postgres uses a password, the runners a shared token, Mailpit nothing; accepted, spec §9; production note.",
    evidence: ["convex/lib/signing.ts#export async function verifySignature", "convex/lib/functions.ts#const NONCE_TTL_MS = 2 * WINDOW_MS", TLS_ACCEPTED, CADDY, TLS_INSIDE],
  },

  // V13 Configuration. The secrets are listed in docs/security/secrets-and-rotation.md (13.1.4). The 13.4 probes ran on
  // 2026-12-03 against the local stack and `next dev`, not `next start`.
  "13.1.1": {
    status: "owned",
    reason:
      "connections.md lists each connection LendLoop makes or accepts, with protocol, purpose and who picks the destination, including Clerk's Account Portal, Google sign-in, Clerk's emails and the third parties Clerk's CSP permits, says what wasn't traced, and that no user-given destination is used.",
    evidence: [
      "docs/security/connections.md#Communication needs",
      "docs/security/connections.md#Clerk's Account Portal",
      "docs/security/connections.md#Clerk, as the OAuth client, completes the Google sign-in.",
      "docs/security/connections.md#No destination comes from a user.",
      "convex/lib/outbox.ts#u.hostname === \"n8n\"",
    ],
  },
  "13.1.2": {
    status: "gap",
    cause: "app",
    reason:
      "connections.md gives each limit LendLoop sets and what happens at it (outbox attempts a minute, per-user buckets, the public page per IP), but sets no maximum for n8n's runs, Postgres, SMTP or Convex, whose defaults are the vendors' and, for Convex, undocumented; Layer 4.",
    evidence: [
      "docs/security/connections.md#Limits, timeouts, retries and release per connection",
      "tests/unit/connections.test.ts#every row has a pin, every pin a row, and each value matches its source",
    ],
  },
  "13.1.3": {
    status: "gap",
    cause: "app",
    reason:
      "connections.md defines each connection's timeout, retries, backoff and release, pinned by connections.test.ts, but synchronous calls lack short timeouts: Convex to n8n waits 60 s, n8n's HTTP nodes 300 s, and the Next.js server's Clerk and Convex calls have none; Layer 4.",
    evidence: [
      "docs/security/connections.md#Why the timeout isn't short.",
      "convex/lib/outbox.ts#export const FETCH_TIMEOUT_MS = 60_000",
      "docs/automation.md#with no timeout option, a request times out after",
    ],
  },
  "13.1.4": {
    status: "owned",
    reason:
      "secrets-and-rotation.md names each secret LendLoop's security depends on, with its purpose, store, readers and leak impact, and sets a rotation schedule weighted by that impact (shortest for the HMAC keys, held in two places).",
    evidence: [`${SECRETS}#Recommended for production; the production note repeats it.`, `${SECRETS}#Each is held in two places`],
  },
  "13.2.1": {
    status: "gap",
    cause: "app",
    reason:
      "Next.js calls Convex with the user's own short-lived JWT and Convex and n8n sign each request with a fresh nonce, but on unchanging keys, and the Postgres password, runner token, Clerk secret key and admin key are static (Mailpit takes none); Layer 4 (key rotation), production note.",
    evidence: ["app/(signed-in)/admin/actions.ts#convexServerOptions(token)", "convex/lib/signing.ts#export async function verifySignature", KEY_ROTATION],
  },
  "13.2.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "n8n reaches Convex only through narrow service routes (8.3.3) and logs in to Postgres as a role that is not a superuser and owns only its database (pinned; seen on a C6 stack, older ones need migrate-c6.sh), but the Clerk secret key and Convex admin key carry full rights; production note.",
    evidence: [
      "infra/postgres/init.sql#CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE",
      `${C6_PINS}#init.sql makes n8n a login role with no superuser, role or database rights, owning only its database`,
      OBSERVED_C6,
      PG_IMAGE_DOC,
      `${SPEC}#**Service subject (8.3.3).**`,
      `${SECRETS}#Full Backend API control of the instance`,
    ],
  },
  "13.2.3": {
    status: "owned",
    reason:
      "No service uses a default credential: the Postgres, runner and Convex secrets are generated per install by gen-secrets.sh, the HMAC keys by gen-automation-keys.sh, and the operator creates the n8n owner, which setup-automation.sh requires first.",
    evidence: [
      "scripts/gen-secrets.sh#postgres_password=$(openssl rand -hex 24)",
      "docker-compose.yml#DB_POSTGRESDB_PASSWORD_FILE: /run/secrets/n8n-db-password",
      "scripts/setup-automation.sh#an n8n with no owner account makes its first visitor the instance admin",
      "tests/unit/setup-automation.test.ts#an explicit showSetupOnFirstLoad false passes the gate",
    ],
  },
  "13.2.4": {
    status: "gap",
    cause: "app",
    reason:
      "Convex fetches only the n8n webhook (webhookUrl), the workflows only Convex's /n8n/ routes and Mailpit (tested), and n8n, Postgres, the runners and Mailpit have no route out (internal networks; pinned, probed), but the Convex backend (for Clerk's keys) and Next.js have open egress; production note.",
    evidence: [
      "convex/lib/outbox.ts#export function webhookUrl",
      "tests/unit/outbox-backoff.test.ts#accepts the compose base URL and appends the webhook path",
      "tests/unit/workflow-exports.test.ts#every HTTP Request is a signed raw POST to a Convex /n8n/ route that never follows redirects",
      `${C6_PINS}#internal networks for Postgres, the task runners and Mailpit's backend side`,
      N8N_NO_ROUTE,
      "scripts/smoke-infra.sh#n8n-no-route-out",
      OBSERVED_C6,
      OBSERVED_C6B,
      `${SPEC}#**Outbound allow-list (13.2.4, 13.2.5).**`,
    ],
  },
  "13.2.5": {
    status: "gap",
    cause: "hosting",
    reason:
      "Convex's delivery fetch is held to plain http to host n8n with no credentials, query or fragment and refuses redirects, and n8n's HTTP nodes never follow redirects, but the Next.js server has no such list; tracked in the production note (egress allowlist).",
    evidence: ["convex/lib/outbox.ts#u.hostname === \"n8n\"", "convex/outbox.ts#redirect: \"manual\""],
  },
  "13.2.6": {
    status: "gap",
    cause: "app",
    reason:
      "connections.test.ts holds every timeout, retry and limit connections.md documents to the code, compose and workflow values, so each connection follows it, but no maximum of parallel connections is set for n8n, Postgres, SMTP or Convex to follow (13.1.2); Layer 4.",
    evidence: [
      "tests/unit/connections.test.ts#every row has a pin, every pin a row, and each value matches its source",
      "docs/security/connections.md#Numbers live in one table",
    ],
  },
  "13.3.1": {
    status: "gap",
    cause: "hosting",
    reason:
      "Secrets sit in secrets/ (env files at mode 600 in a 700 directory), .env.local, the Convex env and n8n's encrypted credentials, never in source (tests and gitleaks check), but no vault or HSM creates, guards or destroys them, on spec §7's known-gaps list for the production note.",
    evidence: [
      'scripts/gen-secrets.sh#chmod 600 "$env"',
      "tests/unit/workflow-exports.test.ts#no hmacSecret or password key holds a value",
      `${SECRETS}#No secrets manager or hardware module creates, guards or destroys them`,
      `${SPEC}#13.3.1 (vault)`,
    ],
  },
  "13.3.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Containers get only the secrets they name; compose's values and the admin key sit in secrets/ (700; env files 600, 4 secret files 644), not a file Next.js loads; but Convex's backend takes INSTANCE_SECRET as an env var, its functions read all env vars, one host file holds compose's; production note.",
    evidence: [
      "tests/unit/env-split.test.ts#no compose secret name appears in any file Next.js loads",
      'scripts/gen-secrets.sh#chmod 644 "$file"',
      "tests/unit/env-split.test.ts#gen-secrets writes secrets/compose.env and secrets/convex-admin.env at mode 600",
      "docker-compose.yml#N8N_ENCRYPTION_KEY_FILE: /run/secrets/n8n-encryption-key",
      `${C6_PINS}#compose secret files (13.3.2)`,
      "tests/unit/migrate-c6.test.ts#--add-missing on a C6 stack writes each secret file byte-for-byte from .env",
      "scripts/gen-secrets.sh#chmod 600 .env.local",
      "tests/unit/migrate-c6.test.ts#on a fresh checkout writes secrets/compose.env, with the layout marker, the secret files and their marker, and .env.local at mode 600",
      "docker-compose.yml#N8N_BLOCK_ENV_ACCESS_IN_NODE: \"true\"",
      "tests/unit/compose-retention.test.ts#Code nodes cannot read the container's environment",
      OBSERVED_C6B,
      `${SECRETS}#on the host still holds every compose secret`,
      `${SPEC}#13.3.1/13.3.2 (gap: no vault locally)`,
    ],
  },
  "13.3.3": {
    status: "gap",
    cause: "hosting",
    reason:
      "Every cryptographic operation runs in ordinary processes with the key in memory (the Convex runtime, n8n's Node.js, the openssl CLI), not in a vault or HSM, on spec §7's known-gaps list for the production note.",
    evidence: [`${INV}#every cryptographic operation runs inside the Convex, n8n, Node.js or openssl process`, `${SPEC}#13.3.3 (crypto in an isolated security module)`],
  },
  "13.3.4": {
    status: "gap",
    cause: "app",
    reason:
      "No secret expires: rotation is manual, by the steps in secrets-and-rotation.md, and the HMAC keys can't overlap (fixed key IDs, current key only); scheduled rotation with a previous-key window is tracked in Layer 4.",
    evidence: [`${SECRETS}#So a new key reuses the old key ID, and the two can never be valid at once.`, KEY_ROTATION],
  },
  "13.4.1": {
    status: "owned",
    reason:
      "The production path is the app image: its final stage holds only Next's build output, no .git or sources (pinned), and serves the app (full E2E suite against it, 2026-12-07: 99 passed, 1 skipped). Convex gets bundled functions only; .git is never served (next dev gave 404).",
    evidence: [
      OBSERVED,
      "Dockerfile#COPY --from=build /app/.next/standalone ./",
      "tests/unit/dockerfile.test.ts#passes every check: pinned bases, public build arguments only, final stage of build output without npm, corepack or yarn, non-root",
      "docker-compose.yml#CONVEX_SERVER_URL=http://convex-backend",
      "tests/unit/convex-server.test.ts#no server file calls fetchQuery or fetchMutation without convexServerOptions",
      "docs/production-note.md#The full E2E suite passed against the image on the test stack on 2026-12-07: 99 passed, 1 skipped",
    ],
  },
  "13.4.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "The app image (production path) runs Next with NODE_ENV=production; it and next start send errors with no stack and pages with no dev overlay (E2E tested on both). Convex redacts client errors and n8n's diagnostics are off; hosted Next and Convex modes are hosting settings; production note.",
    evidence: [
      "Dockerfile#ENV NODE_ENV=production",
      "docker-compose.yml#REDACT_LOGS_TO_CLIENT: \"true\"",
      "docker-compose.yml#N8N_DIAGNOSTICS_ENABLED: \"false\"",
      "README.md#npm run build && npm run start",
      "tests/e2e/headers.spec.ts#error responses show no stack and no dev overlay",
      "README.md#PLAYWRIGHT_BASE_URL=http://127.0.0.1:13000 npm run test:e2e",
    ],
  },
  "13.4.3": {
    status: "inherited",
    reason:
      "Next's static server refuses directories, and on next start /public/, /_next/ and /_next/static/ answer 404 (E2E tested); n8n's /assets/, Mailpit's /dist/, Convex's /static/ and the dashboard's /_next/ answer 404 too (observed); a production front was not checked.",
    evidence: [
      "node_modules/next/dist/server/serve-static.js#We don't allow directories to be read",
      "tests/e2e/headers.spec.ts#no directory listing for /public/, /_next/ or /_next/static/",
      OBSERVED,
    ],
  },
  "13.4.4": {
    status: "gap",
    cause: "vendor",
    reason:
      "Nothing echoes TRACE: Next.js answers 500 before proxy.ts runs, as it can't build a Request for TRACE (E2E tested on next start), Convex and Mailpit answer 405 and n8n 404, but the Convex dashboard answers 200 with its page (vendor) and production fronts are unverified; production note.",
    evidence: ["tests/e2e/headers.spec.ts#TRACE is refused and echoes nothing", OBSERVED],
  },
  "13.4.5": {
    status: "owned",
    reason:
      "Beyond intended liveness checks (n8n's /healthz, Convex's /version), nothing documents or monitors without sign-in: Convex's metrics are off, n8n's /metrics and public API, openapi.yml included, answer 404 (the API at its proxy), and Mailpit's docs need its login (pinned; seen on C6 and C6b stacks).",
    evidence: [
      "docker-compose.yml#DISABLE_METRICS_ENDPOINT: \"true\"",
      "docker-compose.yml#N8N_PUBLIC_API_SWAGGERUI_DISABLED: \"true\"",
      "infra/n8n/Caddyfile#respond 404",
      N8N_PROXY_PINS,
      "scripts/smoke-infra.sh#n8n-openapi-404",
      "docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth",
      OBSERVED,
      OBSERVED_C6,
      OBSERVED_C6B,
    ],
  },
  "13.4.6": {
    status: "gap",
    cause: "vendor",
    reason:
      "Next.js gives every page its version (16.4.6) as window.next.version, which no setting removes, and n8n's editor page names its version (localhost only); Mailpit's version now needs its login (seen on a C6 stack); production note (a vendor shortfall for Next; keep n8n off public networks).",
    evidence: [
      "node_modules/next/dist/client/app-bootstrap.js#const version = \"16.4.6\"",
      "next.config.ts#poweredByHeader: false",
      OBSERVED,
      "docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth",
      OBSERVED_C6,
    ],
  },
  "13.4.7": {
    status: "owned",
    reason:
      "Only .js, .css and .ico files are served (next dev adds .map): the matcher skips exactly those and the proxy 404s any other extension, decoded, under /_next/static too (unit and E2E tested). It doesn't judge a path with no extension; public/ is gone, so no such file is served.",
    evidence: [
      "proxy.ts#const SERVED",
      "tests/unit/proxy.test.ts#file-extension allow-list",
      "tests/e2e/headers.spec.ts#files outside the extension allow-list answer the proxy's 404",
    ],
  },

  // V14 Data Protection. Levels and the field inventory are in docs/security/data-classification.md, which also holds
  // what erasure leaves and the 14.3.1 detail. Scope as V13: Next.js, Convex, the /n8n/* routes, n8n, Mailpit, Postgres.
  "14.1.1": {
    status: "owned",
    reason:
      "data-classification.md puts every stored field, the session JWT's readable email and name claims, n8n run data, Mailpit messages, browser storage and Clerk-held data into four levels; no privacy regulation is named for LendLoop, so none shaped them.",
    evidence: [`${DC}#Field inventory`, `${DC}#only base64url-encoded, readable by anyone holding the token`, `${DC}#No privacy regulation is named for LendLoop`],
  },
  "14.1.2": {
    status: "owned",
    reason:
      "Each level has written rules for encryption in transit and at rest, integrity, retention, logging, who may read logs that hold it, who may see it and privacy measures (data-classification.md); whether they are met is 14.2.4.",
    evidence: [`${DC}#Rules per level`],
  },
  "14.2.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop sends tokens and personal data only in headers and bodies (Convex auth, signed POST bodies, a query-free webhook URL), but Clerk's handshake redirect puts the session token, and on dev the dev-browser token, in a URL query (installed source); production note.",
    evidence: [
      "convex/lib/outbox.ts#export function webhookUrl",
      "app/(signed-in)/admin/actions.ts#convexServerOptions(token)",
      "node_modules/@clerk/backend/dist/chunk-IC2F3MMT.mjs#url.searchParams.append(constants.QueryParameters.Session, this.authenticateContext.sessionToken);",
      `${DC}#Tokens in URLs, from installed source.`,
    ],
  },
  "14.2.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Signed-in pages and / are no-store and no proxy or CDN sits in front of the app locally, but Convex keeps query results in its own server cache, purged on rules not checked here (Layer 4), and a production CDN is unverified (production note).",
    evidence: ["next.config.ts#Signed-in pages must never be cached (ASVS 14.3.2)", "tests/e2e/headers.spec.ts#signed-in /tools response is no-store", `${LOGS}#Cached queries leave no allow line (carry 2)`],
  },
  "14.2.3": {
    status: "owned",
    reason:
      "Personal and secret data go only to Clerk, n8n and the mail server: the app loads no analytics or tracker, Convex's beacon and n8n's diagnostics are off, and Clerk's dev-only telemetry (SDK events and log entries) goes to Clerk's own endpoint.",
    evidence: [
      "docker-compose.yml#DISABLE_BEACON: \"true\"",
      "docker-compose.yml#N8N_DIAGNOSTICS_ENABLED: \"false\"",
      "lib/csp.ts#\"connect-src\": [origin, origin.replace(/^http/, \"ws\")]",
      "node_modules/@clerk/shared/dist/_chunks/telemetry-DZp9OI1j.js#Clerk collects telemetry data from its SDKs when connected to development instances.",
    ],
  },
  "14.2.4": {
    status: "gap",
    cause: "app",
    reason:
      "Retention and minimal payloads run as data-classification.md sets them (tested) and Mailpit needs a login, but its access and logging rules hold only in part (Postgres password holders, Convex's argument echo) and its encryption rules not at all: unencrypted volumes, plain hops; production note.",
    evidence: [
      `${DC}#Where the rules are not met locally`,
      NO_PII_LOGS,
      "tests/unit/compose-retention.test.ts#retention outside Convex",
      "docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth",
      OBSERVED_C6,
    ],
  },
  "14.2.5": {
    status: "gap",
    cause: "hosting",
    reason:
      "No cache sits in front of the app locally, signed-in pages are no-store and a missing file answers 404 (tested for /missing.js), but no cache is set to store only expected content types and a production CDN's rules are unverified; production note.",
    evidence: ["tests/e2e/headers.spec.ts#responses the proxy skips carry the fallback CSP and nosniff", "next.config.ts#Signed-in pages must never be cached (ASVS 14.3.2)"],
  },
  "14.2.6": {
    status: "gap",
    cause: "app",
    reason:
      "Queries return field-by-field DTOs with no email, n8n gets only the §6.7 fields (tested) and Mailpit's UI and API need its login (pinned; seen on a C6 stack), but n8n shows failed runs' full payloads to its owner for up to about 169 h (accepted, R16; owner decision D14).",
    evidence: [
      NO_DTO_EMAIL,
      "tests/convex/loans.test.ts#myRequests and incoming never expose email",
      "tests/convex/outbox.test.ts#with only the envelope and the 9 fields",
      "tests/convex/n8n-routes.test.ts#items carry exactly the 5 fields",
      "docker-compose.yml#MP_UI_AUTH_FILE: /run/secrets/mailpit-ui-auth",
      OBSERVED_C6,
      "tasks/todo.md#error runs kept, pruning with a max age",
      "docker-compose.yml#EXECUTIONS_DATA_HARD_DELETE_BUFFER: \"0\"",
    ],
  },
  "14.2.7": {
    status: "gap",
    cause: "app",
    reason:
      "A daily job deletes or anonymizes every Convex table on spec §6.8's schedule and n8n runs and Mailpit age out (tested), but Clerk accounts of automatically anonymized users are never deleted and annotated n8n runs are never pruned; Layer 4.",
    evidence: [
      "convex/lib/retention.ts#export const RETENTION",
      "tests/convex/retention.test.ts#an inactive user, by lastSeenAt: 365 days exactly is kept, 1 ms more is anonymized",
      "tests/unit/compose-retention.test.ts#retention outside Convex",
      `${DC}#What erasure leaves`,
    ],
  },
  "14.2.8": { status: "N/A", reason: "LendLoop accepts no user-submitted file, so there is no file metadata to strip (V5 is N/A).", evidence: [] },
  "14.3.1": {
    status: "gap",
    cause: "app",
    reason:
      "A Convex-only end (CLI suspension, 50-row cap, admin suspension whose Clerk ban failed) leaves the open tab's storage on \"Please sign in again\", even after reload: fix in Layer 4 PR 2. No tab open: cleared on next load. WebKit skipped Clear-Site-Data in 2+ runs. Untested: expiry, cache directive.",
    evidence: [
      "components/SessionEndWatcher.tsx#export async function leaveSession",
      "components/SignOut.tsx#await signOut(leaveSession);",
      "app/signed-out/route.ts#Clear-Site-Data",
      "tests/e2e/signout.spec.ts#signing out from the Sign out control clears site data and the page can't come back",
      "tests/e2e/signout.spec.ts#The server unreachable at sign-out (14.3.1)",
      "tests/e2e/signout.spec.ts#signing out in one tab sends the other tab to /signed-out with storage cleared",
      "tests/e2e/signout.spec.ts#a ban sends the signed-in tab to /signed-out within one token refresh",
      "tests/e2e/signout.spec.ts#a session that ended while no tab was open is cleared on the next load",
      "tests/e2e/signout.spec.ts#a load signed in as a session other than the marker's clears storage once, and stays signed in",
      "tests/e2e/signout.spec.ts#the suspended panel's Sign out also clears site data",
      "playwright.config.ts#testMatch: /signout\\.spec\\.ts/",
      "docs/security/sessions.md#Who clears.",
      `${DC}#Client storage after a session ends (14.3.1)`,
      `${DC}#A session ended at Convex only`,
    ],
  },
  "14.3.2": {
    status: "owned",
    reason:
      "Next.js sends no-store on signed-in pages, their redirects, / and /signed-out, /n8n/* replies carry it (tested), and proxies stamp it on Mailpit's UI and API and on n8n's /rest answers, workflows and runs included, which n8n sends without one (pinned; seen on C6 and C6b stacks).",
    evidence: [
      "next.config.ts#Signed-in pages must never be cached (ASVS 14.3.2)",
      "tests/e2e/headers.spec.ts#signed-in /tools response is no-store",
      "tests/e2e/headers.spec.ts#/ is not cacheable",
      "convex/lib/functions.ts#\"cache-control\": \"no-store\"",
      `${C6_PINS}#the Caddyfile forwards to Mailpit, stamps every answer no-store`,
      "infra/n8n/Caddyfile#header_down Cache-Control \"no-store\"",
      N8N_PROXY_PINS,
      "scripts/smoke-infra.sh#n8n-rest-no-store",
      OBSERVED_C6,
      OBSERVED_C6B,
      `${DC}#Cache headers.`,
    ],
  },
  "14.3.3": {
    status: "gap",
    cause: "vendor",
    reason:
      "LendLoop's code writes no browser storage and the Convex client keeps results in memory, but Clerk's script keeps a bot-protection token and what is inferred to be a persistent visitor id in localStorage beside its session cookies (E2E storage state); production note.",
    evidence: [`${DC}#Browser storage after sign-in`],
  },

  // V15 Secure Coding and Architecture. docs/security/risky-components.md holds the update time frames (15.1.1), the
  // risky components (15.1.4) and the dangerous functionality (15.1.5).
  "15.1.1": {
    status: "owned",
    reason:
      "risky-components.md sets remediation time frames by advisory severity (critical 3 days, high 7, moderate 30, low 90) and a monthly routine update for every npm package, image and the Clerk script, with written exceptions.",
    evidence: [`${RISKY}#Update and remediation time frames`, ".github/workflows/ci.yml#npm audit --audit-level=high"],
  },
  "15.1.2": {
    status: "owned",
    reason:
      "Every CI run makes a CycloneDX SBOM with Syft of the lockfile (540 packages, integrity-hashed, all from registry.npmjs.org), every digest-pinned image and the pinned Clerk script packages, kept as the run's artifact; a test holds the job's image list to compose and the Dockerfile.",
    evidence: [
      ".github/workflows/ci.yml#supply-chain:",
      "tests/unit/advisory-gate.test.ts#scans every image docker-compose.yml runs and every base image the Dockerfile builds from, and no other",
      `${RISKY}#All 540 packages in`,
      `${RISKY}#Observed (2026-12-06)`,
    ],
  },
  "15.1.3": {
    status: "gap",
    cause: "app",
    reason:
      "connections.md lists every resource-heavy function with its defence, and both scans are bounded (the overdue list at 1,000 loans read, the anonymous tools.listPublic at 1,000 reads and 2,000 tools), but the admin's Clerk-ban retry is not, which a bucket on that path would close; Layer 4.",
    evidence: [
      "docs/security/connections.md#Resource-heavy functionality",
      "convex/admin.ts#export const confirmSuspended = adminQuery",
      "docs/automation.md#The overdue scan is bounded (carry 28).",
      "convex/tools.ts#shortcut: reads newest-first until 100 qualify, 2,000 tools are read",
    ],
  },
  "15.1.4": {
    status: "owned",
    reason:
      "risky-components.md names the riskiest third-party components (Clerk, self-hosted Convex, n8n and its runner, the rate limiter, Next.js, Mailpit, Postgres, the ws override) with why each is used, its pin, risk, mitigation and update policy.",
    evidence: [`${RISKY}#Risky components`],
  },
  "15.1.5": {
    status: "owned",
    reason:
      "risky-components.md marks the dangerous functionality: n8n Code nodes, the admin key (npx convex run, the dashboard, import), operator mutations, the retention job's deletes and the admin action's Clerk calls, with the protections around each.",
    evidence: [`${RISKY}#Dangerous functionality`],
  },
  "15.2.1": {
    status: "gap",
    cause: "app",
    reason:
      "Policy exceptions: 882 of 1,103 (7 Critical, 288 High, 400 Medium, 68 Low, 119 Negligible; 189 Critical/High fixed upstream, not in our pins), until 2026-12-27 (Critical, High), 2027-01-03 (Medium), 2027-01-05 (Low, Negligible). Open (Layer 4): ws (owner kept n8n 3.4.4). CI isn't enforced.",
    evidence: [
      ".github/workflows/ci.yml#node scripts/advisory-gate.mjs sbom/*.cdx.json reports/*.json --ledger security/advisories.json",
      "tests/unit/advisory-gate.test.ts#first seen %i days ago passes, and a day later fails",
      "tests/unit/advisory-gate.test.ts#an expired exception fails; an unexpired one passes",
      "tests/unit/advisory-gate.test.ts#an exception more than 30 days out is malformed",
      "tests/unit/advisory-gate.test.ts#a re-rate upward fails, naming both",
      "tests/unit/advisory-gate.test.ts#15.2.1's reason gives the ledger's exception counts",
      "tests/unit/advisory-gate.test.ts#an image SBOM without an operating-system component",
      "tests/unit/advisory-gate.test.ts#every Syft and Grype line, and every loop over what they scan",
      "tests/unit/advisory-gate.test.ts#the app image's runtime stage holds no npm, corepack or yarn",
      "tests/unit/dockerfile.test.ts#started as node with no shell",
      `${RISKY}#A component with no fix in time`,
      "tests/unit/advisory-gate.test.ts#an image whose SBOM came back empty fails the run",
      "tests/unit/advisory-gate.test.ts#a report whose database was built more than 7 days before today fails",
      "tests/unit/advisory-gate.test.ts#next.config.ts sets both names from that file",
      `${RISKY}#Detection, on every CI run`,
      `${RISKY}#Observed (2026-12-06)`,
      `${RISKY}#Observed (2026-12-07)`,
      ".github/workflows/ci.yml#npm audit --audit-level=high",
      "README.md#CI results are not enforced",
    ],
  },
  "15.2.2": {
    status: "gap",
    cause: "app",
    reason:
      "Every user and admin mutation is rate-limited, every job and both scans are capped and /n8n/* bodies stop at 16 KiB, but the admin's Clerk-ban retry has no bucket (Layer 4) and queries and /n8n/* are not limited (2.4.1; production note, edge limits).",
    evidence: [
      "convex/lib/limits.ts#export const RATE_LIMITS",
      "tests/convex/limits.test.ts#serviceMutation, systemMutation, operatorMutation and queries never call the limiter, even in a burst of 20",
      "convex/n8n.ts#export const OVERDUE_SCAN_LIMIT",
      "convex/tools.ts#export const PUBLIC_READ_LIMIT",
      "docs/security/connections.md#**Not bounded by LendLoop.**",
    ],
  },
  "15.2.3": {
    status: "gap",
    cause: "app",
    reason:
      "Convex deploys only wrapper-built functions and no test code (tested), n8n's API keys are off and its proxy answers 404 for its whole public API (pinned; seen on a C6b stack), but the README runs next dev, the overdue workflow keeps a test Manual Trigger and Mailpit is a dev tool; production note.",
    evidence: [
      "tests/convex/no-raw-exports.test.ts#no file under convex/ imports from tests/ (test probes are never deployed)",
      "README.md#npm run dev",
      "n8n/workflows/lendloop-overdue.json#n8n-nodes-base.manualTrigger",
      "docker-compose.yml#N8N_PUBLIC_API_DISABLED: \"true\"",
      N8N_PROXY_PINS,
      OBSERVED_C6,
      OBSERVED_C6B,
    ],
  },
  "15.2.4": {
    status: "owned",
    reason:
      "All 540 npm packages resolve to registry.npmjs.org with integrity hashes, CI checks registry signatures, no internal package name exists to confuse, every image is pinned by digest to its publisher's registry, and CI inventories each image's contents (SBOM).",
    evidence: [
      ".github/workflows/ci.yml#npm audit signatures",
      `${RISKY}#All 540 packages in`,
      ".github/workflows/ci.yml#SBOM of each pinned image",
      "tests/unit/advisory-gate.test.ts#scans every image docker-compose.yml runs and every base image the Dockerfile builds from, and no other",
    ],
  },
  "15.2.5": {
    status: "gap",
    cause: "vendor",
    reason:
      "Code nodes run in a runner container (no env, only crypto, no eval); it, n8n, Postgres and Mailpit have no route out; n8n's DB role isn't a superuser; only the Convex CLI gets the admin key (scripts/convex.sh), never Next.js; but that key runs any function, by Convex's design; production note.",
    evidence: [
      "docker-compose.yml#N8N_RUNNERS_MODE: external",
      "infra/n8n/n8n-task-runners.json#--disallow-code-generation-from-strings",
      `${C6_PINS}#internal networks for Postgres, the task runners and Mailpit's backend side`,
      N8N_NO_ROUTE,
      "infra/postgres/init.sql#CREATE ROLE n8n LOGIN NOSUPERUSER",
      OBSERVED_C6,
      OBSERVED_C6B,
      `${RISKY}#so the audit table is append-only to LendLoop's code but not to the key's holder`,
      "tests/unit/env-split.test.ts#every script that runs npx convex loads secrets/convex-admin.env",
      "tests/unit/env-split.test.ts#no compose secret name appears in any file Next.js loads",
      "scripts/convex.sh#never from .env.local, which Next.js loads",
    ],
  },
  "15.3.1": {
    status: "owned",
    reason:
      "Every query returns a DTO built field by field, never a raw document (no email in any), and each /n8n/* reply carries only the fields n8n needs; tests pin the exact DTO and payload shapes.",
    evidence: [
      "convex/lib/dto.ts#Projections: every query returns one of these, never a raw document",
      "tests/convex/loans.test.ts#each view lists only the caller's side, newest first, as exact LoanDtos",
      "tests/convex/n8n-routes.test.ts#items carry exactly the 5 fields",
    ],
  },
  "15.3.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex's delivery fetch refuses redirects and n8n's HTTP nodes never follow them (tested), but the Next.js server's Clerk and Convex SDK calls use fetch's default and follow them (installed sources set no option), to fixed vendor hosts; production note (egress allowlist).",
    evidence: ["convex/outbox.ts#redirect: \"manual\"", "tests/unit/workflow-exports.test.ts#every HTTP Request is a signed raw POST to a Convex /n8n/ route that never follows redirects"],
  },
  "15.3.3": {
    status: "owned",
    reason:
      "Each mutation's argument validator lists its fields and refuses any other (E2E), tool writes take only the four fields validateToolInput rebuilds, and each /n8n/* route's field allow-list is tied to its mutation's payload by the compiler.",
    evidence: [
      "tests/e2e/flows.spec.ts#unknown extra fields are rejected by the validator",
      "convex/lib/validation.ts#export function validateToolInput",
      "tests/convex/wrappers.test.ts#the payload validator refuses a field the service did not declare; nothing is written",
      "tests/convex/wrappers.test.ts#the compiler ties fields and optional to the mutation's payload keys",
    ],
  },
  "15.3.4": {
    status: "gap",
    cause: "hosting",
    reason:
      "The / limit keys on the first x-forwarded-for hop, which a client can spoof without a proxy that overwrites it, and requests with no header share one bucket; only the Convex backend's access log records an address; production note (edge or WAF limit).",
    evidence: ["lib/publicLimit.ts#so this limit can be bypassed by spoofing the header", "README.md#Production needs an edge or WAF limit."],
  },
  "15.3.5": {
    status: "owned",
    reason:
      "Every entry point checks runtime types (Convex validators, n8n field checks) under strict TypeScript, and ESLint's eqeqeq rule, run in CI, refuses == and != in all linted code and, through a processor, in every n8n Code node.",
    evidence: [
      "eslint.config.mjs#eqeqeq: [\"error\", \"always\"]",
      "eslint.config.mjs#processor: n8nCodeNodes",
      "tests/unit/eslint-workflows.test.ts#a loose == or != in a Code node fails eqeqeq, naming the node",
      "tests/unit/workflow-exports.test.ts#typeValidation: \"strict\"",
      ".github/workflows/ci.yml#npm run lint",
      "tsconfig.json#\"strict\": true",
      "convex/lib/routeFields.ts#strict positive checks",
    ],
  },
  "15.3.6": {
    status: "owned",
    reason:
      "Untrusted JSON is parsed, then copied key by key through allow-lists that refuse unknown keys, __proto__ included (tested for n8n's Verify node), lookups by untrusted key use Object.hasOwn, and n8n's runner starts with --disable-proto=delete.",
    evidence: [
      "convex/lib/signing.ts#no __proto__ assignment",
      "tests/unit/workflow-exports.test.ts#__proto__ field",
      "tests/unit/errorMessages.test.ts#Object.prototype keys a plain-object lookup would return",
      "infra/n8n/n8n-task-runners.json#--disable-proto=delete",
    ],
  },
  "15.3.7": {
    status: "owned",
    reason:
      "LendLoop reads no query string or form field: Convex functions take one JSON argument object per call, server actions take typed arguments, and /n8n/* takes only a signed JSON body held to a field allow-list.",
    evidence: ["convex/lib/functions.ts#nothing touches the payload before the HMAC over the raw bytes is verified", "convex/http.ts#POST only"],
  },
  "15.4.1": {
    status: "inherited",
    reason:
      "Shared state lives in Convex, whose mutations are serializable transactions re-run on conflict (E2E races two approvals; exactly one wins); LendLoop's only shared in-memory object, the / limiter's Map, is touched synchronously on Node's single thread.",
    evidence: ["https://docs.convex.dev/database/advanced/occ", "tests/e2e/flows.spec.ts#concurrent approvals: exactly one wins", "lib/publicLimit.ts#const windows = new Map"],
  },
  "15.4.2": {
    status: "gap",
    cause: "app",
    reason:
      "Each check and its effect run in one serializable Convex mutation, and n8n's claim re-checks deliverability in the transaction that takes the row, but n8n mails the address it was given before the claim (R78); Layer 4 (the claim reply carries the address).",
    evidence: [
      "convex/lib/functions.ts#check (reader-only) decides; run (writer) acts",
      "tests/e2e/flows.spec.ts#concurrent approvals: exactly one wins",
      "docs/security/authorization.md#This is a classification step, not an atomic one",
      "tasks/todo.md#the claim reply carries the address n8n mails",
    ],
  },
  "15.4.3": {
    status: "owned",
    reason:
      "LendLoop takes no locks; its only leases, the 120 s attempt lease and n8n's 600 s send lease on outbox and reminder rows, are set and cleared only by the outbox and n8n code, expire on their own and are tested, and attempts stop at 6.",
    evidence: [
      "convex/lib/outbox.ts#export const SEND_LEASE_MS = 600_000",
      "tests/convex/outbox.test.ts#the sweep leaves a sending row alone until 600 s have passed, then it goes back to pending with send_unconfirmed and backoff",
      "tests/convex/n8n-routes.test.ts#excludes a loan reminded today (sent, or sending under 600 s); includes failed, sending at 600 s or more, and yesterday's sent",
    ],
  },
  "15.4.4": {
    status: "gap",
    cause: "unverified",
    reason:
      "Per-user rate limits and per-run caps keep one user or job from monopolizing Convex, but how self-hosted Convex and n8n's runner share their threads between requests is undocumented and unprobed (inherited, unverified); Layer 4 (source at 4133a70, runner concurrency), production note.",
    evidence: ["convex/lib/limits.ts#export const RATE_LIMITS", "convex/lib/outbox.ts#export const SWEEP_BATCH = 25"],
  },

  // V16 Security Logging and Error Handling. docs/security/logging-inventory.md is the inventory (16.1.1) and holds
  // carries 1, 2, 18 and 23. LendLoop's function log lines live only in the backend's bounded log window.
  "16.1.1": {
    status: "owned",
    reason:
      "logging-inventory.md gives each layer's events, format, place, use, readers and retention: Next.js, Convex's function logs, the audit table, container output, n8n, the browser, and Clerk's Application Logs (1 day on Hobby, from Clerk's docs).",
    evidence: [
      `${LOGS}#Summary`,
      `${LOGS}#Observed on the running stack (2026-12-03)`,
      `${LOGS}#1 day on the Hobby plan this instance is on`,
      "https://clerk.com/docs/guides/dashboard/logs/overview",
    ],
  },
  "16.2.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex lines and audit rows carry UTC time, requestId, function, actor and decision; Next's admin lines the acting admin's subject, proxy refusals a requestId and a keyed tag of a client-settable x-forwarded-for hop (tested); Convex function logs hold no source address; production note.",
    evidence: [
      LOG_AT,
      "tests/convex/wrappers.test.ts#deny log line carries the same requestId as the audit row",
      "tests/unit/proxy.test.ts#a 405 writes one line: requestId, event, path, method, client; never the address",
      "tests/app/admin-actions.test.ts#Who acted, though Convex never answered",
      `${LOGS}#LendLoop's lines`,
    ],
  },
  "16.2.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "Every timestamp LendLoop writes is UTC (ISO with Z in log lines, epoch ms in audit rows, n8n on GENERIC_TIMEZONE=UTC), but the containers and Next.js use the host's clock, whose synchronization is the host's and unchecked; production note.",
    evidence: [LOG_AT, "docker-compose.yml#GENERIC_TIMEZONE: UTC", `${LOGS}#Clocks and time zones`],
  },
  "16.2.3": {
    status: "owned",
    reason:
      "Every place logs go is in logging-inventory.md, from the backend's log window and container output to n8n's run data and event files, and nothing ships logs elsewhere: no log stream is set, and Convex's beacon and n8n's diagnostics are off.",
    evidence: [`${LOGS}#No layer ships its logs anywhere else`, "docker-compose.yml#DISABLE_BEACON: \"true\"", "docker-compose.yml#N8N_DIAGNOSTICS_ENABLED: \"false\""],
  },
  "16.2.4": {
    status: "gap",
    cause: "hosting",
    reason:
      "Convex writes one JSON object per line, sharing requestId with its audit rows and across an /n8n/* request, but n8n, Next.js and Convex's own error lines use other formats and no log processor is in use (16.4.3); production note (Datadog).",
    evidence: [
      "convex/lib/log.ts#One JSON line per call.",
      "tests/convex/wrappers.test.ts#a mutation throw is masked at both layers, and the reject line and both wrapper lines share the route's requestId",
    ],
  },
  "16.2.5": {
    status: "gap",
    cause: "app",
    reason:
      "LendLoop's lines log ids and categorical reasons, never a body, email, token, key or nonce (tested), but Convex's own validator errors echo the caller's arguments and admin-written reasons enter audit rows verbatim (carry 8); Layer 4.",
    evidence: [
      "convex/lib/functions.ts#never a body, payload, key, signature or nonce",
      NO_PII_LOGS,
      CONVEX_ECHO,
      "tests/convex/admin.test.ts#the suspension's audit row keeps its reason",
    ],
  },
  "16.3.1": {
    status: "gap",
    cause: "vendor",
    reason:
      "Convex logs each call's token outcome (missing, invalid, pending, without a sid or from an ended session is an authz.deny) and audits a first sign-in, but sign-in happens at Clerk, whose logging of successes, failures and factors was not checked (inherited, unverified); Layer 4.",
    evidence: ["convex/lib/authz.ts#new SessionError(identity.subject, \"session_pending\")", "convex/lib/functions.ts#reason: e.reason", "convex/users.ts#user.first_seen"],
  },
  "16.3.2": {
    status: "gap",
    cause: "vendor",
    reason:
      "Every decision a function makes is recorded (deny lines, allow lines for queries, audit rows for mutations), but Convex answers cached queries without running them, so those reads leave no allow line (carry 2), short of the L3 clause's every decision; production note.",
    evidence: [
      "convex/lib/functions.ts#Queries can't write, so every decision goes to a log line",
      "tests/convex/wrappers.test.ts#query deny returns only the code; the reason goes to the log line",
      `${LOGS}#Cached queries leave no allow line (carry 2)`,
    ],
  },
  "16.3.3": {
    status: "gap",
    cause: "app",
    reason:
      "Wrapper denies, n8n signature failures, retention, a 429 on / and a refused HTTP method are logged as logging-inventory.md defines, and Convex logs its own validator refusals, but CSP violations (3.4.7), the proxy's extension 404s and TRACE (Next's own 500) leave no LendLoop line; Layer 4.",
    evidence: [
      `${LOGS}#Security events`,
      GENERIC_N8N,
      CONVEX_ECHO,
      "tests/unit/proxy.test.ts#a 429 on / writes one line naming the client the limiter counted",
    ],
  },
  "16.3.4": {
    status: "gap",
    cause: "app",
    reason:
      "Convex logs every unexpected error by name with its requestId and records failed deliveries and n8n's error reports as automation events, but browser-side errors and the Next.js server's failed Clerk calls are logged nowhere; Layer 4 (client error reporting).",
    evidence: [
      "tests/convex/wrappers.test.ts#from a userQuery handler: masked and logged with fn",
      "tests/integration/automation.int.test.ts#Convex down: a failed run can't be reported, so the operator gets the four-field email instead",
      "app/error.tsx#never error.message",
    ],
  },
  "16.4.1": {
    status: "gap",
    cause: "app",
    reason:
      "LendLoop's lines all go through one encoder that escapes every control and format character inside JSON (tested), but Convex's own validator errors echo the caller's arguments outside it and n8n's and Next.js's loggers were not checked; Layer 4.",
    evidence: ["convex/lib/log.ts#The single log encoder (ASVS 16.4.1)", "tests/convex/wrappers.test.ts#escapes the backslash, so the encoding round-trips unambiguously", CONVEX_ECHO],
  },
  "16.4.2": {
    status: "gap",
    cause: "hosting",
    reason:
      "Audit rows are append-only to every function but the retention job, and reading any log takes the admin key or Docker access, yet holders of either can edit or delete them (dashboard, npx convex import) and no copy leaves the host; production note.",
    evidence: [
      "convex/schema.ts#Append-only: nothing but the retention job may update or delete rows.",
      `${RISKY}#so the audit table is append-only to LendLoop's code but not to the key's holder`,
      `${LOGS}#Anyone with the admin key or Docker access can edit or delete logs`,
    ],
  },
  "16.4.3": {
    status: "gap",
    cause: "hosting",
    reason:
      "Every log stays on the host or inside the backend and nothing ships them to a separate system, on spec §7's known-gaps list; the production note names Convex log streams to Datadog.",
    evidence: [`${SPEC}#The production note names Convex log streams → Datadog.`, `${LOGS}#No separate log system`],
  },
  "16.5.1": {
    status: "owned",
    reason:
      "The UI and error boundaries show fixed text, /n8n/* answers generic bodies, error responses under next start (the README's run) carry no stack and no page mounts the dev overlay (both tested), and Convex hides other errors because REDACT_LOGS_TO_CLIENT is set (carry 1).",
    evidence: [
      "docker-compose.yml#REDACT_LOGS_TO_CLIENT: \"true\"",
      `${LOGS}#Generic errors to clients (carry 1)`,
      "app/error.tsx#never error.message",
      GENERIC_N8N,
      "tests/e2e/headers.spec.ts#error responses show no stack and no dev overlay",
    ],
  },
  "16.5.2": {
    status: "owned",
    reason:
      "When n8n, Mailpit or Convex is down or hangs, the outbox retries with backoff, a 60 s bound and dead-lettering, n8n's error workflow falls back to email, and the admin health view shows failures; integration tests stop each one.",
    evidence: [
      "tests/integration/automation.int.test.ts#n8n down then up: exactly one email arrives after a retry",
      "tests/integration/automation.int.test.ts#n8n hung (paused) then resumed: the 60 s bound settles the attempt as timeout, and exactly one email arrives",
      "tests/integration/automation.int.test.ts#Convex down: a failed run can't be reported, so the operator gets the four-field email instead",
      "tests/convex/outbox.test.ts#repeated 500s follow the 5 m, 30 m, 2 h and 6 h bounds",
    ],
  },
  "16.5.3": {
    status: "owned",
    reason:
      "Only a decision denies; any other throw rolls the whole mutation back, nonce and audit row included, so no write survives an error; an /n8n/* route refuses on any failure and the rate limiter fails closed (tested).",
    evidence: [
      ROLLBACK,
      "tests/convex/wrappers.test.ts#an AppError thrown by run is not a deny: it propagates and rolls back run's writes",
      "tests/convex/limits.test.ts#a limiter failure fails closed and writes nothing",
      "tests/convex/wrappers.test.ts#a mutation throw is masked at both layers, and the reject line and both wrapper lines share the route's requestId",
    ],
  },
  "16.5.4": {
    status: "gap",
    cause: "app",
    reason:
      "app/error.tsx, global-error.tsx, Convex's wrappers and n8n's error workflow catch everything and keep each process up, but the browser boundaries record nothing, so a client-side error's details are lost; Layer 4 (client error reporting).",
    evidence: ["app/error.tsx#Last-resort boundary", "app/global-error.tsx#Replaces the root layout when it fails", ROLLBACK],
  },

  // V17 WebRTC: LendLoop has no WebRTC (spec §7).
  "17.1.1": webrtc("TURN service"),
  "17.1.2": webrtc("TURN server to exhaust"),
  "17.2.1": webrtc("DTLS certificate or key"),
  "17.2.2": webrtc("media server or DTLS cipher suite"),
  "17.2.3": webrtc("media server checking SRTP authentication"),
  "17.2.4": webrtc("media server receiving SRTP packets"),
  "17.2.5": webrtc("media server to flood"),
  "17.2.6": webrtc("DTLS handshake to race"),
  "17.2.7": webrtc("audio or video recording"),
  "17.2.8": webrtc("DTLS certificate or SDP fingerprint to check"),
  "17.3.1": webrtc("signaling server to flood"),
  "17.3.2": webrtc("signaling server parsing messages"),
};
