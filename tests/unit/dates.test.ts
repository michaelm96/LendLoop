/* eslint-disable @typescript-eslint/no-explicit-any -- tests deliberately pass malformed values */
import { describe, expect, it } from "vitest";
import { AppError } from "../../convex/lib/errors";
import { addDays, daysBetween, isIsoDate, rangesOverlap, todayUtc } from "../../convex/lib/dates";

describe("todayUtc", () => {
  it("23:59 UTC is still the same day", () => expect(todayUtc(Date.UTC(2026, 11, 10, 23, 59))).toBe("2026-12-10"));
  it("just before / after UTC midnight", () => {
    expect(todayUtc(Date.UTC(2026, 11, 10, 23, 59, 59, 999))).toBe("2026-12-10");
    expect(todayUtc(Date.UTC(2026, 11, 11, 0, 0, 0, 0))).toBe("2026-12-11");
  });
  it("year rollover", () => expect(todayUtc(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe("2027-01-01"));
  it("epoch", () => expect(todayUtc(0)).toBe("1970-01-01"));
});

describe("isIsoDate", () => {
  it.each(["2026-12-01", "2028-02-29", "2000-02-29", "2026-12-31", "2026-01-01"])("valid %s", (s) =>
    expect(isIsoDate(s)).toBe(true));
  it.each([
    "2026-02-30", "2026-1-05", "2027-02-29", "1900-02-29", "", "2026-12-1", "2026/12/01", " 2026-12-01",
    "2026-12-01 ", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32", "2026-04-31", "20261201",
    "2026-12-01T00:00:00Z", "\uFF12\uFF10\uFF12\uFF16-12-01", "2026-12-01\n",
  ])("invalid %j", (s) => expect(isIsoDate(s)).toBe(false));
  it("non-strings", () => {
    for (const x of [null, undefined, 20261201, {}, [], ["2026-12-01"], new Date()]) expect(isIsoDate(x as any)).toBe(false);
  });
});

describe("addDays", () => {
  it("rolls month/year", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
  it("leap years", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2028-02-29", 1)).toBe("2028-03-01");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
  });
  it("zero and large offsets", () => {
    expect(addDays("2026-12-10", 0)).toBe("2026-12-10");
    expect(addDays("2026-12-10", 90)).toBe("2027-03-10");
    expect(addDays("2026-01-01", 365)).toBe("2027-01-01");
  });
  it("rejects invalid input with a plain Error (not AppError)", () => {
    const plain = (fn: () => unknown, msg: RegExp) => {
      expect(fn).toThrow(Error);
      expect(fn).toThrow(msg);
      try { fn(); } catch (e) { expect(e).not.toBeInstanceOf(AppError); }
    };
    plain(() => addDays("2026-02-30", 1), /invalid ISO date/);
    plain(() => addDays("nope", 1), /invalid ISO date/);
    plain(() => addDays("2026-12-01", 1.5), /integer/);
    plain(() => addDays("2026-12-01", NaN), /integer/);
  });
});

describe("daysBetween", () => {
  it("basic", () => expect(daysBetween("2026-12-01", "2026-12-31")).toBe(30));
  it("same day, negative", () => {
    expect(daysBetween("2026-12-01", "2026-12-01")).toBe(0);
    expect(daysBetween("2026-12-31", "2026-12-01")).toBe(-30);
  });
  it("across year and leap day", () => {
    expect(daysBetween("2026-12-31", "2027-01-01")).toBe(1);
    expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
    expect(daysBetween("2027-02-28", "2027-03-01")).toBe(1);
    expect(daysBetween("2026-01-01", "2027-01-01")).toBe(365);
    expect(daysBetween("2028-01-01", "2029-01-01")).toBe(366);
  });
  it("rejects invalid with a plain Error (not AppError)", () => {
    for (const [a, b] of [["2026-12-01", "bad"], ["", "2026-12-01"]]) {
      expect(() => daysBetween(a, b)).toThrow(Error);
      expect(() => daysBetween(a, b)).toThrow(/invalid ISO date/);
      try { daysBetween(a, b); } catch (e) { expect(e).not.toBeInstanceOf(AppError); }
    }
  });
});

describe("rangesOverlap", () => {
  const o = rangesOverlap;
  it("touching end/start overlaps (inclusive)", () => expect(o("2026-12-01", "2026-12-05", "2026-12-05", "2026-12-09")).toBe(true));
  it("adjacent day does not", () => expect(o("2026-12-01", "2026-12-05", "2026-12-06", "2026-12-09")).toBe(false));
  it("symmetric", () => {
    expect(o("2026-12-05", "2026-12-09", "2026-12-01", "2026-12-05")).toBe(true);
    expect(o("2026-12-06", "2026-12-09", "2026-12-01", "2026-12-05")).toBe(false);
  });
  it("containment both ways", () => {
    expect(o("2026-12-01", "2026-12-31", "2026-12-10", "2026-12-12")).toBe(true);
    expect(o("2026-12-10", "2026-12-12", "2026-12-01", "2026-12-31")).toBe(true);
  });
  it("identical and single-day ranges", () => {
    expect(o("2026-12-01", "2026-12-05", "2026-12-01", "2026-12-05")).toBe(true);
    expect(o("2026-12-03", "2026-12-03", "2026-12-03", "2026-12-03")).toBe(true);
    expect(o("2026-12-03", "2026-12-03", "2026-12-04", "2026-12-04")).toBe(false);
  });
  it("disjoint far apart, across year boundary", () => {
    expect(o("2026-01-01", "2026-01-02", "2026-12-01", "2026-12-02")).toBe(false);
    expect(o("2026-12-30", "2027-01-02", "2027-01-02", "2027-01-05")).toBe(true);
  });
});
