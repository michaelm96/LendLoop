"use client";
import { useMutation } from "convex/react";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { LoanDto } from "../convex/lib/dto";
import type { Result } from "../convex/lib/errors";
import { activityLine } from "../lib/activity";
import { PHASE_LABEL, STATUS_LABEL } from "../lib/labels";
import { effectiveToday } from "../lib/today";
import { btn } from "../lib/ui";
import { ResultMessage, useSubmit } from "./ResultMessage";
import { TrustedBadge } from "./ToolCard";

type LoanMutation = (args: { loanId: Id<"loans"> }) => Promise<Result<unknown>>;

// Shows only the actions the lifecycle allows (spec §4 item 1) for this party; Convex enforces the same rules.
// Dates are checked against effectiveToday, not the loan's phase, which is as stale as the query that computed it.
export default function LoanRow({ loan, as, today: serverToday }: { loan: LoanDto; as: "borrower" | "lender"; today: string }) {
  const today = effectiveToday(serverToday);
  const { pending, outcome, submit } = useSubmit();
  const cancel = useMutation(api.loans.cancel);
  const approve = useMutation(api.loans.approve);
  const decline = useMutation(api.loans.decline);
  const markReturned = useMutation(api.loans.markReturned);
  const markNotReturned = useMutation(api.loans.markNotReturned);

  const lender = as === "lender";
  const { status, startDate, endDate } = loan;
  const actions: [string, LoanMutation, string][] = [];
  if (status === "requested" && lender) actions.push(["Approve", approve, "Request approved."], ["Decline", decline, "Request declined."]);
  if (status === "requested" && !lender) actions.push(["Cancel request", cancel, "Request cancelled."]);
  if (status === "approved" && today < startDate) actions.push(["Cancel loan", cancel, "Loan cancelled."]);
  if (status === "approved" && lender && startDate <= today) actions.push(["Mark returned", markReturned, "Marked as returned."]);
  if (status === "approved" && lender && endDate < today) actions.push(["Mark not returned", markNotReturned, "Closed as not returned."]);

  return (
    <li className="space-y-2 rounded border border-neutral-300 p-3 dark:border-neutral-700">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{loan.tool.name}</span>
        <span className="text-sm">
          {lender ? "Borrower" : "Lender"}: {loan.counterparty.displayName}
        </span>
        {!lender && loan.counterparty.trustedLender && <TrustedBadge />}
      </p>
      <p className="text-sm">
        {loan.startDate} to {loan.endDate} · Status: {STATUS_LABEL[status]}
        {loan.phase && ` · ${PHASE_LABEL[loan.phase]}`}
      </p>
      {/* Automation activity (F-12), newest first: plain text, no live region (the row's status is the action result). */}
      {loan.activity.map((a, i) => (
        <p key={i} className="text-sm">
          {activityLine(a)}
        </p>
      ))}
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {actions.map(([label, run, done]) => (
            <button key={label} type="button" disabled={pending} className={btn} onClick={() => submit(() => run({ loanId: loan.id }), done)}>
              {label}
              <span className="sr-only">: {loan.tool.name}, {loan.startDate} to {loan.endDate}</span>
            </button>
          ))}
        </div>
      )}
      <ResultMessage outcome={outcome} />
    </li>
  );
}
