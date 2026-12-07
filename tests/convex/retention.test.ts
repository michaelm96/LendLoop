// Retention (spec §6.8; ASVS 14.2.7): the per-table chain (R61), its cursors, the inactive-user anonymization, the
// orphan clocks (R62) and the nonce purge. Every run goes through retention.run and the whole chain, so each cutoff is
// checked in the step that applies it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id, TableNames } from "../../convex/_generated/dataModel";
import type { DatabaseWriter } from "../../convex/_generated/server";
import schema from "../../convex/schema";
import { anonymizeAccount } from "../../convex/lib/cascade";
import { TERMINAL_STATUSES } from "../../convex/lib/domain";
import { CLERK_SESSION_LIFETIME_MS, RETENTION } from "../../convex/lib/retention";
import { nextPass } from "../../convex/retention";
import { as, auditRows, makeT, mintedAs, modules, seedUsers, type T, type Users } from "./setup";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 10, 12); // seeding time
// The run's time: later than every seeding commit, so retention.run starts at exactly RUN (convex-test never lets a
// transaction's clock fall behind the last commit).
const RUN = NOW + 3_600_000;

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
  vi.useFakeTimers({ toFake: ["Date"] }); // real setTimeout, so the scheduled steps run
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type W = { t: T; users: Users; toolId: Id<"tools">; loanId: Id<"loans"> };
async function world(t: T = makeT()): Promise<W> {
  const users = await seedUsers(t);
  const toolId = await addTool(t, users.owner);
  const loanId = await t.run((ctx) => ctx.db.insert("loans", { ...LOAN(toolId, users), status: "approved" }));
  return { t, users, toolId, loanId };
}

const LOAN = (toolId: Id<"tools">, u: Users) =>
  ({ toolId, lenderId: u.owner, borrowerId: u.other, startDate: "2026-01-01", endDate: "2026-01-05", version: 2 }) as const;
const TOOL = { name: "Drill", category: "power_tools", condition: "good", description: "d", createdAt: NOW, updatedAt: NOW } as const;
const addTool = (t: T, ownerId: Id<"users">, over: Partial<Doc<"tools">> = {}) => t.run((ctx) => ctx.db.insert("tools", { ...TOOL, ownerId, ...over }));
const addLoan = (w: W, over: Partial<Doc<"loans">>) => w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(w.toolId, w.users), status: "returned", ...over }));
let seq = 0;
const USER = () => {
  const n = ++seq;
  return { tokenIdentifier: `tok${n}`, clerkUserId: `user_${n}`, role: "user" as const, trustedLender: false, displayName: `Person ${n}`, email: `p${n}@example.test`, createdAt: 1 };
};
const addUser = (t: T, over: Partial<Doc<"users">>) => t.run((ctx) => ctx.db.insert("users", { ...USER(), lastSeenAt: RUN - 400 * DAY, ...over }));
const bulk = (t: T, n: number, add: (db: DatabaseWriter, i: number) => Promise<unknown>) =>
  t.run(async (ctx) => {
    for (let i = 0; i < n; i++) await add(ctx.db, i);
  });

// Row inserters keyed by their retention clock.
const row = {
  reminder: (db: DatabaseWriter, w: W, ts: number) => db.insert("reminders", { loanId: w.loanId, forDate: "2026-01-06", status: "sent", executionId: "e", recordedAt: ts }),
  event: (db: DatabaseWriter, ts: number) => db.insert("automationEvents", { kind: "seed", source: "convex", detail: "d", at: ts }),
  audit: (db: DatabaseWriter, ts: number) =>
    db.insert("auditEvents", { at: ts, requestId: "seed", actor: "system", action: "seed.row", targetType: "seed", decision: "allow" }),
  outbox: (db: DatabaseWriter, w: W, status: Doc<"outbox">["status"], ts: number) =>
    db.insert("outbox", { eventKey: `k${++seq}`, kind: "request_created", loanId: w.loanId, recipientId: w.users.owner, status, attempts: 1, nextAttemptAt: ts }),
  nonce: (db: DatabaseWriter, ts: number) => db.insert("usedNonces", { nonce: `n${++seq}`, expiresAt: ts }),
  adminNonce: (db: DatabaseWriter, ts: number) => db.insert("adminNonces", { nonce: `a${++seq}`, exp: ts }),
};

async function retain(t: T, at = RUN) {
  vi.setSystemTime(at);
  await t.mutation(internal.retention.run, {});
  await t.finishAllScheduledFunctions(() => {});
}
const get = <N extends TableNames>(t: T, id: Id<N>) => t.run((ctx) => ctx.db.get(id));
const exists = async <N extends TableNames>(t: T, id: Id<N>) => (await get(t, id)) !== null;
const count = (t: T, table: TableNames) => t.run(async (ctx) => (await ctx.db.query(table).collect()).length);
const runRows = async (t: T) => (await auditRows(t)).filter((r) => r.action === "retention.run");
const ZERO = { loans: 0, reminders: 0, automationEvents: 0, outbox: 0, tools: 0, auditEvents: 0, sessions: 0, anonymized: 0 };
type Key = keyof typeof ZERO;
const parse = (reason: string | undefined) => Object.fromEntries(reason!.split(" ").map((kv) => [kv.split("=")[0], Number(kv.split("=")[1])]));
const lastCounts = async (t: T) => parse((await runRows(t)).at(-1)!.reason);
const cursorOf = (t: T, name: "tools" | "users") =>
  t.run(async (ctx) => (await ctx.db.query("retentionCursors").withIndex("by_name", (q) => q.eq("name", name)).unique())?.cursor);
const isAnonymized = async (t: T, id: Id<"users">) => (await get(t, id))!.anonymizedAt !== undefined;
// Each pass of a step logs its own count (R75).
const passes = (step: string) => logs.filter((l) => l.event === "retention.step" && l.step === step).map((l) => l.count);
const stepOf = (key: Key) => (key === "anonymized" ? "users" : key);

// ---------------------------------------------------------------------------------------------------------------
describe("cutoffs: a row exactly at the cutoff is kept, one 1 ms older is deleted", () => {
  type Case = [label: string, key: Key, age: number, seed: (w: W, ts: number) => Promise<Id<TableNames>>];
  const CASES: Case[] = [
    ...TERMINAL_STATUSES.map((status): Case => [`a ${status} loan, by closedAt`, "loans", 180 * DAY, (w, ts) => addLoan(w, { status, closedAt: ts })]),
    ["a reminder, by recordedAt", "reminders", 90 * DAY, (w, ts) => w.t.run((ctx) => row.reminder(ctx.db, w, ts))],
    ["an automation event, by at", "automationEvents", 90 * DAY, (w, ts) => w.t.run((ctx) => row.event(ctx.db, ts))],
    ["a delivered outbox row, by nextAttemptAt", "outbox", 30 * DAY, (w, ts) => w.t.run((ctx) => row.outbox(ctx.db, w, "delivered", ts))],
    ["a skipped outbox row, by nextAttemptAt", "outbox", 30 * DAY, (w, ts) => w.t.run((ctx) => row.outbox(ctx.db, w, "skipped", ts))],
    ["a dead outbox row, by nextAttemptAt", "outbox", 90 * DAY, (w, ts) => w.t.run((ctx) => row.outbox(ctx.db, w, "dead", ts))],
    ["an audit event, by at", "auditEvents", 365 * DAY, (w, ts) => w.t.run((ctx) => row.audit(ctx.db, ts))],
    ["a removed tool no loan references, by removedAt", "tools", 30 * DAY, (w, ts) => addTool(w.t, w.users.owner, { removedAt: ts, removalReason: "owner_deleted" })],
  ];

  it.each(CASES)("%s", async (_label, key, age, seed) => {
    const w = await world();
    const kept = await seed(w, RUN - age);
    const gone = await seed(w, RUN - age - 1);
    await retain(w.t);
    expect(await exists(w.t, kept)).toBe(true);
    expect(await exists(w.t, gone)).toBe(false);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, [key]: 1 });
  });

  it("an inactive user, by lastSeenAt: 365 days exactly is kept, 1 ms more is anonymized", async () => {
    const w = await world();
    const kept = await addUser(w.t, { lastSeenAt: RUN - 365 * DAY });
    const gone = await addUser(w.t, { lastSeenAt: RUN - 365 * DAY - 1 });
    const before = await get(w.t, kept);
    await retain(w.t);
    expect(await get(w.t, kept)).toEqual(before);
    expect(await isAnonymized(w.t, gone)).toBe(true);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, anonymized: 1 });
  });

  // Review M-7: deleting a session row while Clerk still honours its sid would let an ended sid in again.
  it("both session periods are Clerk's 7-day session lifetime plus a day, so a row outlives the session it records", () => {
    expect(CLERK_SESSION_LIFETIME_MS).toBe(7 * DAY);
    expect(RETENTION.endedSessionMs).toBe(CLERK_SESSION_LIFETIME_MS + DAY);
    expect(RETENTION.idleSessionMs).toBe(CLERK_SESSION_LIFETIME_MS + DAY);
  });

  it("the age limits are the plan's", () => {
    expect(RETENTION).toMatchObject({
      closedLoanMs: 180 * DAY,
      reminderMs: 90 * DAY,
      automationEventMs: 90 * DAY,
      outboxDoneMs: 30 * DAY,
      outboxDeadMs: 90 * DAY,
      auditMs: 365 * DAY,
      removedToolMs: 30 * DAY,
      inactiveUserMs: 365 * DAY,
      perTable: 500,
      maxPasses: 200, // R75: 200 × 500 covers one account's 86,400 daily denials
      anonymizations: 100,
      nonces: 1000,
      listingRemovals: 100,
      toolPage: 500, // the page sizes carry each step's ~1,000-range budget (convex/retention.ts)
      userPage: 300,
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("closedAt fallback: a loan closed before Layer 2 (no closedAt) is aged by _creationTime", () => {
  it("created 181 days ago is deleted, 179 days ago kept; exactly 180 days kept, 1 ms more deleted", async () => {
    const t = makeT();
    // Inserted under a clock set back, oldest first (_creationTime only moves forward).
    vi.setSystemTime(RUN - 200 * DAY);
    const ids = await t.run(async (ctx) => {
      const u = { owner: await ctx.db.insert("users", { ...USER(), lastSeenAt: RUN }), other: await ctx.db.insert("users", { ...USER(), lastSeenAt: RUN }) };
      const toolId = await ctx.db.insert("tools", { ...TOOL, ownerId: u.owner });
      return { u, toolId };
    });
    const legacy = async (at: number) => {
      vi.setSystemTime(at);
      return t.run((ctx) => ctx.db.insert("loans", { ...LOAN(ids.toolId, ids.u as Users), status: "returned" }));
    };
    const d181 = await legacy(RUN - 181 * DAY);
    const older = await legacy(RUN - 180 * DAY - 1);
    const exact = await legacy(RUN - 180 * DAY);
    const d179 = await legacy(RUN - 179 * DAY);
    expect((await get(t, exact))!._creationTime).toBe(RUN - 180 * DAY);
    expect(await get(t, older)).not.toHaveProperty("closedAt");
    await retain(t);
    expect({ d181: await exists(t, d181), older: await exists(t, older), exact: await exists(t, exact), d179: await exists(t, d179) }).toEqual({
      d181: false,
      older: false,
      exact: true,
      d179: true,
    });
    expect(await lastCounts(t)).toEqual({ ...ZERO, loans: 2 });
  });

  it("a recent closedAt wins over an old _creationTime", async () => {
    vi.setSystemTime(RUN - 400 * DAY);
    const w = await world();
    const recent = await addLoan(w, { closedAt: RUN - 10 * DAY });
    await retain(w.t);
    expect(await exists(w.t, recent)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("never deleted", () => {
  it("requested and approved loans of any age, a removed tool a loan still references, a live tool, pending and sending outbox rows", async () => {
    vi.setSystemTime(RUN - 1000 * DAY); // every row below is ancient by _creationTime
    const w = await world();
    const requested = await addLoan(w, { status: "requested" });
    const approved = w.loanId;
    const referenced = await addTool(w.t, w.users.owner, { removedAt: RUN - 999 * DAY });
    const refLoan = await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(referenced, w.users), status: "returned", closedAt: RUN - 10 * DAY }));
    const live = await addTool(w.t, w.users.owner, { createdAt: 1, updatedAt: 1 });
    const pending = await w.t.run((ctx) => row.outbox(ctx.db, w, "pending", 1));
    const sending = await w.t.run((ctx) => row.outbox(ctx.db, w, "sending", 1));
    await retain(w.t);
    for (const id of [requested, approved, refLoan]) expect(await exists(w.t, id)).toBe(true);
    for (const id of [referenced, live, w.toolId]) expect(await exists(w.t, id)).toBe(true);
    for (const id of [pending, sending]) expect(await exists(w.t, id)).toBe(true);
    // (The seeded users and their audit rows are ancient too; only these three tables are under test here.)
    expect(await lastCounts(w.t)).toMatchObject({ loans: 0, tools: 0, outbox: 0 });
  });

  it("a removed tool is kept whatever the status of the loan that references it", async () => {
    const w = await world();
    const tools: Id<"tools">[] = [];
    for (const status of ["requested", "approved", ...TERMINAL_STATUSES] as const) {
      const toolId = await addTool(w.t, w.users.owner, { removedAt: RUN - 100 * DAY });
      await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(toolId, w.users), status, closedAt: RUN - DAY }));
      tools.push(toolId);
    }
    await retain(w.t);
    for (const id of tools) expect(await exists(w.t, id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("inactive users (spec §6.8)", () => {
  const OLD = RUN - 366 * DAY;

  it("366 days and otherwise clear: email, displayName and suspensionReason wiped, role user, trustedLender false; closed loans and removed listings don't block", async () => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: OLD, role: "admin", trustedLender: true, suspendedAt: 5, suspendedBy: "operator", suspensionReason: "Bob's ladder" });
    const toolId = await addTool(w.t, u, { removedAt: RUN - 5 * DAY });
    for (const status of TERMINAL_STATUSES) {
      await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(toolId, w.users), lenderId: u, status, closedAt: RUN - DAY }));
      await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(w.toolId, w.users), borrowerId: u, status, closedAt: RUN - DAY }));
    }
    const before = (await get(w.t, u))!;
    const auditBefore = (await auditRows(w.t)).length;
    await retain(w.t);
    const after = (await get(w.t, u))!;
    const expected: Partial<Doc<"users">> = { ...before, role: "user", trustedLender: false, anonymizedAt: after.anonymizedAt, anonymizedBy: "retention" };
    for (const k of ["email", "displayName", "suspensionReason"] as const) delete expected[k];
    expect(after).toEqual(expected);
    expect(after.anonymizedAt! - RUN).toBeGreaterThanOrEqual(0);
    expect(after.anonymizedAt! - RUN).toBeLessThan(100);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, anonymized: 1 });
    // Nothing to cascade, so the run row is the only new audit row.
    expect((await auditRows(w.t)).length).toBe(auditBefore + 1);
  });

  it.each([
    ["requested, as borrower", "borrowerId", "requested"],
    ["requested, as lender", "lenderId", "requested"],
    ["approved, as borrower", "borrowerId", "approved"],
    ["approved, as lender", "lenderId", "approved"],
  ] as const)("366 days with an open loan (%s) → kept", async (_label, side, status) => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: OLD });
    await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(w.toolId, w.users), [side]: u, status }));
    const before = await get(w.t, u);
    await retain(w.t);
    expect(await get(w.t, u)).toEqual(before);
    expect(await lastCounts(w.t)).toEqual(ZERO);
  });

  it("366 days with a live listing → kept", async () => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: OLD });
    await addTool(w.t, u);
    const before = await get(w.t, u);
    await retain(w.t);
    expect(await get(w.t, u)).toEqual(before);
  });

  it("a suspended owner's hidden listings don't block (R65): anonymized, and the listings are soft-removed by the system", async () => {
    const t = makeT();
    const u = await seedUsers(t);
    const toolId = await addTool(t, u.other);
    // The real admin path: suspension hides the listing but leaves removedAt unset (spec §4.8).
    expect(await as(t, "admin").mutation(api.admin.suspendUser, await mintedAs("admin", "admin.users.suspend", { userId: u.other, reason: "fraud" }))).toMatchObject({ ok: true });
    expect(await get(t, toolId)).not.toHaveProperty("removedAt");
    await t.run((ctx) => ctx.db.patch(u.other, { lastSeenAt: OLD })); // the Clerk ban froze lastSeenAt
    const suspendedAt = (await get(t, u.other))!.suspendedAt;
    expect(suspendedAt).toEqual(expect.any(Number));
    await retain(t);
    const after = (await get(t, u.other))!;
    expect(after.suspendedAt).toBe(suspendedAt); // stays suspended: a reactivated row still can't act
    expect(after).toMatchObject({ anonymizedAt: expect.any(Number), role: "user", trustedLender: false, suspendedBy: u.admin });
    for (const k of ["email", "displayName", "suspensionReason"]) expect(after).not.toHaveProperty(k);
    const tool = (await get(t, toolId))!;
    expect(tool).toMatchObject({ removedAt: after.anonymizedAt, removalReason: "account_anonymized" });
    expect(tool).not.toHaveProperty("removedBy");
    const run = (await runRows(t))[0];
    expect((await auditRows(t)).filter((r) => r.action === "tools.cascade_anonymize")).toEqual([
      expect.objectContaining({ actor: "system", targetId: toolId, requestId: run.requestId, reason: `user ${u.other} anonymized` }),
    ]);
    expect((await auditRows(t)).find((r) => r.action === "tools.cascade_anonymize")).not.toHaveProperty("actorId");
    expect(parse(run.reason)).toEqual({ ...ZERO, anonymized: 1 });
  });

  it("a suspended owner with hidden listings and an open loan → kept (the loan check stays)", async () => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: OLD, suspendedAt: 5, suspendedBy: "operator", suspensionReason: "x" });
    const toolId = await addTool(w.t, u);
    await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(w.toolId, w.users), borrowerId: u, status: "requested" }));
    const before = { user: await get(w.t, u), tool: await get(w.t, toolId) };
    await retain(w.t);
    expect({ user: await get(w.t, u), tool: await get(w.t, toolId) }).toEqual(before);
  });

  it("an unsuspended (or never suspended) owner's listing still blocks", async () => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: OLD, suspendedAt: undefined, suspendedBy: undefined });
    const toolId = await addTool(w.t, u);
    const before = { user: await get(w.t, u), tool: await get(w.t, toolId) };
    await retain(w.t);
    expect({ user: await get(w.t, u), tool: await get(w.t, toolId) }).toEqual(before);
  });

  it.each([
    ["exactly 100 (50 + 50): the third waits for the next run", 50, [true, true, false]],
    ["99 (50 + 49): the third goes in the same run", 49, [true, true, true]],
  ] as const)("the listing budget: two suspended users remove %s", async (_label, second, firstRun) => {
    const w = await world();
    const ids: Id<"users">[] = [];
    for (const [k, n] of [50, second, 10].entries()) {
      const u = await addUser(w.t, { lastSeenAt: OLD - 10 + k, suspendedAt: 5, suspendedBy: "operator" });
      await bulk(w.t, n, (db) => db.insert("tools", { ...TOOL, ownerId: u }));
      ids.push(u);
    }
    await retain(w.t);
    expect([await isAnonymized(w.t, ids[0]), await isAnonymized(w.t, ids[1]), await isAnonymized(w.t, ids[2])]).toEqual(firstRun);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, anonymized: firstRun.filter(Boolean).length });
    await retain(w.t, RUN + DAY);
    expect(await isAnonymized(w.t, ids[2])).toBe(true);
  });

  it("364 days → kept", async () => {
    const w = await world();
    const u = await addUser(w.t, { lastSeenAt: RUN - 364 * DAY });
    const before = await get(w.t, u);
    await retain(w.t);
    expect(await get(w.t, u)).toEqual(before);
  });

  it("an already anonymized user is not touched again", async () => {
    const t = makeT(); // alone in the table, so a scan that read anonymized rows would reach it
    const u = await addUser(t, { lastSeenAt: OLD - 100 * DAY, anonymizedAt: 7, email: undefined, displayName: undefined });
    const before = await get(t, u);
    await retain(t);
    expect(await get(t, u)).toEqual(before);
    expect(await lastCounts(t)).toEqual(ZERO);
  });

  it.each([
    ["operator", "operator"],
    ["system", "retention"],
  ] as const)("anonymizeAccount for actor %s sets anonymizedBy %s", async (actor, by) => {
    const w = await world();
    const u = await addUser(w.t, {});
    await w.t.run((ctx) => anonymizeAccount(ctx.db, u, { now: RUN, today: "2026-12-10", requestId: "r-by", actor }));
    expect(await get(w.t, u)).toMatchObject({ anonymizedAt: RUN, anonymizedBy: by });
  });

  it("anonymizeAccount attributes a cascade it runs for the system to actor system, with no actorId and no removedBy", async () => {
    const w = await world();
    const u = await addUser(w.t, {});
    const toolId = await addTool(w.t, u);
    const loanId = await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(w.toolId, w.users), borrowerId: u, status: "requested" }));
    await w.t.run((ctx) => anonymizeAccount(ctx.db, u, { now: RUN, today: "2026-12-10", requestId: "r-sys", actor: "system" }));
    const rows = (await auditRows(w.t)).filter((r) => r.requestId === "r-sys");
    expect(rows.map(({ actor, actorId, action, targetId }) => ({ actor, actorId, action, targetId }))).toEqual([
      { actor: "system", actorId: undefined, action: "loans.cascade_anonymize", targetId: loanId },
      { actor: "system", actorId: undefined, action: "tools.cascade_anonymize", targetId: toolId },
    ]);
    const tool = await get(w.t, toolId);
    expect(tool).toMatchObject({ removedAt: RUN, removalReason: "account_anonymized" });
    expect(tool).not.toHaveProperty("removedBy");
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("batch caps: exactly the cap, and one past it", () => {
  type Cap = [label: string, key: Key, cap: number, seed: (w: W, n: number) => Promise<unknown>, left: (w: W) => Promise<number>];
  const old = RUN - 1000 * DAY;
  const statusOf = (i: number) => TERMINAL_STATUSES[i % 4];
  const CAPS: Cap[] = [
    ["closed loans, mixed statuses", "loans", 500, (w, n) => bulk(w.t, n, (db) => db.insert("loans", { ...LOAN(w.toolId, w.users), status: statusOf(seq++), closedAt: old })), async (w) => (await count(w.t, "loans")) - 1],
    ["removed tools", "tools", 500, (w, n) => bulk(w.t, n, (db) => db.insert("tools", { ...TOOL, ownerId: w.users.owner, removedAt: old })), async (w) => (await count(w.t, "tools")) - 1],
    [
      "outbox rows, delivered and dead",
      "outbox",
      500,
      (w, n) => bulk(w.t, n, (db, i) => row.outbox(db, w, i % 2 ? "dead" : "delivered", old)),
      (w) => count(w.t, "outbox"),
    ],
    ["reminders", "reminders", 500, (w, n) => bulk(w.t, n, (db) => row.reminder(db, w, old)), (w) => count(w.t, "reminders")],
    ["automation events", "automationEvents", 500, (w, n) => bulk(w.t, n, (db) => row.event(db, old)), (w) => count(w.t, "automationEvents")],
    ["audit events", "auditEvents", 500, (w, n) => bulk(w.t, n, (db) => row.audit(db, old)), async (w) => (await auditRows(w.t)).filter((r) => r.action === "seed.row").length],
    [
      "inactive users",
      "anonymized",
      100,
      (w, n) => bulk(w.t, n, (db) => db.insert("users", { ...USER(), lastSeenAt: old })),
      async (w) => (await w.t.run((ctx) => ctx.db.query("users").collect())).filter((u) => u.anonymizedAt === undefined && u.lastSeenAt === old).length,
    ],
  ];

  // A delete step's cap is per pass (R75): a full pass runs the step again, so exactly the cap takes one more, empty, pass.
  it.each(CAPS)("%s: exactly the cap all go in one run", async (_label, key, cap, seed, left) => {
    const w = await world();
    await seed(w, cap);
    await retain(w.t);
    expect(await left(w)).toBe(0);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, [key]: cap });
    expect(passes(stepOf(key))).toEqual(key === "anonymized" ? [cap] : [cap, 0]);
  });

  it.each(CAPS.filter(([, key]) => key !== "anonymized"))("%s: one past the cap all go in the same run, the last one in a second pass", async (_label, key, cap, seed, left) => {
    const w = await world();
    await seed(w, cap + 1);
    await retain(w.t);
    expect(await left(w)).toBe(0);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, [key]: cap + 1 });
    expect(passes(key)).toEqual([cap, 1]);
  });

  // The users step stays one pass a run: its caps are anonymizations and listing removals, not perTable.
  it.each(CAPS.filter(([, key]) => key === "anonymized"))("%s: one past the cap leaves one, and the next run takes it", async (_label, key, cap, seed, left) => {
    const w = await world();
    await seed(w, cap + 1);
    await retain(w.t);
    expect(await left(w)).toBe(1);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, [key]: cap });
    expect(passes("users")).toEqual([cap]);
    await retain(w.t, RUN + DAY);
    expect(await left(w)).toBe(0);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, [key]: 1 });
  });

  it("the outbox cap is per pass across statuses: 250 delivered, 250 skipped and 1 dead go 500, then 1", async () => {
    const w = await world();
    await bulk(w.t, 501, (db, i) => row.outbox(db, w, i < 250 ? "delivered" : i < 500 ? "skipped" : "dead", old));
    await retain(w.t);
    expect(await count(w.t, "outbox")).toBe(0);
    expect(passes("outbox")).toEqual([500, 1]);
  });

  // ASVS 14.2.7: a backlog past one pass still clears in one run. auditEvents grows fastest (claims and sends are both
  // audited, and one signed-in account's denials can add 86,400 rows a day).
  type Flow = [key: Key, age: number, add: (db: DatabaseWriter, w: W, ts: number) => Promise<string>, left: (w: W) => Promise<string[]>];
  const FLOWS: Flow[] = [
    ["auditEvents", 365 * DAY, (db, _w, ts) => row.audit(db, ts), (w) => w.t.run(async (ctx) => (await ctx.db.query("auditEvents").collect()).filter((r) => r.action === "seed.row").map((r) => r._id))],
    ["reminders", 90 * DAY, (db, w, ts) => row.reminder(db, w, ts), (w) => w.t.run(async (ctx) => (await ctx.db.query("reminders").collect()).map((r) => r._id))],
  ];
  it.each(FLOWS)("%s: 1,200 old rows all go in one run, over three passes; every young row stays", async (key, age, add, left) => {
    const w = await world();
    for (let k = 0; k < 3; k++) await bulk(w.t, 400, (db) => add(db, w, old));
    // Exactly at the cutoff (kept), and a day old.
    const young = await w.t.run(async (ctx) => [await add(ctx.db, w, RUN - age), await add(ctx.db, w, RUN - DAY)]);
    await retain(w.t);
    expect((await left(w)).sort()).toEqual(young.sort());
    expect(passes(key)).toEqual([500, 500, 200]);
    expect((await runRows(w.t)).map((r) => parse(r.reason))).toEqual([{ ...ZERO, [key]: 1200 }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("passes (R75): a full delete step runs again in the same run, up to RETENTION.maxPasses", () => {
  const P = RETENTION.perTable;
  const M = RETENTION.maxPasses;
  const MULTI = ["loans", "tools", "outbox", "reminders", "automationEvents", "auditEvents"] as const;

  it.each(MULTI)("%s: a full batch → the same step again, pass + 1", (step) => {
    expect(nextPass(step, P, 1)).toEqual({ step, pass: 2, backlog: false });
  });

  it.each([
    ["one under the cap → the next step", "reminders", P - 1, 1, { step: "automationEvents", pass: 1, backlog: false }],
    ["nothing → the next step", "loans", 0, 1, { step: "tools", pass: 1, backlog: false }],
    ["one under the cap on the last pass → the next step, no backlog", "outbox", P - 1, M, { step: "reminders", pass: 1, backlog: false }],
    ["a full batch on the pass before the last → one more pass", "tools", P, M - 1, { step: "tools", pass: M, backlog: false }],
    ["a full batch on the last pass → the next step, with a backlog", "reminders", P, M, { step: "automationEvents", pass: 1, backlog: true }],
    ["auditEvents full on the last pass → sessions, with a backlog", "auditEvents", P, M, { step: "sessions", pass: 1, backlog: true }],
    ["sessions full on the last pass → users, with a backlog", "sessions", P, M, { step: "users", pass: 1, backlog: true }],
    ["users with its cap full → the end of the chain", "users", RETENTION.anonymizations, 1, { step: undefined, pass: 1, backlog: false }],
    ["users never runs again, even on a count equal to perTable", "users", P, 1, { step: undefined, pass: 1, backlog: false }],
  ] as const)("%s", (_label, step, n, pass, expected) => {
    expect(nextPass(step, n, pass)).toEqual(expected);
  });

  const counts = { loans: 0, tools: 0, outbox: 0, reminders: 0, automationEvents: 0, auditEvents: 0, users: 0 };
  const old = RUN - 1000 * DAY;
  const handRun = async (t: T, pass?: number) => {
    vi.setSystemTime(RUN);
    await t.mutation(internal.retention.step, { step: "reminders", counts, runId: "run-p", at: RUN, ...(pass === undefined ? {} : { pass }) });
    await t.finishAllScheduledFunctions(() => {});
  };
  const chain = () => logs.filter((l) => l.event === "retention.step").map((l) => [l.step, l.count]);
  const backlog = () => logs.filter((l) => l.event === "retention.backlog");

  it("a full batch on the last pass logs retention.backlog with the run, step and passes, and the chain moves on", async () => {
    const w = await world();
    await bulk(w.t, 501, (db) => row.reminder(db, w, old));
    await handRun(w.t, M);
    expect(await count(w.t, "reminders")).toBe(1); // waits for the next run
    expect(backlog()).toEqual([{ at: expect.any(String), level: "warn", event: "retention.backlog", requestId: "run-p", step: "reminders", passes: M }]);
    expect(chain()).toEqual([["reminders", 500], ["automationEvents", 0], ["auditEvents", 0], ["sessions", 0], ["users", 0]]);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, reminders: 500 });
  });

  it("a full batch on the pass before the last runs once more, and no backlog is logged", async () => {
    const w = await world();
    await bulk(w.t, 501, (db) => row.reminder(db, w, old));
    await handRun(w.t, M - 1);
    expect(await count(w.t, "reminders")).toBe(0);
    expect(backlog()).toEqual([]);
    expect(chain().slice(0, 3)).toEqual([["reminders", 500], ["reminders", 1], ["automationEvents", 0]]);
  });

  // I-1: the pass number reaches the cap through the scheduler, not only through a hand-run.
  it("two full passes from M−1 reach the cap through the scheduler: pass M logs the backlog", async () => {
    const w = await world();
    await bulk(w.t, 1001, (db) => row.reminder(db, w, old));
    await handRun(w.t, M - 1);
    expect(await count(w.t, "reminders")).toBe(1);
    expect(backlog()).toEqual([expect.objectContaining({ requestId: "run-p", step: "reminders", passes: M })]);
    expect(chain().slice(0, 3)).toEqual([["reminders", 500], ["reminders", 500], ["automationEvents", 0]]);
  });

  // m-5: a hand-run pass below 1, fractional or NaN counts as pass 1, so a run still stops at maxPasses.
  it.each([[-5], [NaN], [1.5]])("a hand-run pass of %s counts as pass 1: the next pass is scheduled as pass 2", async (pass) => {
    const w = await world();
    try {
      await bulk(w.t, 501, (db) => row.reminder(db, w, old));
      vi.setSystemTime(RUN);
      await w.t.mutation(internal.retention.step, { step: "reminders", counts, runId: "run-p", at: RUN, pass });
      const scheduled = await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
      expect(scheduled.map((f) => f.args[0]).filter((a) => a?.runId === "run-p")).toEqual([expect.objectContaining({ step: "reminders", pass: 2 })]);
    } finally {
      await w.t.finishAllScheduledFunctions(() => {});
    }
    expect(await count(w.t, "reminders")).toBe(0);
    expect(backlog()).toEqual([]);
  });

  it("a step scheduled before passes existed (no pass) validates and counts as pass 1", async () => {
    const w = await world();
    await bulk(w.t, 501, (db) => row.reminder(db, w, old));
    await handRun(w.t);
    expect(await count(w.t, "reminders")).toBe(0);
    expect(backlog()).toEqual([]);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, reminders: 501 });
  });

  const scheduledPasses = (t: T) =>
    t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((f) => f.args[0] as { step: string; pass?: number }));

  // I-2: the test above shows the run still ends; this one shows the missing pass was read as 1, not as a later pass.
  it("a step with no pass schedules its re-run as pass 2", async () => {
    const w = await world();
    try {
      await bulk(w.t, 501, (db) => row.reminder(db, w, old));
      vi.setSystemTime(RUN);
      await w.t.mutation(internal.retention.step, { step: "reminders", counts, runId: "run-p", at: RUN });
      expect((await scheduledPasses(w.t)).filter((a) => a.step === "reminders").map((a) => a.pass)).toEqual([2]);
    } finally {
      await w.t.finishAllScheduledFunctions(() => {});
    }
  });

  // I-3: the cron's entry is pass 1, so a full first step schedules pass 2 (not a later pass).
  it("retention.run is pass 1: a full loans pass schedules loans pass 2", async () => {
    const w = await world();
    try {
      await bulk(w.t, 501, (db) => db.insert("loans", { ...LOAN(w.toolId, w.users), status: "returned", closedAt: old }));
      vi.setSystemTime(RUN);
      await w.t.mutation(internal.retention.run, {});
      expect((await scheduledPasses(w.t)).map((a) => [a.step, a.pass])).toEqual([["loans", 2]]);
    } finally {
      await w.t.finishAllScheduledFunctions(() => {});
    }
  });

  // A2-M1 (ASVS 2.2.1, 14.2.7): a non-finite `at` would turn every cutoff into NaN.
  it.each([[NaN], [Infinity], [-Infinity]])("a hand-run step with at=%s is rejected: nothing deleted, nothing scheduled", async (at) => {
    const w = await world();
    try {
      await bulk(w.t, 501, (db) => row.reminder(db, w, old));
      vi.setSystemTime(RUN);
      await expect(w.t.mutation(internal.retention.step, { step: "reminders", counts, runId: "run-p", at })).rejects.toThrow("at_not_finite");
      expect(await count(w.t, "reminders")).toBe(501);
      expect(await scheduledPasses(w.t)).toEqual([]);
    } finally {
      await w.t.finishAllScheduledFunctions(() => {});
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("the chain (R61)", () => {
  async function mixed(w: W) {
    const old = RUN - 1000 * DAY;
    await addLoan(w, { closedAt: old });
    await addTool(w.t, w.users.owner, { removedAt: old });
    await w.t.run(async (ctx) => {
      await row.outbox(ctx.db, w, "delivered", old);
      await row.reminder(ctx.db, w, old);
      await row.event(ctx.db, old);
      await row.audit(ctx.db, old);
      await ctx.db.insert("users", { ...USER(), lastSeenAt: old });
    });
  }

  it("runs every step in order under one requestId, logs each count, and writes exactly one run row with the counts", async () => {
    const w = await world();
    await mixed(w);
    await retain(w.t);
    const rows = await runRows(w.t);
    expect(rows).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        at: expect.any(Number),
        requestId: expect.any(String),
        actor: "system",
        action: "retention.run",
        targetType: "retention",
        decision: "allow",
        reason: "loans=1 reminders=1 automationEvents=1 outbox=1 tools=1 auditEvents=1 sessions=0 anonymized=1",
      },
    ]);
    const steps = logs.filter((l) => l.event === "retention.step");
    expect(steps.map((l) => [l.step, l.count])).toEqual([
      ["loans", 1],
      ["tools", 1],
      ["outbox", 1],
      ["reminders", 1],
      ["automationEvents", 1],
      ["auditEvents", 1],
      ["sessions", 0],
      ["users", 1],
    ]);
    for (const l of steps) expect(l).toMatchObject({ level: "info", requestId: rows[0].requestId });
    expect(Object.keys(steps[0]).sort()).toEqual(["at", "count", "event", "level", "requestId", "step"]);
  });

  it("a run with nothing to do still writes its row, all zeros", async () => {
    const w = await world();
    await retain(w.t);
    expect((await runRows(w.t)).map((r) => r.reason)).toEqual(["loans=0 reminders=0 automationEvents=0 outbox=0 tools=0 auditEvents=0 sessions=0 anonymized=0"]);
  });

  it("a second run deletes nothing new and writes one more run row", async () => {
    const w = await world();
    await mixed(w);
    await retain(w.t);
    const snap = () =>
      w.t.run(async (ctx) => ({
        loans: await ctx.db.query("loans").collect(),
        tools: await ctx.db.query("tools").collect(),
        outbox: await ctx.db.query("outbox").collect(),
        reminders: await ctx.db.query("reminders").collect(),
        events: await ctx.db.query("automationEvents").collect(),
        users: await ctx.db.query("users").collect(),
        audit: (await ctx.db.query("auditEvents").collect()).filter((r) => r.action !== "retention.run"),
      }));
    const before = await snap();
    await retain(w.t, RUN + 1);
    expect(await snap()).toEqual(before);
    expect((await runRows(w.t)).map((r) => parse(r.reason))).toEqual([
      { loans: 1, reminders: 1, automationEvents: 1, outbox: 1, tools: 1, auditEvents: 1, sessions: 0, anonymized: 1 },
      ZERO,
    ]);
  });

  it("loans go before tools: a removed tool whose last loan this run deletes goes in the same run", async () => {
    const w = await world();
    const toolId = await addTool(w.t, w.users.owner, { removedAt: RUN - 40 * DAY });
    const loanId = await w.t.run((ctx) => ctx.db.insert("loans", { ...LOAN(toolId, w.users), status: "returned", closedAt: RUN - 181 * DAY }));
    await retain(w.t);
    expect(await exists(w.t, loanId)).toBe(false);
    expect(await exists(w.t, toolId)).toBe(false);
  });

  it("every cutoff comes from the run's start, even in a step that runs later", async () => {
    const w = await world();
    // A step's own clock is later than the run's; these rows sit exactly at the run's cutoffs.
    const rem = await w.t.run((ctx) => row.reminder(ctx.db, w, RUN - 90 * DAY));
    const aud = await w.t.run((ctx) => row.audit(ctx.db, RUN - 365 * DAY));
    const user = await addUser(w.t, { lastSeenAt: RUN - 365 * DAY });
    vi.setSystemTime(RUN);
    await w.t.mutation(internal.retention.run, {});
    vi.setSystemTime(RUN + 60_000); // the later steps run a minute after the run started
    await w.t.finishAllScheduledFunctions(() => {});
    expect([await exists(w.t, rem), await exists(w.t, aud), await isAnonymized(w.t, user)]).toEqual([true, true, false]);
  });

  it("a hand-run step can't move a cutoff past its own clock", async () => {
    const w = await world();
    const rem = await w.t.run((ctx) => row.reminder(ctx.db, w, RUN - 90 * DAY - 1));
    vi.setSystemTime(RUN - 2);
    const counts = { loans: 0, tools: 0, outbox: 0, reminders: 0, automationEvents: 0, auditEvents: 0, users: 0 };
    try {
      await w.t.mutation(internal.retention.step, { step: "reminders", counts, runId: "manual", at: RUN + 1000 * DAY });
      expect(await exists(w.t, rem)).toBe(true);
    } finally {
      await w.t.finishAllScheduledFunctions(() => {}); // the rest of the chain, so it can't run into the next test
    }
  });

  it("a failing step stops the chain: earlier steps stay committed, later ones never run, no run row", async () => {
    // A real Convex limit, lowered so the reminders step (the fourth) passes it. Seeding stays under it in chunks.
    const t = convexTest({ schema, modules, transactionLimits: { documentsWritten: 50 } });
    rateLimiterTest.register(t);
    const w = await world(t as unknown as T);
    const old = RUN - 1000 * DAY;
    const loans: Id<"loans">[] = [];
    for (let i = 0; i < 3; i++) loans.push(await addLoan(w, { closedAt: old }));
    const delivered = await w.t.run((ctx) => row.outbox(ctx.db, w, "delivered", old));
    for (let k = 0; k < 2; k++) await bulk(w.t, 30, (db) => row.reminder(db, w, old));
    const event = await w.t.run((ctx) => row.event(ctx.db, old));
    const audit = await w.t.run((ctx) => row.audit(ctx.db, old));
    const user = await addUser(w.t, { lastSeenAt: old });
    await retain(w.t);
    for (const id of loans) expect(await exists(w.t, id)).toBe(false); // the loans step committed
    expect(await exists(w.t, delivered)).toBe(false); // so did outbox
    expect(await count(w.t, "reminders")).toBe(60); // the failing step rolled back whole
    expect([await exists(w.t, event), await exists(w.t, audit), await isAnonymized(w.t, user)]).toEqual([true, true, false]);
    expect(await runRows(w.t)).toEqual([]);
    expect(logs.filter((l) => l.event === "retention.step").map((l) => l.step)).toEqual(["loans", "tools", "outbox"]);
    const [wrapper] = logs.filter((l) => l.event === "wrapper.unexpected_error");
    expect(logs.filter((l) => l.event === "wrapper.unexpected_error")).toEqual([expect.objectContaining({ level: "error", fn: "retention.step" })]);
    // The failed step's line carries both its own requestId (the wrapper's) and the run's (M4).
    const runId = logs.find((l) => l.event === "retention.step")!.requestId;
    expect(logs.filter((l) => l.event === "retention.step_failed")).toEqual([
      { at: expect.any(String), level: "error", event: "retention.step_failed", requestId: wrapper.requestId, runId, step: "reminders", errorName: "Error" },
    ]);
    expect(wrapper.requestId).not.toBe(runId);
  });

  // ASVS 14.2.7: the same stop holds for a re-run pass. Pass 1 deletes a full batch; pass 2 reads one more index range
  // (a second status) and passes the lowered limit of one index range per transaction.
  it("a failing re-run pass stops the chain: pass 1 stays committed, later steps never run, no run row", async () => {
    // The object is read at each transaction's start, so the limit is set only once the seeding is done.
    const limits: { databaseQueries?: number } = {};
    const t = convexTest({ schema, modules, transactionLimits: limits });
    rateLimiterTest.register(t);
    const w = await world(t as unknown as T);
    const old = RUN - 1000 * DAY;
    const P = RETENTION.perTable;
    // Pass 1: 500 declined loans (1 scan). Pass 2: 250 declined + 250 cancelled (2 scans).
    for (const [status, n] of [["declined", P], ["declined", P / 2], ["cancelled", P / 2]] as const)
      for (let k = 0; k < n; k += 50) await bulk(w.t, 50, (db) => db.insert("loans", { ...LOAN(w.toolId, w.users), status, closedAt: old }));
    const event = await w.t.run((ctx) => row.event(ctx.db, old));
    const user = await addUser(w.t, { lastSeenAt: old });
    limits.databaseQueries = 1;
    await retain(w.t);
    delete limits.databaseQueries;
    expect(await count(w.t, "loans")).toBe(P + 1); // pass 1's 500 are gone; pass 2 rolled back whole; plus the world's approved loan
    expect([await exists(w.t, event), await isAnonymized(w.t, user)]).toEqual([true, false]);
    expect(await runRows(w.t)).toEqual([]);
    expect(logs.filter((l) => l.event === "retention.step").map((l) => [l.step, l.count])).toEqual([["loans", P]]);
    expect(logs.filter((l) => l.event === "wrapper.unexpected_error")).toEqual([expect.objectContaining({ level: "error", fn: "retention.step" })]);
    expect(logs.filter((l) => l.event === "retention.step_failed")).toEqual([expect.objectContaining({ level: "error", runId: expect.any(String), step: "loans" })]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("cursors: blocked rows can't starve the rows behind them (R61)", () => {
  const old = RUN - 1000 * DAY;
  // n removed tools, each still referenced by a loan; removedAt old + i keeps the index order.
  const blockedTools = (w: W, n: number, from = 0) =>
    w.t.run(async (ctx) => {
      const ids: { toolId: Id<"tools">; loanId: Id<"loans"> }[] = [];
      for (let i = 0; i < n; i++) {
        const toolId = await ctx.db.insert("tools", { ...TOOL, ownerId: w.users.owner, removedAt: old + from + i });
        ids.push({ toolId, loanId: await ctx.db.insert("loans", { ...LOAN(toolId, w.users), status: "approved" }) });
      }
      return ids;
    });

  it("501 blocked removed tools, then an eligible one: kept after the first run, deleted by the second", async () => {
    const w = await world();
    await blockedTools(w, 501);
    const eligible = await addTool(w.t, w.users.owner, { removedAt: old + 501 });
    await retain(w.t);
    expect(await exists(w.t, eligible)).toBe(true);
    expect(await cursorOf(w.t, "tools")).toEqual(expect.any(String));
    await retain(w.t, RUN + DAY);
    expect(await exists(w.t, eligible)).toBe(false);
    expect(await count(w.t, "tools")).toBe(502); // the 501 blocked and the live one
  });

  it("501 inactive users with a live listing, then an eligible one: kept after the first run, anonymized by the second", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 501; i++) await ctx.db.insert("tools", { ...TOOL, ownerId: await ctx.db.insert("users", { ...USER(), lastSeenAt: old + i }) });
    });
    const eligible = await addUser(w.t, { lastSeenAt: old + 501 });
    await retain(w.t);
    expect(await isAnonymized(w.t, eligible)).toBe(false);
    expect(await cursorOf(w.t, "users")).toEqual(expect.any(String));
    await retain(w.t, RUN + DAY);
    expect(await isAnonymized(w.t, eligible)).toBe(true);
    expect(await lastCounts(w.t)).toEqual({ ...ZERO, anonymized: 1 });
  });

  it("the anonymization cap stopping a page keeps the cursor, so the rest of that page goes next run", async () => {
    const w = await world();
    const ids = await w.t.run(async (ctx) => {
      const out: Id<"users">[] = [];
      for (let i = 0; i < 101; i++) out.push(await ctx.db.insert("users", { ...USER(), lastSeenAt: old + i }));
      for (let i = 0; i < 250; i++) await ctx.db.insert("tools", { ...TOOL, ownerId: await ctx.db.insert("users", { ...USER(), lastSeenAt: old + 200 + i }) });
      return out;
    });
    await retain(w.t);
    expect(await isAnonymized(w.t, ids[99])).toBe(true);
    expect(await isAnonymized(w.t, ids[100])).toBe(false);
    expect(await cursorOf(w.t, "users")).toBeNull();
    await retain(w.t, RUN + DAY);
    expect(await isAnonymized(w.t, ids[100])).toBe(true);
  });

  it("the cap stopping a page resumes from the saved cursor, not from the start", async () => {
    const w = await world();
    // 301 blocked, then 101 eligible, then 198 blocked: run 1 saves a cursor after blocked #300; run 2 reads from it,
    // anonymizes 100 and stops; run 3 must pick up eligible #101 from that same cursor, not from blocked #1.
    const ids = await w.t.run(async (ctx) => {
      const blocked = async (ms: number) => ctx.db.insert("tools", { ...TOOL, ownerId: await ctx.db.insert("users", { ...USER(), lastSeenAt: ms }) });
      for (let i = 0; i < 301; i++) await blocked(old + i);
      const out: Id<"users">[] = [];
      for (let i = 0; i < 101; i++) out.push(await ctx.db.insert("users", { ...USER(), lastSeenAt: old + 400 + i }));
      for (let i = 0; i < 198; i++) await blocked(old + 600 + i);
      return out;
    });
    await retain(w.t);
    const saved = await cursorOf(w.t, "users");
    expect(saved).toEqual(expect.any(String));
    expect(await isAnonymized(w.t, ids[0])).toBe(false);
    await retain(w.t, RUN + DAY);
    expect(await isAnonymized(w.t, ids[99])).toBe(true);
    expect(await isAnonymized(w.t, ids[100])).toBe(false);
    expect(await cursorOf(w.t, "users")).toBe(saved);
    await retain(w.t, RUN + 2 * DAY);
    expect(await isAnonymized(w.t, ids[100])).toBe(true);
  });

  it("a stored cursor the backend refuses is reset: logged by name only, and the scan starts over in the same run", async () => {
    const w = await world();
    const tool = await addTool(w.t, w.users.owner, { removedAt: old });
    const user = await addUser(w.t, { lastSeenAt: old });
    await w.t.run(async (ctx) => {
      await ctx.db.insert("retentionCursors", { name: "tools", cursor: "not a cursor" });
      await ctx.db.insert("retentionCursors", { name: "users", cursor: "not a cursor" });
    });
    await retain(w.t);
    expect(await exists(w.t, tool)).toBe(false);
    expect(await isAnonymized(w.t, user)).toBe(true);
    expect([await cursorOf(w.t, "tools"), await cursorOf(w.t, "users")]).toEqual([null, null]);
    const runId = (await runRows(w.t))[0].requestId;
    expect(logs.filter((l) => l.event === "retention.cursor_reset")).toEqual([
      { at: expect.any(String), level: "warn", event: "retention.cursor_reset", requestId: runId, name: "tools" },
      { at: expect.any(String), level: "warn", event: "retention.cursor_reset", requestId: runId, name: "users" },
    ]);
    expect(await lastCounts(w.t)).toMatchObject({ tools: 1, anonymized: 1 });
  });

  it("wraps at the end of the range: a row behind the cursor that unblocks is deleted after the wrap", async () => {
    const w = await world();
    const blocked = await blockedTools(w, 501);
    await retain(w.t); // reads 500
    await w.t.run((ctx) => ctx.db.delete(blocked[0].loanId)); // the first tool, already passed, unblocks
    await retain(w.t, RUN + DAY); // reads the 501st, reaches the end, wraps
    expect(await cursorOf(w.t, "tools")).toBeNull();
    expect(await exists(w.t, blocked[0].toolId)).toBe(true);
    await retain(w.t, RUN + 2 * DAY); // from the start again
    expect(await exists(w.t, blocked[0].toolId)).toBe(false);
  });

  it("wraps at the cutoff, not only at the end: tools removed too recently end the scan", async () => {
    const w = await world();
    const blocked = await blockedTools(w, 500);
    // 501 tools removed 10 days ago: inside the range, but past the cutoff; more than a page.
    await bulk(w.t, 501, (db, i) => db.insert("tools", { ...TOOL, ownerId: w.users.owner, removedAt: RUN - 10 * DAY + i }));
    await retain(w.t); // the 500 blocked
    await w.t.run((ctx) => ctx.db.delete(blocked[0].loanId));
    await retain(w.t, RUN + 1); // meets a tool past the cutoff first: wraps
    expect(await cursorOf(w.t, "tools")).toBeNull();
    await retain(w.t, RUN + 2);
    expect(await exists(w.t, blocked[0].toolId)).toBe(false);
    expect(await count(w.t, "tools")).toBe(1 + 499 + 501); // the live one, the still-blocked, the recent
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("orphans age out on their own clocks (R62)", () => {
  const TS = RUN + 7 * DAY; // when the orphan is written
  async function deletedLoanRow(w: W, attempts: number) {
    const loanId = await addLoan(w, { status: "approved" });
    const id = await w.t.run((ctx) =>
      ctx.db.insert("outbox", { eventKey: `${loanId}:v2:x`, kind: "request_approved", loanId, recipientId: w.users.other, status: "pending", attempts, nextAttemptAt: 1 }),
    );
    await w.t.run((ctx) => ctx.db.delete(loanId)); // gone (as retention or an operator would leave it)
    return { id, loanId };
  }
  const eventFor = (w: W, loanId: Id<"loans">) => w.t.run((ctx) => ctx.db.query("automationEvents").withIndex("by_loan", (q) => q.eq("loanId", loanId)).unique());

  it("a loan_missing skip: the row (skipped, loan_missing, nextAttemptAt = now) goes 30 days on, its event (at = now) 90 days on", async () => {
    const w = await world();
    const { id, loanId } = await deletedLoanRow(w, 1);
    vi.setSystemTime(TS);
    await w.t.mutation(internal.outbox.settle, { id, attempt: 1, outcome: "skipped", error: "loan_missing" });
    expect(await get(w.t, id)).toMatchObject({ status: "skipped", lastError: "loan_missing", nextAttemptAt: TS, loanId });
    const ev = (await eventFor(w, loanId))!;
    expect(ev).toMatchObject({ kind: "notification_skipped", source: "convex", detail: "loan_missing", at: TS });
    await retain(w.t, TS + 30 * DAY);
    expect(await exists(w.t, id)).toBe(true);
    await retain(w.t, TS + 30 * DAY + 1);
    expect(await exists(w.t, id)).toBe(false);
    await retain(w.t, TS + 90 * DAY);
    expect(await exists(w.t, ev._id)).toBe(true);
    await retain(w.t, TS + 90 * DAY + 1);
    expect(await exists(w.t, ev._id)).toBe(false);
  });

  it("a dead row (dead, its lastError, nextAttemptAt = now) and its notification_dead event (at = now) both go 90 days on", async () => {
    const w = await world();
    const { id, loanId } = await deletedLoanRow(w, 6);
    vi.setSystemTime(TS);
    await w.t.mutation(internal.outbox.settle, { id, attempt: 6, outcome: "failed", error: "http_500" });
    expect(await get(w.t, id)).toMatchObject({ status: "dead", lastError: "http_500", nextAttemptAt: TS, loanId });
    const ev = (await eventFor(w, loanId))!;
    expect(ev).toMatchObject({ kind: "notification_dead", source: "convex", at: TS });
    await retain(w.t, TS + 90 * DAY);
    expect([await exists(w.t, id), await exists(w.t, ev._id)]).toEqual([true, true]);
    await retain(w.t, TS + 90 * DAY + 1);
    expect([await exists(w.t, id), await exists(w.t, ev._id)]).toEqual([false, false]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("purgeNonces", () => {
  const P = RUN + 5 * DAY;
  const purge = async (t: T, at = P) => {
    vi.setSystemTime(at);
    await t.mutation(internal.retention.purgeNonces, {});
  };

  it("removes only expired nonces: expiresAt === now is kept, now − 1 is deleted; no audit row, one log line with the count", async () => {
    const w = await world();
    const ids = await w.t.run(async (ctx) => ({
      exact: await row.nonce(ctx.db, P),
      expired: await row.nonce(ctx.db, P - 1),
      fresh: await row.nonce(ctx.db, P + 600_000),
    }));
    const audit = (await auditRows(w.t)).length;
    await purge(w.t);
    expect({ exact: await exists(w.t, ids.exact), expired: await exists(w.t, ids.expired), fresh: await exists(w.t, ids.fresh) }).toEqual({
      exact: true,
      expired: false,
      fresh: true,
    });
    expect((await auditRows(w.t)).length).toBe(audit);
    expect(logs.filter((l) => l.event === "retention.purge_nonces")).toEqual([expect.objectContaining({ level: "info", count: 1, requestId: expect.any(String) })]);
  });

  it("at most 1000 per run: 1001 expired leave one, the next run takes it", async () => {
    const w = await world();
    await bulk(w.t, 1001, (db, i) => row.nonce(db, P - 1 - i));
    await purge(w.t);
    expect(await count(w.t, "usedNonces")).toBe(1);
    await purge(w.t, P + 1);
    expect(await count(w.t, "usedNonces")).toBe(0);
  });

  it("exactly 1000 expired all go in one run", async () => {
    const w = await world();
    await bulk(w.t, 1000, (db, i) => row.nonce(db, P - 1 - i));
    await purge(w.t);
    expect(await count(w.t, "usedNonces")).toBe(0);
  });

  it("retention purges expired adminNonces: exp === now is kept (its assertion still verifies then), now − 1 is deleted", async () => {
    const w = await world();
    const ids = await w.t.run(async (ctx) => ({
      exact: await row.adminNonce(ctx.db, P),
      expired: await row.adminNonce(ctx.db, P - 1),
      fresh: await row.adminNonce(ctx.db, P + 60_000),
    }));
    const audit = (await auditRows(w.t)).length;
    await purge(w.t);
    expect({ exact: await exists(w.t, ids.exact), expired: await exists(w.t, ids.expired), fresh: await exists(w.t, ids.fresh) }).toEqual({
      exact: true,
      expired: false,
      fresh: true,
    });
    expect((await auditRows(w.t)).length).toBe(audit);
    expect(logs.filter((l) => l.event === "retention.purge_nonces")).toEqual([expect.objectContaining({ count: 0, adminCount: 1 })]);
  });

  it("adminNonces have their own cap of 1000 a run, beside usedNonces'", async () => {
    const w = await world();
    await bulk(w.t, 1001, (db, i) => row.adminNonce(db, P - 1 - i));
    await bulk(w.t, 1000, (db, i) => row.nonce(db, P - 1 - i));
    await purge(w.t);
    expect([await count(w.t, "adminNonces"), await count(w.t, "usedNonces")]).toEqual([1, 0]);
    await purge(w.t, P + 1);
    expect(await count(w.t, "adminNonces")).toBe(0);
  });
});
