// Outbox delivery, Convex → n8n (spec §6.6, §6.7). The cron sweep claims due rows; deliver builds the minimal payload,
// signs it and POSTs it to the n8n webhook; settle records the outcome. n8n claims each email right before sending
// (row `sending`) and confirms after through the notifications route, which shares markDelivered/markFailed with settle.
// Every row change happens in one mutation, gated on status and attempt, so a stale actor can't corrupt a row (ASVS 2.3.3).
import { v, type VString } from "convex/values";
import { internal } from "./_generated/api";
import type { DatabaseReader } from "./_generated/server";
import { systemAction, systemMutation, systemQuery } from "./lib/functions";
import { log } from "./lib/log";
import { FETCH_TIMEOUT_MS, LEASE_MS, MAX_ATTEMPTS, SWEEP_BATCH, markDelivered, markFailed, webhookUrl, type LastError } from "./lib/outbox";
import { SIGNATURE_HEADER, buildBody, hmacHex } from "./lib/signing";

const ref = { id: v.id("outbox"), attempt: v.number() };
// Typed for the compiler only (settle is internal: deliver is its one caller); a template literal has no validator.
const vLastError = v.string() as VString<LastError>;

const due = async (db: DatabaseReader, status: "sending" | "pending", now: number, n: number) =>
  n > 0 ? db.query("outbox").withIndex("by_status_next", (q) => q.eq("status", status).lte("nextAttemptAt", now)).take(n) : [];

export const sweep = systemMutation({
  action: "outbox.sweep",
  args: {},
  handler: async ({ db, scheduler, now, requestId }) => {
    // Expired n8n send leases first: n8n never confirmed, so the email may not have gone out. Retried (Decision 2).
    const expired = await due(db, "sending", now, SWEEP_BATCH);
    for (const row of expired) await markFailed(db, row, now, "send_unconfirmed", requestId);
    for (const row of await due(db, "pending", now, SWEEP_BATCH - expired.length)) {
      // An expired lease on attempt 6 leaves a due pending row at 6: that attempt never settled, so it timed out. A
      // malformed value (not an integer 0-5) goes dead the same way, instead of being re-claimed forever (ASVS 16.5.2).
      if (!(Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts < MAX_ATTEMPTS)) {
        await markFailed(db, row, now, "timeout", requestId);
        continue;
      }
      const attempt = row.attempts + 1;
      await db.patch(row._id, { attempts: attempt, nextAttemptAt: now + LEASE_MS });
      await scheduler.runAfter(0, internal.outbox.deliver, { id: row._id, attempt });
    }
  },
});

export const payload = systemQuery({
  args: ref,
  handler: async ({ db }, { id, attempt }) => {
    const row = await db.get(id);
    if (row === null || row.status !== "pending" || row.attempts !== attempt) return { state: "stale" as const };
    const skip = (reason: LastError) => ({ state: "skip" as const, reason });
    const loan = await db.get(row.loanId);
    if (loan === null) return skip("loan_missing");
    const tool = await db.get(loan.toolId); // a soft-removed tool still has a name: its cancellation emails go out
    if (tool === null) return skip("tool_missing");
    const recipient = await db.get(row.recipientId);
    if (recipient === null) return skip("recipient_missing");
    if (recipient.anonymizedAt !== undefined) return skip("recipient_anonymized");
    if (!recipient.email) return skip("no_email");
    // An escalation waits in the outbox (backoff, sweep) after the daily job enqueued it, so it is re-checked here: the
    // loan may have closed, or the lender been suspended, since (Decision 4; ASVS 2.3.1). Other kinds still go (R24).
    if (row.kind === "overdue_escalation") {
      if (loan.status !== "approved") return skip("loan_not_overdue");
      if (recipient.suspendedAt !== undefined) return skip("recipient_suspended");
    }
    const counterparty = await db.get(row.recipientId === loan.lenderId ? loan.borrowerId : loan.lenderId);
    // Exactly these fields reach n8n (ASVS 14.2.6): the recipient's own email is the only email, and no internal id is
    // among them. The envelope eventId (the eventKey) embeds the loan id and, but for an escalation, the recipient's user id.
    return {
      state: "send" as const,
      eventId: row.eventKey,
      fields: {
        kind: row.kind,
        recipientEmail: recipient.email,
        recipientDisplayName: recipient.displayName || "Neighbor",
        counterpartyDisplayName:
          counterparty === null || counterparty.anonymizedAt !== undefined ? "deleted user" : counterparty.displayName || "Neighbor",
        toolName: tool.name,
        startDate: loan.startDate,
        endDate: loan.endDate,
        status: loan.status,
        attempt,
      },
    };
  },
});

export const settle = systemMutation({
  action: "outbox.settle",
  args: { ...ref, outcome: v.union(v.literal("delivered"), v.literal("skipped"), v.literal("failed")), error: v.optional(vLastError) },
  handler: async ({ db, now, requestId }, { id, attempt, outcome, error }) => {
    const row = await db.get(id);
    if (row === null) return;
    if (outcome === "delivered") {
      // A 2xx proves the email went out, whatever attempt sent it. A row already final stays as it is.
      if (row.status === "pending" || row.status === "sending") await markDelivered(db, row, now);
      return;
    }
    if (error === undefined) throw new Error(`outbox.settle ${outcome} needs a reason`);
    // Only the attempt holding a pending row may fail or skip it. While n8n holds the claim (`sending`), its sent or
    // failed call, or the send lease, decides.
    if (row.status !== "pending" || row.attempts !== attempt) {
      log("info", "outbox.settle_ignored", { requestId, outboxId: id, attempt, outcome, status: row.status, rowAttempt: row.attempts });
      return;
    }
    if (outcome === "failed") return markFailed(db, row, now, error, requestId);
    await db.patch(id, { status: "skipped", nextAttemptAt: now, lastError: error });
    await db.insert("automationEvents", { loanId: row.loanId, kind: "notification_skipped", source: "convex", detail: error, at: now });
  },
});

// One POST bounded by an AbortController and a Promise.race timer, both FETCH_TIMEOUT_MS, so it ends even if the
// runtime's fetch ignores the signal. Returns the status or a failure category; the response body is never read.
async function post(url: string, body: string, signature: string): Promise<number | "timeout" | "network"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, FETCH_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signature },
        body,
        redirect: "manual", // a redirect is a failure (http_3xx), never followed off the allow-list
        signal: controller.signal,
      }),
      timedOut,
    ]);
    return res === "timeout" ? res : res.status;
  } catch {
    return controller.signal.aborted ? "timeout" : "network";
  } finally {
    clearTimeout(timer);
  }
}

export const deliver = systemAction({
  action: "outbox.deliver",
  args: ref,
  // Annotated: deliver reads its own module's api types, so inference would be circular.
  handler: async ({ runQuery, runMutation, now, requestId }, { id, attempt }): Promise<null> => {
    const p = await runQuery(internal.outbox.payload, { id, attempt });
    if (p.state === "stale") return null;
    const settle = (outcome: "delivered" | "skipped" | "failed", error?: LastError): Promise<null> =>
      runMutation(internal.outbox.settle, { id, attempt, outcome, error });
    if (p.state === "skip") return settle("skipped", p.reason);
    // Validated on every delivery, before signing (Web Crypto refuses an empty HMAC key).
    const url = webhookUrl(process.env.N8N_WEBHOOK_BASE_URL);
    const key = process.env.LENDLOOP_C2N_KEY;
    const keyId = process.env.LENDLOOP_C2N_KEY_ID;
    if (url === null || !key || !keyId) return settle("failed", "config");
    const body = buildBody(keyId, p.eventId, p.fields, now); // a fresh nonce per attempt
    const sent = await post(url, body, `v1=${await hmacHex(key, body)}`);
    if (typeof sent !== "number") return settle("failed", sent);
    if (sent >= 200 && sent < 300) return settle("delivered");
    // n8n replies 502 only after Convex granted its claim (the n8n contract), and its own failed step records send_failed
    // with backoff, so settling here would back off twice. If that failed call was lost, the row is still `sending` and
    // the send lease recovers it; if the row is still `pending` (no claim of n8n's landed), the 120 s Convex lease does.
    if (sent === 502) {
      log("info", "outbox.left_to_n8n", { requestId, outboxId: id, attempt });
      return null;
    }
    return settle("failed", `http_${sent}`);
  },
});
