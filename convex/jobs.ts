// Daily loan jobs (spec §6.6): one escalation email per loan once it is more than 7 days overdue, and decline of
// `requested` loans whose start date passed undecided. One mutation = one transaction: all of a run commits or none
// does (ASVS 2.3.3).
import { writeAudit } from "./lib/audit";
import { addDays } from "./lib/dates";
import { systemMutation } from "./lib/functions";
import { enqueueEscalation, transition } from "./lib/notify";

const CAP = 200;

export const daily = systemMutation({
  action: "jobs.daily",
  args: {},
  handler: async ({ db, now, today, requestId }) => {
    let escalated = 0;
    let skipped = 0;
    // Reminders cover days 1-7, so escalation starts at day 8. Only newly handled loans count toward the cap, or 200
    // already-escalated (still unreturned) loans would starve newer ones; the rest wait for the next run.
    // shortcut: already-escalated loans are re-read each run, upgrade to a marker on the loan if they pile up.
    const overdue = db.query("loans").withIndex("by_status_end", (q) => q.eq("status", "approved").lte("endDate", addDays(today, -8)));
    for await (const loan of overdue) {
      if (escalated + skipped >= CAP) break;
      const lender = await db.get(loan.lenderId);
      const active = lender !== null && lender.suspendedAt === undefined && lender.anonymizedAt === undefined;
      const res = await enqueueEscalation(db, loan, now, active);
      if (res === "queued") escalated++;
      else if (res === "skipped") skipped++;
    }

    // Declined loans leave the index, so anything over the cap is simply picked up on the next run.
    const stale = await db.query("loans").withIndex("by_status_start", (q) => q.eq("status", "requested").lt("startDate", today)).take(CAP);
    for (const loan of stale) {
      await transition(db, loan, { status: "declined", decidedAt: now }, now, { kind: "request_expired", recipientId: loan.borrowerId });
      await writeAudit(db, { requestId, actor: "system", action: "loans.expire", targetType: "loans", targetId: loan._id, decision: "allow", reason: "start date passed" });
    }

    await writeAudit(db, {
      requestId,
      actor: "system",
      action: "jobs.daily",
      targetType: "loans",
      decision: "allow",
      reason: `escalated=${escalated} skipped=${skipped} expired=${stale.length}`,
    });
  },
});
