import { HEALTH_COUNT_CAP, type ActivityKind, type LoanDto } from "../convex/lib/dto";

// F-12: what each party-safe automation event says on a loan row.
export const ACTIVITY_LABEL: Record<ActivityKind, string> = {
  lender_notified: "Lender notified",
  borrower_notified: "Borrower notified",
  reminder_sent: "Reminder sent to borrower",
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const rtf = new Intl.RelativeTimeFormat("en", { numeric: "always" });

// Elapsed time, in whole minutes, hours or days. Under a minute, or in the future (clock skew), is "just now".
export function relativeTime(at: number, nowMs: number = Date.now()): string {
  const ago = nowMs - at;
  if (ago < MINUTE) return "just now";
  if (ago < HOUR) return rtf.format(-Math.floor(ago / MINUTE), "minute");
  if (ago < DAY) return rtf.format(-Math.floor(ago / HOUR), "hour");
  return rtf.format(-Math.floor(ago / DAY), "day");
}

export function activityLine(a: LoanDto["activity"][number], nowMs: number = Date.now()): string {
  return `${ACTIVITY_LABEL[a.kind]} ${relativeTime(a.at, nowMs)}`;
}

// F-13: a count reads at most HEALTH_COUNT_CAP + 1 rows, so anything over the cap shows as "1000+".
export const countLabel = (n: number) => (n > HEALTH_COUNT_CAP ? `${HEALTH_COUNT_CAP}+` : String(n));
