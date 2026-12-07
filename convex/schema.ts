import { defineSchema, defineTable } from "convex/server";
import { v, type Infer } from "convex/values";
import { vCategory, vCondition, vLoanStatus } from "./lib/domain";

export const vNotificationKind = v.union(
  v.literal("request_created"),
  v.literal("request_approved"),
  v.literal("request_declined"),
  v.literal("request_auto_declined"),
  v.literal("request_cancelled"),
  v.literal("loan_cancelled"),
  v.literal("loan_cancelled_by_admin"),
  v.literal("overdue_escalation"),
  v.literal("request_expired"),
);
export type NotificationKind = Infer<typeof vNotificationKind>;

export default defineSchema({
  users: defineTable({
    tokenIdentifier: v.string(),
    clerkUserId: v.string(), // = identity.subject
    role: v.union(v.literal("user"), v.literal("admin")),
    trustedLender: v.boolean(),
    displayName: v.optional(v.string()), // optional: anonymization wipes it (spec §6.8)
    email: v.optional(v.string()), // PII: only ever sent to n8n as a recipient, never in a DTO
    createdAt: v.number(),
    lastSeenAt: v.number(),
    anonymizedAt: v.optional(v.number()),
    // Who erased the row. users.ensure reactivates only "retention" (an inactive user coming back); an operator's erasure
    // (and a legacy row with no value) is refused, so signing in can't undo it.
    anonymizedBy: v.optional(v.union(v.literal("operator"), v.literal("retention"))),
    suspendedAt: v.optional(v.number()),
    suspendedBy: v.optional(v.union(v.id("users"), v.literal("operator"))),
    suspensionReason: v.optional(v.string()),
  })
    .index("by_token", ["tokenIdentifier"])
    .index("by_email", ["email"])
    .index("by_clerk_id", ["clerkUserId"])
    // retention's inactive-user scan: eq(anonymizedAt, undefined) leaves anonymized rows out of the range (R61)
    .index("by_anon_last_seen", ["anonymizedAt", "lastSeenAt"]),

  // One row per Clerk session (the token's sid) that reached Convex: the ended-session list (ASVS 7.4.1). An ended row
  // refuses that sid's tokens at once (lib/authz.ts); a sid with no row is allowed, since users.ensure writes it.
  sessions: defineTable({
    sid: v.string(),
    userId: v.id("users"),
    firstSeenAt: v.number(),
    lastActiveAt: v.number(), // the last users.ensure on this sid
    endedAt: v.optional(v.number()),
  })
    .index("by_sid", ["sid"])
    .index("by_user", ["userId", "endedAt"]) // eq(endedAt, undefined): a user's open sessions (lib/cascade.ts)
    // retention's two scans
    .index("by_ended", ["endedAt"])
    .index("by_last_active", ["lastActiveAt"]),

  tools: defineTable({
    ownerId: v.id("users"),
    name: v.string(),
    category: vCategory,
    condition: vCondition,
    description: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    removedAt: v.optional(v.number()),
    removedBy: v.optional(v.id("users")),
    removalReason: v.optional(v.string()),
  })
    .index("by_owner", ["ownerId"])
    .index("by_category", ["category"])
    .index("by_removed", ["removedAt"]),

  loans: defineTable({
    toolId: v.id("tools"),
    lenderId: v.id("users"), // denormalized at request time
    borrowerId: v.id("users"),
    startDate: v.string(), // YYYY-MM-DD, UTC
    endDate: v.string(),
    status: vLoanStatus,
    decidedAt: v.optional(v.number()),
    returnedAt: v.optional(v.number()),
    closedAt: v.optional(v.number()), // set on every terminal transition (retention reads it; absent on pre-Layer-2 rows)
    escalatedAt: v.optional(v.number()), // the once-per-loan escalation marker; outlives the outbox row (R64)
    version: v.number(), // increments on every transition; part of the outbox eventKey
  })
    .index("by_tool_status_end", ["toolId", "status", "endDate"])
    .index("by_borrower", ["borrowerId"])
    .index("by_lender", ["lenderId"])
    .index("by_status_end", ["status", "endDate"])
    .index("by_status_escalated_end", ["status", "escalatedAt", "endDate"]) // jobs.daily: loans not yet escalated (R64)
    .index("by_status_start", ["status", "startDate"])
    .index("by_status_closed", ["status", "closedAt"]),

  // References only: the PII payload is built at delivery time (Layer 2).
  outbox: defineTable({
    eventKey: v.string(),
    kind: vNotificationKind,
    loanId: v.id("loans"),
    recipientId: v.id("users"),
    // pending (Convex attempting or waiting) → sending (n8n holds the claim) → delivered; failures back to pending or dead.
    status: v.union(v.literal("pending"), v.literal("sending"), v.literal("delivered"), v.literal("dead"), v.literal("skipped")),
    attempts: v.number(),
    nextAttemptAt: v.number(),
    lastError: v.optional(v.string()),
    claimedAttempt: v.optional(v.number()), // the last attempt n8n's claim was granted on: one claim per attempt
  })
    .index("by_eventKey", ["eventKey"])
    .index("by_status_next", ["status", "nextAttemptAt"]),

  reminders: defineTable({
    loanId: v.id("loans"),
    forDate: v.string(),
    // sending (n8n holds the claim, recordedAt = claim time) → sent | failed; a sending row 600 s old may be re-claimed.
    status: v.union(v.literal("sending"), v.literal("sent"), v.literal("failed")),
    executionId: v.string(),
    recordedAt: v.number(),
  })
    .index("by_loan_date", ["loanId", "forDate"])
    .index("by_recorded", ["recordedAt"]),

  automationEvents: defineTable({
    loanId: v.optional(v.id("loans")),
    kind: v.string(),
    source: v.union(v.literal("convex"), v.literal("n8n")),
    detail: v.string(), // non-PII
    at: v.number(),
  })
    .index("by_loan", ["loanId"])
    .index("by_at", ["at"])
    .index("by_kind_at", ["kind", "at"]), // n8n.overdue's once-per-day overdue_capped check: a point read

  // Append-only: nothing but the retention job may update or delete rows.
  auditEvents: defineTable({
    at: v.number(),
    requestId: v.string(),
    actorId: v.optional(v.id("users")),
    actor: v.union(v.literal("user"), v.literal("operator"), v.literal("system"), v.literal("n8n")),
    action: v.string(),
    targetType: v.string(),
    targetId: v.optional(v.string()),
    decision: v.union(v.literal("allow"), v.literal("deny")),
    reason: v.optional(v.string()),
  }).index("by_at", ["at"]),

  // Where retention's two blockable scans resume (R61). A cursor is valid only for the query that produced it.
  retentionCursors: defineTable({
    name: v.union(v.literal("tools"), v.literal("users")),
    cursor: v.union(v.string(), v.null()), // null: start from the beginning
  }).index("by_name", ["name"]),

  // Spent admin assertion nonces (lib/functions.ts spendAssertion), kept until their assertion's exp has passed.
  adminNonces: defineTable({
    nonce: v.string(),
    exp: v.number(),
  })
    .index("by_nonce", ["nonce"])
    .index("by_exp", ["exp"]),

  usedNonces: defineTable({
    nonce: v.string(),
    expiresAt: v.number(),
  })
    .index("by_nonce", ["nonce"])
    .index("by_expires", ["expiresAt"]),
});
