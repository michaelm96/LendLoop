import type { DatabaseWriter } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import type { NotificationKind } from "../schema";

// Transactional outbox (spec §6.6): written in the same mutation as the loan transition. References only; the PII
// payload is built at delivery time (§6.7). Layer 1 only enqueues; Layer 2 delivers.
// eventKey is unique per (loan version, recipient), so a replayed enqueue is a no-op (lookup-then-insert, §6.2).
export async function enqueueNotification(
  db: DatabaseWriter,
  n: { loanId: Id<"loans">; version: number; kind: NotificationKind; recipientId: Id<"users">; now: number },
): Promise<void> {
  const eventKey = `${n.loanId}:v${n.version}:${n.recipientId}`;
  const existing = await db
    .query("outbox")
    .withIndex("by_eventKey", (q) => q.eq("eventKey", eventKey))
    .first();
  if (existing !== null) return;
  await db.insert("outbox", {
    eventKey,
    kind: n.kind,
    loanId: n.loanId,
    recipientId: n.recipientId,
    status: "pending",
    attempts: 0,
    nextAttemptAt: n.now,
  });
}
