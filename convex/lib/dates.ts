// Dates are "YYYY-MM-DD" strings, always UTC.
const DAY_MS = 86_400_000;

function toMs(d: string): number {
  const t = new Date(0);
  // setUTCFullYear avoids Date.UTC's years 0-99 => 1900s quirk
  t.setUTCFullYear(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return t.getTime();
}

export function isIsoDate(s: string): boolean {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  // round-trip rejects 02-30, month 13, day 00 (all roll over)
  return new Date(toMs(s)).toISOString().slice(0, 10) === s;
}

function assertIso(s: string): void {
  if (!isIsoDate(s)) throw new Error(`invalid ISO date: ${String(s)}`);
}

export function todayUtc(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  assertIso(d);
  if (!Number.isInteger(n)) throw new Error("addDays: n must be an integer");
  return new Date(toMs(d) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  assertIso(a);
  assertIso(b);
  return Math.round((toMs(b) - toMs(a)) / DAY_MS);
}

// Inclusive on both ends. Valid ISO strings compare lexicographically, so no parsing needed.
export function rangesOverlap(aS: string, aE: string, bS: string, bE: string): boolean {
  return aS <= bE && bS <= aE;
}
