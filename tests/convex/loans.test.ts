import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import type { NotificationKind } from "../../convex/schema";
import { TERMINAL_STATUSES } from "../../convex/lib/domain";
import { ACTIVITY_SCAN } from "../../convex/lib/dto";
import { enqueueNotification } from "../../convex/lib/notify";
import { IDENTITIES, auditRows, makeT, minted, seedUsers, type T } from "./setup";

// Freeze only Date so "today" is deterministic; convex-test still needs real setTimeout.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 10, 12)); // today = 2026-12-10
});
afterEach(() => {
  vi.useRealTimers();
});

// convex-test ticks the faked clock by a millisecond or so per mutation
const NOWISH = expect.closeTo(Date.UTC(2026, 11, 10, 12), -2);

// lender = the seeded "owner", borrower = "other". admin and stranger are non-parties unless a test says otherwise.
const PEOPLE = {
  lender: IDENTITIES.owner,
  borrower: IDENTITIES.other,
  admin: IDENTITIES.admin,
  stranger: { subject: "user_stranger", name: "Sam Stranger", email: "stranger@example.test", sts: "active", sid: "sess_user_stranger" },
  b2: { subject: "user_b2", name: "Bea Two", email: "b2@example.test", sts: "active", sid: "sess_user_b2" },
  b3: { subject: "user_b3", name: "Cal Three", email: "b3@example.test", sts: "active", sid: "sess_user_b3" },
} as const;
type P = keyof typeof PEOPLE;
type Status = Doc<"loans">["status"];
const act = (t: T, p: P) => t.withIdentity(PEOPLE[p]);

let seq = 0;
function seedTool(t: T, ownerId: Id<"users">, over: Partial<Doc<"tools">> = {}) {
  seq++;
  return t.run((ctx) =>
    ctx.db.insert("tools", { name: `Tool ${seq}`, category: "power_tools", condition: "good", description: "d", ownerId, createdAt: seq, updatedAt: seq, ...over }),
  );
}

async function setup() {
  const t = makeT();
  const u = await seedUsers(t);
  const ids = { lender: u.owner, borrower: u.other, admin: u.admin } as Record<P, Id<"users">>;
  for (const p of ["stranger", "b2", "b3"] as const) {
    expect(await act(t, p).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    ids[p] = await t.run(
      async (ctx) => (await ctx.db.query("users").withIndex("by_clerk_id", (q) => q.eq("clerkUserId", PEOPLE[p].subject)).unique())!._id,
    );
  }
  const toolId = await seedTool(t, ids.lender, { name: "Drill" });
  // A loan on the lender's Drill, borrowed by "borrower" unless overridden.
  const seed = (status: Status, startDate: string, endDate: string, over: Partial<Doc<"loans">> = {}) =>
    t.run((ctx) => ctx.db.insert("loans", { toolId, lenderId: ids.lender, borrowerId: ids.borrower, status, startDate, endDate, version: 1, ...over }));
  return { t, ids, toolId, seed };
}

// Every terminal transition stamps closedAt (Layer 2 retention); approve does not.
const closedStamp = (to: Status) => ((TERMINAL_STATUSES as readonly string[]).includes(to) ? { closedAt: NOWISH } : {});
const getLoan = (t: T, id: Id<"loans">) => t.run((ctx) => ctx.db.get(id));
const allLoans = (t: T) => t.run((ctx) => ctx.db.query("loans").collect());
const outbox = (t: T) => t.run((ctx) => ctx.db.query("outbox").collect());
const rowsFor = async (t: T, action: string) => (await auditRows(t)).filter((r) => r.action === action);
const setSuspended = (t: T, id: Id<"users">, at: number | undefined) => t.run((ctx) => ctx.db.patch(id, { suspendedAt: at }));
const page = (numItems: number) => ({ paginationOpts: { numItems, cursor: null } });
const REQ = (toolId: Id<"tools">, startDate: string, endDate: string) => ({ toolId, startDate, endDate });
const denyCode = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ConvexError<{ code: string }>).data;

const META = { _id: expect.any(String), _creationTime: expect.any(Number) };
const allowRow = (actorId: Id<"users">, action: string, targetId: string) => ({
  ...META,
  at: expect.any(Number),
  requestId: expect.any(String),
  actorId,
  actor: "user",
  action,
  targetType: "loans",
  targetId,
  decision: "allow",
});
const denyRow = (actorId: Id<"users">, action: string) => ({
  ...META,
  at: expect.any(Number),
  requestId: expect.any(String),
  actorId,
  actor: "user",
  action,
  targetType: "unresolved",
  decision: "deny",
  reason: expect.any(String),
});
// One per auto-declined loan, written by the approving lender in the approve call (same requestId).
const autoDeclineRow = (actorId: Id<"users">, declinedId: Id<"loans">, approvedId: Id<"loans">, requestId: string) => ({
  ...META,
  at: expect.any(Number),
  requestId,
  actorId,
  actor: "user",
  action: "loans.auto_decline",
  targetType: "loans",
  targetId: declinedId,
  decision: "allow",
  reason: `overlaps approved ${approvedId}`,
});
// The exact outbox row: references only, literal eventKey.
const outRow = (loanId: Id<"loans">, version: number, kind: NotificationKind, recipientId: Id<"users">) => ({
  ...META,
  eventKey: `${loanId}:v${version}:${recipientId}`,
  kind,
  loanId,
  recipientId,
  status: "pending",
  attempts: 0,
  nextAttemptAt: NOWISH,
});

async function requestOk(t: T, p: P, toolId: Id<"tools">, startDate: string, endDate: string): Promise<Id<"loans">> {
  const res = await act(t, p).mutation(api.loans.request, REQ(toolId, startDate, endDate));
  expect(res).toEqual({ ok: true, data: { id: expect.any(String) } });
  return (res as { ok: true; data: { id: Id<"loans"> } }).data.id;
}

const FN = {
  cancel: api.loans.cancel,
  approve: api.loans.approve,
  decline: api.loans.decline,
  markReturned: api.loans.markReturned,
  markNotReturned: api.loans.markNotReturned,
} as const;
type Action = keyof typeof FN;
const ACTION: Record<Action, string> = {
  cancel: "loans.cancel",
  approve: "loans.approve",
  decline: "loans.decline",
  markReturned: "loans.returned",
  markNotReturned: "loans.not_returned",
};
const run = (t: T, p: P, action: Action, loanId: Id<"loans">) => act(t, p).mutation(FN[action], { loanId });

// ---------------------------------------------------------------------------------------------------------------
// Transition grid: every action × starting status × role. Written out literally (not derived from the rules) so a
// mutated rule in loans.ts cannot also change the expectation.
type Cell = "FORBIDDEN" | "CONFLICT" | { to: Status; stamp?: "decidedAt" | "returnedAt"; notify?: [NotificationKind, "lender" | "borrower"] };
const C = "CONFLICT";
const F = "FORBIDDEN";
const GRID: Record<Action, Record<Status, [lender: Cell, borrower: Cell]>> = {
  cancel: {
    requested: [F, { to: "cancelled", notify: ["request_cancelled", "lender"] }],
    approved: [
      { to: "cancelled", notify: ["loan_cancelled", "borrower"] },
      { to: "cancelled", notify: ["loan_cancelled", "lender"] },
    ],
    declined: [C, C],
    cancelled: [C, C],
    returned: [C, C],
    notReturned: [C, C],
  },
  approve: {
    requested: [{ to: "approved", stamp: "decidedAt", notify: ["request_approved", "borrower"] }, F],
    approved: [C, F],
    declined: [C, F],
    cancelled: [C, F],
    returned: [C, F],
    notReturned: [C, F],
  },
  decline: {
    requested: [{ to: "declined", stamp: "decidedAt", notify: ["request_declined", "borrower"] }, F],
    approved: [C, F],
    declined: [C, F],
    cancelled: [C, F],
    returned: [C, F],
    notReturned: [C, F],
  },
  markReturned: {
    requested: [C, F],
    approved: [{ to: "returned", stamp: "returnedAt" }, F],
    declined: [C, F],
    cancelled: [C, F],
    returned: [C, F],
    notReturned: [C, F],
  },
  markNotReturned: {
    requested: [C, F],
    approved: [{ to: "notReturned" }, F],
    declined: [C, F],
    cancelled: [C, F],
    returned: [C, F],
    notReturned: [C, F],
  },
};
// Dates that satisfy each action's own date rule, so the grid isolates status × role. Date boundaries are tested below.
const DATES: Record<Action, [string, string]> = {
  cancel: ["2026-12-13", "2026-12-15"], // today < start
  approve: ["2026-12-13", "2026-12-15"], // start >= today
  decline: ["2026-12-13", "2026-12-15"],
  markReturned: ["2026-12-07", "2026-12-13"], // start <= today
  markNotReturned: ["2026-12-01", "2026-12-07"], // end < today
};
const STATUSES: Status[] = ["requested", "approved", "declined", "cancelled", "returned", "notReturned"];
const ROLES = ["lender", "borrower", "stranger", "admin"] as const;
const CELLS = (Object.keys(GRID) as Action[]).flatMap((action) =>
  STATUSES.flatMap((status) =>
    ROLES.map((role) => ({
      action,
      status,
      role,
      cell: role === "lender" ? GRID[action][status][0] : role === "borrower" ? GRID[action][status][1] : ("NOT_FOUND" as const),
    })),
  ),
);

describe("transition grid (action × status × role)", () => {
  it("covers 5 actions × 6 statuses × 4 roles", () => {
    expect(CELLS).toHaveLength(120);
  });

  it.each(CELLS)("$action on a $status loan by $role", async ({ action, status, role, cell }) => {
    const { t, ids, seed } = await setup();
    const id = await seed(status, ...DATES[action]);
    const before = (await getLoan(t, id))!;
    const res = await run(t, role, action, id);
    const rows = await rowsFor(t, ACTION[action]);
    if (typeof cell === "string") {
      expect(res).toEqual({ ok: false, code: cell });
      expect(await getLoan(t, id)).toEqual(before);
      expect(await outbox(t)).toEqual([]);
      expect(rows).toEqual([denyRow(ids[role], ACTION[action])]);
    } else {
      expect(res).toEqual({ ok: true, data: action === "approve" ? { autoDeclined: 0 } : null });
      expect(await getLoan(t, id)).toEqual({ ...before, status: cell.to, version: 2, ...closedStamp(cell.to), ...(cell.stamp ? { [cell.stamp]: NOWISH } : {}) });
      expect(await outbox(t)).toEqual(cell.notify ? [outRow(id, 2, cell.notify[0], ids[cell.notify[1]])] : []);
      expect(rows).toEqual([allowRow(ids[role], ACTION[action], id)]);
    }
    expect(await rowsFor(t, "loans.auto_decline")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("loans.request", () => {
  it("creates a requested loan with the lender denormalized, notifies the lender and audits the new id", async () => {
    const { t, ids, toolId } = await setup();
    const id = await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-14");
    expect(await getLoan(t, id)).toEqual({
      ...META,
      _id: id,
      toolId,
      lenderId: ids.lender,
      borrowerId: ids.borrower,
      startDate: "2026-12-12",
      endDate: "2026-12-14",
      status: "requested",
      version: 1,
    });
    expect(await outbox(t)).toEqual([outRow(id, 1, "request_created", ids.lender)]);
    expect(await rowsFor(t, "loans.request")).toEqual([allowRow(ids.borrower, "loans.request", id)]);
  });

  it("request on own tool returns FORBIDDEN", async () => {
    const { t, ids, toolId } = await setup();
    expect(await act(t, "lender").mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-14"))).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await allLoans(t)).toEqual([]);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.request")).toEqual([denyRow(ids.lender, "loans.request")]);
  });

  it("request with start 2026-12-09 returns INVALID_INPUT", async () => {
    const { t, ids, toolId } = await setup();
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-09", "2026-12-12"))).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await allLoans(t)).toEqual([]);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.request")).toEqual([denyRow(ids.borrower, "loans.request")]);
  });

  it.each([
    ["start today, one day", "2026-12-10", "2026-12-10", "ok"],
    ["end before start", "2026-12-12", "2026-12-11", "INVALID_INPUT"],
    ["exactly 30 days", "2026-12-10", "2027-01-08", "ok"],
    ["31 days", "2026-12-10", "2027-01-09", "INVALID_INPUT"],
    ["start exactly 90 days ahead", "2027-03-10", "2027-03-11", "ok"],
    ["start 91 days ahead", "2027-03-11", "2027-03-12", "INVALID_INPUT"],
    ["impossible date", "2027-02-29", "2027-03-01", "INVALID_INPUT"],
    ["unpadded date", "2026-12-1", "2026-12-12", "INVALID_INPUT"],
    ["empty end", "2026-12-12", "", "INVALID_INPUT"],
  ])("dates: %s (%s..%s) → %s", async (_n, s, e, expected) => {
    const { t, toolId } = await setup();
    const res = await act(t, "borrower").mutation(api.loans.request, REQ(toolId, s, e));
    if (expected === "ok") expect(res).toMatchObject({ ok: true });
    else {
      expect(res).toEqual({ ok: false, code: expected });
      expect(await allLoans(t)).toEqual([]);
    }
  });

  it("request on a missing or removed tool returns NOT_FOUND, even the owner's own removed tool", async () => {
    const { t, ids } = await setup();
    const removed = await seedTool(t, ids.lender, { removedAt: 5 });
    const gone = await seedTool(t, ids.lender);
    await t.run((ctx) => ctx.db.delete(gone));
    for (const toolId of [removed, gone]) {
      expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-14"))).toEqual({ ok: false, code: "NOT_FOUND" });
    }
    expect(await act(t, "lender").mutation(api.loans.request, REQ(removed, "2026-12-12", "2026-12-14"))).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await allLoans(t)).toEqual([]);
    expect(await rowsFor(t, "loans.request")).toEqual([
      denyRow(ids.borrower, "loans.request"),
      denyRow(ids.borrower, "loans.request"),
      denyRow(ids.lender, "loans.request"),
    ]);
  });

  it("request on a suspended owner's tool returns NOT_FOUND", async () => {
    const { t, ids, toolId } = await setup();
    await setSuspended(t, ids.lender, 5);
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-14"))).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await allLoans(t)).toEqual([]);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.request")).toEqual([denyRow(ids.borrower, "loans.request")]);
    // Unsuspending makes the tool visible again.
    await setSuspended(t, ids.lender, undefined);
    await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-14");
  });

  it("duplicate overlapping request by same borrower returns CONFLICT", async () => {
    const { t, ids, toolId } = await setup();
    const first = await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-15");
    const overlapping = [
      ["2026-12-12", "2026-12-15"], // double-submit
      ["2026-12-15", "2026-12-17"], // touches its end (inclusive)
      ["2026-12-10", "2026-12-12"], // touches its start
      ["2026-12-13", "2026-12-14"], // contained
      ["2026-12-11", "2026-12-16"], // contains it
    ];
    for (const [s, e] of overlapping) {
      expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, s, e))).toEqual({ ok: false, code: "CONFLICT" });
    }
    expect((await allLoans(t)).map((l) => l._id)).toEqual([first]);
    expect(await outbox(t)).toEqual([outRow(first, 1, "request_created", ids.lender)]);
    expect(await rowsFor(t, "loans.request")).toEqual([
      allowRow(ids.borrower, "loans.request", first),
      ...overlapping.map(() => denyRow(ids.borrower, "loans.request")),
    ]);
  });

  it("adjacent requests by the same borrower are allowed", async () => {
    const { t, toolId } = await setup();
    await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-15");
    await requestOk(t, "borrower", toolId, "2026-12-16", "2026-12-18");
    await requestOk(t, "borrower", toolId, "2026-12-10", "2026-12-11");
    expect(await allLoans(t)).toHaveLength(3);
  });

  it("overlapping requests by other borrowers, or by the same borrower on another tool, are allowed", async () => {
    const { t, ids, toolId } = await setup();
    const saw = await seedTool(t, ids.lender);
    await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-15");
    await requestOk(t, "b2", toolId, "2026-12-12", "2026-12-15");
    await requestOk(t, "borrower", saw, "2026-12-12", "2026-12-15");
    expect(await allLoans(t)).toHaveLength(3);
  });

  // Only an approved loan books dates; a closed one never blocks, whoever borrowed it.
  it.each(["declined", "cancelled", "returned", "notReturned"] as const)("an overlapping %s loan does not block", async (status) => {
    const { t, ids, toolId, seed } = await setup();
    await seed(status, "2026-12-12", "2026-12-15");
    await seed(status, "2026-12-12", "2026-12-15", { borrowerId: ids.b2 });
    await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-15");
  });

  // Booked dates (spec §4.2): approve would always refuse such a request, so request refuses it up front.
  it("a request overlapping an approved loan is CONFLICT on every overlap shape, with a deny row naming that loan", async () => {
    const { t, ids, toolId, seed } = await setup();
    const held = await seed("approved", "2026-12-12", "2026-12-15", { borrowerId: ids.b2 });
    const overlapping = [
      ["2026-12-12", "2026-12-15"], // the same dates
      ["2026-12-15", "2026-12-17"], // same day as its end (inclusive)
      ["2026-12-10", "2026-12-12"], // same day as its start
      ["2026-12-13", "2026-12-14"], // contained
      ["2026-12-11", "2026-12-16"], // contains it
      ["2026-12-12", "2026-12-12"], // one day, its first
      ["2026-12-15", "2026-12-15"], // one day, its last
    ];
    for (const [s, e] of overlapping) {
      expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, s, e))).toEqual({ ok: false, code: "CONFLICT" });
    }
    expect((await allLoans(t)).map((l) => l._id)).toEqual([held]);
    expect(await outbox(t)).toEqual([]);
    const rows = await rowsFor(t, "loans.request");
    expect(rows).toEqual(overlapping.map(() => denyRow(ids.borrower, "loans.request")));
    for (const r of rows) expect(r.reason).toContain(held);
  });

  it("the borrower's own approved loan blocks a re-request over its dates too (CONFLICT)", async () => {
    const { t, toolId, seed } = await setup();
    const held = await seed("approved", "2026-12-12", "2026-12-15");
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-15"))).toEqual({ ok: false, code: "CONFLICT" });
    expect((await allLoans(t)).map((l) => l._id)).toEqual([held]);
    expect(await outbox(t)).toEqual([]);
  });

  it("dates adjacent to an approved loan, and the same dates on another tool, are allowed", async () => {
    const { t, ids, toolId, seed } = await setup();
    await seed("approved", "2026-12-12", "2026-12-15", { borrowerId: ids.b2 });
    const saw = await seedTool(t, ids.lender);
    await requestOk(t, "borrower", toolId, "2026-12-10", "2026-12-11"); // ends the day before it starts
    await requestOk(t, "borrower", toolId, "2026-12-16", "2026-12-18"); // starts the day after it ends
    await requestOk(t, "borrower", saw, "2026-12-12", "2026-12-15");
  });

  it("dates free up once the approved loan is returned or cancelled", async () => {
    const { t, ids, toolId, seed } = await setup();
    const onLoan = await seed("approved", "2026-12-08", "2026-12-12", { borrowerId: ids.b2 });
    const upcoming = await seed("approved", "2026-12-20", "2026-12-22", { borrowerId: ids.b3 });
    for (const [s, e] of [["2026-12-11", "2026-12-13"], ["2026-12-21", "2026-12-21"]]) {
      expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, s, e))).toEqual({ ok: false, code: "CONFLICT" });
    }
    expect(await run(t, "lender", "markReturned", onLoan)).toEqual({ ok: true, data: null });
    expect(await run(t, "b3", "cancel", upcoming)).toEqual({ ok: true, data: null });
    await requestOk(t, "borrower", toolId, "2026-12-11", "2026-12-13");
    await requestOk(t, "borrower", toolId, "2026-12-21", "2026-12-21");
  });

  it("the validator rejects smuggled fields and bad ids; nothing is stored", async () => {
    const { t, ids, toolId } = await setup();
    const base = REQ(toolId, "2026-12-12", "2026-12-14");
    for (const extra of [{ borrowerId: ids.b2 }, { lenderId: ids.b2 }, { status: "approved" }, { version: 9 }]) {
      await expect(act(t, "borrower").mutation(api.loans.request, { ...base, ...extra } as never)).rejects.toThrow();
    }
    await expect(act(t, "borrower").mutation(api.loans.request, { ...base, toolId: "nope" } as never)).rejects.toThrow();
    await expect(act(t, "borrower").mutation(api.loans.request, { ...base, startDate: 5 } as never)).rejects.toThrow();
    expect(await allLoans(t)).toEqual([]);
  });

  it("anonymous: UNAUTHENTICATED, no audit row; suspended borrower: ACCOUNT_SUSPENDED with a deny row", async () => {
    const { t, ids, toolId } = await setup();
    expect(await t.mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-14"))).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await rowsFor(t, "loans.request")).toEqual([]);
    await setSuspended(t, ids.borrower, 5);
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-12", "2026-12-14"))).toEqual({
      ok: false,
      code: "ACCOUNT_SUSPENDED",
    });
    expect(await rowsFor(t, "loans.request")).toEqual([denyRow(ids.borrower, "loans.request")]);
    expect(await allLoans(t)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("loans.approve", () => {
  it("approve auto-declines overlapping requests and notifies", async () => {
    const { t, ids, toolId } = await setup();
    const a = await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-15");
    const b = await requestOk(t, "b2", toolId, "2026-12-14", "2026-12-18");
    expect(await run(t, "lender", "approve", a)).toEqual({ ok: true, data: { autoDeclined: 1 } });
    expect(await getLoan(t, a)).toMatchObject({ status: "approved", version: 2, decidedAt: NOWISH });
    expect(await getLoan(t, b)).toMatchObject({ status: "declined", version: 2, decidedAt: NOWISH });
    const rows = await outbox(t);
    const expected = [
      outRow(a, 1, "request_created", ids.lender),
      outRow(b, 1, "request_created", ids.lender),
      outRow(a, 2, "request_approved", ids.borrower),
      outRow(b, 2, "request_auto_declined", ids.b2),
    ];
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
    expect(rows.filter((r) => r.kind === "request_approved")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "request_auto_declined")).toHaveLength(1);
    expect(new Set(rows.map((r) => r.eventKey)).size).toBe(rows.length);
    const approveRows = await rowsFor(t, "loans.approve");
    expect(approveRows).toEqual([allowRow(ids.lender, "loans.approve", a)]);
    expect(await rowsFor(t, "loans.auto_decline")).toEqual([autoDeclineRow(ids.lender, b, a, approveRows[0].requestId)]);
  });

  it("auto-decline edges: touching, contained and containing requests are declined and each borrower notified; adjacent, other-tool and closed loans are untouched", async () => {
    const { t, ids, seed } = await setup();
    const saw = await seedTool(t, ids.lender);
    const a = await seed("requested", "2026-12-12", "2026-12-15");
    const declined = {
      touchStart: await seed("requested", "2026-12-10", "2026-12-12", { borrowerId: ids.b2 }),
      touchEnd: await seed("requested", "2026-12-15", "2026-12-20", { borrowerId: ids.b3 }),
      inside: await seed("requested", "2026-12-13", "2026-12-14", { borrowerId: ids.stranger }),
      around: await seed("requested", "2026-12-11", "2026-12-16", { borrowerId: ids.admin }),
    };
    const untouched = [
      await seed("requested", "2026-12-10", "2026-12-11", { borrowerId: ids.b2 }), // ends the day before
      await seed("requested", "2026-12-16", "2026-12-18", { borrowerId: ids.b3 }), // starts the day after
      await seed("requested", "2026-12-12", "2026-12-15", { borrowerId: ids.b2, toolId: saw }), // another tool
      await seed("cancelled", "2026-12-12", "2026-12-15", { borrowerId: ids.b3 }),
      await seed("declined", "2026-12-12", "2026-12-15", { borrowerId: ids.stranger }),
    ];
    const before = await Promise.all(untouched.map((id) => getLoan(t, id)));

    expect(await run(t, "lender", "approve", a)).toEqual({ ok: true, data: { autoDeclined: 4 } });

    for (const id of Object.values(declined)) expect(await getLoan(t, id)).toMatchObject({ status: "declined", version: 2, decidedAt: NOWISH });
    expect(await Promise.all(untouched.map((id) => getLoan(t, id)))).toEqual(before);
    const expected = [
      outRow(a, 2, "request_approved", ids.borrower),
      outRow(declined.touchStart, 2, "request_auto_declined", ids.b2),
      outRow(declined.touchEnd, 2, "request_auto_declined", ids.b3),
      outRow(declined.inside, 2, "request_auto_declined", ids.stranger),
      outRow(declined.around, 2, "request_auto_declined", ids.admin),
    ];
    const rows = await outbox(t);
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
    const approveRows = await rowsFor(t, "loans.approve");
    expect(approveRows).toEqual([allowRow(ids.lender, "loans.approve", a)]);
    const audited = await rowsFor(t, "loans.auto_decline");
    expect(audited).toHaveLength(4);
    expect(audited).toEqual(
      expect.arrayContaining(Object.values(declined).map((id) => autoDeclineRow(ids.lender, id, a, approveRows[0].requestId))),
    );
  });

  // Defense in depth (spec §4.8 cascades can race or be missed): the rule must hold at the point of decision.
  it.each([
    ["the tool is soft-removed", "tool is removed"],
    ["the tool is purged", "tool is removed"],
    ["the tool's owner is suspended", "tool owner is suspended"],
    ["the borrower is suspended", "borrower account is inactive"],
    ["the borrower is anonymized", "borrower account is inactive"],
    ["the borrower row is gone", "borrower account is inactive"],
  ])("approve when %s returns CONFLICT; nothing is written", async (state, why) => {
    const { t, ids, toolId, seed } = await setup();
    // Normally the owner is the lender, whom getCaller already refuses while suspended (tested above). To reach the
    // check itself, this case puts the loan on a tool owned by a suspended third user.
    const onTool = state === "the tool's owner is suspended" ? await seedTool(t, ids.b3) : toolId;
    const id = await seed("requested", "2026-12-12", "2026-12-14", { toolId: onTool });
    const rival = await seed("requested", "2026-12-13", "2026-12-15", { toolId: onTool, borrowerId: ids.b2 });
    if (state === "the tool is soft-removed") await t.run((ctx) => ctx.db.patch(toolId, { removedAt: 5 }));
    if (state === "the tool is purged") await t.run((ctx) => ctx.db.delete(toolId));
    if (state === "the tool's owner is suspended") await setSuspended(t, ids.b3, 5);
    if (state === "the borrower is suspended") await setSuspended(t, ids.borrower, 5);
    if (state === "the borrower is anonymized") await t.run((ctx) => ctx.db.patch(ids.borrower, { anonymizedAt: 5 }));
    if (state === "the borrower row is gone") await t.run((ctx) => ctx.db.delete(ids.borrower));
    const before = await Promise.all([getLoan(t, id), getLoan(t, rival)]);

    expect(await run(t, "lender", "approve", id)).toEqual({ ok: false, code: "CONFLICT" });

    expect(await Promise.all([getLoan(t, id), getLoan(t, rival)])).toEqual(before);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual([{ ...denyRow(ids.lender, "loans.approve"), reason: `loan ${id}: ${why}` }]);
    expect(await rowsFor(t, "loans.auto_decline")).toEqual([]);
  });

  it("a healthy borrower and an active owner still approve (control for the re-checks)", async () => {
    const { t, ids, seed } = await setup();
    await setSuspended(t, ids.b2, 5); // an unrelated suspended user changes nothing
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it("approve on non-requested loan returns CONFLICT", async () => {
    const { t, ids, seed } = await setup();
    for (const status of ["approved", "declined", "cancelled", "returned", "notReturned"] as const) {
      const id = await seed(status, "2026-12-20", "2026-12-22");
      const before = await getLoan(t, id);
      expect(await run(t, "lender", "approve", id)).toEqual({ ok: false, code: "CONFLICT" });
      expect(await getLoan(t, id)).toEqual(before);
    }
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual(Array(5).fill(denyRow(ids.lender, "loans.approve")));
  });

  it("approve blocked by overdue unreturned loan", async () => {
    const { t, ids, seed } = await setup();
    const old = await seed("approved", "2026-12-01", "2026-12-08", { borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-20", "2026-12-22");
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, req)).toMatchObject({ status: "requested", version: 1 });
    expect(await outbox(t)).toEqual([]);
    expect(await run(t, "lender", "markNotReturned", old)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: true, data: { autoDeclined: 0 } });
    expect(await getLoan(t, req)).toMatchObject({ status: "approved", version: 2 });
  });

  it("marking the overdue loan returned also unblocks approval", async () => {
    const { t, ids, seed } = await setup();
    const old = await seed("approved", "2026-12-01", "2026-12-08", { borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-20", "2026-12-22");
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await run(t, "lender", "markReturned", old)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it.each([
    ["ending today (not overdue)", "2026-12-10", "ok"],
    ["ending yesterday (overdue)", "2026-12-09", "CONFLICT"],
  ])("an approved loan %s on the same tool → %s", async (_n, end, expected) => {
    const { t, ids, seed } = await setup();
    await seed("approved", "2026-12-05", end, { borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", req)).toEqual(expected === "ok" ? { ok: true, data: { autoDeclined: 0 } } : { ok: false, code: "CONFLICT" });
  });

  it("closed loans and stale requests that ended in the past never block approval", async () => {
    const { t, ids, seed } = await setup();
    for (const status of ["returned", "notReturned", "cancelled", "declined", "requested"] as const) {
      await seed(status, "2026-12-01", "2026-12-05", { borrowerId: ids.b2 });
    }
    const req = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it("an overdue loan on another tool does not block", async () => {
    const { t, ids, seed } = await setup();
    const saw = await seedTool(t, ids.lender);
    await seed("approved", "2026-12-01", "2026-12-05", { toolId: saw, borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it.each([
    ["touching the request's start", "2026-12-10", "2026-12-12", "CONFLICT"],
    ["touching the request's end", "2026-12-14", "2026-12-20", "CONFLICT"],
    ["containing the request", "2026-12-11", "2026-12-20", "CONFLICT"],
    ["inside the request", "2026-12-13", "2026-12-13", "CONFLICT"],
    ["ending the day before", "2026-12-10", "2026-12-11", "ok"],
    ["starting the day after", "2026-12-15", "2026-12-20", "ok"],
  ])("an approved loan %s (%s..%s) → %s", async (_n, s, e, expected) => {
    const { t, ids, seed } = await setup();
    await seed("approved", s, e, { borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-12", "2026-12-14");
    const before = await getLoan(t, req);
    const res = await run(t, "lender", "approve", req);
    if (expected === "ok") {
      expect(res).toEqual({ ok: true, data: { autoDeclined: 0 } });
    } else {
      expect(res).toEqual({ ok: false, code: "CONFLICT" });
      expect(await getLoan(t, req)).toEqual(before);
      expect(await outbox(t)).toEqual([]);
    }
  });

  it("an approved loan on another tool with the same dates does not block", async () => {
    const { t, ids, seed } = await setup();
    const saw = await seedTool(t, ids.lender);
    await seed("approved", "2026-12-12", "2026-12-14", { toolId: saw, borrowerId: ids.b2 });
    const req = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", req)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it("approve with stale start date returns CONFLICT", async () => {
    const { t, ids, seed } = await setup();
    const stale = await seed("requested", "2026-12-09", "2026-12-12");
    const before = await getLoan(t, stale);
    expect(await run(t, "lender", "approve", stale)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, stale)).toEqual(before);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.lender, "loans.approve")]);
  });

  it("a request starting today can still be approved", async () => {
    const { t, seed } = await setup();
    const id = await seed("requested", "2026-12-10", "2026-12-12");
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: true, data: { autoDeclined: 0 } });
  });

  it("suspended lender approve returns ACCOUNT_SUSPENDED with deny audit", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    const before = await getLoan(t, id);
    await setSuspended(t, ids.lender, 5);
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect(await getLoan(t, id)).toEqual(before);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.lender, "loans.approve")]);
  });

  it("non-party approve returns NOT_FOUND with deny audit", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    const before = await getLoan(t, id);
    expect(await run(t, "stranger", "approve", id)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await run(t, "admin", "approve", id)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await getLoan(t, id)).toEqual(before);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.stranger, "loans.approve"), denyRow(ids.admin, "loans.approve")]);
  });

  it("borrower approve returns FORBIDDEN", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    const before = await getLoan(t, id);
    expect(await run(t, "borrower", "approve", id)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await getLoan(t, id)).toEqual(before);
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.borrower, "loans.approve")]);
  });

  it("double approve: the second returns CONFLICT and enqueues nothing more", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: true, data: { autoDeclined: 0 } });
    const after = await getLoan(t, id);
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, id)).toEqual(after);
    expect(await outbox(t)).toEqual([outRow(id, 2, "request_approved", ids.borrower)]);
  });

  it("a deleted loan id returns NOT_FOUND with a deny row", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    await t.run((ctx) => ctx.db.delete(id));
    expect(await run(t, "lender", "approve", id)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await rowsFor(t, "loans.approve")).toEqual([denyRow(ids.lender, "loans.approve")]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("loans.cancel", () => {
  it("borrower can cancel approved loan before start; CONFLICT on start day", async () => {
    const { t, ids, seed } = await setup();
    const tomorrow = await seed("approved", "2026-12-11", "2026-12-13");
    const startsToday = await seed("approved", "2026-12-10", "2026-12-13");
    expect(await run(t, "borrower", "cancel", tomorrow)).toEqual({ ok: true, data: null });
    expect(await getLoan(t, tomorrow)).toMatchObject({ status: "cancelled", version: 2 });
    const before = await getLoan(t, startsToday);
    expect(await run(t, "borrower", "cancel", startsToday)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, startsToday)).toEqual(before);
    expect(await outbox(t)).toEqual([outRow(tomorrow, 2, "loan_cancelled", ids.lender)]);
    expect(await rowsFor(t, "loans.cancel")).toEqual([allowRow(ids.borrower, "loans.cancel", tomorrow), denyRow(ids.borrower, "loans.cancel")]);
  });

  it("lender can cancel approved loan before start (borrower notified); CONFLICT on start day and once started", async () => {
    const { t, ids, seed } = await setup();
    const tomorrow = await seed("approved", "2026-12-11", "2026-12-13");
    const startsToday = await seed("approved", "2026-12-10", "2026-12-13");
    const started = await seed("approved", "2026-12-09", "2026-12-13");
    expect(await run(t, "lender", "cancel", tomorrow)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "cancel", startsToday)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await run(t, "lender", "cancel", started)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await outbox(t)).toEqual([outRow(tomorrow, 2, "loan_cancelled", ids.borrower)]);
  });

  it("borrower may cancel a requested loan even after its start date passed; the lender gets request_cancelled", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-05", "2026-12-08");
    expect(await run(t, "borrower", "cancel", id)).toEqual({ ok: true, data: null });
    expect(await outbox(t)).toEqual([outRow(id, 2, "request_cancelled", ids.lender)]);
  });

  it("stale-state actions resolve to CONFLICT results and never throw", async () => {
    const { t, seed } = await setup();
    const a = await seed("requested", "2026-12-12", "2026-12-14");
    expect(await run(t, "borrower", "cancel", a)).toEqual({ ok: true, data: null });
    await expect(run(t, "lender", "approve", a)).resolves.toEqual({ ok: false, code: "CONFLICT" });
    await expect(run(t, "lender", "decline", a)).resolves.toEqual({ ok: false, code: "CONFLICT" });
    await expect(run(t, "borrower", "cancel", a)).resolves.toEqual({ ok: false, code: "CONFLICT" });

    const b = await seed("requested", "2026-12-16", "2026-12-18");
    expect(await run(t, "lender", "decline", b)).toEqual({ ok: true, data: null });
    await expect(run(t, "borrower", "cancel", b)).resolves.toEqual({ ok: false, code: "CONFLICT" });
    await expect(run(t, "lender", "approve", b)).resolves.toEqual({ ok: false, code: "CONFLICT" });

    const c = await seed("approved", "2026-12-01", "2026-12-05");
    expect(await run(t, "lender", "markReturned", c)).toEqual({ ok: true, data: null });
    await expect(run(t, "lender", "markNotReturned", c)).resolves.toEqual({ ok: false, code: "CONFLICT" });
    await expect(run(t, "lender", "markReturned", c)).resolves.toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, c)).toMatchObject({ status: "returned", version: 2 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("loans.decline", () => {
  it("decline notifies the borrower; a request whose start passed can still be declined; a second decline is CONFLICT", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("requested", "2026-12-05", "2026-12-08");
    expect(await run(t, "lender", "decline", id)).toEqual({ ok: true, data: null });
    expect(await getLoan(t, id)).toMatchObject({ status: "declined", version: 2, decidedAt: NOWISH });
    expect(await run(t, "lender", "decline", id)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await outbox(t)).toEqual([outRow(id, 2, "request_declined", ids.borrower)]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("loans.markReturned / markNotReturned", () => {
  it("markReturned before startDate returns CONFLICT", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("approved", "2026-12-11", "2026-12-13");
    const before = await getLoan(t, id);
    expect(await run(t, "lender", "markReturned", id)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, id)).toEqual(before);
    expect(await rowsFor(t, "loans.returned")).toEqual([denyRow(ids.lender, "loans.returned")]);
  });

  it("markReturned works on the start day and on an overdue loan, notifies nobody, and only once", async () => {
    const { t, seed } = await setup();
    const startsToday = await seed("approved", "2026-12-10", "2026-12-12");
    const overdue = await seed("approved", "2026-12-01", "2026-12-05");
    for (const id of [startsToday, overdue]) {
      expect(await run(t, "lender", "markReturned", id)).toEqual({ ok: true, data: null });
      expect(await getLoan(t, id)).toMatchObject({ status: "returned", version: 2, returnedAt: NOWISH });
    }
    const after = await getLoan(t, overdue);
    vi.setSystemTime(Date.UTC(2026, 11, 11, 12));
    expect(await run(t, "lender", "markReturned", overdue)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, overdue)).toEqual(after);
    expect(await outbox(t)).toEqual([]);
  });

  it("markNotReturned when endDate == today returns CONFLICT; endDate yesterday ok", async () => {
    const { t, ids, seed } = await setup();
    const endsToday = await seed("approved", "2026-12-05", "2026-12-10");
    const endedYesterday = await seed("approved", "2026-12-05", "2026-12-09");
    const before = await getLoan(t, endsToday);
    expect(await run(t, "lender", "markNotReturned", endsToday)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, endsToday)).toEqual(before);
    expect(await run(t, "lender", "markNotReturned", endedYesterday)).toEqual({ ok: true, data: null });
    const closed = (await getLoan(t, endedYesterday))!;
    expect(closed).toMatchObject({ status: "notReturned", version: 2 });
    expect(closed.returnedAt).toBeUndefined();
    expect(await outbox(t)).toEqual([]);
    expect(await rowsFor(t, "loans.not_returned")).toEqual([
      denyRow(ids.lender, "loans.not_returned"),
      allowRow(ids.lender, "loans.not_returned", endedYesterday),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The lender's cleanup paths must stay open whatever happened to the borrower or the tool: spec §4.8 (in-progress
// loans of a suspended or anonymized user stay open) and §4.5 (in-progress loans on an admin-removed tool stay open).
// Only approve re-checks party and tool state; these pin that the closing actions do not.
const CLOSE: { action: Action; from: Status; dates: [string, string]; to: Status; stamp?: "decidedAt" | "returnedAt"; notify?: NotificationKind }[] = [
  { action: "decline", from: "requested", dates: ["2026-12-12", "2026-12-14"], to: "declined", stamp: "decidedAt", notify: "request_declined" },
  { action: "markReturned", from: "approved", dates: ["2026-12-07", "2026-12-13"], to: "returned", stamp: "returnedAt" },
  { action: "markNotReturned", from: "approved", dates: ["2026-12-01", "2026-12-07"], to: "notReturned" },
];

async function expectClosed(t: T, ids: Record<P, Id<"users">>, id: Id<"loans">, before: Doc<"loans">, c: (typeof CLOSE)[number]) {
  expect(await run(t, "lender", c.action, id)).toEqual({ ok: true, data: null });
  expect(await getLoan(t, id)).toEqual({ ...before, status: c.to, version: 2, ...closedStamp(c.to), ...(c.stamp ? { [c.stamp]: NOWISH } : {}) });
  // The outbox row is still enqueued for an inactive borrower; Layer 2 delivery marks it skipped (spec §6.2).
  expect(await outbox(t)).toEqual(c.notify ? [outRow(id, 2, c.notify, ids.borrower)] : []);
  expect(await rowsFor(t, ACTION[c.action])).toEqual([allowRow(ids.lender, ACTION[c.action], id)]);
}

describe("closing paths stay open (spec §4.5, §4.8)", () => {
  it.each(CLOSE.flatMap((c) => (["suspended", "anonymized"] as const).map((state) => ({ ...c, state }))))(
    "$action still works when the borrower is $state",
    async (c) => {
      const { t, ids, seed } = await setup();
      const id = await seed(c.from, ...c.dates);
      await t.run((ctx) => ctx.db.patch(ids.borrower, c.state === "suspended" ? { suspendedAt: 5 } : { anonymizedAt: 5, displayName: undefined, email: undefined }));
      await expectClosed(t, ids, id, (await getLoan(t, id))!, c);
    },
  );

  it.each(CLOSE.filter((c) => c.action !== "decline"))("$action still works on a soft-removed tool", async (c) => {
    const { t, ids, toolId, seed } = await setup();
    const id = await seed(c.from, ...c.dates);
    await t.run((ctx) => ctx.db.patch(toolId, { removedAt: 5, removedBy: ids.admin, removalReason: "admin" }));
    await expectClosed(t, ids, id, (await getLoan(t, id))!, c);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("outbox", () => {
  it("enqueueNotification is idempotent on eventKey and stores references only", async () => {
    const { t, ids, seed } = await setup();
    const loanId = await seed("requested", "2026-12-12", "2026-12-14");
    const n = { loanId, version: 3, kind: "request_approved" as const, recipientId: ids.borrower, now: 777 };
    await t.run((ctx) => enqueueNotification(ctx.db, n));
    await t.run((ctx) => enqueueNotification(ctx.db, { ...n, kind: "request_declined", now: 999 })); // same key: no-op
    expect(await outbox(t)).toEqual([
      {
        ...META,
        eventKey: `${loanId}:v3:${ids.borrower}`,
        kind: "request_approved",
        loanId,
        recipientId: ids.borrower,
        status: "pending",
        attempts: 0,
        nextAttemptAt: 777,
      },
    ]);
    await t.run((ctx) => enqueueNotification(ctx.db, { ...n, version: 4 }));
    await t.run((ctx) => enqueueNotification(ctx.db, { ...n, recipientId: ids.lender }));
    expect((await outbox(t)).map((r) => r.eventKey)).toEqual([`${loanId}:v3:${ids.borrower}`, `${loanId}:v4:${ids.borrower}`, `${loanId}:v3:${ids.lender}`]);
  });

  it("a whole lifecycle leaves unique eventKeys and no email or name in the outbox", async () => {
    const { t, toolId } = await setup();
    const a = await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-14");
    await requestOk(t, "b2", toolId, "2026-12-13", "2026-12-15");
    const c = await requestOk(t, "b3", toolId, "2026-12-20", "2026-12-22");
    expect(await run(t, "lender", "approve", a)).toEqual({ ok: true, data: { autoDeclined: 1 } });
    expect(await run(t, "borrower", "cancel", a)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "decline", c)).toEqual({ ok: true, data: null });
    const rows = await outbox(t);
    expect(rows.map((r) => r.kind).sort()).toEqual(
      ["loan_cancelled", "request_approved", "request_auto_declined", "request_created", "request_created", "request_created", "request_declined"].sort(),
    );
    expect(new Set(rows.map((r) => r.eventKey)).size).toBe(rows.length);
    const dump = JSON.stringify(rows);
    for (const who of Object.values(PEOPLE)) {
      expect(dump).not.toContain(who.email);
      expect(dump).not.toContain(who.name);
    }
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(["_creationTime", "_id", "attempts", "eventKey", "kind", "loanId", "nextAttemptAt", "recipientId", "status"]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("views: myRequests and incoming", () => {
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

  it("each view lists only the caller's side, newest first, as exact LoanDtos", async () => {
    const { t, ids, toolId, seed } = await setup();
    await t.run((ctx) => ctx.db.patch(ids.lender, { trustedLender: true }));
    const saw = await seedTool(t, ids.b2, { name: "Saw" });
    const l1 = await seed("requested", "2026-12-12", "2026-12-14");
    const l2 = await seed("approved", "2026-12-11", "2026-12-12", { toolId: saw, lenderId: ids.b2 });
    const l3 = await seed("approved", "2026-12-15", "2026-12-16", { borrowerId: ids.b3 });
    const dto = (id: Id<"loans">, tool: [Id<"tools">, string], cp: [string, boolean], s: string, e: string, status: Status, phase: string | null) => ({
      id,
      tool: { id: tool[0], name: tool[1] },
      counterparty: { displayName: cp[0], trustedLender: cp[1] },
      startDate: s,
      endDate: e,
      status,
      phase,
      activity: [], // no automation events seeded; the "activity (F-12)" block covers it
    });
    const mine = await act(t, "borrower").query(api.loans.myRequests, page(10));
    expect(mine.isDone).toBe(true);
    expect(mine.page).toEqual([
      dto(l2, [saw, "Saw"], ["Bea Two", false], "2026-12-11", "2026-12-12", "approved", "upcoming"),
      dto(l1, [toolId, "Drill"], ["Olive Owner", true], "2026-12-12", "2026-12-14", "requested", null),
    ]);
    const incoming = (await act(t, "lender").query(api.loans.incoming, page(10))).page;
    expect(incoming).toEqual([
      dto(l3, [toolId, "Drill"], ["Cal Three", false], "2026-12-15", "2026-12-16", "approved", "upcoming"),
      dto(l1, [toolId, "Drill"], ["Oscar Other", false], "2026-12-12", "2026-12-14", "requested", null),
    ]);
    expect((await act(t, "lender").query(api.loans.myRequests, page(10))).page).toEqual([]);
    expect((await act(t, "borrower").query(api.loans.incoming, page(10))).page).toEqual([]);
    for (const p of ["stranger", "admin"] as const) {
      expect((await act(t, p).query(api.loans.myRequests, page(10))).page).toEqual([]);
      expect((await act(t, p).query(api.loans.incoming, page(10))).page).toEqual([]);
    }
  });

  it("myRequests and incoming never expose email", async () => {
    const { t, ids, seed } = await setup();
    await seed("requested", "2026-12-12", "2026-12-14");
    await seed("approved", "2026-12-01", "2026-12-05", { borrowerId: ids.b2 });
    const views = [
      await act(t, "borrower").query(api.loans.myRequests, page(10)),
      await act(t, "b2").query(api.loans.myRequests, page(10)),
      await act(t, "lender").query(api.loans.incoming, page(10)),
    ];
    expect(views.map((v) => v.page.length)).toEqual([1, 1, 2]);
    const { keys, values } = strings(views);
    expect(keys).not.toContain("email");
    for (const who of Object.values(PEOPLE)) expect(values.some((v) => v.includes(who.email))).toBe(false);
  });

  it("counterparty is 'deleted user' when anonymized (even if a name lingers) and 'Neighbor' when the name is missing", async () => {
    const { t, ids, seed } = await setup();
    await seed("requested", "2026-12-12", "2026-12-14", { borrowerId: ids.b2 });
    await seed("requested", "2026-12-16", "2026-12-18");
    await t.run((ctx) => ctx.db.patch(ids.b2, { anonymizedAt: 5, trustedLender: true })); // displayName still set
    await t.run((ctx) => ctx.db.patch(ids.lender, { displayName: undefined }));
    const incoming = (await act(t, "lender").query(api.loans.incoming, page(10))).page;
    expect(incoming.map((l) => l.counterparty)).toEqual([
      { displayName: "Oscar Other", trustedLender: false },
      { displayName: "deleted user", trustedLender: false },
    ]);
    expect((await act(t, "borrower").query(api.loans.myRequests, page(10))).page[0].counterparty).toEqual({ displayName: "Neighbor", trustedLender: false });
  });

  it("phase is overdue for approved loan with past endDate", async () => {
    const { t, seed } = await setup();
    await seed("approved", "2026-12-01", "2026-12-09");
    expect((await act(t, "borrower").query(api.loans.myRequests, page(10))).page[0].phase).toBe("overdue");
  });

  it("phase: upcoming, on_loan from the start day through the end day, overdue after it, null unless approved", async () => {
    const { t, seed } = await setup();
    const cases: [Status, string, string, string | null][] = [
      ["approved", "2026-12-11", "2026-12-12", "upcoming"],
      ["approved", "2026-12-10", "2026-12-12", "on_loan"],
      ["approved", "2026-12-05", "2026-12-10", "on_loan"],
      ["approved", "2026-12-05", "2026-12-09", "overdue"],
      ["requested", "2026-12-01", "2026-12-03", null],
      ["returned", "2026-12-01", "2026-12-03", null],
      ["notReturned", "2026-12-01", "2026-12-03", null],
      ["cancelled", "2026-12-11", "2026-12-12", null],
      ["declined", "2026-12-10", "2026-12-12", null],
    ];
    const want = new Map<string, string | null>();
    for (const [status, s, e, phase] of cases) want.set(await seed(status, s, e), phase);
    const got = (await act(t, "borrower").query(api.loans.myRequests, page(50))).page;
    expect(new Map(got.map((l) => [l.id as string, l.phase]))).toEqual(want);
  });

  it("a soft-removed tool keeps its name; a purged tool shows a placeholder instead of failing", async () => {
    const { t, ids, toolId, seed } = await setup();
    const gone = await seedTool(t, ids.lender, { name: "Gone" });
    await seed("returned", "2026-12-01", "2026-12-03", { toolId: gone });
    await seed("returned", "2026-12-01", "2026-12-03");
    await t.run((ctx) => ctx.db.patch(toolId, { removedAt: 5 }));
    await t.run((ctx) => ctx.db.delete(gone));
    expect((await act(t, "borrower").query(api.loans.myRequests, page(10))).page.map((l) => l.tool.name)).toEqual(["Drill", "removed tool"]);
  });

  it("page size is clamped to 1..50; unknown args are rejected", async () => {
    const { t, seed } = await setup();
    for (let i = 0; i < 52; i++) await seed("returned", "2026-11-01", "2026-11-02");
    const big = await act(t, "borrower").query(api.loans.myRequests, page(500));
    expect(big.page).toHaveLength(50);
    expect(big.isDone).toBe(false);
    expect((await act(t, "borrower").query(api.loans.myRequests, page(0))).page).toHaveLength(1);
    expect((await act(t, "lender").query(api.loans.incoming, page(500))).page).toHaveLength(50);
    expect((await act(t, "lender").query(api.loans.incoming, page(0))).page).toHaveLength(1);
    await expect(act(t, "borrower").query(api.loans.myRequests, { ...page(5), borrowerId: "x" } as never)).rejects.toThrow();
    await expect(act(t, "lender").query(api.loans.incoming, { ...page(5), lenderId: "x" } as never)).rejects.toThrow();
  });

  it("anonymous, unprovisioned and suspended callers are denied", async () => {
    const { t, ids } = await setup();
    for (const fn of [api.loans.myRequests, api.loans.incoming]) {
      expect(await denyCode(t.query(fn, page(5)))).toEqual({ code: "UNAUTHENTICATED" });
      expect(await denyCode(t.withIdentity({ subject: "ghost", sts: "active", sid: "sess_ghost" }).query(fn, page(5)))).toEqual({ code: "NOT_PROVISIONED" });
    }
    await setSuspended(t, ids.borrower, 5);
    expect(await denyCode(act(t, "borrower").query(api.loans.myRequests, page(5)))).toEqual({ code: "ACCOUNT_SUSPENDED" });
    expect(await denyCode(act(t, "borrower").query(api.loans.incoming, page(5)))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// F-12: each loan row's automation activity. Parties see only the party-safe kinds, newest first, at most 5, kind and
// time only (ASVS 8.2.3 projection; 14.2.6: never a detail, never an email).
describe("views: activity (F-12)", () => {
  const FAILURE_KINDS = ["notification_dead", "notification_skipped", "reminder_failed", "escalation_skipped", "n8n_error", "overdue_capped", "n8n_auth_failures"];
  // Inserted in order, so _creationTime (the by_loan order) and `at` rise together, as they do in production.
  const addEvents = (t: T, loanId: Id<"loans"> | undefined, events: [kind: string, at: number][], detail = "seeded") =>
    t.run(async (ctx) => {
      for (const [kind, at] of events) await ctx.db.insert("automationEvents", { ...(loanId ? { loanId } : {}), kind, source: "convex", detail, at });
    });
  const activityOf = async (t: T, p: P, loanId: Id<"loans">) => {
    const view = p === "lender" ? api.loans.incoming : api.loans.myRequests;
    return (await act(t, p).query(view, page(50))).page.find((l) => l.id === loanId)?.activity;
  };
  // Both parties see the same activity: it is the loan's, not the caller's.
  const bothSee = async (t: T, loanId: Id<"loans">) => {
    const [lender, borrower] = [await activityOf(t, "lender", loanId), await activityOf(t, "borrower", loanId)];
    expect(lender).toEqual(borrower);
    return lender;
  };

  it("is empty when the loan has no events, even with events on another loan and loan-less events", async () => {
    const { t, seed } = await setup();
    const quiet = await seed("approved", "2026-12-12", "2026-12-14");
    const busy = await seed("requested", "2026-12-20", "2026-12-22");
    await addEvents(t, busy, [["lender_notified", 1_000]]);
    await addEvents(t, undefined, [["overdue_capped", 2_000], ["n8n_error", 3_000]]);
    expect(await bothSee(t, quiet)).toEqual([]);
    expect(await bothSee(t, busy)).toEqual([{ kind: "lender_notified", at: 1_000 }]);
  });

  it("lists the party-safe kinds newest first, with kind and at only", async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [["lender_notified", 1_000], ["borrower_notified", 2_000], ["reminder_sent", 3_000]]);
    const activity = await bothSee(t, id);
    expect(activity).toEqual([
      { kind: "reminder_sent", at: 3_000 },
      { kind: "borrower_notified", at: 2_000 },
      { kind: "lender_notified", at: 1_000 },
    ]);
    for (const a of activity!) expect(Object.keys(a).sort()).toEqual(["at", "kind"]);
  });

  it("holds at most 5: exactly 5 are all shown; a 6th drops the oldest", async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [1, 2, 3, 4, 5].map((n): [string, number] => ["reminder_sent", n * 1_000]));
    expect((await bothSee(t, id))!.map((a) => a.at)).toEqual([5_000, 4_000, 3_000, 2_000, 1_000]);
    await addEvents(t, id, [["borrower_notified", 6_000]]);
    expect((await bothSee(t, id))!.map((a) => a.at)).toEqual([6_000, 5_000, 4_000, 3_000, 2_000]);
  });

  it("never shows a failure, ops or unknown kind (an allow-list), whatever its detail", async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [["lender_notified", 1_000]]);
    // kind is v.string(): a kind written later, or a step name like reminder_claim, must not reach a party by default.
    const others = [...FAILURE_KINDS, "reminder_claim", "notified", "LENDER_NOTIFIED", "lender_notified ", ""];
    await addEvents(t, id, others.map((k, i): [string, number] => [k, 2_000 + i]), `attempts=6 lastError=http_401 ${IDENTITIES.owner.email}`);
    expect(await bothSee(t, id)).toEqual([{ kind: "lender_notified", at: 1_000 }]);
  });

  it("the kind filter runs before the 5-entry limit: 10 newer failure events can't crowd out 5 activity events", async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [1, 2, 3, 4, 5].map((n): [string, number] => ["lender_notified", n]));
    await addEvents(t, id, Array.from({ length: 10 }, (_, i): [string, number] => [FAILURE_KINDS[i % FAILURE_KINDS.length], 100 + i]));
    expect((await bothSee(t, id))!.map((a) => a.at)).toEqual([5, 4, 3, 2, 1]);
  });

  // The documented shortcut (convex/lib/dto.ts): the read is bounded to the loan's ACTIVITY_SCAN newest events.
  it(`the read is bounded: an activity event behind ${ACTIVITY_SCAN - 1} newer failure events is shown, behind ${ACTIVITY_SCAN} it is not`, async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [["reminder_sent", 1]]);
    await addEvents(t, id, Array.from({ length: ACTIVITY_SCAN - 1 }, (_, i): [string, number] => ["n8n_error", 100 + i]));
    expect(await bothSee(t, id)).toEqual([{ kind: "reminder_sent", at: 1 }]);
    await addEvents(t, id, [["n8n_error", 1_000]]);
    expect(await bothSee(t, id)).toEqual([]);
  });

  it("a non-party sees no activity: the loan is in none of their views, and the existing paths still answer NOT_FOUND", async () => {
    const { t, seed } = await setup();
    const id = await seed("requested", "2026-12-12", "2026-12-14");
    await addEvents(t, id, [["lender_notified", 1_000]]);
    for (const p of ["stranger", "admin"] as const) {
      for (const view of [api.loans.myRequests, api.loans.incoming]) expect((await act(t, p).query(view, page(50))).page).toEqual([]);
      expect(await run(t, p, "cancel", id)).toEqual({ ok: false, code: "NOT_FOUND" });
      expect(await run(t, p, "approve", id)).toEqual({ ok: false, code: "NOT_FOUND" });
    }
    expect(await bothSee(t, id)).toEqual([{ kind: "lender_notified", at: 1_000 }]); // control: the parties do see it
  });

  it("no event detail or email reaches either party's view", async () => {
    const { t, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-09");
    await addEvents(t, id, [["lender_notified", 1_000], ["borrower_notified", 2_000], ["reminder_sent", 3_000]], `DETAIL-SENTINEL ${IDENTITIES.other.email}`);
    const views = [await act(t, "borrower").query(api.loans.myRequests, page(10)), await act(t, "lender").query(api.loans.incoming, page(10))];
    expect(views.map((v) => v.page[0].activity.length)).toEqual([3, 3]);
    const json = JSON.stringify(views);
    expect(json).not.toContain("DETAIL-SENTINEL");
    expect(json).not.toContain("@");
    expect(json).not.toContain('"detail"');
    expect(json).not.toContain('"source"');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Layer 2 groundwork: closedAt (retention), the by_tool_status_end range index, stale-request duplicates.
describe("closedAt (Layer 2 retention groundwork)", () => {
  it("is set by every terminal transition and never by approve", async () => {
    const { t, ids, seed } = await setup();
    const tool2 = await seedTool(t, ids.lender);
    const closedAt = async (id: Id<"loans">) => (await getLoan(t, id))!.closedAt;

    // approve: the approved loan stays open (no closedAt); the auto-declined sibling closes (has it).
    const requested = await seed("requested", "2026-12-12", "2026-12-14");
    const sibling = await seed("requested", "2026-12-13", "2026-12-15", { borrowerId: ids.b2 });
    expect(await closedAt(requested)).toBeUndefined();
    expect(await run(t, "lender", "approve", requested)).toEqual({ ok: true, data: { autoDeclined: 1 } });
    expect(await closedAt(requested)).toBeUndefined();
    expect(await closedAt(sibling)).toEqual(NOWISH);

    // decline / cancel / returned / notReturned, each through its real mutation.
    const toDecline = await seed("requested", "2026-12-20", "2026-12-21");
    const toCancel = await seed("requested", "2026-12-22", "2026-12-23");
    const toReturn = await seed("approved", "2026-12-07", "2026-12-13");
    const toLose = await seed("approved", "2026-12-01", "2026-12-07");
    expect(await run(t, "lender", "decline", toDecline)).toEqual({ ok: true, data: null });
    expect(await run(t, "borrower", "cancel", toCancel)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "markReturned", toReturn)).toEqual({ ok: true, data: null });
    expect(await run(t, "lender", "markNotReturned", toLose)).toEqual({ ok: true, data: null });
    for (const id of [toDecline, toCancel, toReturn, toLose]) expect(await closedAt(id)).toEqual(NOWISH);

    // A cascade (admin.removeListing) goes through transition too: declines requested, cancels future approved.
    const cReq = await seed("requested", "2026-12-12", "2026-12-14", { toolId: tool2 });
    const cApp = await seed("approved", "2026-12-20", "2026-12-22", { toolId: tool2 });
    expect(await act(t, "admin").mutation(api.admin.removeListing, await minted(PEOPLE.admin.subject, "admin.tools.remove", { toolId: tool2, reason: "spam" }))).toMatchObject({ ok: true });
    expect(await getLoan(t, cReq)).toMatchObject({ status: "declined", closedAt: NOWISH });
    expect(await getLoan(t, cApp)).toMatchObject({ status: "cancelled", closedAt: NOWISH });
    // The approved loan from the top is still open.
    expect(await closedAt(requested)).toBeUndefined();
  });
});

describe("request duplicate check and stale requests", () => {
  it("request ignores the borrower's own stale request when checking duplicates", async () => {
    const { t, toolId, seed } = await setup();
    await seed("requested", "2026-12-08", "2026-12-13"); // today-2 .. today+3, same borrower
    const res = await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-11", "2026-12-12"));
    expect(res).toEqual({ ok: true, data: { id: expect.any(String) } });
  });

  it("a live (startDate == today) overlapping request of the borrower is still a duplicate", async () => {
    const { t, toolId, seed } = await setup();
    await seed("requested", "2026-12-10", "2026-12-13");
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-11", "2026-12-12"))).toEqual({ ok: false, code: "CONFLICT" });
    expect(await allLoans(t)).toHaveLength(1);
  });

  it("once the stale request is skipped, the fresh one is itself a duplicate for the next try", async () => {
    const { t, ids, toolId, seed } = await setup();
    await seed("requested", "2026-12-09", "2026-12-13", { borrowerId: ids.b2 });
    await seed("requested", "2026-12-09", "2026-12-13");
    await requestOk(t, "borrower", toolId, "2026-12-11", "2026-12-12");
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-11", "2026-12-12"))).toEqual({ ok: false, code: "CONFLICT" });
  });

  it("approve still auto-declines an overlapping stale requested loan", async () => {
    const { t, ids, seed } = await setup();
    const target = await seed("requested", "2026-12-11", "2026-12-12");
    const stale = await seed("requested", "2026-12-08", "2026-12-13", { borrowerId: ids.b2 });
    expect(await run(t, "lender", "approve", target)).toEqual({ ok: true, data: { autoDeclined: 1 } });
    expect(await getLoan(t, stale)).toMatchObject({ status: "declined" });
  });
});

describe("approved-loan overlap is inclusive at the index bound", () => {
  it("request: an approved loan with endDate === start conflicts; endDate === start-1 does not", async () => {
    const { t, ids, toolId, seed } = await setup();
    await seed("approved", "2026-12-12", "2026-12-14", { borrowerId: ids.b2 });
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-14", "2026-12-16"))).toEqual({ ok: false, code: "CONFLICT" });
    expect(await allLoans(t)).toHaveLength(1);
    await requestOk(t, "borrower", toolId, "2026-12-15", "2026-12-16");
  });

  it("approve: an approved loan with endDate === start conflicts; endDate === start-1 approves", async () => {
    const { t, ids, seed } = await setup();
    await seed("approved", "2026-12-12", "2026-12-14", { borrowerId: ids.b2 });
    const touching = await seed("requested", "2026-12-14", "2026-12-16");
    const clear = await seed("requested", "2026-12-15", "2026-12-16");
    const before = await getLoan(t, touching);
    expect(await run(t, "lender", "approve", touching)).toEqual({ ok: false, code: "CONFLICT" });
    expect(await getLoan(t, touching)).toEqual(before);
    expect(await run(t, "lender", "approve", clear)).toEqual({ ok: true, data: { autoDeclined: 1 } });
    expect(await getLoan(t, touching)).toMatchObject({ status: "declined" }); // the touching one was refused, then swept as an overlapping request
  });

  it("an approved loan wholly before the candidate never blocks, and a later one still does", async () => {
    const { t, ids, toolId, seed } = await setup();
    await seed("approved", "2026-11-01", "2026-11-05", { borrowerId: ids.b2 });
    await seed("approved", "2026-12-20", "2026-12-22", { borrowerId: ids.b2 });
    await requestOk(t, "borrower", toolId, "2026-12-12", "2026-12-14");
    expect(await act(t, "borrower").mutation(api.loans.request, REQ(toolId, "2026-12-19", "2026-12-21"))).toEqual({ ok: false, code: "CONFLICT" });
  });
});

describe("audit action naming", () => {
  it("markNotReturned audits as loans.not_returned, and the old name is never written", async () => {
    const { t, ids, seed } = await setup();
    const id = await seed("approved", "2026-12-01", "2026-12-07");
    expect(await run(t, "lender", "markNotReturned", id)).toEqual({ ok: true, data: null });
    expect(await rowsFor(t, "loans.not_returned")).toEqual([allowRow(ids.lender, "loans.not_returned", id)]);
    expect(await rowsFor(t, "loans.notReturned")).toEqual([]);
  });
});
