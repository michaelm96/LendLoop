import { describe, expect, it } from "vitest";
import { ACTIVITY_KINDS } from "../../convex/lib/dto";
import { ACTIVITY_LABEL, activityLine, countLabel, relativeTime } from "../../lib/activity";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 10, 12);

describe("activity labels (F-12)", () => {
  it("label exactly the party-safe kinds", () => {
    expect(Object.keys(ACTIVITY_LABEL).sort()).toEqual([...ACTIVITY_KINDS].sort());
    expect(ACTIVITY_LABEL).toEqual({ lender_notified: "Lender notified", borrower_notified: "Borrower notified", reminder_sent: "Reminder sent to borrower" });
  });
  it("a line is the label and how long ago", () => {
    expect(activityLine({ kind: "reminder_sent", at: NOW - 2 * DAY }, NOW)).toBe("Reminder sent to borrower 2 days ago");
    expect(activityLine({ kind: "lender_notified", at: NOW - 30_000 }, NOW)).toBe("Lender notified just now");
  });
});

describe("relativeTime", () => {
  it.each([
    ["the same instant", 0, "just now"],
    ["59.999 s", MIN - 1, "just now"],
    ["exactly a minute", MIN, "1 minute ago"],
    ["just under 2 minutes", 2 * MIN - 1, "1 minute ago"],
    ["2 minutes", 2 * MIN, "2 minutes ago"],
    ["just under an hour", HOUR - 1, "59 minutes ago"],
    ["exactly an hour", HOUR, "1 hour ago"],
    ["just under a day", DAY - 1, "23 hours ago"],
    ["exactly a day", DAY, "1 day ago"],
    ["2 days", 2 * DAY, "2 days ago"],
    ["400 days", 400 * DAY, "400 days ago"],
    ["a future time (clock skew)", -5 * MIN, "just now"],
  ])("%s ago", (_l, ago, want) => {
    expect(relativeTime(NOW - ago, NOW)).toBe(want);
  });
  it("counts elapsed time, not calendar days: 2 s across UTC midnight is just now, not a day ago", () => {
    expect(relativeTime(Date.UTC(2026, 11, 9, 23, 59, 59), Date.UTC(2026, 11, 10, 0, 0, 1))).toBe("just now");
  });
  it("defaults to the current time", () => {
    expect(relativeTime(Date.now() - 3 * HOUR)).toBe("3 hours ago");
  });
});

describe("countLabel (F-13: a count reads at most 1001 rows)", () => {
  it.each([
    [0, "0"],
    [1, "1"],
    [1000, "1000"],
    [1001, "1000+"],
  ])("%i → %s", (n, want) => {
    expect(countLabel(n)).toBe(want);
  });
});
