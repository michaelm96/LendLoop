// Outbox delivery (spec §6.6, §6.7): constants, pure helpers, and the deliverability check and row transitions shared by
// the outbox functions and the n8n notifications route, so they can't drift. Every transition runs inside the caller's
// mutation (ASVS 2.3.3).
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { isRecipientAddress } from "./email";
import { log } from "./log";
import { hasLink } from "./validation";

export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
export const MAX_ATTEMPTS = 6;
export const LEASE_MS = 120_000; // a Convex attempt (outbox.deliver) holds a pending row this long
export const SEND_LEASE_MS = 600_000; // n8n holds a `sending` row this long
export const SWEEP_BATCH = 25;
export const FETCH_TIMEOUT_MS = 60_000;

// Every outbox lastError, a category and never a response body (ASVS 16.3.4). A union, so passing the requestId where
// the error goes does not compile.
export type LastError =
  | "config"
  | "timeout"
  | "network"
  | "send_failed"
  | "send_unconfirmed"
  | "loan_missing"
  | "tool_missing"
  | "recipient_missing"
  | "recipient_anonymized"
  | "no_email"
  | "lender_inactive"
  | "loan_not_overdue" // an escalation whose loan left `approved` before delivery
  | "recipient_suspended" // an escalation whose lender was suspended before delivery
  | `http_${number}`;

// Backoff after failed attempt 1-5, with ±10 % jitter (rand in [0, 1)) so rows that failed together don't retry together.
export function retryDelay(attempt: number, rand: number): number {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > BACKOFF_MS.length) throw new Error(`no backoff for attempt ${attempt}`);
  return BACKOFF_MS[attempt - 1] * (0.9 + 0.2 * rand);
}

// The outbound allow-list (ASVS 13.2.4, 13.2.5), checked on every delivery: plain http to the host `n8n` only. The URL
// that will be fetched is the one validated, so a base ending in `#` or `?` can't turn the path into a fragment or query.
export function webhookUrl(base: string | undefined): string | null {
  if (!base) return null;
  const url = `${base}/lendloop-notify`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const ok = u.protocol === "http:" && u.hostname === "n8n" && !u.username && !u.password && !u.search && !u.hash;
  return ok ? url : null;
}

type Row = Doc<"outbox">;

// The names n8n is handed to mail (outbox.payload, n8n.overdue). A name stored before hasLink existed (or edited in the
// database) may hold a link; it is never mailed: a person becomes "Neighbor" and a tool "(name hidden)" (R45, R56).
export const mailedName = (name: string | undefined): string => (!name || hasLink(name) ? "Neighbor" : name);
export const mailedToolName = (name: string): string => (hasLink(name) ? "(name hidden)" : name);

// Whether a row may still be emailed, from the current loan, tool and recipient: a skip reason, or the documents the
// email is built from. outbox.payload (Convex's delivery) and n8n's claim (the real send gate) both call it. payload's
// check and n8n's send are apart in time, so the claim re-checks in the same transaction that takes the row: nothing
// goes out that payload would now skip (R35; ASVS 15.4.2, 2.3.1; 14.2.4, 14.2.7: an erased recipient gets nothing).
// outbox.deliver re-runs payload on n8n's 409 only to label the refusal (R38). Reads only: a query and a check call it.
export async function deliverability(
  db: DatabaseReader,
  row: Row,
): Promise<LastError | { loan: Doc<"loans">; tool: Doc<"tools">; recipient: Doc<"users">; email: string }> {
  const loan = await db.get(row.loanId);
  if (loan === null) return "loan_missing";
  const tool = await db.get(loan.toolId); // a soft-removed tool still has a name: its cancellation emails go out
  if (tool === null) return "tool_missing";
  const recipient = await db.get(row.recipientId);
  if (recipient === null) return "recipient_missing";
  if (recipient.anonymizedAt !== undefined) return "recipient_anonymized";
  // An address stored before users.ensure applied n8n's rule is no address either (R36): Verify would refuse it.
  if (!isRecipientAddress(recipient.email)) return "no_email";
  // An escalation waits in the outbox (backoff, sweep) after the daily job enqueued it, so it is re-checked here: the
  // loan may have closed, or the lender been suspended, since (Decision 4; ASVS 2.3.1). Other kinds still go (R24).
  if (row.kind === "overdue_escalation") {
    if (loan.status !== "approved") return "loan_not_overdue";
    if (recipient.suspendedAt !== undefined) return "recipient_suspended";
  }
  return { loan, tool, recipient, email: recipient.email };
}

// Callers must gate on status first (a delivery counts whatever its attempt): this helper checks nothing.
export async function markDelivered(db: DatabaseWriter, row: Row, now: number): Promise<void> {
  await db.patch(row._id, { status: "delivered", nextAttemptAt: now });
  const loan = await db.get(row.loanId);
  // The loan is gone (retention): the email still went out, but there is no loan to record it on, so no event.
  if (loan === null) return;
  const kind = row.recipientId === loan.lenderId ? "lender_notified" : "borrower_notified";
  await db.insert("automationEvents", { loanId: row.loanId, kind, source: "convex", detail: `kind=${row.kind}`, at: now });
}

// Callers must gate on status and attempt first: this helper checks nothing. requestId correlates
// the log line with the caller's (spec §6.12).
export async function markFailed(db: DatabaseWriter, row: Row, now: number, error: LastError, requestId: string): Promise<void> {
  const attempt = row.attempts;
  // Attempt 6, and any malformed value (not an integer 1-5: only a buggy caller or a data edit makes one), goes dead.
  // Never a throw: the sweep handles expired send leases first, so one bad row would stall every delivery (ASVS 16.5.2).
  if (!(Number.isInteger(attempt) && attempt >= 1 && attempt < MAX_ATTEMPTS)) {
    await db.patch(row._id, { status: "dead", nextAttemptAt: now, lastError: error });
    await db.insert("automationEvents", {
      loanId: row.loanId,
      kind: "notification_dead",
      source: "convex",
      detail: `attempts=${attempt} lastError=${error}`,
      at: now,
    });
    log("error", "outbox.attempt_failed", { requestId, outboxId: row._id, attempt, error, status: "dead" });
    return;
  }
  const nextAttemptAt = now + retryDelay(attempt, Math.random());
  await db.patch(row._id, { status: "pending", nextAttemptAt, lastError: error });
  log("warn", "outbox.attempt_failed", { requestId, outboxId: row._id, attempt, error, status: "pending", nextAttemptAt });
}
