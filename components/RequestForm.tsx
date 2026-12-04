"use client";
import { useMutation } from "convex/react";
import { useId, useState, type FormEvent } from "react";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { addDays, isIsoDate } from "../convex/lib/dates";
import { LIMITS } from "../convex/lib/domain";
import { effectiveToday } from "../lib/today";
import { btnPrimary, field } from "../lib/ui";
import { ResultMessage, useSubmit } from "./ResultMessage";

// `serverToday` is the server's UTC date (users.me), not the browser's local one, so a user ahead of UTC never picks
// a date the server calls past (Review Focus 1); effectiveToday moves it on if the tab outlives it. The pickers
// mirror the server's limits; the server still decides.
export default function RequestForm({ toolId, toolName, today: serverToday }: { toolId: Id<"tools">; toolName: string; today: string }) {
  const today = effectiveToday(serverToday);
  const request = useMutation(api.loans.request);
  const { pending, outcome, submit } = useSubmit();
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [invalid, setInvalid] = useState(false);
  const id = useId();
  // A typed six-digit year is a valid input value but not an ISO date, and addDays would throw on it.
  const endMin = isIsoDate(start) ? start : today;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setInvalid(false);
    const r = await submit(() => request({ toolId, startDate: start, endDate: end }), "Request sent.", "loans.request");
    if (r?.ok) {
      setStart("");
      setEnd("");
    } else if (r?.code === "INVALID_INPUT") setInvalid(true);
  }

  return (
    <form onSubmit={onSubmit} aria-label={`Request ${toolName}`} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div className="min-w-0 space-y-1.5">
          <label htmlFor={`${id}-start`} className="block text-sm font-medium">
            Start date
          </label>
          <input
            id={`${id}-start`}
            type="date"
            required
            min={today}
            max={addDays(today, LIMITS.bookAheadMaxDays)}
            value={start}
            onChange={(e) => setStart(e.target.value)}
            aria-invalid={invalid}
            className={field}
          />
        </div>
        <div className="min-w-0 space-y-1.5">
          <label htmlFor={`${id}-end`} className="block text-sm font-medium">
            End date
          </label>
          <input
            id={`${id}-end`}
            type="date"
            required
            min={endMin}
            max={addDays(endMin, LIMITS.loanMaxDays - 1)}
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            aria-invalid={invalid}
            className={field}
          />
        </div>
      </div>
      <button type="submit" disabled={pending} className={`${btnPrimary} w-full`}>
        Request<span className="sr-only"> {toolName}</span>
      </button>
      <p className="text-xs text-neutral-600 dark:text-neutral-400">Up to {LIMITS.loanMaxDays} days, starting within {LIMITS.bookAheadMaxDays} days. Dates are in UTC.</p>
      <ResultMessage outcome={outcome} />
    </form>
  );
}
