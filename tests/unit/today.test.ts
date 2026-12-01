import { describe, expect, it } from "vitest";
import { effectiveToday } from "../../lib/today";

// users.me's todayUtc is fixed when the query last ran, so a tab left open overnight would keep yesterday. The client
// takes the later of the server's date and its own UTC date (Review Focus 1: never behind the server).
describe("effectiveToday", () => {
  it.each([
    ["server ahead (client clock slow)", "2026-12-11", Date.UTC(2026, 11, 10, 23, 0), "2026-12-11"],
    ["client ahead (stale query in a long-lived tab)", "2026-12-10", Date.UTC(2026, 11, 11, 0, 30), "2026-12-11"],
    ["equal", "2026-12-10", Date.UTC(2026, 11, 10, 12), "2026-12-10"],
    ["UTC midnight: the last millisecond is still the old day", "2026-12-10", Date.UTC(2026, 11, 10, 23, 59, 59, 999), "2026-12-10"],
    ["UTC midnight: the first millisecond is the new day", "2026-12-10", Date.UTC(2026, 11, 11), "2026-12-11"],
    ["across a year end", "2026-12-31", Date.UTC(2027, 0, 1, 0, 0, 1), "2027-01-01"],
    ["client many days ahead", "2026-12-10", Date.UTC(2027, 1, 1), "2027-02-01"],
  ])("%s", (_label, server, now, expected) => {
    expect(effectiveToday(server, now)).toBe(expected);
  });

  it("defaults to the current clock", () => {
    const now = new Date().toISOString().slice(0, 10);
    expect(effectiveToday("2000-01-01")).toBe(now);
    expect(effectiveToday("9999-12-31")).toBe("9999-12-31");
  });
});
