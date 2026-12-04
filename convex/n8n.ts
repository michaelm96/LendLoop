// n8n's write-backs (spec §6.3 service subject, §6.6): four narrow operations, each a serviceMutation reached only
// through its signed route in convex/http.ts. None acts for a user or reaches data beyond its purpose (ASVS 8.3.3).
// check (read-only) makes every decision and puts it in the plan and the audit reason; run applies exactly that
// decision. So a claim, a confirmation or a failure is one atomic step gated on the row's current state, and a
// stale or concurrent call can't corrupt a row or send twice (ASVS 2.3.3, 15.4.2). Business-rule denials are
// AppErrors from check: a 400 with the generic body, never a 500 (ASVS 16.5.3). authProbe, below them, is the routes'
// own alarm counter, not a write-back.
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { DatabaseReader } from "./_generated/server";
import { addDays, daysBetween } from "./lib/dates";
import { isRecipientAddress } from "./lib/email";
import { AppError } from "./lib/errors";
import { serviceMutation, systemMutation } from "./lib/functions";
import { RATE_LIMITS } from "./lib/limits";
import { log } from "./lib/log";
import { SEND_LEASE_MS, deliverability, mailedName, mailedToolName, markDelivered, markFailed } from "./lib/outbox";
import { cleanText } from "./lib/validation";

const vStep = v.union(v.literal("claim"), v.literal("sent"), v.literal("failed"));
const OVERDUE_DAYS = 7; // overdue = approved with endDate in [today−7, today−1]
// Per list (spec §6.6). A full list repeats the same oldest 200 every day, so newer overdue loans get no reminder until
// older ones leave the window: a full list writes an overdue_capped event, once per forDate (ASVS 16.5.2).
const OVERDUE_MAX = 200;
// Loans read per list, skipped ones included (carry 28): about 3 reads each, so 1,000 stays under Convex's 4,096
// index ranges per transaction (inferred, R61) and the list never fails for its size, as jobs.ts ESCALATION_SCAN_LIMIT.
export const OVERDUE_SCAN_LIMIT = 1000;
// A reminder claim holds for the same 600 s as an outbox send lease; after that it may be re-claimed (Decision 2).
const REMINDER_LEASE_MS = SEND_LEASE_MS;

// POST /n8n/notifications. The envelope eventId is the outbox eventKey. n8n claims right before sending and confirms
// after, so each attempt sends at most one email: only the pending row on that attempt (set by the sweep) can be
// claimed, and only once (n8n's failed puts the row back to pending on the same attempt, so claimedAttempt remembers
// it), and only while payload would still send it: a claim can land after the row stopped being deliverable (the
// loan closed, the lender was suspended or the recipient was erased), late after a backoff (R35) or within deliver's
// fetch (R38). Such a denial writes nothing: n8n answers a waiting deliver 409, and deliver re-runs payload and settles
// the row skipped; otherwise the next sweep's payload skips it. sent counts whatever the attempt; failed applies only
// to n8n's own claim on that attempt. Neither re-checks: once n8n holds a claim the email may be out, so it must be
// recordable.
export const notificationStep = serviceMutation({
  action: ({ step }) => `n8n.notification_${step}`,
  args: { step: vStep, attempt: v.number() },
  check: async ({ db }, { step, attempt }, { eventId }) => {
    const row = await db.query("outbox").withIndex("by_eventKey", (q) => q.eq("eventKey", eventId)).first();
    if (row === null) throw new AppError("NOT_FOUND", "outbox_row_missing");
    const allowed =
      step === "claim"
        ? row.status === "pending" && row.attempts === attempt && row.claimedAttempt !== attempt
        : step === "sent"
          ? row.status === "pending" || row.status === "sending"
          : row.status === "sending" && row.attempts === attempt;
    // Only a claim the row state allows is re-checked, so every other reason keeps its format. A skip is {send: false},
    // never an AppError: a 400 would send n8n down its claim-failure path and report an n8n_error.
    const d = step === "claim" && allowed ? await deliverability(db, row) : null;
    const skip = typeof d === "string" ? ` skip=${d}` : "";
    const apply = allowed && !skip;
    const reason = `attempt=${attempt} ${step === "claim" ? "granted" : "applied"}=${apply}${skip}`;
    return { row, apply, audit: { targetType: "outbox", targetId: row._id, reason } };
  },
  run: async ({ db, now, requestId }, { step, attempt }, { row, apply }) => {
    if (step === "claim") {
      if (apply) await db.patch(row._id, { status: "sending", nextAttemptAt: now + SEND_LEASE_MS, claimedAttempt: attempt });
      return { send: apply };
    }
    if (apply && step === "sent") await markDelivered(db, row, now);
    if (apply && step === "failed") await markFailed(db, row, now, "send_failed", requestId);
    return {};
  },
});

// The overdue list's rule for the borrower, and the claim's re-check of it in the claiming transaction (M5), so the two
// can't disagree: a borrower erased (anonymizeUser doesn't wait for loans they borrow) or left without a usable address
// after the list was read is never mailed. A stored address n8n refuses is no address (R41): Compose would throw on it
// and record reminder_failed every day.
async function mailTo(db: DatabaseReader, loan: Doc<"loans">): Promise<{ borrower: Doc<"users">; email: string } | "borrower_missing" | "borrower_anonymized" | "no_email"> {
  const borrower = await db.get(loan.borrowerId);
  if (borrower === null) return "borrower_missing";
  if (borrower.anonymizedAt !== undefined) return "borrower_anonymized";
  if (!isRecipientAddress(borrower.email)) return "no_email";
  return { borrower, email: borrower.email };
}

// POST /n8n/overdue. Oldest endDate first; the cap counts listed loans, so loans already reminded never hide later ones.
// Each item carries exactly these 5 fields: the borrower's own email is the only email, and no lender data (ASVS 14.2.6).
// A stored name with a link is mailed as "Neighbor" or "(name hidden)" (R45, R56).
export const overdue = serviceMutation({
  action: "n8n.list_overdue",
  args: {},
  check: async ({ db, now, today }) => {
    const loans = [];
    const window = db
      .query("loans")
      .withIndex("by_status_end", (q) => q.eq("status", "approved").gte("endDate", addDays(today, -OVERDUE_DAYS)).lte("endDate", addDays(today, -1)));
    // shortcut: the scan stops at 1,000 loans scanned per list, so loans behind that many skipped ones get no reminder from this list (logged as n8n.overdue_scan_capped); keep reminded loans out of the scan's index range if that line appears.
    let scanned = 0;
    let scanCapped = false;
    for await (const loan of window) {
      if (scanned >= OVERDUE_SCAN_LIMIT) {
        scanCapped = true;
        break;
      }
      scanned++;
      const to = await mailTo(db, loan);
      if (typeof to === "string") continue;
      const reminder = await db.query("reminders").withIndex("by_loan_date", (q) => q.eq("loanId", loan._id).eq("forDate", today)).first();
      if (reminder?.status === "sent" || (reminder?.status === "sending" && now - reminder.recordedAt < REMINDER_LEASE_MS)) continue;
      const tool = await db.get(loan.toolId); // a soft-removed tool keeps its name; a missing one can't be described
      if (tool === null) continue;
      loans.push({ loanId: loan._id, borrowerEmail: to.email, borrowerDisplayName: mailedName(to.borrower.displayName), toolName: mailedToolName(tool.name), endDate: loan.endDate });
      if (loans.length === OVERDUE_MAX) break;
    }
    // Every overdue_capped event at or after today's UTC midnight is today's: `at` and forDate come from the same now.
    // A point read on (kind, at), so other events that day are never read (ASVS 16.5.2).
    const capped =
      loans.length === OVERDUE_MAX &&
      (await db.query("automationEvents").withIndex("by_kind_at", (q) => q.eq("kind", "overdue_capped").gte("at", Date.parse(today))).first()) === null;
    return { loans, capped, scanCapped, audit: { targetType: "loans", reason: `count=${loans.length}` } };
  },
  run: async ({ db, now, today, requestId }, _args, { loans, capped, scanCapped }) => {
    if (scanCapped) log("warn", "n8n.overdue_scan_capped", { requestId, scanned: OVERDUE_SCAN_LIMIT, limit: OVERDUE_SCAN_LIMIT });
    if (capped) await db.insert("automationEvents", { kind: "overdue_capped", source: "convex", detail: `count=${OVERDUE_MAX} forDate=${today}`, at: now });
    return { forDate: today, loans };
  },
});

// POST /n8n/reminders. Claim before sending, then sent or failed, all on the (loanId, forDate) row. forDate may be
// yesterday: a run that started before UTC midnight writes back after it. Only a claim checks the loan's state (R14)
// and the borrower (M5): once n8n holds a claim the email may have gone out, so sent and failed are recorded even if the
// loan closed or the borrower was erased since. A claim outside the 1-7 day window, or on a loan that is requested,
// declined or cancelled, is a CONFLICT: forDate comes from the list, and an approved, overdue loan can only become
// returned or notReturned, so no race leads there. A loan returned or closed between the list and the claim is that
// race, so it is a skip (loan_state), like the borrower's.
export const reminderStep = serviceMutation({
  action: ({ step }) => `n8n.reminder_${step}`,
  args: { loanId: v.string(), forDate: v.string(), step: vStep, executionId: v.string() },
  check: async ({ db, now, today }, { loanId, forDate, step, executionId }) => {
    const id = db.normalizeId("loans", loanId);
    if (id === null) throw new AppError("INVALID_INPUT", "loan_id_invalid");
    if (forDate !== today && forDate !== addDays(today, -1)) throw new AppError("INVALID_INPUT", "for_date_not_today_or_yesterday");
    const loan = await db.get(id);
    if (loan === null) throw new AppError("NOT_FOUND", "loan_missing");
    if (step === "claim") {
      const late = daysBetween(loan.endDate, forDate);
      const raced = loan.status === "returned" || loan.status === "notReturned";
      if ((loan.status !== "approved" && !raced) || late < 1 || late > OVERDUE_DAYS) throw new AppError("CONFLICT", "loan_not_overdue_1_to_7_days");
    }
    const row = await db.query("reminders").withIndex("by_loan_date", (q) => q.eq("loanId", id).eq("forDate", forDate)).first();
    const allowed =
      step === "claim"
        ? row === null || row.status === "failed" || (row.status === "sending" && now - row.recordedAt >= REMINDER_LEASE_MS)
        : step === "sent"
          ? row?.status !== "sent" // no row too: the claim reply was lost, but the email went out
          : // only the execution holding the claim: a late failed from one whose claim expired and was re-claimed would
            // free the live claim, and the loan would be listed and sent again
            row?.status === "sending" && row.executionId === executionId;
    // Only a claim the row allows re-checks the loan's state, then the borrower, so every other reason keeps its format.
    // A skip is {send: false}, never an AppError: a 400 would send n8n down its claim-failure path and report an n8n_error.
    const to = step === "claim" && allowed ? (loan.status === "approved" ? await mailTo(db, loan) : "loan_state") : null;
    const skip = typeof to === "string" ? ` skip=${to}` : "";
    const apply = allowed && !skip;
    const reason = `${step === "claim" ? "granted" : "applied"}=${apply}${skip}`;
    return { loanId: id, row, apply, audit: { targetType: "reminders", targetId: `${id}:${forDate}`, reason } };
  },
  run: async ({ db, now }, { forDate, step, executionId }, { loanId, row, apply }) => {
    if (apply) {
      const status = step === "claim" ? "sending" : step;
      if (row === null) await db.insert("reminders", { loanId, forDate, status, executionId, recordedAt: now });
      else await db.patch(row._id, { status, executionId, recordedAt: now });
      if (step !== "claim") await db.insert("automationEvents", { loanId, kind: `reminder_${step}`, source: "n8n", detail: `forDate=${forDate}`, at: now });
    }
    return step === "claim" ? { send: apply } : {};
  },
});

// n8nRoute runs this for every /n8n/* request it refuses before the signature verifies (an oversize body or a bad
// signature), never on the valid path, so n8n is never limited (R47). Each probe is already logged as a reject line
// (ASVS 16.3.1, 16.3.3); this is detection on top of that, never a limit. The n8nAuthProbe
// bucket only drives the alarm: the first probe past it in a window writes one n8n_auth_failures event, found again by
// a point read on (kind, at), as overdue_capped is. Nothing from the request is recorded. Accepted cost: each probe now
// costs one mutation.
export const authProbe = systemMutation({
  action: "n8n.auth_probe",
  args: {},
  handler: async ({ db, now, limit }) => {
    if ((await limit("n8nAuthProbe")).ok) return null;
    const { rate, period } = RATE_LIMITS.n8nAuthProbe;
    const windowStart = now - (now % period); // the bucket's windows start at 0
    const raised = await db.query("automationEvents").withIndex("by_kind_at", (q) => q.eq("kind", "n8n_auth_failures").gte("at", windowStart)).first();
    if (raised === null) await db.insert("automationEvents", { kind: "n8n_auth_failures", source: "convex", detail: `threshold=${rate} window=${period / 1000}s`, at: now });
    return null;
  },
});

const clean = (s: string) => cleanText(s, { min: 1, max: 100, multiline: false });

// POST /n8n/automation-errors: n8n's error workflow reports a failed execution, never a payload or PII. The envelope
// eventId links the loan when its prefix before the first `:` is a loan id (a notification or reminder run); a report
// with no event uses `err-<executionId>`, which links nothing. Each report is its own occurrence (R4).
export const recordError = serviceMutation({
  action: "n8n.record_error",
  args: { workflow: v.string(), executionId: v.string(), node: v.string(), errorClass: v.string() },
  check: async ({ db }, a, { eventId }) => {
    const detail = `workflow=${clean(a.workflow)} node=${clean(a.node)} error=${clean(a.errorClass)} execution=${clean(a.executionId)}`;
    const loanId = db.normalizeId("loans", eventId.split(":")[0]);
    return { detail, loanId, audit: { targetType: "automationEvents" } };
  },
  run: async ({ db, now }, _args, { detail, loanId }) => {
    await db.insert("automationEvents", { ...(loanId === null ? {} : { loanId }), kind: "n8n_error", source: "n8n", detail, at: now });
    return {};
  },
});
