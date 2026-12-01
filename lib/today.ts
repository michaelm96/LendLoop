import { todayUtc } from "../convex/lib/dates";

// users.me's todayUtc is fixed when the query last ran, so a tab left open past UTC midnight would keep yesterday.
// The later of the two is never behind the server (Review Focus 1). ISO dates compare correctly as strings.
export function effectiveToday(serverToday: string, nowMs: number = Date.now()): string {
  const local = todayUtc(nowMs);
  return local > serverToday ? local : serverToday;
}
