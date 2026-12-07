// Admin moderation (spec §4 roles, §4.5, §4.8) and operator commands (§4.9, §6.8).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anyApi } from "convex/server";
import { ConvexError } from "convex/values";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import type { NotificationKind } from "../../convex/schema";
import { addDays } from "../../convex/lib/dates";
import * as operatorModule from "../../convex/internal/admin";
import { IDENTITIES, auditRows, caller, makeT, minted, seedUsers, type T } from "./setup";

// Freeze only Date so "today" is deterministic; convex-test still needs real setTimeout.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 10, 12)); // today = 2026-12-10
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const day = (n: number) => addDays("2026-12-10", n);
// convex-test ticks the faked clock by a millisecond or so per mutation
const NOWISH = expect.closeTo(Date.UTC(2026, 11, 10, 12), -2);
const op = internal.internal.admin;

const PEOPLE = {
  owner: IDENTITIES.owner,
  other: IDENTITIES.other,
  admin: IDENTITIES.admin,
  admin2: { subject: "user_admin2", name: "Abe Admin", email: "admin2@example.test", sts: "active", sid: "sess_user_admin2" },
  b2: { subject: "user_b2", name: "Bea Two", email: "b2@example.test", sts: "active", sid: "sess_user_b2" },
  sus: { subject: "user_sus", name: "Sue Spended", email: "sus@example.test", sts: "active", sid: "sess_user_sus" },
} as const;
type P = keyof typeof PEOPLE;
type Ids = Record<P, Id<"users">>;
const act = (t: T, p: P) => t.withIdentity(PEOPLE[p]);
// Admin mutations take a server-minted assertion (convex/lib/assertion.ts). Every call below carries a valid one for its
// caller, for exactly its args, as the Next server mints it, so the rules under test decide. The assertion's own rules
// are in "the admin assertion" below and in wrappers.test.ts.
const ACTION = { removeListing: "admin.tools.remove", setTrustedLender: "admin.users.setTrusted", suspendUser: "admin.users.suspend", unsuspendUser: "admin.users.unsuspend" } as const;
// The same person signing in again: a new Clerk session (sid), which a suspension, having ended their sessions, never saw.
const again = (t: T, p: P) => t.withIdentity({ ...PEOPLE[p], sid: `${PEOPLE[p].sid}_again` });
const signed = <A extends Record<string, unknown>>(p: P, fn: keyof typeof ACTION, args: A) => minted(PEOPLE[p].subject, ACTION[fn], args);

const idBySubject = (t: T, subject: string) =>
  t.run(async (ctx) => (await ctx.db.query("users").withIndex("by_clerk_id", (q) => q.eq("clerkUserId", subject)).unique())!._id);
const patchUser = (t: T, id: Id<"users">, p: Partial<Doc<"users">>) => t.run((ctx) => ctx.db.patch(id, p));
const suspension = (by: Id<"users"> | "operator") => ({ suspendedAt: 1, suspendedBy: by, suspensionReason: "fixture" });

// owner, other and admin come from seedUsers; admin2 is a second admin; b2 and sus are plain users.
async function setup() {
  const t = makeT();
  const u = await seedUsers(t);
  const ids = { owner: u.owner, other: u.other, admin: u.admin } as Ids;
  for (const p of ["admin2", "b2", "sus"] as const) {
    expect(await act(t, p).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    ids[p] = await idBySubject(t, PEOPLE[p].subject);
  }
  await patchUser(t, ids.admin2, { role: "admin" }); // fixture shortcut; setRole has its own tests below
  return { t, ids };
}

// A valid id whose row no longer exists.
const goneUser = (t: T) =>
  t.run(async (ctx) => {
    const id = await ctx.db.insert("users", { tokenIdentifier: "gone", clerkUserId: "gone", role: "user", trustedLender: false, createdAt: 1, lastSeenAt: 1 });
    await ctx.db.delete(id);
    return id;
  });

let seq = 0;
function seedTool(t: T, ownerId: Id<"users">, over: Partial<Doc<"tools">> = {}) {
  seq++;
  return t.run((ctx) =>
    ctx.db.insert("tools", { name: `Tool ${seq}`, category: "power_tools", condition: "good", description: "d", ownerId, createdAt: seq, updatedAt: seq, ...over }),
  );
}
type Status = Doc<"loans">["status"];
// A loan on toolId (the lender is its owner) borrowed by borrowerId, from day(start) to day(end).
function seedLoan(t: T, toolId: Id<"tools">, borrowerId: Id<"users">, status: Status, start: number, end: number) {
  return t.run(async (ctx) => {
    const tool = (await ctx.db.get(toolId))!;
    return ctx.db.insert("loans", { toolId, lenderId: tool.ownerId, borrowerId, status, startDate: day(start), endDate: day(end), version: 1 });
  });
}

const getUser = (t: T, id: Id<"users">) => t.run((ctx) => ctx.db.get(id));
const getTool = (t: T, id: Id<"tools">) => t.run((ctx) => ctx.db.get(id));
const getLoan = (t: T, id: Id<"loans">) => t.run((ctx) => ctx.db.get(id));
const outbox = (t: T) => t.run((ctx) => ctx.db.query("outbox").collect());
const rowsFor = async (t: T, action: string) => (await auditRows(t)).filter((r) => r.action === action);
const byTarget = <R extends { targetId?: string }>(rs: R[]) => [...rs].sort((a, b) => String(a.targetId).localeCompare(String(b.targetId)));
const byKey = <R extends { eventKey: string }>(rs: R[]) => [...rs].sort((a, b) => a.eventKey.localeCompare(b.eventKey));
const page = (numItems: number) => ({ paginationOpts: { numItems, cursor: null } });
const PAGE = page(50);
const TOOL = { name: "Drill", category: "power_tools", condition: "good", description: "d" } as const;

// Every table a deny must leave untouched (audit rows are checked on their own).
const state = (t: T) =>
  t.run(async (ctx) => ({
    users: await ctx.db.query("users").collect(),
    tools: await ctx.db.query("tools").collect(),
    loans: await ctx.db.query("loans").collect(),
    outbox: await ctx.db.query("outbox").collect(),
  }));

async function states<K extends string>(t: T, loans: Record<K, Id<"loans">>) {
  const out = {} as Record<K, [Status, number]>;
  for (const [k, id] of Object.entries(loans) as [K, Id<"loans">][]) {
    const l = (await getLoan(t, id))!;
    out[k] = [l.status, l.version];
  }
  return out;
}

async function convexCode(p: Promise<unknown>) {
  const e = await p.then(
    () => {
      throw new Error("expected rejection");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ConvexError);
  return (e as ConvexError<{ code: string }>).data;
}

function strings(x: unknown, out: { keys: string[]; values: string[] } = { keys: [], values: [] }) {
  if (typeof x === "string") out.values.push(x);
  else if (Array.isArray(x)) x.forEach((e) => strings(e, out));
  else if (x && typeof x === "object")
    for (const [k, v] of Object.entries(x)) {
      out.keys.push(k);
      strings(v, out);
    }
  return out;
}
function expectNoEmail(x: unknown) {
  const { keys, values } = strings(x);
  expect(keys).not.toContain("email");
  for (const p of Object.values(PEOPLE)) expect(values.some((v) => v.includes(p.email))).toBe(false);
  expect(values.some((v) => v.includes("@"))).toBe(false);
}

type Line = Record<string, unknown>;
function captureLogs() {
  const lines: Line[] = [];
  const grab = (...a: unknown[]) => {
    for (const x of a) {
      if (typeof x !== "string") continue;
      try {
        const o = JSON.parse(x);
        if (o && typeof o === "object" && "event" in o) lines.push(o);
      } catch {
        /* not one of ours */
      }
    }
  };
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(grab);
  return lines;
}

const META = { _id: expect.any(String), _creationTime: expect.any(Number), at: expect.any(Number) };
const denyRow = (actorId: Id<"users">, action: string) => ({
  ...META,
  requestId: expect.any(String),
  actorId,
  actor: "user",
  action,
  targetType: "unresolved",
  decision: "deny",
  reason: expect.any(String),
});
const allowRow = (actorId: Id<"users">, action: string, targetType: string, targetId: string, reason?: string) => ({
  ...META,
  requestId: expect.any(String),
  actorId,
  actor: "user",
  action,
  targetType,
  targetId,
  decision: "allow",
  ...(reason === undefined ? {} : { reason }),
});
// toEqual fails on an extra defined key, so these also pin that operator rows carry no actorId.
const operatorRow = (action: string, targetId: string, reason?: string) => ({
  ...META,
  requestId: expect.any(String),
  actor: "operator",
  action,
  targetType: "users",
  targetId,
  decision: "allow",
  ...(reason === undefined ? {} : { reason }),
});
const operatorLoanRow = (loanId: Id<"loans">, reason: string) => ({ ...operatorRow("loans.operator_close", loanId, reason), targetType: "loans" });
type By = { actor: "user"; actorId: Id<"users"> } | { actor: "operator" };
// One row per cascaded loan or listing, sharing the triggering call's requestId.
const cascadeRow = (by: By, action: string, targetType: "loans" | "tools", targetId: string, reason: string, requestId: string) => ({
  ...META,
  requestId,
  ...by,
  action,
  targetType,
  targetId,
  decision: "allow",
  reason,
});
const outRow = (loanId: Id<"loans">, version: number, kind: NotificationKind, recipientId: Id<"users">) => ({
  _id: expect.any(String),
  _creationTime: expect.any(Number),
  eventKey: `${loanId}:v${version}:${recipientId}`,
  kind,
  loanId,
  recipientId,
  status: "pending",
  attempts: 0,
  nextAttemptAt: NOWISH,
});

// Reasons (removal and suspension): one line of 1-200 code points after NFC + trim. Built from code points so no
// literal control or bidi character ever lands in this file.
const BIDI = String.fromCodePoint(0x202e);
const BEL = String.fromCodePoint(7);
const ASTRAL = String.fromCodePoint(0x1f6e0);
const BAD_REASONS: [string, string][] = [
  ["empty", ""],
  ["whitespace-only", "   \t  "],
  ["201-char", "x".repeat(201)],
  ["201-astral-char", ASTRAL.repeat(201)],
  ["bidi-override", `spam${BIDI}gnp.exe`],
  ["control-char", `spam${BEL}`],
  ["multi-line", "spam\nmore"],
];
const GOOD_REASONS: [string, string, string][] = [
  ["200-char", "x".repeat(200), "x".repeat(200)],
  ["200-astral-char", ASTRAL.repeat(200), ASTRAL.repeat(200)],
  ["padded", "  spam listing  ", "spam listing"],
];

// ---------------------------------------------------------------------------------------------------------------
// Every public admin function × {anonymous, user, suspended user, suspended admin, admin}.
// ---------------------------------------------------------------------------------------------------------------
type Caller = "anonymous" | "user" | "suspended user" | "suspended admin" | "admin";
const CALLERS: Caller[] = ["anonymous", "user", "suspended user", "suspended admin", "admin"];
const AS: Record<Exclude<Caller, "anonymous">, P> = { user: "other", "suspended user": "sus", "suspended admin": "admin2", admin: "admin" };
const DENY: Record<Exclude<Caller, "admin">, string> = {
  anonymous: "UNAUTHENTICATED",
  user: "FORBIDDEN",
  "suspended user": "ACCOUNT_SUSPENDED",
  "suspended admin": "ACCOUNT_SUSPENDED",
};
type Client = ReturnType<typeof caller>;
type Fx = { ids: Ids; toolId: Id<"tools"> };
// What a query returns to the admin: the positive control that the grid's admin row really ran the handler.
const PAGED = expect.objectContaining({ page: expect.any(Array), isDone: expect.any(Boolean), continueCursor: expect.any(String) });
const ADMIN_FNS: { fn: string; action: string; kind: "query" | "mutation"; shape?: unknown; invoke: (c: Client, fx: Fx, sub: string) => Promise<unknown> }[] = [
  { fn: "removeListing", action: "admin.tools.remove", kind: "mutation", invoke: async (c, fx, sub) => c.mutation(api.admin.removeListing, await minted(sub, ACTION.removeListing, { toolId: fx.toolId, reason: "spam" })) },
  { fn: "listLoans", action: "admin.loans.list", kind: "query", shape: PAGED, invoke: (c) => c.query(api.admin.listLoans, PAGE) },
  { fn: "listUsers", action: "admin.users.list", kind: "query", shape: PAGED, invoke: (c) => c.query(api.admin.listUsers, PAGE) },
  {
    fn: "setTrustedLender",
    action: "admin.users.setTrusted",
    kind: "mutation",
    invoke: async (c, fx, sub) => c.mutation(api.admin.setTrustedLender, await minted(sub, ACTION.setTrustedLender, { userId: fx.ids.owner, trusted: true })),
  },
  { fn: "suspendUser", action: "admin.users.suspend", kind: "mutation", invoke: async (c, fx, sub) => c.mutation(api.admin.suspendUser, await minted(sub, ACTION.suspendUser, { userId: fx.ids.owner, reason: "spam" })) },
  { fn: "unsuspendUser", action: "admin.users.unsuspend", kind: "mutation", invoke: async (c, fx, sub) => c.mutation(api.admin.unsuspendUser, await minted(sub, ACTION.unsuspendUser, { userId: fx.ids.b2 })) },
  { fn: "confirmSuspended", action: "admin.users.confirmSuspended", kind: "query", shape: { clerkUserId: expect.any(String), suspended: true }, invoke: (c, fx) => c.query(api.admin.confirmSuspended, { userId: fx.ids.b2 }) },
  { fn: "automationHealth", action: "admin.automation_health", kind: "query", shape: { pending: expect.any(Number), dead: expect.any(Number), recent: expect.any(Array) }, invoke: (c) => c.query(api.admin.automationHealth, {}) },
];

describe.each(ADMIN_FNS)("admin.$fn by caller", (f) => {
  it.each(CALLERS)("%s", async (who) => {
    const { t, ids } = await setup();
    await patchUser(t, ids.sus, suspension(ids.admin));
    await patchUser(t, ids.admin2, suspension("operator"));
    await patchUser(t, ids.b2, suspension(ids.admin)); // the unsuspend and confirmSuspended target
    const toolId = await seedTool(t, ids.owner);
    await seedLoan(t, toolId, ids.other, "requested", 3, 5); // gives the cascades something to close
    const before = { state: await state(t), audit: await auditRows(t) };
    const p = f.invoke(who === "anonymous" ? t : act(t, AS[who]), { ids, toolId }, who === "anonymous" ? "anonymous" : PEOPLE[AS[who]].subject);
    if (who === "admin") {
      if (f.kind === "mutation") {
        expect(await p).toMatchObject({ ok: true });
        expect(await rowsFor(t, f.action)).toEqual([expect.objectContaining({ actor: "user", actorId: ids.admin, decision: "allow" })]);
      } else {
        expect(await p).toEqual(f.shape);
      }
      return;
    }
    const code = DENY[who];
    if (f.kind === "mutation") expect(await p).toEqual({ ok: false, code });
    else expect(await convexCode(p)).toEqual({ code });
    expect(await state(t)).toEqual(before.state);
    const added = (await auditRows(t)).slice(before.audit.length);
    // Queries never write; mutation denies are audited for callers with a users row only.
    expect(added).toEqual(f.kind === "mutation" && who !== "anonymous" ? [denyRow(ids[AS[who]], f.action)] : []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The user cascade (suspend and anonymize): U = "owner", lender on its own tools and borrower on others'.
// Counterparties are "other" and "b2"; the by* loans are between other and b2 and must never move.
// ---------------------------------------------------------------------------------------------------------------
async function mixedSeed(t: T, ids: Ids) {
  const tools = {
    uDrill: await seedTool(t, ids.owner, { name: "U drill" }),
    uSaw: await seedTool(t, ids.owner, { name: "U saw" }),
    uOld: await seedTool(t, ids.owner, { name: "U old", removedAt: 1, removedBy: ids.owner, removalReason: "owner_deleted" }),
    oLadder: await seedTool(t, ids.other, { name: "O ladder" }),
    bTent: await seedTool(t, ids.b2, { name: "B tent" }),
  };
  const L = (toolId: Id<"tools">, borrowerId: Id<"users">, status: Status, start: number, end: number) => seedLoan(t, toolId, borrowerId, status, start, end);
  const loans = {
    lendReq: await L(tools.uDrill, ids.other, "requested", 3, 5),
    lendReqStale: await L(tools.uSaw, ids.b2, "requested", -2, 1), // start already past: still an open request
    lendFut: await L(tools.uDrill, ids.b2, "approved", 1, 2), // starts tomorrow: future
    lendToday: await L(tools.uSaw, ids.other, "approved", 0, 2), // starts today: in progress
    lendOverdue: await L(tools.uDrill, ids.other, "approved", -10, -3),
    lendReturned: await L(tools.uDrill, ids.other, "returned", -20, -15),
    lendOnRemoved: await L(tools.uOld, ids.other, "declined", -30, -28),
    borReq: await L(tools.oLadder, ids.owner, "requested", 3, 5),
    borFut: await L(tools.bTent, ids.owner, "approved", 1, 4),
    borProg: await L(tools.oLadder, ids.owner, "approved", -1, 1),
    borOverdue: await L(tools.bTent, ids.owner, "approved", -6, -2),
    borCancelled: await L(tools.oLadder, ids.owner, "cancelled", 6, 7),
    borNotReturned: await L(tools.bTent, ids.owner, "notReturned", -40, -35),
    byReq: await L(tools.oLadder, ids.b2, "requested", 3, 5),
    byFut: await L(tools.bTent, ids.other, "approved", 1, 2),
  };
  return { tools, loans };
}
type Mixed = Awaited<ReturnType<typeof mixedSeed>>;
const AFTER_USER_CASCADE: Record<keyof Mixed["loans"], [Status, number]> = {
  lendReq: ["declined", 2],
  lendReqStale: ["declined", 2],
  lendFut: ["cancelled", 2],
  lendToday: ["approved", 1],
  lendOverdue: ["approved", 1],
  lendReturned: ["returned", 1],
  lendOnRemoved: ["declined", 1],
  borReq: ["cancelled", 2],
  borFut: ["cancelled", 2],
  borProg: ["approved", 1],
  borOverdue: ["approved", 1],
  borCancelled: ["cancelled", 1],
  borNotReturned: ["notReturned", 1],
  byReq: ["requested", 1],
  byFut: ["approved", 1],
};
const CLOSED_BY_USER_CASCADE = ["lendReq", "lendReqStale", "lendFut", "borReq", "borFut"] as const;

// `closed`: loans the operator closed with closeLoan before the cascade ran (anonymize requires it for lending in progress).
async function expectUserCascade(
  t: T,
  ids: Ids,
  m: Mixed,
  mode: "suspend" | "anonymize",
  by: By,
  requestId: string,
  closed: Partial<Record<keyof Mixed["loans"], [Status, number]>> = {},
) {
  expect(await states(t, m.loans)).toEqual({ ...AFTER_USER_CASCADE, ...closed });
  for (const k of ["lendReq", "lendReqStale"] as const) expect(await getLoan(t, m.loans[k])).toMatchObject({ decidedAt: NOWISH });
  for (const k of ["lendFut", "borReq", "borFut"] as const) expect(await getLoan(t, m.loans[k])).not.toHaveProperty("decidedAt");
  // The counterparty, and only the counterparty, hears about each closed loan.
  expect(byKey(await outbox(t))).toEqual(
    byKey([
      outRow(m.loans.lendReq, 2, "request_declined", ids.other),
      outRow(m.loans.lendReqStale, 2, "request_declined", ids.b2),
      outRow(m.loans.lendFut, 2, "loan_cancelled", ids.b2),
      outRow(m.loans.borReq, 2, "request_cancelled", ids.other),
      outRow(m.loans.borFut, 2, "loan_cancelled", ids.b2),
    ]),
  );
  const action = `loans.cascade_${mode}`;
  const reason = `user ${ids.owner} ${mode === "suspend" ? "suspended" : "anonymized"}`;
  expect(byTarget(await rowsFor(t, action))).toEqual(byTarget(CLOSED_BY_USER_CASCADE.map((k) => cascadeRow(by, action, "loans", m.loans[k], reason, requestId))));
}

const browseNames = async (t: T) => (await act(t, "other").query(api.tools.browse, PAGE)).page.map((c) => c.name).sort();

// ---------------------------------------------------------------------------------------------------------------
describe("admin.removeListing (spec 4.5)", () => {
  it("non-admin removeListing returns FORBIDDEN with deny audit", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    expect(await act(t, "owner").mutation(api.admin.removeListing, await signed("owner", "removeListing", { toolId, reason: "mine" }))).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await rowsFor(t, "admin.tools.remove")).toEqual([denyRow(ids.owner, "admin.tools.remove")]);
    expect(await getTool(t, toolId)).not.toHaveProperty("removedAt");
  });

  it("removeListing cascade", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner, { name: "Drill" });
    const spare = await seedTool(t, ids.owner, { name: "Spare" }); // same owner, not removed
    const ladder = await seedTool(t, ids.other, { name: "Ladder" });
    const L = {
      requested: await seedLoan(t, toolId, ids.other, "requested", 3, 5),
      future: await seedLoan(t, toolId, ids.b2, "approved", 1, 2), // starts tomorrow
      inProgress: await seedLoan(t, toolId, ids.other, "approved", 0, 1), // starts today
      overdue: await seedLoan(t, toolId, ids.b2, "approved", -5, -1),
      declined: await seedLoan(t, toolId, ids.other, "declined", 3, 5),
      cancelled: await seedLoan(t, toolId, ids.other, "cancelled", 3, 5),
      returned: await seedLoan(t, toolId, ids.other, "returned", -9, -7),
      notReturned: await seedLoan(t, toolId, ids.b2, "notReturned", -19, -17),
      spareRequested: await seedLoan(t, spare, ids.b2, "requested", 3, 5),
      ladderFuture: await seedLoan(t, ladder, ids.b2, "approved", 1, 2),
    };
    const res = await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason: "  counterfeit listing  " }));
    expect(res).toEqual({ ok: true, data: { declined: 1, cancelled: 1 } });
    expect(await states(t, L)).toEqual({
      requested: ["declined", 2],
      future: ["cancelled", 2],
      inProgress: ["approved", 1],
      overdue: ["approved", 1],
      declined: ["declined", 1],
      cancelled: ["cancelled", 1],
      returned: ["returned", 1],
      notReturned: ["notReturned", 1],
      spareRequested: ["requested", 1],
      ladderFuture: ["approved", 1],
    });
    expect(await getLoan(t, L.requested)).toMatchObject({ decidedAt: NOWISH });
    expect(await getLoan(t, L.future)).not.toHaveProperty("decidedAt");
    expect(await getTool(t, toolId)).toMatchObject({ removedAt: NOWISH, removedBy: ids.admin, removalReason: "counterfeit listing" });
    expect(await getTool(t, spare)).not.toHaveProperty("removedAt");
    // 1 request_auto_declined to the borrower, 2 loan_cancelled_by_admin (both parties).
    expect(byKey(await outbox(t))).toEqual(
      byKey([
        outRow(L.requested, 2, "request_auto_declined", ids.other),
        outRow(L.future, 2, "loan_cancelled_by_admin", ids.b2),
        outRow(L.future, 2, "loan_cancelled_by_admin", ids.owner),
      ]),
    );
    const allow = await rowsFor(t, "admin.tools.remove");
    expect(allow).toEqual([allowRow(ids.admin, "admin.tools.remove", "tools", toolId, "counterfeit listing")]);
    const by = { actor: "user", actorId: ids.admin } as const;
    expect(byTarget(await rowsFor(t, "loans.cascade_tool_removed"))).toEqual(
      byTarget([L.requested, L.future].map((id) => cascadeRow(by, "loans.cascade_tool_removed", "loans", id, `tool ${toolId} removed`, allow[0].requestId))),
    );
    // Hidden everywhere; the loan in progress stays closable by its lender.
    expect(await browseNames(t)).toEqual(["Ladder", "Spare"]);
    expect(await act(t, "owner").mutation(api.loans.markReturned, { loanId: L.inProgress })).toMatchObject({ ok: true });
  });

  it("a stale request (start date already past) is declined like any other", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    const stale = await seedLoan(t, toolId, ids.other, "requested", -3, 1);
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason: "spam" }))).toEqual({ ok: true, data: { declined: 1, cancelled: 0 } });
    expect(await getLoan(t, stale)).toMatchObject({ status: "declined", version: 2 });
  });

  it.each(BAD_REASONS)("removeListing reason %s returns INVALID_INPUT", async (_label, reason) => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    await seedLoan(t, toolId, ids.other, "requested", 3, 5);
    const before = await state(t);
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason }))).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await state(t)).toEqual(before);
    expect(await rowsFor(t, "admin.tools.remove")).toEqual([denyRow(ids.admin, "admin.tools.remove")]);
  });

  it.each(GOOD_REASONS)("removeListing reason %s is accepted and stored cleaned", async (_label, reason, stored) => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason }))).toEqual({ ok: true, data: { declined: 0, cancelled: 0 } });
    expect(await getTool(t, toolId)).toMatchObject({ removalReason: stored });
  });

  it("missing tool: NOT_FOUND; already removed: CONFLICT, the first removal is kept and nothing cascades again", async () => {
    const { t, ids } = await setup();
    const gone = await seedTool(t, ids.owner);
    await t.run((ctx) => ctx.db.delete(gone));
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId: gone, reason: "spam" }))).toEqual({ ok: false, code: "NOT_FOUND" });

    const toolId = await seedTool(t, ids.owner);
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason: "first" }))).toMatchObject({ ok: true });
    const first = await getTool(t, toolId);
    await seedLoan(t, toolId, ids.other, "requested", 3, 5); // would be declined by a second cascade
    const before = await state(t);
    expect(await act(t, "admin2").mutation(api.admin.removeListing, await signed("admin2", "removeListing", { toolId, reason: "second" }))).toEqual({ ok: false, code: "CONFLICT" });
    expect(await state(t)).toEqual(before);
    expect(await getTool(t, toolId)).toEqual(first);
    expect(await rowsFor(t, "loans.cascade_tool_removed")).toEqual([]);
  });

  it("an admin may remove a suspended owner's listing", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.sus);
    await patchUser(t, ids.sus, suspension(ids.admin));
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason: "spam" }))).toMatchObject({ ok: true });
    expect(await getTool(t, toolId)).toMatchObject({ removedBy: ids.admin });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("admin.listLoans", () => {
  it("non-admin listLoans throws ConvexError FORBIDDEN", async () => {
    const { t } = await setup();
    for (const p of ["owner", "other"] as const) expect(await convexCode(act(t, p).query(api.admin.listLoans, PAGE))).toEqual({ code: "FORBIDDEN" });
  });

  it("listLoans never exposes email", async () => {
    const { t, ids } = await setup();
    const drill = await seedTool(t, ids.owner, { name: "Drill" });
    const loanId = await seedLoan(t, drill, ids.other, "approved", 1, 3);
    const res = await act(t, "admin").query(api.admin.listLoans, PAGE);
    expect(res.page).toEqual([
      { id: loanId, toolName: "Drill", lenderDisplayName: "Olive Owner", borrowerDisplayName: "Oscar Other", startDate: day(1), endDate: day(3), status: "approved", phase: "upcoming" },
    ]);
    expectNoEmail(res);
  });

  it("lists every loan newest first; a status filter returns only that status, latest end date first", async () => {
    const { t, ids } = await setup();
    const drill = await seedTool(t, ids.owner);
    const a = await seedLoan(t, drill, ids.other, "requested", 3, 5);
    const b = await seedLoan(t, drill, ids.b2, "approved", 1, 2);
    const c = await seedLoan(t, drill, ids.other, "approved", -5, -1);
    const d = await seedLoan(t, drill, ids.b2, "returned", -9, -7);
    const list = async (status?: Status) => (await act(t, "admin").query(api.admin.listLoans, { ...PAGE, ...(status ? { status } : {}) })).page.map((r) => r.id);
    expect(await list()).toEqual([d, c, b, a]);
    expect(await list("approved")).toEqual([b, c]);
    expect(await list("requested")).toEqual([a]);
    expect(await list("cancelled")).toEqual([]);
  });

  it("names: an anonymized party is deleted user, a nameless one Neighbor, a purged tool removed tool; phase per row", async () => {
    const { t, ids } = await setup();
    const drill = await seedTool(t, ids.owner, { name: "Drill" });
    const ghost = await seedTool(t, ids.b2, { name: "Ghost" });
    const onLoan = await seedLoan(t, drill, ids.other, "approved", -1, 1);
    const overdue = await seedLoan(t, ghost, ids.other, "approved", -5, -2);
    const pending = await seedLoan(t, drill, ids.b2, "requested", 3, 4);
    await patchUser(t, ids.owner, { anonymizedAt: 5, displayName: "Lingering Name", email: undefined }); // anonymization wins over a lingering name
    await patchUser(t, ids.other, { displayName: undefined });
    await t.run((ctx) => ctx.db.delete(ghost));
    const rows = (await act(t, "admin").query(api.admin.listLoans, PAGE)).page;
    const pick = (id: Id<"loans">) => {
      const r = rows.find((x) => x.id === id)!;
      return [r.toolName, r.lenderDisplayName, r.borrowerDisplayName, r.phase];
    };
    expect(pick(onLoan)).toEqual(["Drill", "deleted user", "Neighbor", "on_loan"]);
    expect(pick(overdue)).toEqual(["removed tool", "Bea Two", "Neighbor", "overdue"]);
    expect(pick(pending)).toEqual(["Drill", "deleted user", "Bea Two", null]);
  });

  it("page size is clamped to 1..50", async () => {
    const { t, ids } = await setup();
    const drill = await seedTool(t, ids.owner);
    for (let i = 0; i < 51; i++) await seedLoan(t, drill, ids.other, "declined", 3, 4);
    expect((await act(t, "admin").query(api.admin.listLoans, page(500))).page).toHaveLength(50);
    expect((await act(t, "admin").query(api.admin.listLoans, page(0))).page).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// F-13: automation health. Outbox rows are counted, never listed (a delivered row keeps a stale lastError); recent lists
// the failure and ops events only, to admins only (ASVS 8.2.1; 14.2.6: names no one, carries no email).
describe("admin.automationHealth (F-13)", () => {
  const FAILURE_KINDS = ["notification_dead", "notification_skipped", "reminder_failed", "escalation_skipped", "n8n_error", "overdue_capped", "n8n_auth_failures"] as const;
  const health = (t: T) => act(t, "admin").query(api.admin.automationHealth, {});
  type Ev = [kind: string, at: number, loanId?: Id<"loans">, detail?: string];
  // Inserted in order, so _creationTime rises with the array, as `at` does in production.
  const addEvents = (t: T, events: Ev[]) =>
    t.run(async (ctx) => {
      for (const [kind, at, loanId, detail] of events)
        await ctx.db.insert("automationEvents", { ...(loanId ? { loanId } : {}), kind, source: "convex", detail: detail ?? `seeded ${kind}`, at });
    });
  async function outboxRows(t: T, loanId: Id<"loans">, recipientId: Id<"users">, rows: [status: Doc<"outbox">["status"], n: number, lastError?: string][]) {
    await t.run(async (ctx) => {
      for (const [status, n, lastError] of rows)
        for (let i = 0; i < n; i++)
          await ctx.db.insert("outbox", {
            eventKey: `${loanId}:${status}:${i}:${Math.random()}`,
            kind: "request_created",
            loanId,
            recipientId,
            status,
            attempts: status === "pending" ? 0 : 6,
            nextAttemptAt: i,
            ...(lastError ? { lastError } : {}),
          });
    });
  }
  async function loanFixture(t: T, ids: Ids) {
    return seedLoan(t, await seedTool(t, ids.owner, { name: "Drill" }), ids.other, "approved", -3, 3);
  }

  it("an empty system: zero counts and no recent events", async () => {
    const { t } = await setup();
    expect(await health(t)).toEqual({ pending: 0, dead: 0, recent: [] });
  });

  it("counts pending and dead outbox rows only: sending, delivered and skipped rows are not counted", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    await outboxRows(t, loanId, ids.owner, [["pending", 2], ["dead", 3, "http_401"], ["sending", 1], ["delivered", 4], ["skipped", 1, "no_email"]]);
    expect(await health(t)).toEqual({ pending: 2, dead: 3, recent: [] });
  });

  it("each count stops at 1001 (the UI shows 1000+): dead 1000 → 1000, 1001 → 1001, 1002 → 1001; pending the same", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    await outboxRows(t, loanId, ids.owner, [["dead", 1000]]);
    expect((await health(t)).dead).toBe(1000);
    await outboxRows(t, loanId, ids.owner, [["dead", 1]]);
    expect((await health(t)).dead).toBe(1001);
    await outboxRows(t, loanId, ids.owner, [["dead", 1], ["pending", 1002]]);
    expect(await health(t)).toMatchObject({ dead: 1001, pending: 1001 });
  });

  it("recent lists only the failure and ops kinds, newest first; activity and unknown kinds never", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    const failures: Ev[] = FAILURE_KINDS.map((k, i) => [k, 1_000 + i, k === "overdue_capped" || k === "n8n_auth_failures" ? undefined : loanId]);
    await addEvents(t, [...failures, ["lender_notified", 2_000, loanId], ["borrower_notified", 2_001, loanId], ["reminder_sent", 2_002, loanId], ["foo", 2_003, loanId]]);
    expect((await health(t)).recent.map((e) => [e.kind, e.at])).toEqual([...failures].reverse().map(([k, at]) => [k, at]));
  });

  it("recent holds the newest 20: 20 are all listed, a 21st drops the oldest", async () => {
    const { t } = await setup();
    await addEvents(t, Array.from({ length: 20 }, (_, i): Ev => [FAILURE_KINDS[i % FAILURE_KINDS.length], 1_000 + i]));
    expect((await health(t)).recent.map((e) => e.at)).toEqual(Array.from({ length: 20 }, (_, i) => 1_019 - i));
    await addEvents(t, [["n8n_error", 1_020]]);
    expect((await health(t)).recent.map((e) => e.at)).toEqual(Array.from({ length: 20 }, (_, i) => 1_020 - i));
  });

  it("one kind can fill all 20, and an older event of another kind is merged in only below them", async () => {
    const { t } = await setup();
    await addEvents(t, [["notification_dead", 500], ...Array.from({ length: 21 }, (_, i): Ev => ["n8n_error", 1_000 + i])]);
    const recent = (await health(t)).recent;
    expect(recent.map((e) => [e.kind, e.at])).toEqual(Array.from({ length: 20 }, (_, i) => ["n8n_error", 1_020 - i]));
    await addEvents(t, [["notification_dead", 1_010]]);
    const merged = (await health(t)).recent.map((e) => e.at);
    expect(merged).toEqual([1_020, 1_019, 1_018, 1_017, 1_016, 1_015, 1_014, 1_013, 1_012, 1_011, 1_010, 1_010, 1_009, 1_008, 1_007, 1_006, 1_005, 1_004, 1_003, 1_002]);
  });

  it("activity events can't crowd failures out: 100 newer notified events, and every failure is still listed", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    await addEvents(t, [["notification_dead", 1, loanId], ["reminder_failed", 2, loanId]]);
    await addEvents(t, Array.from({ length: 100 }, (_, i): Ev => [i % 2 ? "lender_notified" : "borrower_notified", 10 + i, loanId]));
    expect((await health(t)).recent.map((e) => e.kind)).toEqual(["reminder_failed", "notification_dead"]);
  });

  it("events at the same instant: the later-written comes first", async () => {
    const { t } = await setup();
    await addEvents(t, [["notification_dead", 1_000], ["n8n_error", 1_000]]);
    expect((await health(t)).recent.map((e) => e.kind)).toEqual(["n8n_error", "notification_dead"]);
  });

  it("each event is kind, at, detail and loanId only; loanId is on the wire only when the event has one", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    await addEvents(t, [
      ["notification_dead", 1_000, loanId, "attempts=6 lastError=http_401"],
      ["overdue_capped", 2_000, undefined, "count=200 forDate=2026-12-10"],
    ]);
    const { recent } = await health(t);
    expect(recent).toEqual([
      { kind: "overdue_capped", at: 2_000, detail: "count=200 forDate=2026-12-10" },
      { kind: "notification_dead", at: 1_000, loanId, detail: "attempts=6 lastError=http_401" },
    ]);
    expect(Object.keys(recent[0]).sort()).toEqual(["at", "detail", "kind"]);
    expect(Object.keys(recent[1]).sort()).toEqual(["at", "detail", "kind", "loanId"]);
  });

  it("never an email, a name or an outbox row's lastError: outbox rows are counted, not listed (R37)", async () => {
    const { t, ids } = await setup();
    const loanId = await loanFixture(t, ids);
    // A delivered row keeps the stale lastError of an earlier failed attempt; no event carries that value.
    await outboxRows(t, loanId, ids.owner, [["delivered", 1, "http_418"], ["dead", 1, "http_401"], ["pending", 1, "timeout"], ["skipped", 1, "no_email"]]);
    // Every detail shape the writers produce (convex/lib/outbox.ts, convex/outbox.ts, convex/n8n.ts, convex/lib/notify.ts).
    await addEvents(t, [
      ["lender_notified", 1, loanId, "kind=request_created"],
      ["notification_dead", 2, loanId, "attempts=6 lastError=http_401"],
      ["notification_skipped", 3, loanId, "no_email"],
      ["reminder_failed", 4, loanId, "forDate=2026-12-09"],
      ["escalation_skipped", 5, loanId, "lender_inactive"],
      ["n8n_error", 6, loanId, "workflow=LendLoop - request notification node=Send email error=NodeApiError execution=123"],
      ["overdue_capped", 7, undefined, "count=200 forDate=2026-12-10"],
      ["n8n_auth_failures", 8, undefined, "threshold=10 window=60s"],
    ]);
    const res = await health(t);
    expect(Object.keys(res).sort()).toEqual(["dead", "pending", "recent"]);
    expect(res).toMatchObject({ pending: 1, dead: 1 });
    expect(res.recent).toHaveLength(7);
    expectNoEmail(res);
    const json = JSON.stringify(res);
    for (const p of Object.values(PEOPLE)) expect(json).not.toContain(p.name);
    for (const leak of ["http_418", "lastError\"", "recipientId", "eventKey", "source", "_id", "_creationTime", ids.owner]) expect(json).not.toContain(leak);
  });

  it("logs one allow line per call under its action name; a user's call logs a deny and gets FORBIDDEN", async () => {
    const { t, ids } = await setup();
    const logs = captureLogs();
    await health(t);
    expect(await convexCode(act(t, "other").query(api.admin.automationHealth, {}))).toEqual({ code: "FORBIDDEN" });
    expect(logs.filter((l) => l.fn === "admin.automation_health").map((l) => [l.event, l.decision, l.actorId, l.code])).toEqual([
      ["authz.allow", "allow", ids.admin, undefined],
      ["authz.deny", "deny", ids.other, "FORBIDDEN"],
    ]);
  });

  it("takes no arguments: an extra one is rejected", async () => {
    const { t } = await setup();
    await expect(act(t, "admin").query(api.admin.automationHealth, { limit: 5000 } as never)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("admin.listUsers", () => {
  it("listUsers shows suspended", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.sus, suspension(ids.admin));
    await patchUser(t, ids.admin2, suspension("operator"));
    await patchUser(t, ids.b2, { anonymizedAt: 5, displayName: undefined, email: undefined });
    await patchUser(t, ids.owner, { trustedLender: true });
    await patchUser(t, ids.other, { suspendedBy: "operator" }); // a stray suspendedBy without suspendedAt is no suspension
    const res = await act(t, "admin").query(api.admin.listUsers, PAGE);
    const row = (p: P, over: Record<string, unknown> = {}) => ({
      id: ids[p],
      displayName: PEOPLE[p].name,
      role: "user",
      trustedLender: false,
      anonymized: false,
      suspended: false,
      suspendedByOperator: false,
      ...over,
    });
    expect(res.page).toEqual([
      row("sus", { suspended: true }),
      row("b2", { displayName: "deleted user", anonymized: true }),
      row("admin2", { role: "admin", suspended: true, suspendedByOperator: true }),
      row("admin", { role: "admin" }),
      row("other"),
      row("owner", { trustedLender: true }),
    ]);
    expectNoEmail(res);
  });

  it("page size is clamped to 1..50", async () => {
    const { t } = await setup();
    await t.run(async (ctx) => {
      for (let i = 0; i < 50; i++)
        await ctx.db.insert("users", { tokenIdentifier: `bulk|${i}`, clerkUserId: `bulk${i}`, role: "user", trustedLender: false, createdAt: 1, lastSeenAt: 1 });
    });
    expect((await act(t, "admin").query(api.admin.listUsers, page(500))).page).toHaveLength(50);
    expect((await act(t, "admin").query(api.admin.listUsers, page(0))).page).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("admin.setTrustedLender (spec 4 item 4)", () => {
  it("setTrustedLender shows badge in browse", async () => {
    const { t, ids } = await setup();
    await seedTool(t, ids.owner, { name: "Drill" });
    const badge = async () => (await act(t, "other").query(api.tools.browse, PAGE)).page.map((c) => c.owner.trustedLender);
    expect(await badge()).toEqual([false]);
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, await signed("admin", "setTrustedLender", { userId: ids.owner, trusted: true }))).toEqual({ ok: true, data: null });
    expect(await badge()).toEqual([true]);
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, await signed("admin", "setTrustedLender", { userId: ids.owner, trusted: false }))).toEqual({ ok: true, data: null });
    expect(await badge()).toEqual([false]);
    expect(await rowsFor(t, "admin.users.setTrusted")).toEqual([
      allowRow(ids.admin, "admin.users.setTrusted", "users", ids.owner, "trustedLender true"),
      allowRow(ids.admin, "admin.users.setTrusted", "users", ids.owner, "trustedLender false"),
    ]);
  });

  it("the badge grants no permission", async () => {
    const { t, ids } = await setup();
    await act(t, "admin").mutation(api.admin.setTrustedLender, await signed("admin", "setTrustedLender", { userId: ids.owner, trusted: true }));
    expect(await getUser(t, ids.owner)).toMatchObject({ role: "user", trustedLender: true });
    expect(await convexCode(act(t, "owner").query(api.admin.listLoans, PAGE))).toEqual({ code: "FORBIDDEN" });
  });

  it("a missing user is NOT_FOUND", async () => {
    const { t } = await setup();
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, await signed("admin", "setTrustedLender", { userId: await goneUser(t), trusted: true }))).toEqual({ ok: false, code: "NOT_FOUND" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("admin suspension (spec 4.8)", () => {
  const suspend = async (t: T, by: P, userId: Id<"users">, reason = "spam") => act(t, by).mutation(api.admin.suspendUser, await signed(by, "suspendUser", { userId, reason }));
  const unsuspend = async (t: T, by: P, userId: Id<"users">) => act(t, by).mutation(api.admin.unsuspendUser, await signed(by, "unsuspendUser", { userId }));
  const lastDenyReason = async (t: T, action: string) => (await rowsFor(t, action)).at(-1)!.reason;

  it("suspendUser on self returns FORBIDDEN", async () => {
    const { t, ids } = await setup();
    const before = await state(t);
    expect(await suspend(t, "admin", ids.admin)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await state(t)).toEqual(before);
    expect(await lastDenyReason(t, "admin.users.suspend")).toMatch(/own account/);
  });

  it("suspendUser on an admin returns FORBIDDEN", async () => {
    const { t, ids } = await setup();
    const before = await state(t);
    expect(await suspend(t, "admin", ids.admin2)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await state(t)).toEqual(before);
    expect(await rowsFor(t, "admin.users.suspend")).toEqual([denyRow(ids.admin, "admin.users.suspend")]);
    expect(await lastDenyReason(t, "admin.users.suspend")).toMatch(/is an admin/);
  });

  it.each(BAD_REASONS)("suspendUser with %s reason returns INVALID_INPUT", async (_label, reason) => {
    const { t, ids } = await setup();
    await seedLoan(t, await seedTool(t, ids.owner), ids.other, "requested", 3, 5);
    const before = await state(t);
    expect(await suspend(t, "admin", ids.owner, reason)).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await state(t)).toEqual(before);
    expect(await rowsFor(t, "admin.users.suspend")).toEqual([denyRow(ids.admin, "admin.users.suspend")]);
  });

  it.each(GOOD_REASONS)("suspendUser with %s reason is accepted and stored cleaned", async (_label, reason, stored) => {
    const { t, ids } = await setup();
    expect(await suspend(t, "admin", ids.owner, reason)).toMatchObject({ ok: true });
    expect(await getUser(t, ids.owner)).toMatchObject({ suspensionReason: stored });
    expect(await rowsFor(t, "admin.users.suspend")).toEqual([allowRow(ids.admin, "admin.users.suspend", "users", ids.owner, stored)]);
  });

  it("checks run in order: target exists, not self, not an admin, not already suspended, then the reason", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.sus, suspension(ids.admin));
    expect(await suspend(t, "admin", await goneUser(t), "")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await suspend(t, "admin", ids.admin, "")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await suspend(t, "admin", ids.admin2, "")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await suspend(t, "admin", ids.sus, "")).toEqual({ ok: false, code: "CONFLICT" });
    expect(await suspend(t, "admin", ids.other, "")).toEqual({ ok: false, code: "INVALID_INPUT" });
  });

  it("suspendUser twice returns CONFLICT", async () => {
    const { t, ids } = await setup();
    expect(await suspend(t, "admin", ids.owner, "first")).toMatchObject({ ok: true });
    const first = await getUser(t, ids.owner);
    await seedLoan(t, await seedTool(t, ids.other), ids.owner, "requested", 3, 5); // a second cascade would cancel it
    const before = await state(t);
    expect(await suspend(t, "admin2", ids.owner, "second")).toEqual({ ok: false, code: "CONFLICT" });
    expect(await state(t)).toEqual(before);
    expect(await getUser(t, ids.owner)).toEqual(first);
    expect(await rowsFor(t, "loans.cascade_suspend")).toEqual([]);
  });

  it("unsuspendUser on a non-suspended user returns CONFLICT", async () => {
    const { t, ids } = await setup();
    const before = await state(t);
    expect(await unsuspend(t, "admin", ids.owner)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await state(t)).toEqual(before);
    expect(await rowsFor(t, "admin.users.unsuspend")).toEqual([denyRow(ids.admin, "admin.users.unsuspend")]);
  });

  it("unsuspendUser twice returns CONFLICT", async () => {
    const { t, ids } = await setup();
    await suspend(t, "admin", ids.owner);
    expect(await unsuspend(t, "admin", ids.owner)).toEqual({ ok: true, data: { clerkUserId: PEOPLE.owner.subject } });
    expect(await unsuspend(t, "admin", ids.owner)).toEqual({ ok: false, code: "CONFLICT" });
  });

  it("unsuspendUser on a suspended admin returns FORBIDDEN; on a missing user NOT_FOUND", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.admin2, suspension("operator"));
    const before = await state(t);
    expect(await unsuspend(t, "admin", ids.admin2)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await state(t)).toEqual(before);
    expect(await lastDenyReason(t, "admin.users.unsuspend")).toMatch(/is an admin/);
    expect(await unsuspend(t, "admin", await goneUser(t))).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("suspendUser cascade", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    expect(await suspend(t, "admin", ids.owner, "  repeated no-shows ")).toEqual({
      ok: true,
      data: { clerkUserId: PEOPLE.owner.subject, declined: 2, cancelled: 3 },
    });
    const allow = await rowsFor(t, "admin.users.suspend");
    expect(allow).toEqual([allowRow(ids.admin, "admin.users.suspend", "users", ids.owner, "repeated no-shows")]);
    await expectUserCascade(t, ids, m, "suspend", { actor: "user", actorId: ids.admin }, allow[0].requestId);
    expect(await getUser(t, ids.owner)).toMatchObject({
      suspendedAt: NOWISH,
      suspendedBy: ids.admin,
      suspensionReason: "repeated no-shows",
      email: PEOPLE.owner.email,
      displayName: PEOPLE.owner.name,
    });
    // Listings are hidden by the owner filter, not removed, so unsuspending brings them back.
    for (const id of [m.tools.uDrill, m.tools.uSaw]) expect(await getTool(t, id)).not.toHaveProperty("removedAt");
    expect(await getTool(t, m.tools.uOld)).toMatchObject({ removedBy: ids.owner, removalReason: "owner_deleted" });
    expect(await browseNames(t)).toEqual(["B tent", "O ladder"]);
    expect(await rowsFor(t, "tools.cascade_anonymize")).toEqual([]);
  });

  it("suspended user is refused on their very next call", async () => {
    const { t, ids } = await setup();
    expect(await act(t, "owner").mutation(api.tools.create, TOOL)).toMatchObject({ ok: true });
    await suspend(t, "admin", ids.owner);
    // The session they had is ended (UNAUTHENTICATED, logged only); a new sign-in meets the suspension.
    expect(await act(t, "owner").mutation(api.tools.create, TOOL)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await again(t, "owner").mutation(api.tools.create, TOOL)).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect((await rowsFor(t, "tools.create")).at(-1)).toEqual(denyRow(ids.owner, "tools.create"));
    expect(await convexCode(again(t, "owner").query(api.users.me, {}))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });

  it("unsuspendUser restores access and listings", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    await suspend(t, "admin", ids.owner);
    const whileSuspended = { loans: await states(t, m.loans), outbox: await outbox(t) };
    expect(whileSuspended.loans).toEqual(AFTER_USER_CASCADE);
    expect(await unsuspend(t, "admin", ids.owner)).toEqual({ ok: true, data: { clerkUserId: PEOPLE.owner.subject } });
    const u = await getUser(t, ids.owner);
    for (const k of ["suspendedAt", "suspendedBy", "suspensionReason"]) expect(u).not.toHaveProperty(k);
    expect(await rowsFor(t, "admin.users.unsuspend")).toEqual([allowRow(ids.admin, "admin.users.unsuspend", "users", ids.owner)]);
    // Cancelled loans stay cancelled: no loan moved and nobody was notified again.
    expect(await states(t, m.loans)).toEqual(whileSuspended.loans);
    expect(await outbox(t)).toEqual(whileSuspended.outbox);
    expect(await again(t, "owner").mutation(api.tools.create, TOOL)).toMatchObject({ ok: true }); // signed in again: the old session stays ended
    expect(await browseNames(t)).toEqual(["B tent", "Drill", "O ladder", "U drill", "U saw"]);
  });

  it("suspend then the suspended lender's approve", async () => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "requested", 3, 5);
    expect(await suspend(t, "admin", ids.owner, "fraud")).toEqual({ ok: true, data: { clerkUserId: PEOPLE.owner.subject, declined: 1, cancelled: 0 } });
    expect(await again(t, "owner").mutation(api.loans.approve, { loanId })).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.owner, "loans.approve")]);
    expect(await getLoan(t, loanId)).toMatchObject({ status: "declined", version: 2 });
    expect(await outbox(t)).toEqual([outRow(loanId, 2, "request_declined", ids.other)]);
  });

  it("the lender's approve, then suspend of the borrower", async () => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.other), ids.owner, "requested", 3, 5);
    expect(await act(t, "other").mutation(api.loans.approve, { loanId })).toEqual({ ok: true, data: { autoDeclined: 0 } });
    expect(await suspend(t, "admin", ids.owner, "fraud")).toEqual({ ok: true, data: { clerkUserId: PEOPLE.owner.subject, declined: 0, cancelled: 1 } });
    expect(await getLoan(t, loanId)).toMatchObject({ status: "cancelled", version: 3 });
    expect(byKey(await outbox(t))).toEqual(byKey([outRow(loanId, 2, "request_approved", ids.owner), outRow(loanId, 3, "loan_cancelled", ids.other)]));
  });

  // Only the operator lifts its own suspensions (spec §4.8): an admin could otherwise undo an operator's action.
  it("an admin cannot lift an operator's suspension of a plain user: FORBIDDEN, nothing changes, a deny row", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.owner, suspension("operator"));
    const before = await state(t);
    expect(await unsuspend(t, "admin", ids.owner)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await state(t)).toEqual(before);
    expect(await rowsFor(t, "admin.users.unsuspend")).toEqual([denyRow(ids.admin, "admin.users.unsuspend")]);
    expect(await lastDenyReason(t, "admin.users.unsuspend")).toMatch(/suspended by the operator/);
    // The operator still can, and an admin-imposed suspension stays liftable by any admin (control).
    expect(await t.mutation(op.unsuspendUser, { email: PEOPLE.owner.email })).toMatchObject({ userId: ids.owner });
    await suspend(t, "admin", ids.owner);
    expect(await unsuspend(t, "admin2", ids.owner)).toMatchObject({ ok: true });
  });

  it("confirmSuspended on an admin is FORBIDDEN, suspended or not", async () => {
    const { t, ids } = await setup();
    const logs = captureLogs();
    expect(await convexCode(act(t, "admin").query(api.admin.confirmSuspended, { userId: ids.admin2 }))).toEqual({ code: "FORBIDDEN" });
    await patchUser(t, ids.admin2, suspension("operator"));
    expect(await convexCode(act(t, "admin").query(api.admin.confirmSuspended, { userId: ids.admin2 }))).toEqual({ code: "FORBIDDEN" });
    expect(logs.filter((l) => l.fn === "admin.users.confirmSuspended").map((l) => [l.code, l.reason])).toEqual([
      ["FORBIDDEN", `target ${ids.admin2} is an admin`],
      ["FORBIDDEN", `target ${ids.admin2} is an admin`],
    ]);
  });

  // An anonymized row is no account (spec §6.8): admins can't flag, suspend, unsuspend or read it.
  type AnonCase = { fn: string; action: string; call: (t: T, userId: Id<"users">) => Promise<unknown>; suspended: boolean };
  const ANON: AnonCase[] = [
    { fn: "setTrustedLender", action: "admin.users.setTrusted", call: async (t, userId) => act(t, "admin").mutation(api.admin.setTrustedLender, await signed("admin", "setTrustedLender", { userId, trusted: true })), suspended: false },
    { fn: "suspendUser", action: "admin.users.suspend", call: (t, userId) => suspend(t, "admin", userId), suspended: false },
    { fn: "unsuspendUser", action: "admin.users.unsuspend", call: (t, userId) => unsuspend(t, "admin", userId), suspended: true },
    { fn: "confirmSuspended", action: "admin.users.confirmSuspended", call: (t, userId) => act(t, "admin").query(api.admin.confirmSuspended, { userId }), suspended: true },
  ];
  it.each(ANON)("$fn on an anonymized user is CONFLICT and changes nothing", async ({ action, call, suspended }) => {
    const { t, ids } = await setup();
    // Otherwise a valid target: the only reason left to refuse is the anonymization.
    if (suspended) await patchUser(t, ids.owner, suspension(ids.admin));
    await t.mutation(op.anonymizeUser, { userId: ids.owner });
    const before = { state: await state(t), audit: await auditRows(t) };
    const logs = captureLogs();
    const p = call(t, ids.owner);
    if (action === "admin.users.confirmSuspended") {
      expect(await convexCode(p)).toEqual({ code: "CONFLICT" });
      expect(await auditRows(t)).toEqual(before.audit);
    } else {
      expect(await p).toEqual({ ok: false, code: "CONFLICT" });
      expect((await auditRows(t)).slice(before.audit.length)).toEqual([denyRow(ids.admin, action)]);
    }
    expect(await state(t)).toEqual(before.state);
    expect(logs.find((l) => l.fn === action)).toMatchObject({ code: "CONFLICT", reason: `user ${ids.owner} is anonymized` });
  });

  it("confirmSuspended follows the suspension; a missing user is NOT_FOUND", async () => {
    const { t, ids } = await setup();
    const confirm = (userId: Id<"users">) => act(t, "admin").query(api.admin.confirmSuspended, { userId });
    expect(await confirm(ids.owner)).toEqual({ clerkUserId: PEOPLE.owner.subject, suspended: false });
    await suspend(t, "admin", ids.owner);
    expect(await confirm(ids.owner)).toEqual({ clerkUserId: PEOPLE.owner.subject, suspended: true });
    await unsuspend(t, "admin", ids.owner);
    expect(await confirm(ids.owner)).toEqual({ clerkUserId: PEOPLE.owner.subject, suspended: false });
    expect(await convexCode(confirm(await goneUser(t)))).toEqual({ code: "NOT_FOUND" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("operator: setRole (spec 4.9)", () => {
  it("setRole promotes by email, audits as operator, and the very next call sees the new role (ASVS 8.3.2)", async () => {
    const { t, ids } = await setup();
    expect(await convexCode(act(t, "owner").query(api.admin.listLoans, PAGE))).toEqual({ code: "FORBIDDEN" });
    expect(await t.mutation(op.setRole, { email: PEOPLE.owner.email, role: "admin" })).toEqual({ userId: ids.owner });
    expect(await act(t, "owner").query(api.admin.listLoans, PAGE)).toMatchObject({ page: [] });
    expect((await rowsFor(t, "operator.users.setRole")).filter((r) => r.targetId === ids.owner)).toEqual([
      operatorRow("operator.users.setRole", ids.owner, "role user -> admin"),
    ]);
  });

  it("revoked admin loses access immediately", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    expect(await act(t, "admin").query(api.admin.listLoans, PAGE)).toMatchObject({ page: [] });
    expect(await t.mutation(op.setRole, { email: PEOPLE.admin.email, role: "user" })).toEqual({ userId: ids.admin });
    expect(await convexCode(act(t, "admin").query(api.admin.listLoans, PAGE))).toEqual({ code: "FORBIDDEN" });
    expect(await act(t, "admin").mutation(api.admin.removeListing, await signed("admin", "removeListing", { toolId, reason: "spam" }))).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await rowsFor(t, "admin.tools.remove")).toEqual([denyRow(ids.admin, "admin.tools.remove")]);
    expect(await getTool(t, toolId)).not.toHaveProperty("removedAt");
    expect((await rowsFor(t, "operator.users.setRole")).at(-1)).toEqual(operatorRow("operator.users.setRole", ids.admin, "role admin -> user"));
  });

  it("setting the current role again succeeds and is still audited", async () => {
    const { t, ids } = await setup();
    expect(await t.mutation(op.setRole, { email: PEOPLE.other.email, role: "user" })).toEqual({ userId: ids.other });
    expect((await rowsFor(t, "operator.users.setRole")).at(-1)).toEqual(operatorRow("operator.users.setRole", ids.other, "role user -> user"));
  });

  it("an unknown role is rejected by the validator and changes nothing", async () => {
    const { t, ids } = await setup();
    const before = { state: await state(t), audit: await auditRows(t) };
    await expect(t.mutation(op.setRole, { email: PEOPLE.owner.email, role: "root" } as never)).rejects.toThrow();
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
    expect(await getUser(t, ids.owner)).toMatchObject({ role: "user" });
  });

  it("an operator deny throws ConvexError with only the code, writes nothing, and logs the decision as operator", async () => {
    const { t } = await setup();
    const logs = captureLogs();
    const before = { state: await state(t), audit: await auditRows(t) };
    const data = await convexCode(t.mutation(op.setRole, { email: "nobody@example.test", role: "admin" }));
    expect(data).toEqual({ code: "NOT_FOUND" });
    expect(Object.keys(data)).toEqual(["code"]);
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
    expect(logs.filter((l) => l.fn === "operator.users.setRole")).toEqual([
      expect.objectContaining({ event: "authz.deny", level: "warn", actor: "operator", decision: "deny", code: "NOT_FOUND", reason: expect.any(String) }),
    ]);
  });
});

// Every email-addressed operator command: by_email is not unique, so ambiguity must fail loudly (ruling 5).
// prep puts each matching row in a state where the command could succeed (unsuspend needs a suspension), so the only
// CONFLICT left in the ambiguity test is the ambiguity itself.
type Lookup = { fn: string; prep: (t: T, ids: Id<"users">[]) => Promise<unknown>; call: (t: T, email: string) => Promise<unknown> };
const noPrep = async () => null;
const LOOKUPS: Lookup[] = [
  { fn: "setRole", prep: noPrep, call: (t, email) => t.mutation(op.setRole, { email, role: "admin" }) },
  { fn: "suspendUser", prep: noPrep, call: (t, email) => t.mutation(op.suspendUser, { email, reason: "abuse" }) },
  {
    fn: "unsuspendUser",
    prep: (t, ids) => Promise.all(ids.map((id) => patchUser(t, id, suspension("operator")))),
    call: (t, email) => t.mutation(op.unsuspendUser, { email }),
  },
];
describe.each(LOOKUPS)("operator $fn email lookup", ({ prep, call }) => {
  const DUP = "dup@example.test";
  async function dups(t: T) {
    for (const s of ["user_dup1", "user_dup2"]) await t.withIdentity({ subject: s, name: s, email: DUP, sts: "active", sid: `sess_${s}` }).mutation(api.users.ensure, {});
    const ids = [await idBySubject(t, "user_dup1"), await idBySubject(t, "user_dup2")] as const;
    await prep(t, [...ids]);
    return ids;
  }

  it("no match is NOT_FOUND (exact match only) and writes nothing", async () => {
    const { t } = await setup();
    const before = { state: await state(t), audit: await auditRows(t) };
    for (const email of ["nobody@example.test", PEOPLE.owner.email.toUpperCase(), ""]) expect(await convexCode(call(t, email))).toEqual({ code: "NOT_FOUND" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it("more than one live match is CONFLICT and changes neither row", async () => {
    const { t } = await setup();
    await dups(t);
    const before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(call(t, DUP))).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it("a match on an anonymized row does not count", async () => {
    const { t } = await setup();
    const [live, anon] = await dups(t);
    await patchUser(t, anon, { anonymizedAt: 5 }); // keeps its email, as a legacy or partially wiped row would
    const anonBefore = await getUser(t, anon);
    expect(await call(t, DUP)).toMatchObject({ userId: live });
    expect(await getUser(t, anon)).toEqual(anonBefore);
    await patchUser(t, live, { anonymizedAt: 6 });
    expect(await convexCode(call(t, DUP))).toEqual({ code: "NOT_FOUND" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("operator: suspendUser (spec 4.8)", () => {
  it("internal suspendUser can target an admin", async () => {
    const { t, ids } = await setup();
    expect(await t.mutation(op.suspendUser, { email: PEOPLE.admin2.email, reason: " compromised account " })).toEqual({
      userId: ids.admin2,
      clerkUserId: PEOPLE.admin2.subject,
    });
    expect(await getUser(t, ids.admin2)).toMatchObject({ role: "admin", suspendedAt: NOWISH, suspendedBy: "operator", suspensionReason: "compromised account" });
    expect(await rowsFor(t, "operator.users.suspend")).toEqual([operatorRow("operator.users.suspend", ids.admin2, "compromised account")]);
    expect(await convexCode(act(t, "admin2").query(api.admin.listLoans, PAGE))).toEqual({ code: "UNAUTHENTICATED" }); // their session ended
    expect(await convexCode(again(t, "admin2").query(api.admin.listLoans, PAGE))).toEqual({ code: "ACCOUNT_SUSPENDED" });
    expect(await again(t, "admin2").mutation(api.admin.removeListing, await signed("admin2", "removeListing", { toolId: await seedTool(t, ids.owner), reason: "x" }))).toEqual({
      ok: false,
      code: "ACCOUNT_SUSPENDED",
    });
    // An admin cannot lift an operator's suspension of another admin.
    expect(await act(t, "admin").mutation(api.admin.unsuspendUser, await signed("admin", "unsuspendUser", { userId: ids.admin2 }))).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("cascades like the admin path, audited as operator", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    expect(await t.mutation(op.suspendUser, { email: PEOPLE.owner.email, reason: "fraud" })).toEqual({ userId: ids.owner, clerkUserId: PEOPLE.owner.subject });
    const allow = await rowsFor(t, "operator.users.suspend");
    expect(allow).toEqual([operatorRow("operator.users.suspend", ids.owner, "fraud")]);
    await expectUserCascade(t, ids, m, "suspend", { actor: "operator" }, allow[0].requestId);
    for (const id of [m.tools.uDrill, m.tools.uSaw]) expect(await getTool(t, id)).not.toHaveProperty("removedAt");
  });

  it("an already suspended user is CONFLICT and nothing changes", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.owner, suspension(ids.admin));
    await seedLoan(t, await seedTool(t, ids.other), ids.owner, "requested", 3, 5);
    const before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(t.mutation(op.suspendUser, { email: PEOPLE.owner.email, reason: "again" }))).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it.each(BAD_REASONS)("reason %s is INVALID_INPUT and nothing changes", async (_label, reason) => {
    const { t } = await setup();
    const before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(t.mutation(op.suspendUser, { email: PEOPLE.owner.email, reason }))).toEqual({ code: "INVALID_INPUT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("operator: unsuspendUser (spec 4.8)", () => {
  it("restores an operator-suspended admin: access and listings come back, closed loans stay closed", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.admin2, { name: "Admin saw" });
    const loanId = await seedLoan(t, toolId, ids.other, "requested", 3, 5);
    await t.mutation(op.suspendUser, { email: PEOPLE.admin2.email, reason: "compromised" });
    const closed = { loan: await getLoan(t, loanId), outbox: await outbox(t) };
    expect(closed.loan).toMatchObject({ status: "declined", version: 2 });
    expect(await browseNames(t)).not.toContain("Admin saw");

    expect(await t.mutation(op.unsuspendUser, { email: PEOPLE.admin2.email })).toEqual({ userId: ids.admin2, clerkUserId: PEOPLE.admin2.subject });
    const u = await getUser(t, ids.admin2);
    for (const k of ["suspendedAt", "suspendedBy", "suspensionReason"]) expect(u).not.toHaveProperty(k);
    expect(u).toMatchObject({ role: "admin" });
    expect(await rowsFor(t, "operator.users.unsuspend")).toEqual([operatorRow("operator.users.unsuspend", ids.admin2)]);
    expect((await again(t, "admin2").query(api.admin.listLoans, PAGE)).page.map((r) => r.id)).toEqual([loanId]);
    expect(await browseNames(t)).toContain("Admin saw");
    expect(await getLoan(t, loanId)).toEqual(closed.loan);
    expect(await outbox(t)).toEqual(closed.outbox);
  });

  it("also lifts a suspension an admin imposed on a plain user", async () => {
    const { t, ids } = await setup();
    await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.owner, reason: "spam" }));
    expect(await t.mutation(op.unsuspendUser, { email: PEOPLE.owner.email })).toEqual({ userId: ids.owner, clerkUserId: PEOPLE.owner.subject });
    expect(await again(t, "owner").query(api.users.me, {})).toMatchObject({ role: "user" });
  });

  it("a user who is not suspended is CONFLICT, and so is a double unsuspend; nothing changes", async () => {
    const { t, ids } = await setup();
    const unsuspend = () => t.mutation(op.unsuspendUser, { email: PEOPLE.owner.email });
    let before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(unsuspend())).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
    await patchUser(t, ids.owner, suspension(ids.admin));
    expect(await unsuspend()).toEqual({ userId: ids.owner, clerkUserId: PEOPLE.owner.subject });
    before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(unsuspend())).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("operator: closeLoan (spec 6.8)", () => {
  // Every starting state × outcome, by the rules of loans.markReturned / markNotReturned: returned once started,
  // notReturned only once overdue (endDate < today), and nothing but an approved loan.
  type Outcome = "returned" | "notReturned";
  type Edge = [label: string, status: Status, start: number, end: number, outcome: Outcome, expected: "ok" | "CONFLICT"];
  const EDGES: Edge[] = [
    ["starts tomorrow", "approved", 1, 3, "returned", "CONFLICT"],
    ["starts today", "approved", 0, 2, "returned", "ok"],
    ["ends today", "approved", -2, 0, "returned", "ok"],
    ["overdue", "approved", -5, -1, "returned", "ok"],
    ["starts tomorrow", "approved", 1, 3, "notReturned", "CONFLICT"],
    ["starts today", "approved", 0, 2, "notReturned", "CONFLICT"],
    ["ends today", "approved", -2, 0, "notReturned", "CONFLICT"],
    ["ended yesterday", "approved", -5, -1, "notReturned", "ok"],
    ...(["requested", "declined", "cancelled", "returned", "notReturned"] as const).flatMap((s) =>
      (["returned", "notReturned"] as const).map((o): Edge => [`a past ${s} loan`, s, -5, -1, o, "CONFLICT"]),
    ),
  ];

  it.each(EDGES)("%s (%s, day %s to %s) closed as %s → %s", async (_label, status, start, end, outcome, expected) => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, status, start, end);
    const loan = (await getLoan(t, loanId))!;
    const before = { state: await state(t), audit: await auditRows(t) };
    const p = t.mutation(op.closeLoan, { loanId, outcome });
    if (expected === "CONFLICT") {
      expect(await convexCode(p)).toEqual({ code: "CONFLICT" });
      expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before); // an operator deny is log-only
      return;
    }
    expect(await p).toEqual({ loanId, status: outcome });
    // Same patch as the lender's own command: a version bump, returnedAt only for returned, never decidedAt.
    expect(await getLoan(t, loanId)).toEqual({ ...loan, status: outcome, version: 2, closedAt: NOWISH, ...(outcome === "returned" ? { returnedAt: NOWISH } : {}) });
    expect(await outbox(t)).toEqual([]); // returned and notReturned notify nobody (spec §4.1 item 6)
    expect(await rowsFor(t, "loans.operator_close")).toEqual([operatorLoanRow(loanId, `approved -> ${outcome}`)]);
  });

  it("closes a suspended lender's loan, which the lender can't", async () => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "approved", -1, 2);
    await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.owner, reason: "fraud" }));
    expect(await again(t, "owner").mutation(api.loans.markReturned, { loanId })).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect(await t.mutation(op.closeLoan, { loanId, outcome: "returned" })).toEqual({ loanId, status: "returned" });
    expect(await getLoan(t, loanId)).toMatchObject({ status: "returned", version: 2 });
  });

  it("closing twice: the second is CONFLICT and changes nothing", async () => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "approved", -5, -1);
    await t.mutation(op.closeLoan, { loanId, outcome: "notReturned" });
    const before = { state: await state(t), audit: await auditRows(t) };
    for (const outcome of ["notReturned", "returned"] as const) expect(await convexCode(t.mutation(op.closeLoan, { loanId, outcome }))).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it("a missing loan is NOT_FOUND; an unknown outcome or a bad id is rejected by the validator; nothing changes", async () => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "approved", -5, -1);
    const gone = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "approved", -5, -1);
    await t.run((ctx) => ctx.db.delete(gone));
    const before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(t.mutation(op.closeLoan, { loanId: gone, outcome: "returned" }))).toEqual({ code: "NOT_FOUND" });
    await expect(t.mutation(op.closeLoan, { loanId, outcome: "cancelled" } as never)).rejects.toThrow();
    await expect(t.mutation(op.closeLoan, { loanId: ids.owner, outcome: "returned" } as never)).rejects.toThrow();
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it("is internal, so no client can reach it (only `npx convex run` with the admin key)", () => {
    const fn = operatorModule.closeLoan as unknown as { isInternal?: boolean; isPublic?: boolean };
    expect(fn.isInternal).toBe(true);
    expect(fn.isPublic).not.toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("operator: anonymizeUser (spec 6.8)", () => {
  // A lender's loan in progress can only be closed by its lender, who acts through getCaller, which an anonymized
  // row fails. So anonymize refuses until the operator has closed them with closeLoan.
  it.each([
    ["in progress, starting today", 0, 2],
    ["in progress, started earlier", -2, 1],
    ["overdue", -10, -3],
  ])("is refused (CONFLICT) while the user lends a loan %s; nothing changes and the log names the loan", async (_label, start, end) => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    const loanId = await seedLoan(t, toolId, ids.other, "approved", start, end);
    await seedLoan(t, toolId, ids.b2, "requested", 20, 21); // the cascade would decline it
    const before = { state: await state(t), audit: await auditRows(t) };
    const logs = captureLogs();
    expect(await convexCode(t.mutation(op.anonymizeUser, { userId: ids.owner }))).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
    expect(logs.filter((l) => l.fn === "operator.users.anonymize")).toEqual([
      expect.objectContaining({ event: "authz.deny", actor: "operator", code: "CONFLICT", reason: expect.stringContaining(loanId) }),
    ]);
  });

  it("the refusal lists every blocking loan, and only those", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.owner);
    const blocking = [await seedLoan(t, toolId, ids.other, "approved", 0, 1), await seedLoan(t, toolId, ids.b2, "approved", -9, -4)];
    const notBlocking = [
      await seedLoan(t, toolId, ids.other, "approved", 3, 4), // future: the cascade cancels it
      await seedLoan(t, toolId, ids.other, "returned", -20, -15),
      await seedLoan(t, toolId, ids.b2, "notReturned", -30, -25),
      await seedLoan(t, await seedTool(t, ids.other), ids.owner, "approved", -1, 1), // borrowed, not lent
    ];
    const logs = captureLogs();
    expect(await convexCode(t.mutation(op.anonymizeUser, { userId: ids.owner }))).toEqual({ code: "CONFLICT" });
    const reason = String(logs.find((l) => l.fn === "operator.users.anonymize")!.reason);
    for (const id of blocking) expect(reason).toContain(id);
    for (const id of notBlocking) expect(reason).not.toContain(id);
  });

  it("loans the user borrows (in progress or overdue) don't block, and their lender can still close them", async () => {
    const { t, ids } = await setup();
    const toolId = await seedTool(t, ids.other);
    const prog = await seedLoan(t, toolId, ids.owner, "approved", -1, 1);
    const overdue = await seedLoan(t, toolId, ids.owner, "approved", -6, -2);
    expect(await t.mutation(op.anonymizeUser, { userId: ids.owner })).toEqual({ declined: 0, cancelled: 0, removedTools: 0 });
    expect(await states(t, { prog, overdue })).toEqual({ prog: ["approved", 1], overdue: ["approved", 1] });
    expect(await act(t, "other").mutation(api.loans.markReturned, { loanId: prog })).toMatchObject({ ok: true });
    expect(await act(t, "other").mutation(api.loans.markNotReturned, { loanId: overdue })).toMatchObject({ ok: true });
  });

  it("clears suspensionReason (personal text) but keeps the suspension; the suspension's audit row keeps its reason", async () => {
    const { t, ids } = await setup();
    await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.owner, reason: "lent a ladder to Bob Smith" }));
    expect(await t.mutation(op.anonymizeUser, { userId: ids.owner })).toMatchObject({ removedTools: 0 });
    const u = await getUser(t, ids.owner);
    expect(u).not.toHaveProperty("suspensionReason");
    expect(u).toMatchObject({ suspendedAt: NOWISH, suspendedBy: ids.admin, anonymizedAt: NOWISH });
    // By design: audit rows are append-only (spec §6.2); the README's erasure steps say so.
    expect(await rowsFor(t, "admin.users.suspend")).toEqual([allowRow(ids.admin, "admin.users.suspend", "users", ids.owner, "lent a ladder to Bob Smith")]);
    // Still suspended after users.ensure reactivates the row.
    await patchUser(t, ids.owner, { anonymizedBy: "retention" }); // ensure reactivates only retention-erased rows (the operator's stay erased)
    expect(await again(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await convexCode(again(t, "owner").query(api.users.me, {}))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });

  it("anonymizeUser wipes PII and shows deleted user", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.owner, { trustedLender: true });
    const loanId = await seedLoan(t, await seedTool(t, ids.other, { name: "Ladder" }), ids.owner, "approved", -1, 2); // in progress: survives
    expect(await t.mutation(op.anonymizeUser, { userId: ids.owner })).toEqual({ declined: 0, cancelled: 0, removedTools: 0 });
    const u = await getUser(t, ids.owner);
    expect(u).not.toHaveProperty("email");
    expect(u).not.toHaveProperty("displayName");
    expect(u).toMatchObject({ anonymizedAt: NOWISH, clerkUserId: PEOPLE.owner.subject, role: "user", trustedLender: false });
    expect((await act(t, "other").query(api.loans.incoming, PAGE)).page).toEqual([
      expect.objectContaining({ id: loanId, counterparty: { displayName: "deleted user", trustedLender: false } }),
    ]);
    expect((await act(t, "admin").query(api.admin.listLoans, PAGE)).page).toEqual([
      expect.objectContaining({ id: loanId, lenderDisplayName: "Oscar Other", borrowerDisplayName: "deleted user" }),
    ]);
    expect((await act(t, "admin").query(api.admin.listUsers, PAGE)).page.find((r) => r.id === ids.owner)).toEqual({
      id: ids.owner,
      displayName: "deleted user",
      role: "user",
      trustedLender: false,
      anonymized: true,
      suspended: false,
      suspendedByOperator: false,
    });
    expect(await rowsFor(t, "operator.users.anonymize")).toEqual([
      operatorRow("operator.users.anonymize", ids.owner, "role user -> user, trustedLender true -> false"),
    ]);
    // The wiped email no longer resolves for the email-addressed commands.
    expect(await convexCode(t.mutation(op.setRole, { email: PEOPLE.owner.email, role: "admin" }))).toEqual({ code: "NOT_FOUND" });
  });

  it("anonymizeUser cascades open loans and listings, once the operator has closed the user's lending in progress", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    // The erasure runbook (README): close the lender's loans in progress first, then anonymize.
    expect(await convexCode(t.mutation(op.anonymizeUser, { userId: ids.owner }))).toEqual({ code: "CONFLICT" });
    expect(await t.mutation(op.closeLoan, { loanId: m.loans.lendToday, outcome: "returned" })).toEqual({ loanId: m.loans.lendToday, status: "returned" });
    expect(await t.mutation(op.closeLoan, { loanId: m.loans.lendOverdue, outcome: "notReturned" })).toEqual({ loanId: m.loans.lendOverdue, status: "notReturned" });
    expect(await t.mutation(op.anonymizeUser, { userId: ids.owner })).toEqual({ declined: 2, cancelled: 3, removedTools: 2 });
    const allow = await rowsFor(t, "operator.users.anonymize");
    expect(allow).toEqual([operatorRow("operator.users.anonymize", ids.owner, "role user -> user, trustedLender false -> false")]);
    await expectUserCascade(t, ids, m, "anonymize", { actor: "operator" }, allow[0].requestId, { lendToday: ["returned", 2], lendOverdue: ["notReturned", 2] });
    for (const id of [m.tools.uDrill, m.tools.uSaw]) {
      const tool = await getTool(t, id);
      expect(tool).toMatchObject({ removedAt: NOWISH, removalReason: "account_anonymized" });
      expect(tool).not.toHaveProperty("removedBy"); // the operator has no users row
    }
    expect(await getTool(t, m.tools.uOld)).toMatchObject({ removedAt: 1, removedBy: ids.owner, removalReason: "owner_deleted" });
    expect(byTarget(await rowsFor(t, "tools.cascade_anonymize"))).toEqual(
      byTarget(
        [m.tools.uDrill, m.tools.uSaw].map((id) => cascadeRow({ actor: "operator" }, "tools.cascade_anonymize", "tools", id, `user ${ids.owner} anonymized`, allow[0].requestId)),
      ),
    );
    expect(await browseNames(t)).toEqual(["B tent", "O ladder"]);
    // Loans in progress stay open and closable by their lender.
    expect(await act(t, "other").mutation(api.loans.markReturned, { loanId: m.loans.borProg })).toMatchObject({ ok: true });
  });

  it("anonymization drops privileges: a reactivated admin comes back as a plain, untrusted user (ASVS 8.2)", async () => {
    const { t, ids } = await setup();
    await patchUser(t, ids.admin2, { trustedLender: true });
    expect(await act(t, "admin2").query(api.admin.listLoans, PAGE)).toMatchObject({ page: [] });
    await t.mutation(op.anonymizeUser, { userId: ids.admin2 });
    expect(await getUser(t, ids.admin2)).toMatchObject({ role: "user", trustedLender: false, anonymizedAt: NOWISH });
    expect(await rowsFor(t, "operator.users.anonymize")).toEqual([
      operatorRow("operator.users.anonymize", ids.admin2, "role admin -> user, trustedLender true -> false"),
    ]);
    await patchUser(t, ids.admin2, { anonymizedBy: "retention" }); // ensure reactivates only retention-erased rows (the operator's stay erased)
    expect(await act(t, "admin2").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await act(t, "admin2").query(api.users.me, {})).toMatchObject({ displayName: PEOPLE.admin2.name, role: "user", trustedLender: false });
    expect(await convexCode(act(t, "admin2").query(api.admin.listLoans, PAGE))).toEqual({ code: "FORBIDDEN" });
    const toolId = await seedTool(t, ids.owner);
    expect(await act(t, "admin2").mutation(api.admin.removeListing, await signed("admin2", "removeListing", { toolId, reason: "spam" }))).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await getTool(t, toolId)).not.toHaveProperty("removedAt");
  });

  it("anonymizing an already-anonymized user returns CONFLICT and changes nothing", async () => {
    const { t, ids } = await setup();
    await t.mutation(op.anonymizeUser, { userId: ids.owner });
    await seedLoan(t, await seedTool(t, ids.other), ids.owner, "requested", 3, 5); // a second cascade would cancel it
    const before = { state: await state(t), audit: await auditRows(t) };
    expect(await convexCode(t.mutation(op.anonymizeUser, { userId: ids.owner }))).toEqual({ code: "CONFLICT" });
    expect({ state: await state(t), audit: await auditRows(t) }).toEqual(before);
  });

  it("a missing user is NOT_FOUND", async () => {
    const { t } = await setup();
    expect(await convexCode(t.mutation(op.anonymizeUser, { userId: await goneUser(t) }))).toEqual({ code: "NOT_FOUND" });
  });

  it("an anonymized user is NOT_PROVISIONED until users.ensure reactivates them; removed listings stay removed", async () => {
    const { t, ids } = await setup();
    await seedTool(t, ids.owner, { name: "Drill" });
    await t.mutation(op.anonymizeUser, { userId: ids.owner });
    expect(await convexCode(act(t, "owner").query(api.users.me, {}))).toEqual({ code: "NOT_PROVISIONED" });
    expect(await act(t, "owner").mutation(api.tools.create, TOOL)).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect(await rowsFor(t, "tools.create")).toEqual([]); // NOT_PROVISIONED is log-only
    await patchUser(t, ids.owner, { anonymizedBy: "retention" }); // ensure reactivates only retention-erased rows (the operator's stay erased)
    expect(await act(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await rowsFor(t, "user.reactivated")).toEqual([expect.objectContaining({ actorId: ids.owner, targetId: ids.owner, decision: "allow" })]);
    expect(await act(t, "owner").query(api.users.me, {})).toMatchObject({ displayName: PEOPLE.owner.name });
    expect(await act(t, "owner").query(api.tools.mine, {})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Task 1 carry (Layer 2 retention reads closedAt): every close through these paths stamps it, and only those.
describe("closedAt on operator and cascade closes", () => {
  const closedAts = async (t: T, m: Mixed) => {
    const out: Record<string, number | undefined> = {};
    for (const [k, id] of Object.entries(m.loans)) out[k] = (await getLoan(t, id))!.closedAt;
    return out;
  };
  const stamped = (keys: readonly string[]) => Object.fromEntries(Object.keys(AFTER_USER_CASCADE).map((k) => [k, keys.includes(k) ? NOWISH : undefined]));

  it("admin suspendUser stamps closedAt on exactly the loans its cascade closes", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    expect(await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.owner, reason: "fraud" }))).toMatchObject({ ok: true });
    expect(await closedAts(t, m)).toEqual(stamped(CLOSED_BY_USER_CASCADE));
  });

  it("operator suspendUser stamps closedAt on exactly the loans its cascade closes", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    await t.mutation(op.suspendUser, { email: PEOPLE.owner.email, reason: "fraud" });
    expect(await closedAts(t, m)).toEqual(stamped(CLOSED_BY_USER_CASCADE));
  });

  it("operator anonymizeUser stamps closedAt on exactly the loans its cascade closes (and closeLoan on the two it closed first)", async () => {
    const { t, ids } = await setup();
    const m = await mixedSeed(t, ids);
    await t.mutation(op.closeLoan, { loanId: m.loans.lendToday, outcome: "returned" });
    await t.mutation(op.closeLoan, { loanId: m.loans.lendOverdue, outcome: "notReturned" });
    expect(await closedAts(t, m)).toEqual(stamped(["lendToday", "lendOverdue"]));
    await t.mutation(op.anonymizeUser, { userId: ids.owner });
    expect(await closedAts(t, m)).toEqual(stamped([...CLOSED_BY_USER_CASCADE, "lendToday", "lendOverdue"]));
  });

  it.each(["returned", "notReturned"] as const)("operator closeLoan as %s stamps closedAt", async (outcome) => {
    const { t, ids } = await setup();
    const loanId = await seedLoan(t, await seedTool(t, ids.owner), ids.other, "approved", -5, -1);
    expect(await getLoan(t, loanId)).not.toHaveProperty("closedAt");
    await t.mutation(op.closeLoan, { loanId, outcome });
    expect((await getLoan(t, loanId))!.closedAt).toEqual(NOWISH);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 7.4.2 part 2: every admin mutation needs an assertion the Next server minted (convex/lib/assertion.ts), single-use,
// for one action, the exact args and the calling admin; and a suspension ends the target's sessions at once.
// ---------------------------------------------------------------------------------------------------------------
describe("the admin assertion (7.4.2)", () => {
  type Fx = { ids: Ids; toolId: Id<"tools"> };
  // Each admin mutation, with args valid for the admin: the target is owner (b2 for unsuspend, suspended by the admin).
  const MUTATIONS = [
    { fn: "removeListing", action: ACTION.removeListing, args: (fx: Fx) => ({ toolId: fx.toolId, reason: "spam" }), changed: (u: Doc<"users"> | null, tool: Doc<"tools"> | null) => tool?.removedAt !== undefined },
    { fn: "setTrustedLender", action: ACTION.setTrustedLender, args: (fx: Fx) => ({ userId: fx.ids.owner, trusted: true }), changed: (u: Doc<"users"> | null) => u?.trustedLender === true },
    { fn: "suspendUser", action: ACTION.suspendUser, args: (fx: Fx) => ({ userId: fx.ids.owner, reason: "spam" }), changed: (u: Doc<"users"> | null) => u?.suspendedAt !== undefined },
    { fn: "unsuspendUser", action: ACTION.unsuspendUser, args: (fx: Fx) => ({ userId: fx.ids.b2 }), changed: (_u: Doc<"users"> | null, _t: Doc<"tools"> | null, b2?: Doc<"users"> | null) => b2?.suspendedAt === undefined },
  ] as const;
  async function fixture() {
    const { t, ids } = await setup();
    await patchUser(t, ids.b2, suspension(ids.admin));
    const toolId = await seedTool(t, ids.owner);
    return { t, ids, toolId };
  }
  const changedNow = async (t: T, fx: Fx, m: (typeof MUTATIONS)[number]) => m.changed(await getUser(t, fx.ids.owner), await getTool(t, fx.toolId), await getUser(t, fx.ids.b2));
  const call = (t: T, fn: (typeof MUTATIONS)[number]["fn"], args: Record<string, unknown>) => act(t, "admin").mutation(anyApi.admin[fn], args) as Promise<unknown>; // untyped: some calls leave the assertion out on purpose

  it.each(MUTATIONS)("$fn: an admin mutation without a valid assertion is refused FORBIDDEN and audited; with a minted one it succeeds", async (m) => {
    const fx = await fixture();
    const { t, ids } = fx;
    const before = { state: await state(t), audit: await auditRows(t) };
    const args = m.args(fx);
    for (const bad of [{}, { assertion: "" }, { assertion: "not.an-assertion" }]) {
      expect(await call(t, m.fn, { ...args, ...bad })).toEqual({ ok: false, code: "FORBIDDEN" });
    }
    expect(await state(t)).toEqual(before.state);
    expect((await auditRows(t)).slice(before.audit.length)).toEqual(Array(3).fill({ ...denyRow(ids.admin, m.action), reason: "assertion_malformed" }));
    // Positive control: the same call with an assertion minted for it.
    expect(await call(t, m.fn, await signed("admin", m.fn, args))).toMatchObject({ ok: true });
    expect(await changedNow(t, fx, m)).toBe(true);
  });

  it("a replayed assertion is refused assertion_replayed, and the action happens once", async () => {
    const { t, ids } = await fixture();
    const on = await signed("admin", "setTrustedLender", { userId: ids.owner, trusted: true });
    const off = await signed("admin", "setTrustedLender", { userId: ids.owner, trusted: false });
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, on)).toEqual({ ok: true, data: null });
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, off)).toEqual({ ok: true, data: null });
    expect(await act(t, "admin").mutation(api.admin.setTrustedLender, on)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await getUser(t, ids.owner)).toMatchObject({ trustedLender: false }); // the replay changed nothing
    expect((await rowsFor(t, ACTION.setTrustedLender)).map((r) => [r.decision, r.reason])).toEqual([
      ["allow", "trustedLender true"],
      ["allow", "trustedLender false"],
      ["deny", "assertion_replayed"],
    ]);
    // A suspension's assertion can't be replayed either, even once the target is unsuspended again.
    const s = await signed("admin", "suspendUser", { userId: ids.owner, reason: "spam" });
    expect(await act(t, "admin").mutation(api.admin.suspendUser, s)).toMatchObject({ ok: true });
    expect(await act(t, "admin").mutation(api.admin.unsuspendUser, await signed("admin", "unsuspendUser", { userId: ids.owner }))).toMatchObject({ ok: true });
    expect(await act(t, "admin").mutation(api.admin.suspendUser, s)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await getUser(t, ids.owner)).not.toHaveProperty("suspendedAt");
    expect((await rowsFor(t, ACTION.suspendUser)).at(-1)!.reason).toBe("assertion_replayed");
  });

  it("an assertion for another target, action or admin is refused mismatch", async () => {
    const { t, ids } = await fixture();
    const forOwner = await signed("admin", "suspendUser", { userId: ids.owner, reason: "spam" });
    const asUnsuspend = await minted(PEOPLE.admin.subject, ACTION.unsuspendUser, { userId: ids.other, reason: "spam" });
    const byAdmin2 = await signed("admin2", "suspendUser", { userId: ids.other, reason: "spam" });
    const otherReason = await signed("admin", "suspendUser", { userId: ids.other, reason: "fraud" });
    const before = await state(t);
    for (const { assertion } of [forOwner, asUnsuspend, byAdmin2, otherReason]) {
      expect(await act(t, "admin").mutation(api.admin.suspendUser, { userId: ids.other, reason: "spam", assertion })).toEqual({ ok: false, code: "FORBIDDEN" });
    }
    expect(await state(t)).toEqual(before);
    expect((await rowsFor(t, ACTION.suspendUser)).map((r) => [r.actorId, r.reason])).toEqual(Array(4).fill([ids.admin, "assertion_mismatch"]));
    // Control: the one minted for this call goes through.
    expect(await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.other, reason: "spam" }))).toMatchObject({ ok: true });
  });

  it("suspension ends every open session of the target; a call from the target's sid is then UNAUTHENTICATED session_ended", async () => {
    const { t, ids } = await fixture();
    const second = { ...PEOPLE.owner, sid: "sess_owner_second" };
    expect(await t.withIdentity(second).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    const sessionsOf = (userId: Id<"users">) => t.run((ctx) => ctx.db.query("sessions").withIndex("by_user", (q) => q.eq("userId", userId)).collect());
    const ended = await t.run(async (ctx) => ctx.db.insert("sessions", { sid: "sess_owner_old", userId: ids.owner, firstSeenAt: 1, lastActiveAt: 1, endedAt: 5 }));
    expect((await sessionsOf(ids.owner)).filter((s) => s.endedAt === undefined)).toHaveLength(2);
    const adminSessions = await sessionsOf(ids.admin);

    expect(await act(t, "admin").mutation(api.admin.suspendUser, await signed("admin", "suspendUser", { userId: ids.owner, reason: "spam" }))).toMatchObject({ ok: true });
    const after = await sessionsOf(ids.owner);
    expect(after.map((s) => [s.sid, s.endedAt]).sort()).toEqual([
      ["sess_owner", NOWISH],
      ["sess_owner_old", 5], // already ended: keeps its endedAt
      ["sess_owner_second", NOWISH],
    ]);
    expect(after.find((s) => s._id === ended)!.endedAt).toBe(5);
    expect(await sessionsOf(ids.admin)).toEqual(adminSessions); // only the target's

    const logs = captureLogs();
    for (const who of [PEOPLE.owner, second]) {
      expect(await convexCode(t.withIdentity(who).query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
      expect(await t.withIdentity(who).mutation(api.tools.create, TOOL)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    }
    expect(logs.filter((l) => l.event === "authz.deny").map((l) => [l.subject, l.reason])).toEqual(Array(4).fill([PEOPLE.owner.subject, "session_ended"]));
    // A new session (signing in again, where the Clerk ban doesn't stop it) still meets the suspension.
    const fresh = t.withIdentity({ ...PEOPLE.owner, sid: "sess_owner_fresh" });
    expect(await convexCode(fresh.query(api.users.me, {}))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });

  it("the operator's suspension ends the target's sessions too", async () => {
    const { t, ids } = await fixture();
    await t.mutation(op.suspendUser, { email: PEOPLE.owner.email, reason: "fraud" });
    const open = await t.run((ctx) => ctx.db.query("sessions").withIndex("by_user", (q) => q.eq("userId", ids.owner).eq("endedAt", undefined)).collect());
    expect(open).toEqual([]);
    expect(await convexCode(act(t, "owner").query(api.users.me, {}))).toEqual({ code: "UNAUTHENTICATED" });
  });
});
