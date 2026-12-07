// Retention periods and caps (spec §6.8; plan Global Constraints and Decision 8; ASVS 14.2.7). "Older than" means
// strictly before the cutoff: a row exactly at it is kept.
const DAY = 86_400_000;

// Clerk's absolute session lifetime: 7 days, the Hobby plan's locked default (Clerk Dashboard, read 2026-12-03;
// docs/security/sessions.md). The two session periods below must outlast it: a session row deleted while Clerk still
// honours its sid lets that sid in again (users.ensure re-inserts it open). If the lifetime is ever raised, raise this
// with it (review M-7; docs/production-note.md).
export const CLERK_SESSION_LIFETIME_MS = 7 * DAY;

export const RETENTION = {
  closedLoanMs: 180 * DAY, // by closedAt, else _creationTime (rows closed before Layer 2)
  reminderMs: 90 * DAY, // by recordedAt
  automationEventMs: 90 * DAY, // by at
  outboxDoneMs: 30 * DAY, // delivered or skipped, by nextAttemptAt (the settle time)
  outboxDeadMs: 90 * DAY, // dead, by nextAttemptAt
  auditMs: 365 * DAY, // by at
  removedToolMs: 30 * DAY, // by removedAt, once no loan references the tool
  inactiveUserMs: 365 * DAY, // by lastSeenAt
  endedSessionMs: CLERK_SESSION_LIFETIME_MS + DAY, // by endedAt; a sid Clerk never revoked is accepted once its row is gone
  idleSessionMs: CLERK_SESSION_LIFETIME_MS + DAY, // by lastActiveAt, so the session can't still be live
  // Deletions per table per transaction (a pass): spec §6.8 said per run, before R75 let a full pass run again.
  perTable: 500,
  // Passes per delete step per run (R75): one abusive account's daily deny rows (humanTiming 60/min, 86,400 a day) fit in
  // 200 × 500.
  maxPasses: 200,
  anonymizations: 100, // per run
  // A suspended owner's hidden listings are soft-removed by the anonymization (R65), one index range each: once a run's
  // anonymizations have removed this many, the users step stops and the rest wait for the next run.
  listingRemovals: 100,
  nonces: 1000, // per purgeNonces run
  // Rows read per pass (tools) or per run (users) by the two cursor scans (R61). Sized to each step's ~1,000 index-range budget (convex/retention.ts).
  toolPage: 500,
  userPage: 300,
} as const;
