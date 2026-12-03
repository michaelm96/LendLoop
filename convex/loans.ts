// Loan lifecycle (spec §4.1, §4.2, §4.6). Every check runs on a read-only db and denies with an AppError; every run
// only writes. A transition outside the rules is CONFLICT, a non-party gets NOT_FOUND, and a party in the wrong role
// gets FORBIDDEN.
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { v } from "convex/values";
import type { DatabaseReader } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { writeAudit } from "./lib/audit";
import { assertLoanParty, ownerActive } from "./lib/authz";
import { getAvailability } from "./lib/availability";
import { rangesOverlap } from "./lib/dates";
import { clampPage } from "./lib/domain";
import { toLoanDto, type LoanDto } from "./lib/dto";
import { AppError } from "./lib/errors";
import { userMutation, userQuery } from "./lib/functions";
import { enqueueNotification, transition, type Notify } from "./lib/notify";
import { validateLoanDates } from "./lib/validation";

const byId = { loanId: v.id("loans") };
const audit = (loanId: Id<"loans">) => ({ targetType: "loans", targetId: loanId });

function conflict(loan: Doc<"loans">, why: string): never {
  throw new AppError("CONFLICT", `loan ${loan._id}: ${why}`);
}

const overlaps = (a: Doc<"loans">, b: { startDate: string; endDate: string }) => rangesOverlap(a.startDate, a.endDate, b.startDate, b.endDate);

// Loans that can overlap a range starting at fromDate: endDate >= fromDate (inclusive, so a loan ending on the
// candidate's start day still overlaps). The caller's overlaps() does the exact check against the candidate's end.
function loansOn(db: DatabaseReader, toolId: Id<"tools">, status: "requested" | "approved", fromDate: string) {
  return db
    .query("loans")
    .withIndex("by_tool_status_end", (q) => q.eq("toolId", toolId).eq("status", status).gte("endDate", fromDate))
    .collect();
}

async function lenderLoan(db: DatabaseReader, user: Doc<"users">, loanId: Id<"loans">): Promise<Doc<"loans">> {
  const loan = await db.get(loanId);
  assertLoanParty(user, loan);
  if (loan.lenderId !== user._id) throw new AppError("FORBIDDEN", `only the lender may act on loan ${loan._id}`);
  return loan;
}

export const request = userMutation({
  action: "loans.request",
  limit: "loanRequest",
  args: { toolId: v.id("tools"), startDate: v.string(), endDate: v.string() },
  check: async ({ db, user, today }, args) => {
    const tool = await db.get(args.toolId);
    // A suspended owner's tool is hidden (spec §4.8), so it reads as missing.
    if (tool === null || tool.removedAt !== undefined || !(await ownerActive(db, tool))) {
      throw new AppError("NOT_FOUND", `tool ${args.toolId} missing, removed or hidden`);
    }
    if (tool.ownerId === user._id) throw new AppError("FORBIDDEN", `caller owns tool ${tool._id}`);
    validateLoanDates(args.startDate, args.endDate, today);
    // A stale request (start already passed, never decided) must not lock the borrower out; the expiry job declines it.
    const dup = (await loansOn(db, tool._id, "requested", args.startDate)).find(
      (l) => l.borrowerId === user._id && l.startDate >= today && overlaps(l, args),
    );
    if (dup) throw new AppError("CONFLICT", `caller already has overlapping request ${dup._id}`);
    // Booked dates (spec §4.2): approve would refuse this request anyway, so refuse it while the borrower can re-pick.
    const booked = (await loansOn(db, tool._id, "approved", args.startDate)).find((l) => overlaps(l, args));
    if (booked) throw new AppError("CONFLICT", `dates overlap approved loan ${booked._id}`);
    return { audit: { targetType: "loans" }, lenderId: tool.ownerId };
  },
  run: async ({ db, user, now }, { toolId, startDate, endDate }, { lenderId }) => {
    const id = await db.insert("loans", { toolId, lenderId, borrowerId: user._id, startDate, endDate, status: "requested", version: 1 });
    await enqueueNotification(db, { loanId: id, version: 1, kind: "request_created", recipientId: lenderId, now });
    return { id };
  },
  auditTarget: (out) => ({ targetType: "loans", targetId: out.id }),
});

export const cancel = userMutation({
  action: "loans.cancel",
  limit: "loanAction",
  args: byId,
  check: async ({ db, user, today }, { loanId }) => {
    const loan = await db.get(loanId);
    assertLoanParty(user, loan);
    const byBorrower = loan.borrowerId === user._id;
    let notify: Notify;
    if (loan.status === "requested") {
      // Withdrawing a pending request is the borrower's; the lender declines instead (builder's call: FORBIDDEN).
      if (!byBorrower) throw new AppError("FORBIDDEN", `only the borrower may cancel requested loan ${loan._id}`);
      notify = { kind: "request_cancelled", recipientId: loan.lenderId };
    } else {
      if (loan.status !== "approved") conflict(loan, `cannot cancel a ${loan.status} loan`);
      if (today >= loan.startDate) conflict(loan, "approved loan has started");
      notify = { kind: "loan_cancelled", recipientId: byBorrower ? loan.lenderId : loan.borrowerId };
    }
    return { audit: audit(loanId), loan, notify };
  },
  run: async ({ db, now }, _args, { loan, notify }) => {
    await transition(db, loan, { status: "cancelled" }, now, notify);
    return null;
  },
});

export const approve = userMutation({
  action: "loans.approve",
  limit: "loanAction",
  args: byId,
  check: async ({ db, user, today }, { loanId }) => {
    const loan = await lenderLoan(db, user, loanId);
    if (loan.status !== "requested") conflict(loan, `cannot approve a ${loan.status} loan`);
    if (loan.startDate < today) conflict(loan, "start date has passed");
    // Defense in depth: the removal and suspension cascades (spec §4.5, §4.8) can race or be missed, so the rule
    // is re-checked here, at the point of decision.
    const [tool, borrower] = await Promise.all([db.get(loan.toolId), db.get(loan.borrowerId)]);
    if (tool === null || tool.removedAt !== undefined) conflict(loan, "tool is removed");
    if (!(await ownerActive(db, tool))) conflict(loan, "tool owner is suspended");
    if (borrower === null || borrower.suspendedAt !== undefined || borrower.anonymizedAt !== undefined) {
      conflict(loan, "borrower account is inactive");
    }
    // Spec §4.2, read in this same transaction (ASVS 2.3.4): concurrent approvals conflict and retry, then see these.
    if ((await getAvailability(db, loan.toolId, today)).state === "overdue") conflict(loan, "tool has an overdue loan");
    const clash = (await loansOn(db, loan.toolId, "approved", loan.startDate)).find((l) => overlaps(l, loan));
    if (clash) conflict(loan, `overlaps approved loan ${clash._id}`);
    const autoDecline = (await loansOn(db, loan.toolId, "requested", loan.startDate)).filter((l) => l._id !== loan._id && overlaps(l, loan));
    return { audit: audit(loanId), loan, autoDecline };
  },
  run: async ({ db, user, now, requestId }, _args, { loan, autoDecline }) => {
    await transition(db, loan, { status: "approved", decidedAt: now }, now, { kind: "request_approved", recipientId: loan.borrowerId });
    for (const l of autoDecline) {
      await transition(db, l, { status: "declined", decidedAt: now }, now, { kind: "request_auto_declined", recipientId: l.borrowerId });
      // Each side-effect state change is attributable on its own (ASVS 16.2.1, 16.3.3).
      await writeAudit(db, {
        requestId,
        actorId: user._id,
        actor: "user",
        action: "loans.auto_decline",
        targetType: "loans",
        targetId: l._id,
        decision: "allow",
        reason: `overlaps approved ${loan._id}`,
      });
    }
    return { autoDeclined: autoDecline.length };
  },
});

export const decline = userMutation({
  action: "loans.decline",
  limit: "loanAction",
  args: byId,
  check: async ({ db, user }, { loanId }) => {
    const loan = await lenderLoan(db, user, loanId);
    if (loan.status !== "requested") conflict(loan, `cannot decline a ${loan.status} loan`);
    return { audit: audit(loanId), loan };
  },
  run: async ({ db, now }, _args, { loan }) => {
    await transition(db, loan, { status: "declined", decidedAt: now }, now, { kind: "request_declined", recipientId: loan.borrowerId });
    return null;
  },
});

// Returned and not returned notify nobody (spec §4.1 item 6).
export const markReturned = userMutation({
  action: "loans.returned",
  limit: "loanAction",
  args: byId,
  check: async ({ db, user, today }, { loanId }) => {
    const loan = await lenderLoan(db, user, loanId);
    if (loan.status !== "approved") conflict(loan, `cannot return a ${loan.status} loan`);
    if (loan.startDate > today) conflict(loan, "loan has not started");
    return { audit: audit(loanId), loan };
  },
  run: async ({ db, now }, _args, { loan }) => {
    await transition(db, loan, { status: "returned", returnedAt: now }, now);
    return null;
  },
});

export const markNotReturned = userMutation({
  action: "loans.not_returned",
  limit: "loanAction",
  args: byId,
  check: async ({ db, user, today }, { loanId }) => {
    const loan = await lenderLoan(db, user, loanId);
    if (loan.status !== "approved") conflict(loan, `cannot close a ${loan.status} loan as not returned`);
    if (loan.endDate >= today) conflict(loan, "loan is not overdue");
    return { audit: audit(loanId), loan };
  },
  run: async ({ db, now }, _args, { loan }) => {
    await transition(db, loan, { status: "notReturned" }, now);
    return null;
  },
});

const pageArgs = { paginationOpts: paginationOptsValidator };

export const myRequests = userQuery({
  args: pageArgs,
  handler: async ({ db, user, today }, { paginationOpts }): Promise<PaginationResult<LoanDto>> => {
    const res = await db
      .query("loans")
      .withIndex("by_borrower", (q) => q.eq("borrowerId", user._id))
      .order("desc")
      .paginate(clampPage(paginationOpts));
    return { ...res, page: await Promise.all(res.page.map((l) => toLoanDto(db, l, user, today))) };
  },
});

export const incoming = userQuery({
  args: pageArgs,
  handler: async ({ db, user, today }, { paginationOpts }): Promise<PaginationResult<LoanDto>> => {
    const res = await db
      .query("loans")
      .withIndex("by_lender", (q) => q.eq("lenderId", user._id))
      .order("desc")
      .paginate(clampPage(paginationOpts));
    return { ...res, page: await Promise.all(res.page.map((l) => toLoanDto(db, l, user, today))) };
  },
});
