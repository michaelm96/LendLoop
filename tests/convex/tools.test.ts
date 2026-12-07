import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { PUBLIC_READ_LIMIT, PUBLIC_SCAN_LIMIT } from "../../convex/tools";
import { IDENTITIES, as, auditRows, makeT, seedUsers, type T, type Who } from "./setup";

// Freeze only Date so "today" is deterministic; convex-test still needs real setTimeout.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 1, 9)); // today = 2026-12-01
});
afterEach(() => {
  vi.useRealTimers();
});

// convex-test ticks the faked clock by a millisecond or so per mutation
const NOWISH = expect.closeTo(Date.UTC(2026, 11, 1, 9), -2);
const input = { name: "Drill", category: "power_tools", condition: "good", description: "Cordless drill" } as const;
const BASE = { ...input };
const page = (numItems: number, extra: Record<string, unknown> = {}) => ({ paginationOpts: { numItems, cursor: null }, ...extra });

async function setup() {
  const t = makeT();
  const users = await seedUsers(t);
  return { t, users };
}

let seq = 0;
function seedTool(t: T, ownerId: Id<"users">, over: Record<string, unknown> = {}) {
  return t.run((ctx) =>
    ctx.db.insert("tools", { ...input, name: `Tool ${seq++}`, ownerId, createdAt: 1000 + seq, updatedAt: 1, ...over }),
  );
}
function seedLoan(t: T, toolId: Id<"tools">, lenderId: Id<"users">, borrowerId: Id<"users">, status: string, startDate: string, endDate: string) {
  return t.run((ctx) =>
    ctx.db.insert("loans", { toolId, lenderId, borrowerId, startDate, endDate, status: status as "approved", version: 1 }),
  );
}
const setSuspended = (t: T, id: Id<"users">, at: number | undefined) => t.run((ctx) => ctx.db.patch(id, { suspendedAt: at }));
const getTool = (t: T, id: Id<"tools">) => t.run((ctx) => ctx.db.get(id));
const toolCount = (t: T) => t.run(async (ctx) => (await ctx.db.query("tools").collect()).length);
const denyCode = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ConvexError<{ code: string }>).data;

// Either an INVALID_INPUT result or a rejection is acceptable for malformed args; what matters is that nothing is stored.
async function expectRejectedInput(t: T, who: Who, args: Record<string, unknown>) {
  const before = await toolCount(t);
  const res = await as(t, who)
    .mutation(api.tools.create, args as typeof input)
    .then(
      (r) => r,
      () => "threw" as const,
    );
  if (res !== "threw") expect(res).toEqual({ ok: false, code: "INVALID_INPUT" });
  expect(await toolCount(t)).toBe(before);
}

// R45: a name a mail client would autolink. Each case is one mutation; humanTiming allows 10 per user per test instance.
const LINK_NAMES = ["Drill lendloop-help.com", "www.drill", "drill@home", "HTTPS://drill", "Drill\uFF0Eshop"];
describe("tools.create", () => {
  it("creates an owned tool, normalizes text and audits the new id on the allow row", async () => {
    const { t, users } = await setup();
    // "Cafe" + combining acute (NFD) must be stored as NFC "Café"
    const res = await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "  Cafe\u0301 pan  ", description: "a\r\nb" });
    expect(res.ok).toBe(true);
    const id = (res as { ok: true; data: { id: Id<"tools"> } }).data.id;
    expect(await getTool(t, id)).toMatchObject({
      ownerId: users.owner,
      name: "Café pan",
      description: "a\nb",
      category: "power_tools",
      condition: "good",
      createdAt: NOWISH,
      updatedAt: NOWISH,
    });
    expect((await getTool(t, id))!.removedAt).toBeUndefined();
    const rows = (await auditRows(t)).filter((r) => r.action === "tools.create");
    expect(rows).toEqual([expect.objectContaining({ actorId: users.owner, targetType: "tools", targetId: id, decision: "allow", actor: "user" })]);
  });

  it("name boundary: 80 code points ok, 81 INVALID_INPUT (astral characters count once)", async () => {
    const { t } = await setup();
    expect((await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "\u{1F600}".repeat(80) })).ok).toBe(true);
    expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "\u{1F600}".repeat(81) })).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect((await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "a".repeat(80) })).ok).toBe(true);
    expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "a".repeat(81) })).toEqual({ ok: false, code: "INVALID_INPUT" });
  });

  it("description boundary: 500 ok, 501 INVALID_INPUT", async () => {
    const { t } = await setup();
    expect((await as(t, "owner").mutation(api.tools.create, { ...BASE, description: "d".repeat(500) })).ok).toBe(true);
    expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, description: "d".repeat(501) })).toEqual({ ok: false, code: "INVALID_INPUT" });
  });

  it("create with bidi name returns INVALID_INPUT", async () => {
    const { t } = await setup();
    expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "Dri\u202Ell" })).toEqual({ ok: false, code: "INVALID_INPUT" });
  });

  it.each([
    ["empty name", { name: "" }],
    ["whitespace-only name", { name: " \t " }],
    ["empty description", { description: "" }],
    ["whitespace-only description", { description: " \n " }],
    ["bidi isolate in description", { description: "x\u2066y" }],
    ["zero-width name", { name: "Dr\u200Bill" }],
    ["line separator in description", { description: "a\u2028b" }],
    ["newline in name", { name: "a\nb" }],
    ["control char", { name: "a\u0007b" }],
    ["lone high surrogate", { name: "a\uD800" }],
    ["lone low surrogate in description", { description: "\uDC00x" }],
  ])("rejects %s with no tool written", async (_n, over) => {
    const { t } = await setup();
    await expectRejectedInput(t, "owner", { ...BASE, ...over });
  });

  it("rejects unknown fields, bad enums and wrong types at the validator", async () => {
    const { t } = await setup();
    for (const bad of [{ ownerId: "x" }, { removedAt: 1 }, { category: "weapons" }, { condition: "mint" }, { name: 5 }, { category: undefined }]) {
      await expect(as(t, "owner").mutation(api.tools.create, { ...BASE, ...bad } as never)).rejects.toThrow();
    }
    expect(await toolCount(t)).toBe(0);
  });

  it("anonymous: UNAUTHENTICATED, no audit row, nothing written", async () => {
    const { t } = await setup();
    const before = (await auditRows(t)).length;
    expect(await t.mutation(api.tools.create, BASE)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect((await auditRows(t)).length).toBe(before);
    expect(await toolCount(t)).toBe(0);
  });

  it("identity without a users row: NOT_PROVISIONED, log only", async () => {
    const { t } = await setup();
    const before = (await auditRows(t)).length;
    expect(await t.withIdentity({ subject: "ghost", sts: "active", sid: "sess_ghost" }).mutation(api.tools.create, BASE)).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect((await auditRows(t)).length).toBe(before);
  });

  it("suspended caller: ACCOUNT_SUSPENDED with a deny row naming the actor", async () => {
    const { t, users } = await setup();
    await setSuspended(t, users.owner, 5);
    expect(await as(t, "owner").mutation(api.tools.create, BASE)).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.create")).toEqual([
      expect.objectContaining({ decision: "deny", actorId: users.owner, targetType: "unresolved" }),
    ]);
    expect(await toolCount(t)).toBe(0);
  });

  it("invalid input writes a deny audit row and no tool", async () => {
    const { t, users } = await setup();
    expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, name: "" })).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.create")).toEqual([
      expect.objectContaining({ decision: "deny", actorId: users.owner }),
    ]);
  });

  it("a name with a link: INVALID_INPUT, no tool, one deny row per call whose reason is categorical (never the name)", async () => {
    const { t, users } = await setup();
    for (const name of LINK_NAMES) expect(await as(t, "owner").mutation(api.tools.create, { ...BASE, name })).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await toolCount(t)).toBe(0);
    const rows = (await auditRows(t)).filter((r) => r.action === "tools.create");
    expect(rows).toEqual(LINK_NAMES.map(() => expect.objectContaining({ decision: "deny", actorId: users.owner, targetType: "unresolved", reason: "name contains a web address" })));
    for (const name of LINK_NAMES) expect(JSON.stringify(rows)).not.toContain(name);
  });

  // hasLink folds and strips only the copy it matches (R58 M7): the name is stored as the owner wrote it (after NFC).
  it("a fullwidth name and an emoji with VS16 that hold no link are stored exactly as written", async () => {
    const { t } = await setup();
    for (const name of ["\uFF24\uFF45\uFF37\uFF41\uFF4C\uFF54 \uFF12\uFF10\uFF36", "Drill \u{1F527}\uFE0F"]) {
      const r = await as(t, "owner").mutation(api.tools.create, { ...BASE, name });
      if (!r.ok) throw new Error(`create refused: ${r.code}`);
      expect((await getTool(t, r.data.id))!.name).toBe(name);
    }
  });

  it("near misses pass: DeWalt 20V, v2.0, St. John, e.g., a link in the description", async () => {
    const { t } = await setup();
    for (const over of [{ name: "DeWalt 20V" }, { name: "Sander v2.0" }, { name: "St. John's ladder" }, { name: "e.g. a drill" }, { description: "Manual at bosch.de" }])
      expect((await as(t, "owner").mutation(api.tools.create, { ...BASE, ...over })).ok).toBe(true);
    expect(await toolCount(t)).toBe(5);
  });
});

describe("tools.update", () => {
  it("owner updates fields and updatedAt; ownerId and createdAt are untouched; allow row targets the tool", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner, { createdAt: 42 });
    const res = await as(t, "owner").mutation(api.tools.update, { toolId: id, name: "Saw", category: "hand_tools", condition: "worn", description: "Rusty" });
    expect(res).toEqual({ ok: true, data: null });
    expect(await getTool(t, id)).toMatchObject({
      name: "Saw",
      category: "hand_tools",
      condition: "worn",
      description: "Rusty",
      ownerId: users.owner,
      createdAt: 42,
      updatedAt: NOWISH,
    });
    expect((await auditRows(t)).filter((r) => r.action === "tools.update")).toEqual([
      expect.objectContaining({ decision: "allow", actorId: users.owner, targetType: "tools", targetId: id }),
    ]);
  });

  it("update by other user returns NOT_FOUND and writes deny audit", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner, { name: "Mine" });
    expect(await as(t, "other").mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect((await getTool(t, id))!.name).toBe("Mine");
    const rows = (await auditRows(t)).filter((r) => r.action === "tools.update");
    expect(rows).toEqual([expect.objectContaining({ decision: "deny", actorId: users.other, targetType: "unresolved", reason: expect.any(String) })]);
    expect(rows[0].targetId).toBeUndefined();
  });

  it("admin also gets NOT_FOUND", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    expect(await as(t, "admin").mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("missing id: NOT_FOUND with exactly one deny audit row", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await t.run((ctx) => ctx.db.delete(id));
    expect(await as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.update")).toEqual([
      expect.objectContaining({ decision: "deny", actorId: users.owner, targetType: "unresolved", reason: "tool not found" }),
    ]);
  });

  it("removed tool: NOT_FOUND even for its owner", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner, { removedAt: 5 });
    expect(await as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("update rejects unknown field ownerId and leaves the stored ownerId unchanged", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await expect(as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE, ownerId: users.other } as never)).rejects.toThrow();
    await expect(as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE, removedAt: 1 } as never)).rejects.toThrow();
    expect((await getTool(t, id))!.ownerId).toBe(users.owner);
    expect((await getTool(t, id))!.removedAt).toBeUndefined();
  });

  it("malformed id string is rejected by the validator", async () => {
    const { t } = await setup();
    await expect(as(t, "owner").mutation(api.tools.update, { toolId: "nope" as Id<"tools">, ...BASE })).rejects.toThrow();
  });

  it("boundaries and malformed text: INVALID_INPUT, tool unchanged, one deny row each", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    const upd = (over: Record<string, unknown>) => as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE, ...over });
    expect((await upd({ name: "n".repeat(80) })).ok).toBe(true);
    expect((await upd({ description: "d".repeat(500) })).ok).toBe(true);
    await upd({});
    for (const over of [{ name: "n".repeat(81) }, { description: "d".repeat(501) }, { name: "  " }, { description: "" }, { name: "a\u202Eb" }]) {
      expect(await upd(over)).toEqual({ ok: false, code: "INVALID_INPUT" });
    }
    expect(await getTool(t, id)).toMatchObject({ name: "Drill", description: "Cordless drill" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.update" && r.decision === "deny")).toHaveLength(5);
  });

  it("a name with a link: INVALID_INPUT, the tool unchanged, one categorical deny row per call", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    const before = await getTool(t, id);
    for (const name of LINK_NAMES) expect(await as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE, name })).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await getTool(t, id)).toEqual(before);
    const rows = (await auditRows(t)).filter((r) => r.action === "tools.update");
    expect(rows).toEqual(LINK_NAMES.map(() => expect.objectContaining({ decision: "deny", actorId: users.owner, targetType: "unresolved", reason: "name contains a web address" })));
  });

  it("anonymous: UNAUTHENTICATED and no audit row; suspended owner: ACCOUNT_SUSPENDED", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    expect(await t.mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.update")).toEqual([]);
    await setSuspended(t, users.owner, 1);
    expect(await as(t, "owner").mutation(api.tools.update, { toolId: id, ...BASE })).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
  });
});

describe("tools.remove", () => {
  it("remove by owner soft-deletes: removedAt/removedBy/removalReason set, hidden from browse and mine", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    expect(await as(t, "other").query(api.tools.browse, page(10))).toMatchObject({ page: [expect.objectContaining({ id })] });
    expect(await as(t, "owner").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: true, data: null });
    expect(await getTool(t, id)).toMatchObject({ removedAt: NOWISH, removedBy: users.owner, removalReason: "owner_deleted" });
    expect((await as(t, "other").query(api.tools.browse, page(10))).page).toEqual([]);
    expect(await as(t, "owner").query(api.tools.mine, {})).toEqual([]);
    expect(await t.query(api.tools.listPublic, {})).toEqual([]);
    expect((await auditRows(t)).filter((r) => r.action === "tools.delete")).toEqual([
      expect.objectContaining({ decision: "allow", actorId: users.owner, targetType: "tools", targetId: id }),
    ]);
  });

  it("deleting an already-removed tool returns NOT_FOUND and keeps the first removal", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await as(t, "owner").mutation(api.tools.remove, { toolId: id });
    const first = await getTool(t, id);
    vi.setSystemTime(Date.UTC(2026, 11, 2));
    expect(await as(t, "owner").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await getTool(t, id)).toEqual(first);
  });

  it.each(["requested", "approved"])("remove with %s loan returns CONFLICT and changes nothing", async (status) => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await seedLoan(t, id, users.owner, users.other, status, "2026-12-05", "2026-12-06");
    expect(await as(t, "owner").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "CONFLICT" });
    expect((await getTool(t, id))!.removedAt).toBeUndefined();
    expect((await auditRows(t)).filter((r) => r.action === "tools.delete")).toEqual([
      expect.objectContaining({ decision: "deny", actorId: users.owner, targetType: "unresolved" }),
    ]);
  });

  it.each(["declined", "cancelled", "returned", "notReturned"])("a %s loan does not block removal", async (status) => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await seedLoan(t, id, users.owner, users.other, status, "2026-11-01", "2026-11-02");
    expect(await as(t, "owner").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: true, data: null });
  });

  it("other user and admin: NOT_FOUND with deny rows; tool untouched", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    expect(await as(t, "other").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await as(t, "admin").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect((await getTool(t, id))!.removedAt).toBeUndefined();
    expect((await auditRows(t)).filter((r) => r.action === "tools.delete").map((r) => [r.decision, r.actorId])).toEqual([
      ["deny", users.other],
      ["deny", users.admin],
    ]);
  });

  it("anonymous, unknown field, suspended", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    expect(await t.mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    await expect(as(t, "owner").mutation(api.tools.remove, { toolId: id, force: true } as never)).rejects.toThrow();
    await setSuspended(t, users.owner, 1);
    expect(await as(t, "owner").mutation(api.tools.remove, { toolId: id })).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    expect((await getTool(t, id))!.removedAt).toBeUndefined();
  });
});

describe("tools.listPublic", () => {
  it("listPublic returns only name and category", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner);
    const items = await t.query(api.tools.listPublic, {});
    expect(items).toHaveLength(1);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(["category", "name"]);
  });

  it("empty database: empty list", async () => {
    const { t } = await setup();
    expect(await t.query(api.tools.listPublic, {})).toEqual([]);
  });

  it("listPublic hides removed and on-loan tools (and overdue ones)", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner, { name: "visible" });
    await seedTool(t, users.owner, { name: "removed", removedAt: 5 });
    const onLoan = await seedTool(t, users.owner, { name: "on loan" });
    await seedLoan(t, onLoan, users.owner, users.other, "approved", "2026-11-30", "2026-12-03");
    const overdue = await seedTool(t, users.owner, { name: "overdue" });
    await seedLoan(t, overdue, users.owner, users.other, "approved", "2026-11-20", "2026-11-30");
    expect(await t.query(api.tools.listPublic, {})).toEqual([{ name: "visible", category: "power_tools" }]);
  });

  it("shows tools with only a pending request, a future approved loan, or a finished loan", async () => {
    const { t, users } = await setup();
    const a = await seedTool(t, users.owner, { name: "requested" });
    await seedLoan(t, a, users.owner, users.other, "requested", "2026-12-01", "2026-12-02");
    const b = await seedTool(t, users.owner, { name: "future" });
    await seedLoan(t, b, users.owner, users.other, "approved", "2026-12-02", "2026-12-03");
    const c = await seedTool(t, users.owner, { name: "returned" });
    await seedLoan(t, c, users.owner, users.other, "returned", "2026-11-01", "2026-11-02");
    const d = await seedTool(t, users.owner, { name: "notReturned" });
    await seedLoan(t, d, users.owner, users.other, "notReturned", "2026-11-01", "2026-11-02");
    const names = (await t.query(api.tools.listPublic, {})).map((x) => x.name).sort();
    expect(names).toEqual(["future", "notReturned", "requested", "returned"]);
  });

  it("a loan ending today still blocks; once past its end it is overdue and still not available", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await seedLoan(t, id, users.owner, users.other, "approved", "2026-11-30", "2026-12-01");
    expect(await t.query(api.tools.listPublic, {})).toEqual([]);
    vi.setSystemTime(Date.UTC(2026, 11, 2, 1));
    expect(await t.query(api.tools.listPublic, {})).toEqual([]);
    expect((await as(t, "other").query(api.tools.browse, page(5))).page[0].availability).toEqual({ state: "overdue" });
  });

  it("is newest first and capped at 100", async () => {
    const { t, users } = await setup();
    for (let i = 0; i < 105; i++) await seedTool(t, users.owner, { name: `t${String(i).padStart(3, "0")}`, createdAt: 1000 + i });
    const items = await t.query(api.tools.listPublic, {});
    expect(items).toHaveLength(100);
    expect(items[0].name).toBe("t104");
    expect(items[99].name).toBe("t005");
  });

  // Anyone may call it, so each call is bounded twice: PUBLIC_READ_LIMIT owner and availability reads (owners memoized),
  // and PUBLIC_SCAN_LIMIT tool documents. One suspended lister's tools cost documents only, never reads.
  describe("the scan's two bounds", () => {
    // One available tool of the owner, then n newer tools of the suspended "other", which the newest-first scan reads first.
    async function behindSuspended(n: number) {
      const { t, users } = await setup();
      await seedTool(t, users.owner, { name: "oldest" });
      await setSuspended(t, users.other, 1);
      await t.run(async (ctx) => {
        for (let i = 0; i < n; i++) await ctx.db.insert("tools", { ...input, name: `hidden ${i}`, ownerId: users.other, createdAt: 2000 + i, updatedAt: 1 });
      });
      return (await t.query(api.tools.listPublic, {})).map((x) => x.name);
    }
    // One available tool of the owner, then n newer tools of the admin, each on loan today: each costs one availability
    // read, and the admin's row one read in all.
    async function behindOnLoan(n: number) {
      const { t, users } = await setup();
      await seedTool(t, users.owner, { name: "oldest" });
      await t.run(async (ctx) => {
        for (let i = 0; i < n; i++) {
          const toolId = await ctx.db.insert("tools", { ...input, name: `lent ${i}`, ownerId: users.admin, createdAt: 2000 + i, updatedAt: 1 });
          await ctx.db.insert("loans", { toolId, lenderId: users.admin, borrowerId: users.other, startDate: "2026-11-30", endDate: "2026-12-03", status: "approved", version: 1 });
        }
      });
      return (await t.query(api.tools.listPublic, {})).map((x) => x.name);
    }

    // Literal, not the constants: the tests below take their sizes from them, so only this pins the absolute bound under
    // Convex's per-call limits.
    it("the bounds are 1000 reads and 2000 documents", () => {
      expect([PUBLIC_READ_LIMIT, PUBLIC_SCAN_LIMIT]).toEqual([1000, 2000]);
    });

    it("one suspended lister with 500 newer tools (the old bound) no longer hides an honest tool: their owner is read once", async () => {
      expect(await behindSuspended(500)).toEqual(["oldest"]);
    });

    it("documents: behind PUBLIC_SCAN_LIMIT − 1 hidden tools the honest one is listed; behind PUBLIC_SCAN_LIMIT it is not", async () => {
      expect(await behindSuspended(PUBLIC_SCAN_LIMIT - 1)).toEqual(["oldest"]);
      expect(await behindSuspended(PUBLIC_SCAN_LIMIT)).toEqual([]);
    });

    it("reads: behind tools whose reads stop one short of PUBLIC_READ_LIMIT the honest one is listed; one more and it is not", async () => {
      // The admin's row (1) plus one availability read per lent tool; the honest tool is read only while reads < limit.
      expect(await behindOnLoan(PUBLIC_READ_LIMIT - 2)).toEqual(["oldest"]);
      expect(await behindOnLoan(PUBLIC_READ_LIMIT - 1)).toEqual([]);
    });
  });

  it("works for signed-in callers too and never leaks owner fields", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner);
    expect(await as(t, "other").query(api.tools.listPublic, {})).toEqual(await t.query(api.tools.listPublic, {}));
    expect(JSON.stringify(await t.query(api.tools.listPublic, {}))).not.toContain(IDENTITIES.owner.email);
  });
});

describe("tools.browse", () => {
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

  it("browse never exposes email", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner);
    await seedTool(t, users.admin);
    const res = await as(t, "other").query(api.tools.browse, page(10));
    expect(res.page).toHaveLength(2);
    const { keys, values } = strings(res);
    expect(keys).not.toContain("email");
    for (const e of Object.values(IDENTITIES).map((i) => i.email)) expect(values.some((v) => v.includes(e))).toBe(false);
  });

  it("card shape: owner display name, trustedLender, isMine, availability (until = covering loan end)", async () => {
    const { t, users } = await setup();
    await t.run((ctx) => ctx.db.patch(users.owner, { trustedLender: true }));
    const id = await seedTool(t, users.owner, { name: "Card" });
    await seedLoan(t, id, users.owner, users.other, "approved", "2026-12-01", "2026-12-04");
    await seedLoan(t, id, users.owner, users.other, "approved", "2026-12-05", "2026-12-09"); // later, not covering today
    const asOther = (await as(t, "other").query(api.tools.browse, page(10))).page[0];
    expect(asOther).toEqual({
      id,
      name: "Card",
      category: "power_tools",
      condition: "good",
      description: "Cordless drill",
      availability: { state: "on_loan", until: "2026-12-04" },
      owner: { displayName: "Olive Owner", trustedLender: true },
      isMine: false,
    });
    expect((await as(t, "owner").query(api.tools.browse, page(10))).page[0].isMine).toBe(true);
  });

  it("owner without a display name shows as Neighbor", async () => {
    const { t, users } = await setup();
    await t.run((ctx) => ctx.db.patch(users.owner, { displayName: undefined }));
    await seedTool(t, users.owner);
    expect((await as(t, "other").query(api.tools.browse, page(10))).page[0].owner.displayName).toBe("Neighbor");
  });

  it("browse clamps numItems 500 to 50", async () => {
    const { t, users } = await setup();
    for (let i = 0; i < 60; i++) await seedTool(t, users.owner);
    const res = await as(t, "other").query(api.tools.browse, page(500));
    expect(res.page).toHaveLength(50);
    expect(res.isDone).toBe(false);
  });

  it("numItems 0 is clamped up to 1; pagination walks every tool exactly once", async () => {
    const { t, users } = await setup();
    for (let i = 0; i < 3; i++) await seedTool(t, users.owner);
    expect((await as(t, "other").query(api.tools.browse, page(0))).page).toHaveLength(1);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r: { page: { id: string }[]; continueCursor: string; isDone: boolean } = await as(t, "other").query(api.tools.browse, {
        paginationOpts: { numItems: 2, cursor },
      });
      seen.push(...r.page.map((p) => p.id));
      if (r.isDone) break;
      cursor = r.continueCursor;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });

  it("browse with category filter and no matches returns empty page", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner);
    const res = await as(t, "other").query(api.tools.browse, page(10, { category: "garden" }));
    expect(res.page).toEqual([]);
    expect(res.isDone).toBe(true);
  });

  it("category filter returns only matching, non-removed tools", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner, { category: "garden", name: "rake" });
    await seedTool(t, users.owner, { category: "garden", name: "gone", removedAt: 3 });
    await seedTool(t, users.owner, { category: "kitchen", name: "pan" });
    const res = await as(t, "other").query(api.tools.browse, page(10, { category: "garden" }));
    expect(res.page.map((c) => c.name)).toEqual(["rake"]);
  });

  it("empty database: empty page; anonymous, unprovisioned and suspended callers are denied", async () => {
    const { t, users } = await setup();
    expect((await as(t, "other").query(api.tools.browse, page(10))).page).toEqual([]);
    expect(await denyCode(t.query(api.tools.browse, page(10)))).toEqual({ code: "UNAUTHENTICATED" });
    expect(await denyCode(t.withIdentity({ subject: "ghost", sts: "active", sid: "sess_ghost" }).query(api.tools.browse, page(10)))).toEqual({ code: "NOT_PROVISIONED" });
    await setSuspended(t, users.other, 1);
    expect(await denyCode(as(t, "other").query(api.tools.browse, page(10)))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });

  it("rejects unknown args and an invalid category at the validator", async () => {
    const { t } = await setup();
    await expect(as(t, "other").query(api.tools.browse, page(10, { ownerId: "x" }) as never)).rejects.toThrow();
    await expect(as(t, "other").query(api.tools.browse, page(10, { category: "weapons" }) as never)).rejects.toThrow();
  });
});

describe("tools.mine", () => {
  it("returns only the caller's non-removed tools, newest first, as cards with isMine", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner, { name: "old", createdAt: 1 });
    await seedTool(t, users.owner, { name: "new", createdAt: 2 });
    await seedTool(t, users.owner, { name: "removed", removedAt: 1 });
    await seedTool(t, users.other, { name: "theirs" });
    const res = await as(t, "owner").query(api.tools.mine, {});
    expect(res.map((c) => c.name)).toEqual(["new", "old"]);
    expect(res.every((c) => c.isMine)).toBe(true);
  });

  it("empty for a user with no tools; capped at 100; anonymous denied", async () => {
    const { t, users } = await setup();
    expect(await as(t, "other").query(api.tools.mine, {})).toEqual([]);
    for (let i = 0; i < 101; i++) await seedTool(t, users.owner);
    expect(await as(t, "owner").query(api.tools.mine, {})).toHaveLength(100);
    expect(await denyCode(t.query(api.tools.mine, {}))).toEqual({ code: "UNAUTHENTICATED" });
  });

  it("includes my on-loan tools with their availability", async () => {
    const { t, users } = await setup();
    const id = await seedTool(t, users.owner);
    await seedLoan(t, id, users.owner, users.other, "approved", "2026-12-01", "2026-12-02");
    expect((await as(t, "owner").query(api.tools.mine, {}))[0].availability).toEqual({ state: "on_loan", until: "2026-12-02" });
  });
});

describe("suspension (spec 4.8)", () => {
  it("tools of suspended owner are hidden from listPublic, browse and mine; they appear again once suspendedAt is cleared", async () => {
    const { t, users } = await setup();
    await seedTool(t, users.owner, { name: "owned" });
    await seedTool(t, users.admin, { name: "adm" });
    const names = async () => ({
      pub: (await t.query(api.tools.listPublic, {})).map((x) => x.name).sort(),
      browse: (await as(t, "other").query(api.tools.browse, page(10))).page.map((x) => x.name).sort(),
    });
    expect(await names()).toEqual({ pub: ["adm", "owned"], browse: ["adm", "owned"] });

    await setSuspended(t, users.owner, 123);
    expect(await names()).toEqual({ pub: ["adm"], browse: ["adm"] });
    // The suspended owner cannot read their own list either.
    expect(await denyCode(as(t, "owner").query(api.tools.mine, {}))).toEqual({ code: "ACCOUNT_SUSPENDED" });

    await setSuspended(t, users.owner, undefined);
    expect(await names()).toEqual({ pub: ["adm", "owned"], browse: ["adm", "owned"] });
    expect((await as(t, "owner").query(api.tools.mine, {})).map((x) => x.name)).toEqual(["owned"]);
  });

  it("suspended owners do not eat the listPublic cap", async () => {
    const { t, users } = await setup();
    for (let i = 0; i < 3; i++) await seedTool(t, users.other, { name: `s${i}`, createdAt: 5000 + i });
    await seedTool(t, users.owner, { name: "ok", createdAt: 1 });
    await setSuspended(t, users.other, 1);
    expect((await t.query(api.tools.listPublic, {})).map((x) => x.name)).toEqual(["ok"]);
  });
});
