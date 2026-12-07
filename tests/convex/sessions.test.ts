// The ended-session list (7.4.1, C5b part 1): users.ensure records the caller's Clerk session (sid), users.endSession
// ends it, and every entry point refuses an ended sid or an identity with no sid, before any users row is read.
// Retention drops ended rows and idle ones after 8 days.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { OPEN_SESSIONS_MAX, endSessionsOf } from "../../convex/lib/cascade";
import { RATE_LIMITS, rateLimiter } from "../../convex/lib/limits";
import { IDENTITIES, as, auditRows, makeT, seedUsers, type T } from "./setup";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 10, 12);
const tool = { name: "Drill", category: "power_tools", condition: "good", description: "d" } as const;

let logs: Record<string, unknown>[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      try {
        const o = JSON.parse(String(a[0]));
        if (o && typeof o === "object" && "event" in o) logs.push(o);
      } catch {
        /* not ours */
      }
    });
  vi.useFakeTimers({ toFake: ["Date"] }); // real setTimeout, so scheduled retention steps run
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sessions = (t: T) => t.run((ctx) => ctx.db.query("sessions").collect());
const rowOf = async (t: T, sid: string) => (await sessions(t)).find((r) => r.sid === sid);
const denies = () => logs.filter((l) => l.event === "authz.deny");
async function errorData(p: Promise<unknown>): Promise<unknown> {
  const e = await p.then(
    () => {
      throw new Error("expected rejection");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ConvexError);
  return (e as ConvexError<{ code: string }>).data;
}

describe("the session row", () => {
  it("ensure records the sid with firstSeenAt and lastActiveAt = now", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    expect(await rowOf(t, IDENTITIES.owner.sid)).toMatchObject({ sid: IDENTITIES.owner.sid, userId: users.owner, firstSeenAt: NOW, lastActiveAt: NOW });
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBeUndefined();
    // A later ensure on the same sid moves lastActiveAt only, and adds no second row.
    vi.setSystemTime(NOW + 5000);
    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await rowOf(t, IDENTITIES.owner.sid)).toMatchObject({ firstSeenAt: NOW, lastActiveAt: NOW + 5000 });
    expect((await sessions(t)).filter((r) => r.sid === IDENTITIES.owner.sid)).toHaveLength(1);
  });

  it("endSession sets endedAt, and a second call is a no-op", async () => {
    const t = makeT();
    await seedUsers(t);
    vi.setSystemTime(NOW + 1000);
    expect(await as(t, "owner").mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBe(NOW + 1000);
    vi.setSystemTime(NOW + 9000);
    expect(await as(t, "owner").mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBe(NOW + 1000);
    // Only the caller's own sid: the others are untouched.
    expect((await rowOf(t, IDENTITIES.other.sid))!.endedAt).toBeUndefined();
  });

  it("endSession on a sid ensure never saw inserts it already ended", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const fresh = t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_unseen" });
    vi.setSystemTime(NOW + 1000);
    expect(await fresh.mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    const at = NOW + 1000;
    expect(await rowOf(t, "sess_owner_unseen")).toMatchObject({ userId: users.owner, firstSeenAt: at, lastActiveAt: at, endedAt: at });
    expect(await errorData(fresh.query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
  });

  it("endSessionsOf ends every open row of one user and leaves ended rows and other users alone", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_2" }).mutation(api.users.ensure, {});
    vi.setSystemTime(NOW + 1000);
    await t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_2" }).mutation(api.users.endSession, {});
    expect(await t.run((ctx) => endSessionsOf(ctx.db, users.owner, NOW + 7000))).toBe(1);
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBe(NOW + 7000);
    expect((await rowOf(t, "sess_owner_2"))!.endedAt).toBe(NOW + 1000);
    expect((await rowOf(t, IDENTITIES.other.sid))!.endedAt).toBeUndefined();
  });

  // Review M-2: a suspension's endSessionsOf runs in one transaction, so a user's open rows are capped.
  it(`a user has at most ${OPEN_SESSIONS_MAX} open rows: a new sid at the cap ends the oldest, here the least active too, and endSessionsOf then writes ${OPEN_SESSIONS_MAX}`, async () => {
    const t = makeT();
    const users = await seedUsers(t); // the owner's first open row: sess_owner, the oldest
    for (let i = 1; i < OPEN_SESSIONS_MAX; i++)
      expect(await t.withIdentity({ ...IDENTITIES.owner, sid: `sess_owner_${i}` }).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    const open = async () => (await sessions(t)).filter((r) => r.userId === users.owner && r.endedAt === undefined);
    expect(await open()).toHaveLength(OPEN_SESSIONS_MAX); // control: the cap reached, nothing ended yet
    vi.setSystemTime(NOW + 1000);
    expect(await t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_new" }).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await open()).toHaveLength(OPEN_SESSIONS_MAX);
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBe(NOW + 1000);
    expect((await rowOf(t, "sess_owner_1"))!.endedAt).toBeUndefined();
    expect((await rowOf(t, "sess_owner_new"))!.endedAt).toBeUndefined();
    // A known sid at the cap only moves lastActiveAt.
    expect(await t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_1" }).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await open()).toHaveLength(OPEN_SESSIONS_MAX);
    expect(await t.run((ctx) => endSessionsOf(ctx.db, users.owner, NOW + 2000))).toBe(OPEN_SESSIONS_MAX);
    expect(OPEN_SESSIONS_MAX).toBe(50);
  });

  // Review M-2: the row ended is the one least likely to be a device still in use, and the eviction is logged.
  it("the cap ends the least recently active open row, not the oldest (the older of two on a tie), and logs session.evicted with the subject and sid", async () => {
    const t = makeT();
    const users = await seedUsers(t); // sess_owner, the oldest row, active at NOW
    for (let i = 1; i < OPEN_SESSIONS_MAX; i++) {
      const lastActiveAt = i === 20 || i === 30 ? NOW - 5000 : NOW - 1000; // 20 and 30 tie as the idlest; 20 is older
      await t.run((ctx) => ctx.db.insert("sessions", { sid: `sess_owner_${i}`, userId: users.owner, firstSeenAt: NOW - 9000 + i, lastActiveAt }));
    }
    logs.length = 0;
    vi.setSystemTime(NOW + 1000);
    expect(await t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_new" }).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    const ended = (await sessions(t)).filter((r) => r.userId === users.owner && r.endedAt !== undefined);
    expect(ended.map((r) => [r.sid, r.endedAt])).toEqual([["sess_owner_20", NOW + 1000]]);
    const evicted = logs.filter((l) => l.event === "session.evicted");
    expect(evicted).toEqual([expect.objectContaining({ level: "warn", subject: IDENTITIES.owner.subject, sid: "sess_owner_20", requestId: expect.any(String) })]);
    // The same call's allow line shares its requestId.
    expect(logs.find((l) => l.event === "authz.allow")?.requestId).toBe(evicted[0].requestId);
  });
});

describe("an ended sid is refused", () => {
  it("a query or mutation from an ended sid is refused UNAUTHENTICATED with reason session_ended, and the deny is logged", async () => {
    const t = makeT();
    await seedUsers(t);
    const owner = as(t, "owner");
    expect((await owner.query(api.users.me, {})).displayName).toBe("Olive Owner"); // control: accepted before
    vi.setSystemTime(NOW + 1000);
    await owner.mutation(api.users.endSession, {});
    const auditBefore = (await auditRows(t)).length;
    logs.length = 0;

    expect(await errorData(owner.query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
    expect(await owner.mutation(api.tools.create, tool)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await owner.mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect((await as(t, "other").query(api.users.me, {})).displayName).toBe("Oscar Other"); // other users unaffected
    expect(denies().map((l) => [l.fn, l.code, l.reason, l.subject])).toEqual([
      ["users:me", "UNAUTHENTICATED", "session_ended", IDENTITIES.owner.subject],
      ["tools.create", "UNAUTHENTICATED", "session_ended", IDENTITIES.owner.subject],
      ["users.ensure", "UNAUTHENTICATED", "session_ended", IDENTITIES.owner.subject],
    ]);
    // Log-only, like every UNAUTHENTICATED deny: no audit row, no tool, and ensure did not reopen the row.
    expect((await auditRows(t)).length).toBe(auditBefore);
    expect(await t.run((ctx) => ctx.db.query("tools").collect())).toEqual([]);
    expect((await rowOf(t, IDENTITIES.owner.sid))!.endedAt).toBe(NOW + 1000);
  });

  it("an ended sid of a suspended user is UNAUTHENTICATED, not ACCOUNT_SUSPENDED (the session check comes first)", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await as(t, "owner").mutation(api.users.endSession, {});
    await t.run((ctx) => ctx.db.patch(users.owner, { suspendedAt: 1, suspendedBy: users.admin, suspensionReason: "spam" }));
    expect(await errorData(as(t, "owner").query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
  });

  it("another sid of the same user keeps working after one sid ends", async () => {
    const t = makeT();
    await seedUsers(t);
    const laptop = as(t, "owner");
    const phone = t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_phone" });
    expect(await phone.mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    await laptop.mutation(api.users.endSession, {});
    expect(await errorData(laptop.query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
    expect((await phone.query(api.users.me, {})).displayName).toBe("Olive Owner");
    expect((await phone.mutation(api.tools.create, tool)).ok).toBe(true);
    expect(await phone.mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
  });
});

describe("an identity with no sid is refused", () => {
  it("an identity with no sid is refused UNAUTHENTICATED no_sid", async () => {
    const t = makeT();
    await seedUsers(t);
    const { subject, name, email, sts } = IDENTITIES.owner;
    const noSid = { subject, name, email, sts };
    const bare = t.withIdentity(noSid);
    const numeric = t.withIdentity({ ...noSid, sid: 42 } as unknown as typeof noSid); // a non-string claim counts as none
    const rowsBefore = await sessions(t);
    logs.length = 0;
    for (const who of [bare, numeric]) {
      expect(await errorData(who.query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
      expect(await who.mutation(api.tools.create, tool)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
      expect(await who.mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
      expect(await who.mutation(api.users.endSession, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    }
    expect(denies().map((l) => [l.fn, l.reason, l.subject])).toEqual(
      [1, 2].flatMap(() => [
        ["users:me", "no_sid", IDENTITIES.owner.subject],
        ["tools.create", "no_sid", IDENTITIES.owner.subject],
        ["users.ensure", "no_sid", IDENTITIES.owner.subject],
        ["users.endSession", "no_sid", IDENTITIES.owner.subject],
      ]),
    );
    expect(await sessions(t)).toEqual(rowsBefore);
    // Positive control: the same identity with its sid is accepted everywhere.
    const withSid = as(t, "owner");
    expect((await withSid.query(api.users.me, {})).displayName).toBe("Olive Owner");
    expect((await withSid.mutation(api.tools.create, tool)).ok).toBe(true);
    expect(await withSid.mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
  });
});

describe("retention of session rows", () => {
  it("retention deletes an ended row after 8 days (kept at 1 and 7) and an idle row after 8 days, and keeps a fresh one", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const RUN = NOW + 3_600_000;
    const add = (sid: string, lastActiveAt: number, endedAt?: number) =>
      t.run((ctx) => ctx.db.insert("sessions", { sid, userId: users.other, firstSeenAt: lastActiveAt, lastActiveAt, ...(endedAt === undefined ? {} : { endedAt }) }));
    const ids: Record<string, Id<"sessions">> = {
      endedOld: await add("s_ended_old", RUN - 8 * DAY - 1, RUN - 8 * DAY - 1),
      endedAtCutoff: await add("s_ended_cutoff", RUN - 8 * DAY, RUN - 8 * DAY),
      endedDay1: await add("s_ended_1d", RUN - DAY - 1, RUN - DAY - 1),
      endedDay7: await add("s_ended_7d", RUN - 7 * DAY, RUN - 7 * DAY),
      endedRecent: await add("s_ended_recent", RUN - 1000, RUN - 1000),
      idleOld: await add("s_idle_old", RUN - 8 * DAY - 1),
      idleAtCutoff: await add("s_idle_cutoff", RUN - 8 * DAY),
      open: await add("s_open", RUN - 1000),
    };
    vi.setSystemTime(RUN);
    await t.mutation(internal.retention.run, {});
    await t.finishAllScheduledFunctions(() => {});
    const left = new Set((await sessions(t)).map((r) => r._id));
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, left.has(id)]))).toEqual({
      endedOld: false,
      endedAtCutoff: true,
      endedDay1: true,
      endedDay7: true,
      endedRecent: true,
      idleOld: false,
      idleAtCutoff: true,
      open: true,
    });
    // seedUsers' own rows are fresh and stay.
    for (const who of ["owner", "other", "admin"] as const) expect(await rowOf(t, IDENTITIES[who].sid)).toBeDefined();
    const run = (await auditRows(t)).filter((r) => r.action === "retention.run");
    expect(run.map((r) => r.reason)).toEqual(["loans=0 reminders=0 automationEvents=0 outbox=0 tools=0 auditEvents=0 sessions=2 anonymized=0"]);
    expect(logs.filter((l) => l.event === "retention.step" && l.step === "sessions").map((l) => l.count)).toEqual([2]);
  });

  // Review M-1: endSession's bucket is keyed by sid, and the limiter deletes a row only on reset.
  it("deleting a session row also deletes its sid's endSession bucket, from either range; a kept row's bucket stays", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const RUN = NOW + 3_600_000;
    const add = (sid: string, lastActiveAt: number, endedAt?: number) =>
      t.run((ctx) => ctx.db.insert("sessions", { sid, userId: users.other, firstSeenAt: lastActiveAt, lastActiveAt, ...(endedAt === undefined ? {} : { endedAt }) }));
    await add("s_ended_old", RUN - 8 * DAY - 1, RUN - 8 * DAY - 1);
    await add("s_idle_old", RUN - 8 * DAY - 1);
    await add("s_ended_recent", RUN - 1000, RUN - 1000);
    const sids = ["s_ended_old", "s_idle_old", "s_ended_recent"];
    const spend = (key: string) => t.run((ctx) => rateLimiter.limit(ctx, "endSession", { key, count: RATE_LIMITS.endSession.rate }));
    const free = (key: string) => t.run(async (ctx) => (await rateLimiter.check(ctx, "endSession", { key })).ok);
    vi.setSystemTime(RUN); // spent at the run's own time, so no window refills before the check below
    for (const sid of sids) expect((await spend(sid)).ok).toBe(true);
    expect(await Promise.all(sids.map(free))).toEqual([false, false, false]); // control: every bucket spent
    await t.mutation(internal.retention.run, {});
    await t.finishAllScheduledFunctions(() => {});
    expect((await sessions(t)).map((r) => r.sid).filter((s) => sids.includes(s))).toEqual(["s_ended_recent"]);
    // Same clock as the spend, so only a deleted bucket is free again.
    expect(await Promise.all(sids.map(free))).toEqual([true, true, false]);
  });
});
