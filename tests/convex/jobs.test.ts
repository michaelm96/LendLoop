import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays, todayUtc } from "../../convex/lib/dates";
import { enqueueEscalation, enqueueNotification } from "../../convex/lib/notify";
import { ESCALATION_SCAN_LIMIT } from "../../convex/jobs";
import { auditRows, makeT, seedUsers, type T } from "./setup";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const TODAY = todayUtc(NOW);
let warns: Record<string, unknown>[] = [];
beforeEach(() => {
  warns = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      try {
        const o = JSON.parse(String(a[0]));
        if (o && typeof o === "object" && "event" in o) warns.push(o);
      } catch {
        /* not ours */
      }
    });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
// convex-test advances the transaction clock about 1 ms per commit, so "now" is checked as a window.
const nearNow = (ms: number | undefined) => {
  expect(ms! - NOW).toBeGreaterThanOrEqual(0);
  expect(ms! - NOW).toBeLessThan(100);
};

async function world() {
  const t = makeT();
  const users = await seedUsers(t);
  const toolId = await t.run((ctx) =>
    ctx.db.insert("tools", { ownerId: users.owner, name: "Drill", category: "power_tools", condition: "good", description: "d", createdAt: NOW, updatedAt: NOW }),
  );
  return { t, users, toolId };
}
type W = Awaited<ReturnType<typeof world>>;

const addLoan = (w: W, status: "approved" | "requested" | "returned", startDate: string, endDate: string, lenderId?: Id<"users">) =>
  w.t.run((ctx) =>
    ctx.db.insert("loans", { toolId: w.toolId, lenderId: lenderId ?? w.users.owner, borrowerId: w.users.other, startDate, endDate, status, version: 1 }),
  );
const run = (t: T) => t.mutation(internal.jobs.daily, {});
const outbox = (t: T) => t.run((ctx) => ctx.db.query("outbox").collect());
const events = (t: T) => t.run((ctx) => ctx.db.query("automationEvents").collect());
const runRows = async (t: T) => (await auditRows(t)).filter((r) => r.action === "jobs.daily");

describe("escalation", () => {
  it("endDate = today-8 escalates; today-7 does not", async () => {
    const w = await world();
    const hit = await addLoan(w, "approved", addDays(TODAY, -12), addDays(TODAY, -8));
    await addLoan(w, "approved", addDays(TODAY, -12), addDays(TODAY, -7));
    await run(w.t);
    const rows = await outbox(w.t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      eventKey: `${hit}:escalation`, kind: "overdue_escalation", loanId: hit, recipientId: w.users.owner, status: "pending", attempts: 0, nextAttemptAt: expect.any(Number),
    });
    expect(rows[0].lastError).toBeUndefined();
    nearNow(rows[0].nextAttemptAt);
  });

  it("two runs make one outbox row and a loan is not otherwise touched", async () => {
    const w = await world();
    const id = await addLoan(w, "approved", "2026-11-01", "2026-11-05");
    await run(w.t);
    await run(w.t);
    expect(await outbox(w.t)).toHaveLength(1);
    expect((await w.t.run((ctx) => ctx.db.get(id)))!.version).toBe(1);
    expect((await runRows(w.t)).map((r) => r.reason)).toEqual(["escalated=1 skipped=0 expired=0", "escalated=0 skipped=0 expired=0"]);
  });

  it.each([
    ["suspended", { suspendedAt: 5 }],
    ["anonymized", { anonymizedAt: 5 }],
  ])("a %s lender: one skipped row and one escalation_skipped event across two runs", async (_n, patch) => {
    const w = await world();
    const id = await addLoan(w, "approved", "2026-11-01", "2026-11-05");
    await w.t.run((ctx) => ctx.db.patch(w.users.owner, patch));
    await run(w.t);
    await run(w.t);
    const rows = await outbox(w.t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "skipped", lastError: "lender_inactive", nextAttemptAt: expect.any(Number), attempts: 0, kind: "overdue_escalation" });
    nearNow(rows[0].nextAttemptAt);
    const ev = (await events(w.t)).filter((e) => e.kind === "escalation_skipped");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ loanId: id, source: "convex", detail: "lender_inactive" });
    expect((await runRows(w.t))[0].reason).toBe("escalated=0 skipped=1 expired=0");
  });

  it("a missing lender row is skipped, not thrown", async () => {
    const w = await world();
    const ghost = await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("users", { tokenIdentifier: "g", clerkUserId: "g", role: "user", trustedLender: false, createdAt: 1, lastSeenAt: 1 });
      return id;
    });
    await addLoan(w, "approved", "2026-11-01", "2026-11-05", ghost);
    await w.t.run((ctx) => ctx.db.delete(ghost));
    await run(w.t);
    expect((await outbox(w.t))[0]).toMatchObject({ status: "skipped", lastError: "lender_inactive" });
  });

  it("returned/closed loans and requested loans are never escalated", async () => {
    const w = await world();
    await addLoan(w, "returned", "2026-11-01", "2026-11-05");
    await addLoan(w, "requested", "2026-11-01", "2026-11-05");
    await run(w.t);
    expect((await outbox(w.t)).filter((r) => r.kind === "overdue_escalation")).toEqual([]);
  });

  it("the cap: 201 eligible, 200 handled, the last one next run", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 201; i++)
        await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: "2026-11-01", endDate: "2026-11-05", status: "approved", version: 1 });
    });
    await run(w.t);
    expect(await outbox(w.t)).toHaveLength(200);
    expect((await runRows(w.t))[0].reason).toBe("escalated=200 skipped=0 expired=0");
    await run(w.t);
    expect(await outbox(w.t)).toHaveLength(201);
  });

  it("already-escalated loans do not use up the cap", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 200; i++)
        await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: "2026-10-01", endDate: "2026-10-05", status: "approved", version: 1 });
    });
    await run(w.t);
    // Older than the backlog, so the newest-first scan reaches it only after all 200 already-escalated loans.
    const late = await addLoan(w, "approved", "2026-09-01", "2026-09-05");
    await run(w.t);
    expect((await outbox(w.t)).some((r) => r.loanId === late)).toBe(true);
    expect((await runRows(w.t)).map((r) => r.reason)).toEqual(["escalated=200 skipped=0 expired=0", "escalated=1 skipped=0 expired=0"]);
  });

  it("skipped rows count toward the cap: 201 loans of a suspended lender → 200 skipped, the last one next run", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.users.owner, { suspendedAt: 5 });
      for (let i = 0; i < 201; i++)
        await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: "2026-11-01", endDate: "2026-11-05", status: "approved", version: 1 });
    });
    await run(w.t);
    expect((await outbox(w.t)).filter((r) => r.status === "skipped")).toHaveLength(200);
    expect((await runRows(w.t))[0].reason).toBe("escalated=0 skipped=200 expired=0");
    await run(w.t);
    expect((await outbox(w.t)).filter((r) => r.status === "skipped")).toHaveLength(201);
  });

  // Already-escalated, still-approved old loans (their lenders never act): the backlog that only grows.
  const seedBacklog = (w: W, n: number) =>
    w.t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        const loanId = await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: "2026-10-01", endDate: "2026-10-05", status: "approved", version: 1 });
        await ctx.db.insert("outbox", { eventKey: `${loanId}:escalation`, kind: "overdue_escalation", loanId, recipientId: w.users.owner, status: "delivered", attempts: 1, nextAttemptAt: 1 });
      }
    });
  const capWarnings = () => warns.filter((l) => l.event === "jobs.escalation_scan_capped");

  it("a backlog above the scan ceiling does not hide a newly eligible loan, and the cap is logged once", async () => {
    const w = await world();
    await seedBacklog(w, ESCALATION_SCAN_LIMIT + 1);
    const fresh = await addLoan(w, "approved", addDays(TODAY, -12), addDays(TODAY, -8));
    await run(w.t);
    expect((await outbox(w.t)).some((r) => r.eventKey === `${fresh}:escalation`)).toBe(true);
    expect(capWarnings()).toHaveLength(1);
    expect(capWarnings()[0]).toMatchObject({ level: "warn", limit: ESCALATION_SCAN_LIMIT, scanned: ESCALATION_SCAN_LIMIT, requestId: expect.any(String) });
    expect((await runRows(w.t))[0].reason).toBe("escalated=1 skipped=0 expired=0");
  });

  it("the scan ceiling boundary: exactly the limit scanned is silent, one more is logged", async () => {
    // Two worlds: since R64 a run stamps the marker on every loan it reads, so a second run would not read them again.
    const exact = await world();
    await seedBacklog(exact, ESCALATION_SCAN_LIMIT);
    await run(exact.t);
    expect(capWarnings()).toHaveLength(0);
    const over = await world();
    await seedBacklog(over, ESCALATION_SCAN_LIMIT + 1);
    await run(over.t);
    expect(capWarnings()).toHaveLength(1);
  });

  it("enqueueNotification refuses overdue_escalation", async () => {
    const w = await world();
    const id = await addLoan(w, "approved", "2026-11-01", "2026-11-05");
    await expect(
      w.t.run((ctx) => enqueueNotification(ctx.db, { loanId: id, version: 1, kind: "overdue_escalation", recipientId: w.users.owner, now: NOW })),
    ).rejects.toThrow("overdue_escalation must use enqueueEscalation");
  });
});

// Both decisions read `today`, the UTC date at the run: they flip exactly at UTC midnight. A fresh world per instant,
// seeded at NOW, so each run's clock is exactly the instant set (convex-test creeps about 1 ms per commit).
describe("UTC midnight", () => {
  const LAST = Date.parse("2026-12-10T23:59:59.999Z");
  it.each<[number, string[], string[]]>([
    // [run at, the endDates escalated, the startDates declined]
    [LAST, ["2026-12-02"], []],
    [LAST + 1, ["2026-12-02", "2026-12-03"], ["2026-12-10"]],
  ])("a run at %i: escalates endDates %j, declines startDates %j", async (ms, escalated, declined) => {
    const w = await world();
    const loans: Record<string, Id<"loans">> = {
      "2026-12-02": await addLoan(w, "approved", "2026-11-28", "2026-12-02"), // today−8 at LAST
      "2026-12-03": await addLoan(w, "approved", "2026-11-29", "2026-12-03"), // today−7 at LAST, today−8 at LAST + 1
    };
    const requests: Record<string, Id<"loans">> = {
      "2026-12-10": await addLoan(w, "requested", "2026-12-10", "2026-12-12"), // today at LAST, today−1 at LAST + 1
      "2026-12-11": await addLoan(w, "requested", "2026-12-11", "2026-12-12"), // today at LAST + 1
    };
    vi.setSystemTime(ms);
    await run(w.t);
    expect((await runRows(w.t)).map((r) => r.at)).toEqual([ms]);
    const keys = (await outbox(w.t)).filter((r) => r.kind === "overdue_escalation").map((r) => r.eventKey).sort();
    expect(keys).toEqual(escalated.map((d) => `${loans[d]}:escalation`).sort());
    for (const [d, id] of Object.entries(requests))
      expect((await w.t.run((ctx) => ctx.db.get(id)))!.status, d).toBe(declined.includes(d) ? "declined" : "requested");
  });
});

// Retention deletes a final escalation row after 30 days (delivered, skipped) or 90 (dead) while the loan may still be
// approved. The loan's escalatedAt keeps it to one escalation (spec §6.6, R64).
describe("the escalation marker outlives the outbox row (R64)", () => {
  const DAY = 86_400_000;
  const escRows = (w: W, id: Id<"loans">) =>
    w.t.run((ctx) => ctx.db.query("outbox").withIndex("by_eventKey", (q) => q.eq("eventKey", `${id}:escalation`)).collect());
  const loanOf = async (w: W, id: Id<"loans">) => (await w.t.run((ctx) => ctx.db.get(id)))!;
  const at = async (ms: number, f: () => Promise<unknown>) => {
    vi.setSystemTime(ms);
    await f();
  };
  const retain = (w: W) => w.t.mutation(internal.retention.run, {}).then(() => w.t.finishAllScheduledFunctions(() => {}));
  const overdue = (w: W) => addLoan(w, "approved", addDays(TODAY, -12), addDays(TODAY, -8));

  it.each([
    ["delivered", 31],
    ["dead", 91],
  ] as const)("an escalation that went %s, deleted by retention %i days on: later runs enqueue nothing", async (status, days) => {
    const w = await world();
    const id = await overdue(w);
    await run(w.t);
    const [row] = await escRows(w, id);
    expect((await loanOf(w, id)).escalatedAt).toBe(row.nextAttemptAt); // stamped with the enqueue, at now
    nearNow((await loanOf(w, id)).escalatedAt);
    await w.t.run((ctx) => ctx.db.patch(row._id, { status, nextAttemptAt: NOW })); // settled, as markDelivered/markFailed leave it
    await at(NOW + days * DAY, () => retain(w));
    expect(await escRows(w, id)).toEqual([]);
    await at(NOW + days * DAY + 3_600_000, () => run(w.t));
    await at(NOW + (days + 1) * DAY, () => run(w.t));
    expect(await escRows(w, id)).toEqual([]);
    expect(await loanOf(w, id)).toMatchObject({ status: "approved", escalatedAt: row.nextAttemptAt });
    expect((await runRows(w.t)).slice(1).map((r) => r.reason)).toEqual(["escalated=0 skipped=0 expired=0", "escalated=0 skipped=0 expired=0"]);
  });

  it("a skipped escalation (inactive lender), deleted 31 days on: no second row and no second escalation_skipped, even once the lender is back", async () => {
    const w = await world();
    const id = await overdue(w);
    await w.t.run((ctx) => ctx.db.patch(w.users.owner, { suspendedAt: 5 }));
    await run(w.t);
    const [row] = await escRows(w, id);
    expect(row).toMatchObject({ status: "skipped", lastError: "lender_inactive" });
    expect((await loanOf(w, id)).escalatedAt).toBe(row.nextAttemptAt);
    await at(NOW + 31 * DAY, () => retain(w));
    expect(await escRows(w, id)).toEqual([]);
    await w.t.run((ctx) => ctx.db.patch(w.users.owner, { suspendedAt: undefined }));
    await at(NOW + 31 * DAY + 3_600_000, () => run(w.t));
    expect(await escRows(w, id)).toEqual([]);
    expect((await events(w.t)).filter((e) => e.kind === "escalation_skipped")).toHaveLength(1);
  });

  it("a loan escalated before the marker (a row, no escalatedAt) is backfilled with the row's creation time, which outlives the row", async () => {
    const w = await world();
    const id = await overdue(w);
    const rowId = await w.t.run((ctx) =>
      ctx.db.insert("outbox", { eventKey: `${id}:escalation`, kind: "overdue_escalation", loanId: id, recipientId: w.users.owner, status: "delivered", attempts: 1, nextAttemptAt: 1 }),
    );
    const created = (await w.t.run((ctx) => ctx.db.get(rowId)))!._creationTime;
    await at(NOW + 3_600_000, () => run(w.t)); // an hour later, so the row's time and the run's differ
    expect((await loanOf(w, id)).escalatedAt).toBe(created);
    expect(await escRows(w, id)).toHaveLength(1);
    expect((await runRows(w.t)).map((r) => r.reason)).toEqual(["escalated=0 skipped=0 expired=0"]);
    await w.t.run((ctx) => ctx.db.delete(rowId)); // as retention will
    await at(NOW + 2 * 3_600_000, () => run(w.t));
    expect(await escRows(w, id)).toEqual([]);
    expect((await loanOf(w, id)).escalatedAt).toBe(created);
  });

  it("enqueueEscalation on a loan already marked → \"exists\", no row, the marker unchanged (retention may have deleted the row)", async () => {
    const w = await world();
    const id = await overdue(w);
    await w.t.run((ctx) => ctx.db.patch(id, { escalatedAt: 12345 }));
    const result = await w.t.run(async (ctx) => enqueueEscalation(ctx.db, (await ctx.db.get(id))!, NOW, true));
    expect(result).toBe("exists");
    expect(await escRows(w, id)).toEqual([]);
    expect((await loanOf(w, id)).escalatedAt).toBe(12345);
  });

  it("an escalated loan is no longer read: 1001 marked loans hide neither an older eligible loan nor trip the ceiling", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < ESCALATION_SCAN_LIMIT + 1; i++)
        await ctx.db.insert("loans", {
          toolId: w.toolId,
          lenderId: w.users.owner,
          borrowerId: w.users.other,
          startDate: addDays(TODAY, -20),
          endDate: addDays(TODAY, -10),
          status: "approved",
          version: 1,
          escalatedAt: 1,
        });
    });
    const older = await addLoan(w, "approved", addDays(TODAY, -30), addDays(TODAY, -20)); // behind them, newest first
    await run(w.t);
    expect(await escRows(w, older)).toHaveLength(1);
    expect(warns.filter((l) => l.event === "jobs.escalation_scan_capped")).toEqual([]);
    expect((await runRows(w.t))[0].reason).toBe("escalated=1 skipped=0 expired=0");
  });
});

describe("request expiry", () => {
  it("startDate = today-1 is declined with closedAt, version bump and a request_expired row for the borrower", async () => {
    const w = await world();
    const id = await addLoan(w, "requested", addDays(TODAY, -1), addDays(TODAY, 2));
    await run(w.t);
    const loan = (await w.t.run((ctx) => ctx.db.get(id)))!;
    nearNow(loan.closedAt);
    expect(loan.closedAt).toBe(loan.decidedAt);
    expect(loan).toMatchObject({ status: "declined", decidedAt: expect.any(Number), closedAt: expect.any(Number), version: 2 });
    expect(await outbox(w.t)).toMatchObject([{ kind: "request_expired", recipientId: w.users.other, loanId: id, eventKey: `${id}:v2:${w.users.other}`, status: "pending" }]);
  });

  it("startDate = today is untouched; so are approved loans with a past start", async () => {
    const w = await world();
    const a = await addLoan(w, "requested", TODAY, addDays(TODAY, 2));
    const b = await addLoan(w, "approved", addDays(TODAY, -1), addDays(TODAY, 2));
    await run(w.t);
    expect((await w.t.run((ctx) => ctx.db.get(a)))!.status).toBe("requested");
    expect((await w.t.run((ctx) => ctx.db.get(b)))!.status).toBe("approved");
    expect(await outbox(w.t)).toEqual([]);
  });

  it("a second run is a no-op", async () => {
    const w = await world();
    await addLoan(w, "requested", addDays(TODAY, -3), addDays(TODAY, -1));
    await run(w.t);
    await run(w.t);
    expect(await outbox(w.t)).toHaveLength(1);
    expect((await auditRows(w.t)).filter((r) => r.action === "loans.expire")).toHaveLength(1);
  });

  it("an anonymized borrower's request is still declined", async () => {
    const w = await world();
    const id = await addLoan(w, "requested", addDays(TODAY, -1), TODAY);
    await w.t.run((ctx) => ctx.db.patch(w.users.other, { anonymizedAt: 5 }));
    await run(w.t);
    expect((await w.t.run((ctx) => ctx.db.get(id)))!.status).toBe("declined");
    expect(await outbox(w.t)).toHaveLength(1);
  });

  it("one loans.expire audit row per loan plus the run row, all system/allow", async () => {
    const w = await world();
    const a = await addLoan(w, "requested", addDays(TODAY, -1), TODAY);
    const b = await addLoan(w, "requested", addDays(TODAY, -5), TODAY);
    await addLoan(w, "approved", "2026-11-01", "2026-11-05");
    await run(w.t);
    const rows = (await auditRows(w.t)).filter((r) => r.actor === "system");
    const exp = rows.filter((r) => r.action === "loans.expire");
    expect(exp.map((r) => r.targetId).sort()).toEqual([a, b].sort());
    for (const r of exp) {
      expect(r).toMatchObject({ targetType: "loans", decision: "allow", reason: "start date passed" });
      expect(r.actorId).toBeUndefined();
    }
    const run1 = rows.filter((r) => r.action === "jobs.daily");
    expect(run1).toHaveLength(1);
    expect(run1[0]).toMatchObject({ targetType: "loans", decision: "allow", reason: "escalated=1 skipped=0 expired=2" });
    expect(new Set(rows.map((r) => r.requestId)).size).toBe(1);
  });

  it("the cap: 201 stale requests, 200 declined, the last one next run", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 201; i++)
        await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: "2026-12-01", endDate: "2026-12-12", status: "requested", version: 1 });
    });
    await run(w.t);
    const left = async () => (await w.t.run((ctx) => ctx.db.query("loans").collect())).filter((l) => l.status === "requested").length;
    expect(await left()).toBe(1);
    await run(w.t);
    expect(await left()).toBe(0);
  });

  it("an empty run still writes the run row with zero counts", async () => {
    const w = await world();
    await run(w.t);
    expect((await runRows(w.t)).map((r) => r.reason)).toEqual(["escalated=0 skipped=0 expired=0"]);
  });
});
