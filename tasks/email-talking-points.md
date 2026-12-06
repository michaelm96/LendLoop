# Email talking points: security and privacy

Raw material for the application email's "security/privacy consideration in a healthcare or similar context". The owner writes the email.

Each point below is a fact from this build, with the evidence that backs it. Nothing here claims that LendLoop meets ASVS or any regulation. LendLoop lends tools between neighbours; it is not a health app. No privacy regulation shaped its data levels (`docs/security/data-classification.md#No privacy regulation is named for LendLoop`). Each point says what would carry over to health data.

1. **The automation gets only the fields each email needs.**
   - **Fact.** Convex sends n8n exactly 9 fields per notification, the recipient's own address being the only email, and 5 fields per overdue loan. The outbox stores references, never an email or a name.
   - **Evidence.** `tests/convex/outbox.test.ts#with only the envelope and the 9 fields`, `tests/convex/n8n-routes.test.ts#items carry exactly the 5 fields`, `tests/convex/loans.test.ts#a whole lifecycle leaves unique eventKeys and no email or name in the outbox`.
   - **Carries over.** The same rule keeps clinical detail out of the notification path.
2. **The public page and the API never return an email.**
   - **Fact.** Anonymous visitors see only the name and category of available tools. No query returns an email address, and signed-in users see each other's display names only.
   - **Evidence.** `tests/convex/tools.test.ts#listPublic returns only name and category`, `convex/lib/dto.ts#Email is in no DTO`, `tests/convex/tools.test.ts#browse never exposes email`.
   - **Carries over.** Each screen shows only the identifiers it needs.
3. **An audit trail that application code doesn't rewrite.**
   - **Fact.** Every allowed mutation, and every denied one from a known user except a rate-limit refusal, writes an audit row with the actor, action, target, decision, UTC time and request id. No function except the retention job changes that row (read from the code; no test enforces this), and a denial's log line shares its request id with its audit row. Log lines carry ids and categorical reasons, never an email, a token or a request body, and every value passes through one encoder that escapes control characters.
   - **Honest limit.** Whoever holds the Convex admin key can still edit these rows, and no copy leaves the host yet.
   - **Evidence.** `convex/schema.ts#Append-only: nothing but the retention job may update or delete rows.`, `tests/convex/wrappers.test.ts#deny log line carries the same requestId as the audit row`, `convex/lib/log.ts#encodeLogValue`.
4. **Retention and erasure, including what erasure leaves behind.**
   - **Fact.** A daily job deletes closed loans after 180 days and audit rows after 365. It anonymizes users who have been inactive for 12 months, and the tests pin each boundary to the millisecond. The data-classification doc lists what survives an erasure: Convex's document history for at least 14 days, admin-written reasons in audit rows, n8n's failed runs for up to about 169 hours (an accepted trade-off), and, after automatic anonymization, the user's Clerk account, which an operator must delete by hand.
   - **Evidence.** `convex/lib/retention.ts#export const RETENTION`, `tests/convex/retention.test.ts#cutoffs: a row exactly at the cutoff is kept, one 1 ms older is deleted`, `tests/convex/retention.test.ts#an inactive user, by lastSeenAt: 365 days exactly is kept, 1 ms more is anonymized`, `docs/security/data-classification.md#What erasure leaves`.
   - **Carries over.** A deletion request has a written answer to "what is still kept, and for how long".
5. **MFA on every sign-in, and the API refuses a session that hasn't set it up.**
   - **Fact.** Clerk requires an authenticator code or a backup code. Convex refuses any session Clerk still marks pending (`sts` not `active`); with Clerk's Require MFA setting on, that is every session that hasn't set up MFA, so an account that is only half-enrolled reaches no data.
   - **Honest limit.** The limits were probed and written down: TOTP is not phishing-resistant, Clerk accepts a code for up to 90 s, and Convex can't see which factor a session used.
   - **Evidence.** `tests/convex/wrappers.test.ts#session status: only an active (MFA-complete) session reaches the API`, `tests/e2e/flows.spec.ts#Convex rejects a pending (MFA not enrolled) session token`, `docs/security/sessions.md#Clerk probes (C9)`.
6. **Service-to-service calls are signed.**
   - **Fact.** Convex and n8n sign every request with HMAC-SHA256, with one key per direction, and signatures are compared in constant time. Each request carries a fresh nonce and must arrive within ±300 s. Convex refuses a reused n8n nonce. n8n keeps no nonce store; Convex's once-per-attempt claim stops a replayed notification.
   - **Honest limit.** Inside the compose network the hops are plain HTTP, the replies are not yet signed, and the signature covers the body but not the route (today no two routes take the same set of fields, and `parseSigned` refuses unknown fields, so a body signed for one is not accepted by another).
   - **Evidence.** `tests/unit/signing.test.ts#compares in constant time: crypto.subtle.verify, never a hex string compare`, `tests/convex/n8n-routes.test.ts#a signed request → 200; the identical request again → 401 replay, with nothing more written`.
   - **Carries over.** An integration with a health system gets the same treatment: authenticated requests that can't be replayed.
7. **An honest classification against OWASP ASVS 5.0.**
   - **Fact.** All 345 requirements are classified in a generated matrix. Each row has a reason and evidence, and a unit test checks that every file citation in it resolves. The build aims at a Level 3 bar and claims no conformance. Level 1 is not met: 23 of its 70 requirements are gaps. The matrix counts 345 requirements: 91 owned, 34 inherited, 79 N/A and 141 gaps. By cause, the gaps are 65 vendor, 32 hosting, 33 app and 11 unverified. The app and unverified gaps are the ones this repo could still close or settle, in whole or in part. By owner decision (2026-12-04), 36 of those 44 are planned for Layer 4; the other 8 go to the production note or are accepted.
   - **Many vendor gaps were probed rather than assumed.** For example, Clerk's sign-in ignores password input past 72 bytes. Others rest on vendor docs or source.
   - **Evidence.** `docs/security/asvs-matrix.md`, `tests/unit/asvs-matrix.test.ts#every ASVS 5.0 requirement has a row`, `tests/e2e/clerk-probes.spec.ts#6.2.8: changed case or spacing is refused, but sign-in ignores whatever follows a 72-byte password`.
8. **What production would add.**
   - **Fact.** Production would add:
     - the app's own Google OAuth client;
     - Clerk Pro, with a lifetime of at most 24 hours and an inactivity timeout of at most 1 hour;
     - HTTPS on every hop, internal ones included;
     - per-source limits at the edge;
     - a vault for secrets;
     - logs shipped to Datadog;
     - a real mail provider with SPF, DKIM and DMARC;
     - backup and document-history periods written into the erasure procedure.
   - **Evidence.** `docs/production-note.md`.
