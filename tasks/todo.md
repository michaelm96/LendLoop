# LendLoop: roadmap

**Spec:** `docs/superpowers/specs/2026-12-01-lendloop-design.md` (approved 2026-12-01)
**Bar:** ASVS 5.0 Level 3 for everything our code controls. Every requirement is classified owned, inherited, gap or N/A. Never claim "L3 compliant".
**Submit point:** end of Layer 3. Layer 4 is optional polish.

## Layer 0: Infrastructure and feasibility spike
Plan: `docs/superpowers/plans/2026-12-01-lendloop-layer0-1.md`, Tasks 1–2
- [x] Task 1: pinned docker-compose (self-hosted Convex, n8n with runners, Postgres, Mailpit), ports bound to localhost only
- [x] Task 2: spike probes P1–P17, then `docs/spike/layer0-results.md`, then the gate (PROCEED or STOP)

## Layer 1: Core app
Plan: same file, Tasks 3–11
- [x] Task 3: scaffold, Clerk and Convex wiring, baseline headers
- [x] Task 4: domain constants, UTC dates, input validation
- [x] Task 5: schema, audited check/run wrappers, `users.ensure`/`me`, authorization matrix harness
- [x] Task 6: tools (public list, browse, owner create/edit/delete)
- [x] Task 7: loan lifecycle and outbox enqueue
- [x] Task 8: admin functions, operator `setRole`, `anonymizeUser`
- [x] Task 9: UI
- [x] Task 10: E2E, API-level authorization checks, accessibility
- [x] Task 11: `npm run check`, README setup, close the layer

## Layer 2: n8n automation (plan to be written after the spike)
- [ ] Outbox delivery action with backoff (1 m, 5 m, 30 m, 2 h, 6 h), then `dead`, plus a cron sweeper for stuck rows
- [ ] Signing protocol (raw body or envelope, per spike P11), separate keys per direction, key IDs, nonces, a ±300 s time window
- [ ] HTTP routes: overdue loans, record reminder (idempotent per loan and date), automation errors
- [ ] Workflows: request notification, daily overdue reminder (days 1–7) plus escalation, error workflow
- [ ] Automation activity on each loan (bonus), admin automation-health view
- [ ] Integration tests against compose; export workflows and scan them for secrets
- [ ] Rate limits and human-timing limits (component or table-based, per spike P4). Moved up from Layer 4 on 2026-12-01 because ASVS 2.4.1 is Level 2.
- [ ] Retention cron and inactive-user anonymization. Moved up from Layer 4 on 2026-12-01 because of 14.2.7.

## Layer 3: Docs (submittable)
- [ ] Full nonce-based Content Security Policy and the complete header set. Moved up from Layer 4 on 2026-12-01 because ASVS 3.4.3 is Level 2.
- [ ] README: setup, env vars, architecture, security and data-minimization decisions
- [ ] Production note (include: own Google OAuth client and consent screen; enterprise SSO via SAML/OIDC as the B2B next step; Clerk Pro for session timeouts)
- [ ] README: manual check steps for Google sign-in two-factor enforcement (owner kept Google sign-in, 2026-12-02; it can't be covered by automated tests)
- [ ] `docs/security/`: ASVS matrix (all 345 requirements), data classification, crypto inventory, logging inventory, secrets and rotation, sessions, risky components
- [ ] Talking points for the application email's security/privacy note. The owner writes the email.
- [ ] Clear-Site-Data on sign-out (ASVS 14.3.1, L1; spec §6.7)

## Layer 4: L3 hardening (plan to be written after Layer 3)
- [ ] Admin step-up (Clerk reverification plus a signed single-use assertion), V9 abuse tests
- [ ] Content Security Policy violation reporting (3.4.7)
- [ ] Key rotation
- [x] ~~Admin session termination (7.4.5)~~ Covered in Layer 1 by account suspension through the Clerk ban (owner decision 2026-12-02).
- [ ] Supply-chain CI (audit, osv-scanner, SBOM, gitleaks)
- [ ] Optional: TLS between services inside compose (Caddy internal CA)

## Review
### Layers 0–1 (closed 2026-12-02)
Changes from the plan, and why:
- **Account suspension added** (admin and operator): the Convex `suspendedAt` flag is authoritative, with a Clerk ban as the second layer (P17: a pre-ban token stays valid up to 60 s). On the admin path the ban is automatic (the server action bans once Convex says ok, with a retry button if Clerk fails); only the operator CLI path leaves it as a manual step. It covers admin session termination (7.4.5), so that item left Layer 4.
- **Google sign-in kept** (owner decision). Automated tests can't cover it, so the README gives a manual MFA-enforcement check.
- **MFA enforced at the Convex API layer**: a session without completed MFA is rejected there, not only in the UI (fix `efff5d7`).
- **`operatorMutation`** wrapper for CLI-only commands (`setRole`, `suspendUser`, `unsuspendUser`, `anonymizeUser`, `closeLoan`): audited, internal, addressed by email with loud failure on ambiguity.
- **Auto-decline audit**: declines done automatically by cascades (suspension, anonymization) write audit rows like manual actions.
- **Core rulings**: audited `check`/`run` wrappers with an authorization matrix harness; roles read from the table on every call (8.3.2); UTC dates and central input validation; Clerk email codes turned off and Client Trust handled in E2E setup (P8, P9).
- Spike grew from P1–P16 to P17 (Clerk ban).
- **Final whole-branch review** (with fixes, all re-verified): lender-side open loans block anonymization, plus an operator `closeLoan`; requests overlapping approved dates are refused; only the operator can lift operator suspensions; admin actions refuse anonymized targets; per-action conflict messages; client-side "today" for long-lived tabs; logging and encoder hardening; `.gitignore` covers `.env*`.

### Carried forward from the Layers 0–1 reviews
- **Layer 2:**
  - expire stale `requested` loans (cron), and stop stale requests counting as duplicates
  - add a `["toolId","status","endDate"]` index so request and approve stop reading every requested loan
  - outbox kind-collision guard once the `${loanId}:escalation` key exists
  - pick one audit and log naming convention before adding actions
  - n8n: give the duplicate webhook path a 2xx (P13), publish the error workflow (P14), set `misfirePolicy: coalesce_owner` (P16)
  - escalation must handle a suspended lender's open loans
- **Layer 3 docs:**
  - `REDACT_LOGS_TO_CLIENT` is load-bearing for generic client errors
  - cached Convex queries emit no allow log (platform limit)
  - Convex keeps deleted docs for 2 days (`DOCUMENT_RETENTION_DELAY`)
  - Clerk gaps: inactivity timeout is Pro-only; `__session` is not httpOnly (3.3.4)
  - the 6.3.6 email-path rows are inferred (P8)
  - the TOTP step-up still has to be proven (P6 only covered the password case)
  - decide whether U+00AD, tag characters and variation selectors are forbidden
  - audit reasons keep free text after anonymization
- **Layer 4:** admins can call `admin.suspendUser` directly and skip the Clerk ban; step-up closes this.
- **Polish:**
  - unban retry action
  - no component test for the `suspendedByOperator` UI gate
  - the operator can't take over an admin-imposed suspension without a brief unsuspend window
  - a request on a tool with an overdue approved loan is accepted, then refused at approve
  - moderate a11y heading-order on `/tools`
  - stale Clerk `e2e-` users if a run is hard-killed
