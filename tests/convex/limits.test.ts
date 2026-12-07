// Rate limits and human timing (ASVS 5.0 2.4.1, 2.4.2): the buckets in convex/lib/limits.ts, the order the wrappers
// apply them in, and the functions that must never be limited.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR, MINUTE } from "@convex-dev/rate-limiter";
import { anyApi } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays, todayUtc } from "../../convex/lib/dates";
import { RATE_LIMITS, rateLimiter, type LimitName } from "../../convex/lib/limits";
import { MATRIX } from "../authz/matrix";
import { IDENTITIES, as, auditRows, makeT, mintedAs, seedUsers, type T, type Users, type Who } from "./setup";

const probe = anyApi.testProbe;
const makeProbeT = () => makeT({ "../../convex/testProbe.ts": () => import("./probe") });
const TABLES = ["users", "tools", "loans", "outbox", "reminders", "automationEvents", "auditEvents", "usedNonces", "adminNonces"] as const;
const RL = { ok: false, code: "RATE_LIMITED" };
const toolInput = { name: "Drill", category: "power_tools", condition: "good", description: "Cordless drill" } as const;
const T0 = Date.UTC(2026, 11, 10, 12); // today = 2026-12-10, twelve hours from either midnight

let clock = T0;
const at = (ms: number) => {
  clock = ms;
  vi.setSystemTime(ms);
};
// humanTiming refills one token a second, so calls 1 s apart never hit it.
const tick = (ms = 1000) => at(clock + ms);

type Line = Record<string, unknown>;
let lines: Line[];
const denies = () => lines.filter((l) => l.event === "authz.deny");
const lastDeny = () => denies().at(-1);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(T0);
  // A fixed window otherwise starts at a random point up to one period before its first call; 0 starts it at that call,
  // so "the window ends one period after the first call" is exact.
  vi.spyOn(Math, "random").mockReturnValue(0);
  lines = [];
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((x: unknown) => {
      try {
        if (typeof x === "string") lines.push(JSON.parse(x));
      } catch {
        /* not one of ours */
      }
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function snapshot(t: T) {
  return t.run(async (ctx) => {
    const out: Record<string, unknown[]> = {};
    for (const n of TABLES) out[n] = await ctx.db.query(n).collect();
    return out;
  });
}

const allowance = (name: LimitName): number => {
  const c: { rate: number; capacity?: number } = RATE_LIMITS[name];
  return c.capacity ?? c.rate;
};
// Spends a bucket's whole allowance for one key through the component, as the wrappers do, without calling a mutation.
const exhaust = (t: T, name: LimitName, key: string) =>
  t.run(async (ctx) => {
    expect(await rateLimiter.limit(ctx, name, { key, count: allowance(name) })).toMatchObject({ ok: true });
  });

const tool = (t: T, ownerId: Id<"users">) => t.run((ctx) => ctx.db.insert("tools", { ...toolInput, ownerId, createdAt: 1, updatedAt: 1 }));
const requested = (t: T, users: Users, toolId: Id<"tools">) =>
  t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId,
      lenderId: users.owner,
      borrowerId: users.other,
      status: "requested",
      startDate: addDays(todayUtc(T0), 3),
      endDate: addDays(todayUtc(T0), 5),
      version: 1,
    }),
  );
const reasonOf = (name: LimitName) => new RegExp(`^${name} retryAfter=\\d+$`);

it("RATE_LIMITS is the plan's Global Constraints table, verbatim", () => {
  expect(RATE_LIMITS).toEqual({
    humanTiming: { kind: "token bucket", rate: 60, period: MINUTE, capacity: 10 },
    toolCreate: { kind: "fixed window", rate: 10, period: HOUR },
    toolWrite: { kind: "fixed window", rate: 60, period: HOUR },
    loanRequest: { kind: "fixed window", rate: 20, period: HOUR },
    loanAction: { kind: "fixed window", rate: 60, period: HOUR },
    adminAction: { kind: "fixed window", rate: 120, period: HOUR },
    ensure: { kind: "fixed window", rate: 60, period: HOUR },
    endSession: { kind: "fixed window", rate: 60, period: HOUR },
    n8nAuthProbe: { kind: "fixed window", rate: 10, period: MINUTE, start: 0 }, // R47: the alarm's counter, no limit
  });
});

// Each case: who calls, the deny log's fn, and a call factory. call(i) for i < rate fills the bucket; call(rate) is the
// refused one, retried at the window's last millisecond and again once the next window opens. Every call is valid
// business-wise, so only the limit can refuse it.
type Case = {
  name: LimitName;
  who: Who;
  fn: string;
  setup: (t: T, users: Users) => Promise<(i: number) => Promise<unknown>>;
};
const BUCKETS: Case[] = [
  {
    name: "toolCreate",
    who: "owner",
    fn: "tools.create",
    setup: async (t) => () => as(t, "owner").mutation(api.tools.create, toolInput),
  },
  {
    // update and remove share the bucket: 59 updates and a remove fill it; the refused call is a remove.
    name: "toolWrite",
    who: "owner",
    fn: "tools.delete",
    setup: async (t, users) => {
      const [a, b] = [await tool(t, users.owner), await tool(t, users.owner)];
      return (i) =>
        i < 59
          ? as(t, "owner").mutation(api.tools.update, { toolId: a, ...toolInput, name: `Drill ${i}` })
          : as(t, "owner").mutation(api.tools.remove, { toolId: i === 59 ? b : a });
    },
  },
  {
    name: "loanRequest",
    who: "other",
    fn: "loans.request",
    setup: async (t, users) => {
      const tools: Id<"tools">[] = [];
      for (let i = 0; i < 21; i++) tools.push(await tool(t, users.owner));
      const [startDate, endDate] = [addDays(todayUtc(T0), 3), addDays(todayUtc(T0), 5)];
      return (i) => as(t, "other").mutation(api.loans.request, { toolId: tools[Math.min(i, 20)], startDate, endDate });
    },
  },
  {
    name: "loanAction",
    who: "owner",
    fn: "loans.decline",
    setup: async (t, users) => {
      const toolId = await tool(t, users.owner);
      const loans: Id<"loans">[] = [];
      for (let i = 0; i < 61; i++) loans.push(await requested(t, users, toolId));
      return (i) => as(t, "owner").mutation(api.loans.decline, { loanId: loans[Math.min(i, 60)] });
    },
  },
  {
    name: "adminAction",
    who: "admin",
    fn: "admin.users.setTrusted",
    setup: async (t, users) => async (i) => as(t, "admin").mutation(api.admin.setTrustedLender, await mintedAs("admin", "admin.users.setTrusted", { userId: users.owner, trusted: i % 2 === 0 })),
  },
];

describe.each(BUCKETS)("$name", ({ name, who, fn, setup }) => {
  const rate = RATE_LIMITS[name].rate;
  it(`exactly ${rate} an hour pass; the next is RATE_LIMITED with no audit row and no write; the next window passes`, async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const call = await setup(t, users);
    tick();
    const w0 = clock; // the bucket's first call opens its window
    for (let i = 0; i < rate; i++) {
      expect(await call(i)).toMatchObject({ ok: true });
      tick();
    }
    const before = await snapshot(t);
    expect(await call(rate)).toEqual(RL);
    expect(await snapshot(t)).toEqual(before); // no audit row, no business write
    expect(lastDeny()).toMatchObject({ fn, actorId: users[who], decision: "deny", code: "RATE_LIMITED", reason: `${name} retryAfter=${w0 + HOUR - clock}` });
    at(w0 + HOUR - 1); // the window's last millisecond
    expect(await call(rate)).toEqual(RL);
    expect(await snapshot(t)).toEqual(before);
    expect(lastDeny()!.reason).toBe(`${name} retryAfter=1`);
    at(w0 + HOUR);
    expect(await call(rate)).toMatchObject({ ok: true });
  });
});

describe("humanTiming", () => {
  it("a burst of 10 passes, the 11th is refused (no write, no audit row), 999 ms later still, 1 s later exactly one more", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const call = () => as(t, "owner").mutation(probe.allow, { targetId: "x" });
    // While the clock stands still, convex-test stamps each transaction 1 ms after the previous commit: the burst
    // starts at the clock and its last token is taken 1 ms later.
    tick();
    for (let i = 0; i < 10; i++) expect(await call()).toMatchObject({ ok: true });
    const before = await snapshot(t);
    // Refused calls take nothing, so hammering doesn't push the retry time back.
    for (let i = 0; i < 5; i++) {
      expect(await call()).toEqual(RL);
      expect(lastDeny()).toMatchObject({ fn: "probe.allow", actorId: users.owner, code: "RATE_LIMITED", reason: "humanTiming retryAfter=1000" });
    }
    expect(await snapshot(t)).toEqual(before);
    tick(999); // 998 ms after the last token was taken
    expect(await call()).toEqual(RL);
    tick(2); // 1 s after
    expect(await call()).toMatchObject({ ok: true });
    expect(await call()).toEqual(RL);
  });

  it("applies to admin mutations, in one bucket per user shared with their user mutations", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    for (let i = 0; i < 10; i++) expect(await as(t, "admin").mutation(probe.allow, { targetId: "x" })).toMatchObject({ ok: true });
    const before = await snapshot(t);
    expect(await as(t, "admin").mutation(probe.adminOnly, { conflict: false })).toEqual(RL);
    expect(await snapshot(t)).toEqual(before); // a limited admin call writes no audit row
    expect(lastDeny()).toMatchObject({ fn: "probe.adminOnly", actorId: users.admin, reason: "humanTiming retryAfter=1000" });
  });

  it("11 calls in flight at one instant: exactly 10 pass", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const results = await Promise.all(Array.from({ length: 11 }, () => as(t, "owner").mutation(probe.allow, { targetId: "x" })));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.filter((r) => !r.ok)).toEqual([RL]);
  });
});

describe("isolation", () => {
  it("the owner at a limit doesn't limit another user", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    await exhaust(t, "toolCreate", users.owner);
    for (let i = 0; i < 10; i++) expect(await as(t, "owner").mutation(probe.allow, { targetId: "x" })).toMatchObject({ ok: true });
    expect(await as(t, "owner").mutation(probe.allow, { targetId: "x" })).toEqual(RL);
    expect(await as(t, "other").mutation(probe.allow, { targetId: "x" })).toMatchObject({ ok: true });
    expect(await as(t, "other").mutation(api.tools.create, toolInput)).toMatchObject({ ok: true });
  });

  it("one bucket at its limit leaves the user's other buckets alone", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await exhaust(t, "toolCreate", users.owner);
    expect(await as(t, "owner").mutation(api.tools.create, toolInput)).toEqual(RL);
    tick();
    expect(await as(t, "owner").mutation(api.tools.update, { toolId: await tool(t, users.owner), ...toolInput })).toMatchObject({ ok: true });
  });
});

// Every public mutation names exactly one bucket besides humanTiming. Proven both ways: with that bucket spent the call
// is RATE_LIMITED by it; with every other bucket spent the call gets its usual matrix outcome.
const BUCKET_OF: Record<string, LimitName> = {
  "tools.create": "toolCreate",
  "tools.update": "toolWrite",
  "tools.remove": "toolWrite",
  "loans.request": "loanRequest",
  "loans.cancel": "loanAction",
  "loans.approve": "loanAction",
  "loans.decline": "loanAction",
  "loans.markReturned": "loanAction",
  "loans.markNotReturned": "loanAction",
  "admin.removeListing": "adminAction",
  "admin.setTrustedLender": "adminAction",
  "admin.suspendUser": "adminAction",
  "admin.unsuspendUser": "adminAction",
};
const FIXED: LimitName[] = ["toolCreate", "toolWrite", "loanRequest", "loanAction", "adminAction"];

describe("wiring", () => {
  it("every public mutation but the two identity mutations (users.ensure: the ensure bucket, users.endSession: its own) has a bucket", () => {
    const mutations = MATRIX.filter((r) => r.kind === "mutation" && r.fn !== "users.ensure" && r.fn !== "users.endSession").map((r) => r.fn);
    expect(Object.keys(BUCKET_OF).sort()).toEqual(mutations.sort());
  });

  describe.each(Object.entries(BUCKET_OF))("%s", (fn, bucket) => {
    const row = MATRIX.find((r) => r.fn === fn)!;
    const who = fn.startsWith("admin.") ? "admin" : "owner";
    it(`is refused by ${bucket} when it is spent`, async () => {
      const t = makeT();
      const users = await seedUsers(t);
      await exhaust(t, bucket, users[who]);
      expect(await row.invoke(t, who, { users })).toEqual(RL);
      expect(lastDeny()!.reason).toMatch(reasonOf(bucket));
    });
    it("is not refused by any other bucket", async () => {
      const t = makeT();
      const users = await seedUsers(t);
      for (const other of FIXED.filter((n) => n !== bucket)) await exhaust(t, other, users[who]);
      const res = await row.invoke(t, who, { users });
      const expected = row[who];
      expect(res).toEqual(expected === "allow" ? expect.objectContaining({ ok: true }) : { ok: false, code: expected.slice("deny:".length) });
    });
  });
});

describe("wrapper order: resolve caller, humanTiming, suspension, assertAdmin, adminAction, the admin assertion, def.limit, check", () => {
  it("names and keys: humanTiming then the function's bucket, keyed by users._id", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const spy = vi.spyOn(rateLimiter, "limit");
    const calls = () => spy.mock.calls.map(([, name, opts]) => [name, opts?.key]);
    await as(t, "owner").mutation(api.tools.create, toolInput);
    expect(calls()).toEqual([
      ["humanTiming", users.owner],
      ["toolCreate", users.owner],
    ]);
    spy.mockClear();
    await as(t, "admin").mutation(api.admin.setTrustedLender, await mintedAs("admin", "admin.users.setTrusted", { userId: users.owner, trusted: true }));
    expect(calls()).toEqual([
      ["humanTiming", users.admin],
      ["adminAction", users.admin],
    ]);
    spy.mockClear();
    await as(t, "other").mutation(probe.allow, { targetId: "x" }); // no def.limit
    expect(calls()).toEqual([["humanTiming", users.other]]);
  });

  it("the admin assertion is checked once adminAction is taken, before check: a bad one is FORBIDDEN, and a flood of them is bounded by adminAction", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const spy = vi.spyOn(rateLimiter, "limit");
    const bad = () => as(t, "admin").mutation(api.admin.setTrustedLender, { userId: users.owner, trusted: true, assertion: "garbage" });
    expect(await bad()).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(spy.mock.calls.map(([, name, opts]) => [name, opts?.key])).toEqual([
      ["humanTiming", users.admin],
      ["adminAction", users.admin],
    ]);
    expect(lastDeny()).toMatchObject({ fn: "admin.users.setTrusted", actorId: users.admin, code: "FORBIDDEN", reason: "assertion_malformed" });
    const t2 = makeT();
    const users2 = await seedUsers(t2);
    await exhaust(t2, "adminAction", users2.admin);
    const before = await snapshot(t2);
    tick();
    const bad2 = { userId: users2.owner, trusted: true, assertion: "garbage" };
    expect(await as(t2, "admin").mutation(api.admin.setTrustedLender, bad2)).toEqual(RL); // no audit row once the bucket is spent
    expect(await snapshot(t2)).toEqual(before);
  });

  it("a limited call never reaches check: check would crash, but the call returns RATE_LIMITED and writes nothing", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    for (let i = 0; i < 10; i++) await as(t, "owner").mutation(probe.allow, { targetId: "x" });
    const before = await snapshot(t);
    expect(await as(t, "owner").mutation(probe.checkCrashes, {})).toEqual(RL);
    expect(await snapshot(t)).toEqual(before);
    expect(lines.filter((l) => l.event === "wrapper.unexpected_error")).toEqual([]);
  });

  it("def.limit runs before check: invalid input on a spent bucket is RATE_LIMITED, not INVALID_INPUT", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await exhaust(t, "toolCreate", users.owner);
    expect(await as(t, "owner").mutation(api.tools.create, { ...toolInput, name: "" })).toEqual(RL);
    expect(lastDeny()!.reason).toMatch(reasonOf("toolCreate"));
  });

  it("humanTiming refuses before adminAction or def.limit is taken from", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const spy = vi.spyOn(rateLimiter, "limit");
    for (let i = 0; i < 10; i++) await as(t, "admin").mutation(api.admin.setTrustedLender, await mintedAs("admin", "admin.users.setTrusted", { userId: users.owner, trusted: true }));
    spy.mockClear();
    expect(await as(t, "admin").mutation(api.admin.setTrustedLender, await mintedAs("admin", "admin.users.setTrusted", { userId: users.owner, trusted: true }))).toEqual(RL);
    expect(await as(t, "admin").mutation(api.tools.create, toolInput)).toEqual(RL);
    expect(spy.mock.calls.map(([, name]) => name)).toEqual(["humanTiming", "humanTiming"]);
    expect(denies().slice(-2).map((d) => d.reason)).toEqual(["humanTiming retryAfter=1000", "humanTiming retryAfter=1000"]);
  });

  it("anonymous and unprovisioned callers are refused before any limit and take nothing", async () => {
    const t = makeT();
    await seedUsers(t);
    const spy = vi.spyOn(rateLimiter, "limit");
    for (let i = 0; i < 12; i++) {
      expect(await t.mutation(api.tools.create, toolInput)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
      const ghost = t.withIdentity({ subject: "user_ghost", sts: "active", sid: "sess_user_ghost" });
      expect(await ghost.mutation(api.tools.create, toolInput)).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  // R50: humanTiming is taken as soon as the caller's users row is known, so the deny paths that write an audit row
  // (suspended, not an admin) are bounded too. Past the burst they are log-only.
  it("a suspended caller spends humanTiming only: 10 ACCOUNT_SUSPENDED with audit rows, then RATE_LIMITED with none", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.other, { suspendedAt: 1, suspendedBy: "operator", suspensionReason: "x" }));
    const denyRows = async () => (await auditRows(t)).filter((r) => r.actorId === users.other && r.decision === "deny");
    const spy = vi.spyOn(rateLimiter, "limit");
    const call = () => as(t, "other").mutation(api.tools.create, toolInput);
    tick();
    for (let i = 0; i < 10; i++) expect(await call()).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect(await denyRows()).toHaveLength(10);
    for (let i = 0; i < 5; i++) expect(await call()).toEqual(RL);
    expect(await denyRows()).toHaveLength(10); // log-only from here
    expect(lastDeny()).toMatchObject({ fn: "tools.create", actorId: users.other, code: "RATE_LIMITED", reason: "humanTiming retryAfter=1000" });
    // Only humanTiming: suspension is refused before toolCreate is taken from.
    expect(spy.mock.calls.map(([, name, opts]) => [name, opts?.key])).toEqual(Array(15).fill(["humanTiming", users.other]));
    tick(2000);
    expect(await call()).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" }); // bounded to the refill rate, not locked out
    expect(await denyRows()).toHaveLength(11);
  });

  it("a non-admin on an admin mutation spends humanTiming only: 10 FORBIDDEN with audit rows, then RATE_LIMITED with none", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const denyRows = async () => (await auditRows(t)).filter((r) => r.action === "admin.users.setTrusted" && r.decision === "deny");
    const spy = vi.spyOn(rateLimiter, "limit");
    const call = async () => as(t, "owner").mutation(api.admin.setTrustedLender, await mintedAs("owner", "admin.users.setTrusted", { userId: users.other, trusted: true }));
    tick();
    for (let i = 0; i < 10; i++) expect(await call()).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await denyRows()).toHaveLength(10);
    for (let i = 0; i < 5; i++) expect(await call()).toEqual(RL);
    expect(await denyRows()).toHaveLength(10);
    expect(lastDeny()).toMatchObject({ fn: "admin.users.setTrusted", actorId: users.owner, code: "RATE_LIMITED", reason: "humanTiming retryAfter=1000" });
    // Only humanTiming: assertAdmin refuses before adminAction is taken from.
    expect(spy.mock.calls.map(([, name, opts]) => [name, opts?.key])).toEqual(Array(15).fill(["humanTiming", users.owner]));
  });

  it("a deny from check (FORBIDDEN: requesting one's own tool) spends one humanTiming token, not two", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const toolId = await tool(t, users.owner);
    const dates = { startDate: addDays(todayUtc(T0), 3), endDate: addDays(todayUtc(T0), 5) };
    const spy = vi.spyOn(rateLimiter, "limit");
    tick();
    for (let i = 0; i < 5; i++) expect(await as(t, "owner").mutation(api.loans.request, { toolId, ...dates })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(spy.mock.calls.map(([, name]) => name)).toEqual(Array(5).fill(["humanTiming", "loanRequest"]).flat());
    // 5 tokens left of 10, so exactly 5 more calls pass in the same burst.
    for (let i = 0; i < 5; i++) expect(await as(t, "owner").mutation(api.tools.update, { toolId, ...toolInput })).toMatchObject({ ok: true });
    expect(await as(t, "owner").mutation(api.tools.update, { toolId, ...toolInput })).toEqual(RL);
  });

  it("a call check refuses still spends its tokens: 10 invalid creates, then a valid one is RATE_LIMITED", async () => {
    const t = makeT();
    await seedUsers(t);
    for (let i = 0; i < 10; i++) {
      expect(await as(t, "owner").mutation(api.tools.create, { ...toolInput, name: "" })).toEqual({ ok: false, code: "INVALID_INPUT" });
      tick();
    }
    expect(await as(t, "owner").mutation(api.tools.create, toolInput)).toEqual(RL);
    expect(lastDeny()!.reason).toMatch(reasonOf("toolCreate"));
  });

  it("a call that throws in run rolls its tokens back with everything else", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    for (let i = 0; i < 10; i++) await expect(as(t, "owner").mutation(probe.runThrows, { appError: false })).rejects.toThrow();
    for (let i = 0; i < 10; i++) expect(await as(t, "owner").mutation(probe.allow, { targetId: "x" })).toMatchObject({ ok: true });
    expect(await as(t, "owner").mutation(probe.allow, { targetId: "x" })).toEqual(RL);
  });

  it("a limiter failure fails closed: the call throws, writes nothing, and a foreign ConvexError is masked", async () => {
    const t = makeT();
    await seedUsers(t);
    const before = await snapshot(t);
    vi.spyOn(rateLimiter, "limit").mockRejectedValueOnce(new Error("component down"));
    await expect(as(t, "owner").mutation(api.tools.create, toolInput)).rejects.toThrow();
    expect(lines.filter((l) => l.event === "wrapper.unexpected_error")).toEqual([
      expect.objectContaining({ fn: "tools.create", errorName: "Error" }),
    ]);
    vi.spyOn(rateLimiter, "limit").mockRejectedValueOnce(new ConvexError({ kind: "RateLimited", name: "humanTiming", retryAfter: 5 }));
    const err = await as(t, "owner").mutation(api.tools.create, toolInput).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ConvexError);
    expect(lines.filter((l) => l.event === "wrapper.foreign_convex_error")).toEqual([expect.objectContaining({ fn: "tools.create" })]);
    expect(await snapshot(t)).toEqual(before);
  });
});

describe("ensure", () => {
  const ensure = (t: T, who: Who) => as(t, who).mutation(api.users.ensure, {});

  it("60 in a burst pass (no humanTiming), the 61st is refused with no write and no audit row, the next window passes", async () => {
    const t = makeT();
    const w0 = clock;
    for (let i = 0; i < 60; i++) expect(await ensure(t, "owner")).toEqual({ ok: true, data: null });
    tick();
    const before = await snapshot(t);
    expect(await ensure(t, "owner")).toEqual(RL);
    expect(await snapshot(t)).toEqual(before); // lastSeenAt not bumped, no audit row
    const deny = lastDeny()!;
    expect(deny).toMatchObject({ fn: "users.ensure", subject: IDENTITIES.owner.subject, decision: "deny", code: "RATE_LIMITED", reason: `ensure retryAfter=${HOUR - 1000}` });
    expect(deny).not.toHaveProperty("actorId");
    at(w0 + HOUR - 1);
    expect(await ensure(t, "owner")).toEqual(RL);
    at(w0 + HOUR);
    expect(await ensure(t, "owner")).toEqual({ ok: true, data: null });
  });

  it("is keyed by identity.subject: another subject passes, the same subject from another issuer doesn't", async () => {
    const t = makeT();
    await exhaust(t, "ensure", IDENTITIES.owner.subject);
    expect(await ensure(t, "owner")).toEqual(RL);
    expect(await ensure(t, "other")).toEqual({ ok: true, data: null });
    expect(await t.withIdentity({ ...IDENTITIES.owner, issuer: "https://elsewhere.example" }).mutation(api.users.ensure, {})).toEqual(RL);
  });

  it("users.endSession has its own bucket: with ensure's spent, it still ends the session", async () => {
    const t = makeT();
    await exhaust(t, "ensure", IDENTITIES.owner.subject);
    await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { tokenIdentifier: "seed|owner", clerkUserId: "user_owner", role: "user", trustedLender: false, createdAt: 1, lastSeenAt: 1 });
      await ctx.db.insert("sessions", { sid: IDENTITIES.owner.sid, userId, firstSeenAt: 1, lastActiveAt: 1 });
    });
    expect(await as(t, "owner").mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    expect((await t.run((ctx) => ctx.db.query("sessions").withIndex("by_sid", (q) => q.eq("sid", IDENTITIES.owner.sid)).unique()))!.endedAt).toBeDefined();
  });

  it("users.endSession is refused by its own bucket when that is spent, and ensure is not", async () => {
    const t = makeT();
    await exhaust(t, "endSession", IDENTITIES.owner.sid);
    expect(await as(t, "owner").mutation(api.users.endSession, {})).toEqual(RL);
    expect(lastDeny()).toMatchObject({ fn: "users.endSession", code: "RATE_LIMITED" });
    expect(await ensure(t, "owner")).toEqual({ ok: true, data: null });
  });

  // Review M-1: a stolen session of the same user, ended and replayed, must not spend the victim's own sign-out.
  it("users.endSession is keyed by sid: another session of the same subject spending its bucket leaves this one's alone", async () => {
    const t = makeT();
    await ensure(t, "owner");
    const stolen = t.withIdentity({ ...IDENTITIES.owner, sid: "sess_owner_stolen" });
    for (let i = 0; i < RATE_LIMITS.endSession.rate; i++) expect(await stolen.mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    expect(await stolen.mutation(api.users.endSession, {})).toEqual(RL); // control: that sid's bucket is spent
    expect(await as(t, "owner").mutation(api.users.endSession, {})).toEqual({ ok: true, data: null });
    expect((await t.run((ctx) => ctx.db.query("sessions").withIndex("by_sid", (q) => q.eq("sid", IDENTITIES.owner.sid)).unique()))!.endedAt).toBeDefined();
  });

  it("anonymous and pending-session calls are refused first and take nothing", async () => {
    const t = makeT();
    const spy = vi.spyOn(rateLimiter, "limit");
    for (let i = 0; i < 61; i++) {
      expect(await t.mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
      expect(await t.withIdentity({ ...IDENTITIES.owner, sts: "pending" }).mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await ensure(t, "owner")).toEqual({ ok: true, data: null });
    expect(spy.mock.calls.map(([, name, opts]) => [name, opts?.key])).toEqual([["ensure", IDENTITIES.owner.subject]]);
  });

  it("61 in flight at one instant: exactly 60 pass", async () => {
    const t = makeT();
    const results = await Promise.all(Array.from({ length: 61 }, () => ensure(t, "owner")));
    expect(results.filter((r) => r.ok)).toHaveLength(60);
    expect(results.filter((r) => !r.ok)).toEqual([RL]);
  });

  it("a limiter failure fails closed and writes nothing", async () => {
    const t = makeT();
    vi.spyOn(rateLimiter, "limit").mockRejectedValueOnce(new ConvexError({ kind: "RateLimited", name: "ensure", retryAfter: 5 }));
    const err = await ensure(t, "owner").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ConvexError);
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toEqual([]);
  });
});

describe("functions with no caller are never limited", () => {
  it("serviceMutation, systemMutation, operatorMutation and queries never call the limiter, even in a burst of 20", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const spy = vi.spyOn(rateLimiter, "limit");
    for (let i = 0; i < 20; i++) {
      expect(await t.mutation(probe.systemWrite, {})).toMatchObject({ requestId: expect.any(String) });
      expect(await t.mutation(probe.service, { nonce: `n${i}`, eventId: `e${i}`, requestId: `r${i}`, payload: { mode: "allow" } })).toMatchObject({ ok: true });
      await t.mutation(anyApi.internal.admin.setRole, { email: IDENTITIES.other.email, role: i % 2 === 0 ? "admin" : "user" });
      await as(t, "owner").query(api.users.me, {});
    }
    expect(spy).not.toHaveBeenCalled();
  });
});
