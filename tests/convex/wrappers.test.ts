import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anyApi } from "convex/server";
import { ConvexError } from "convex/values";
import { api, internal } from "../../convex/_generated/api";
import { argsHash, mintAssertion } from "../../convex/lib/assertion";
import { todayUtc } from "../../convex/lib/dates";
import { encodeLogValue, log } from "../../convex/lib/log";
import { n8nRoute, systemMutation } from "../../convex/lib/functions";
import { rateLimiter } from "../../convex/lib/limits";
import { MAX_BODY_BYTES, SIGNATURE_HEADER, buildBody, hmacHex, oneOf, text } from "../../convex/lib/signing";
import { FORBIDDEN } from "../../convex/lib/validation";
import { SERVICE_HEADERS, serviceHeadersOf } from "../fixtures/service-headers";
import { metaSwitch, serviceRef } from "./probe";
import { ASSERTION_KEY, IDENTITIES, as, auditRows, makeT, mintedAs, seedUsers, type T } from "./setup";

const probe = anyApi.testProbe;
const makeProbeT = () => makeT({ "../../convex/testProbe.ts": () => import("./probe") });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TABLES = ["users", "sessions", "tools", "loans", "outbox", "reminders", "automationEvents", "auditEvents", "usedNonces", "adminNonces"] as const;

type Line = Record<string, unknown>;
function captureLogs() {
  const lines: Line[] = [];
  const grab =
    (method: string) =>
    (...a: unknown[]) => {
      for (const x of a) {
        if (typeof x !== "string") continue;
        try {
          const o = JSON.parse(x);
          if (o && typeof o === "object" && "event" in o) lines.push({ ...o, _method: method });
        } catch {
          /* not one of ours */
        }
      }
    };
  vi.spyOn(console, "log").mockImplementation(grab("log"));
  vi.spyOn(console, "warn").mockImplementation(grab("warn"));
  vi.spyOn(console, "error").mockImplementation(grab("error"));
  return lines;
}

async function snapshot(t: T) {
  return t.run(async (ctx) => {
    const out: Record<string, unknown[]> = {};
    for (const n of TABLES) out[n] = await ctx.db.query(n).collect();
    return out;
  });
}

async function convexErrorOf(p: Promise<unknown>): Promise<ConvexError<{ code: string }>> {
  const e = await p.then(
    () => {
      throw new Error("expected rejection");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ConvexError);
  return e as ConvexError<{ code: string }>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("query wrappers", () => {
  it("anonymous me throws UNAUTHENTICATED", async () => {
    const t = makeT();
    const logs = captureLogs();
    const err = await convexErrorOf(t.query(api.users.me, {}));
    expect(err.data).toEqual({ code: "UNAUTHENTICATED" });
    expect(Object.keys(err.data)).toEqual(["code"]);
    const deny = logs.find((l) => l.event === "authz.deny");
    expect(deny).toMatchObject({ level: "warn", _method: "warn", decision: "deny", code: "UNAUTHENTICATED", fn: "users:me" });
    expect(deny!.requestId).toMatch(UUID);
    expect(await auditRows(t)).toHaveLength(0);
  });

  it("identity without users row → NOT_PROVISIONED", async () => {
    const t = makeT();
    const err = await convexErrorOf(t.withIdentity({ subject: "user_ghost", name: "Ghost", sts: "active", sid: "sess_user_ghost" }).query(api.users.me, {}));
    expect(err.data).toEqual({ code: "NOT_PROVISIONED" });
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
  });

  it("query deny returns only the code; the reason goes to the log line", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const logs = captureLogs();
    const err = await convexErrorOf(as(t, "owner").query(probe.userReadDenies, {}));
    expect(err.data).toEqual({ code: "NOT_FOUND" });
    expect(`${err.message} ${JSON.stringify(err.data)}`).not.toContain("secret detail");
    expect(logs.find((l) => l.event === "authz.deny")).toMatchObject({
      actorId: users.owner,
      code: "NOT_FOUND",
      reason: "secret detail tool 123 owned by someone else",
      fn: "testProbe:userReadDenies",
    });
  });

  it("query allow is logged with actor, fn and requestId", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const logs = captureLogs();
    await as(t, "owner").query(api.users.me, {});
    const allow = logs.find((l) => l.event === "authz.allow");
    expect(allow).toMatchObject({ level: "info", _method: "log", decision: "allow", actorId: users.owner, fn: "users:me" });
    expect(allow!.requestId).toMatch(UUID);
  });

  it("adminQuery: anonymous UNAUTHENTICATED, non-admin FORBIDDEN, admin allowed; each decision logged", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const logs = captureLogs();
    expect((await convexErrorOf(t.query(probe.adminRead, {}))).data).toEqual({ code: "UNAUTHENTICATED" });
    for (const who of ["owner", "other"] as const) {
      const err = await convexErrorOf(as(t, who).query(probe.adminRead, {}));
      expect(err.data).toEqual({ code: "FORBIDDEN" });
      expect(Object.keys(err.data)).toEqual(["code"]);
    }
    expect(await as(t, "admin").query(probe.adminRead, {})).toMatchObject({ role: "admin" });
    expect(logs.filter((l) => l.fn === "probe.adminRead").map((l) => [l.decision, l.code, l.actorId])).toEqual([
      ["deny", "UNAUTHENTICATED", undefined],
      ["deny", "FORBIDDEN", users.owner],
      ["deny", "FORBIDDEN", users.other],
      ["allow", undefined, users.admin],
    ]);
    // only seedUsers' rows (three user.first_seen and the operator's setRole): queries never write
    expect((await auditRows(t)).map((r) => r.action)).toEqual(["user.first_seen", "user.first_seen", "user.first_seen", "operator.users.setRole"]);
  });

  it("role comes from the users table, never from token claims (ASVS 8.3.2)", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const forged = t.withIdentity({ ...IDENTITIES.owner, role: "admin" });
    expect((await convexErrorOf(forged.query(probe.adminRead, {}))).data).toEqual({ code: "FORBIDDEN" });
    expect(await forged.mutation(probe.adminOnly, { conflict: false })).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("revoked admin is refused on the very next call", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    await as(t, "admin").query(probe.adminRead, {});
    await t.run((ctx) => ctx.db.patch(users.admin, { role: "user" }));
    expect((await convexErrorOf(as(t, "admin").query(probe.adminRead, {}))).data).toEqual({ code: "FORBIDDEN" });
    expect(await as(t, "admin").mutation(probe.adminOnly, { conflict: false })).toEqual({ ok: false, code: "FORBIDDEN" });
  });
});

describe("mutation wrappers", () => {
  it("allow runs check then run, commits run's writes and an allow audit row", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 10, 23, 59));
    try {
      const t = makeProbeT();
      const users = await seedUsers(t);
      const res = await as(t, "owner").mutation(probe.allow, { targetId: "t-1" });
      expect(res).toMatchObject({ ok: true, data: { today: "2026-12-10" } });
      const tools = await t.run((ctx) => ctx.db.query("tools").collect());
      expect(tools.map((x) => [x._id, x.ownerId])).toEqual([[res.data.id, users.owner]]);
      const rows = (await auditRows(t)).filter((r) => r.action === "probe.allow");
      expect(rows).toHaveLength(1);
      const { requestId, at, ...rest } = rows[0];
      expect(requestId).toMatch(UUID);
      // run sees the same requestId as the allow row, so rows it writes itself correlate with the call.
      expect(res.data.requestId).toBe(requestId);
      expect(at - Date.UTC(2026, 11, 10, 23, 59)).toBeGreaterThanOrEqual(0);
      expect(at - Date.UTC(2026, 11, 10, 23, 59)).toBeLessThan(1000);
      expect(rest).toEqual({
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        actor: "user",
        actorId: users.owner,
        action: "probe.allow",
        targetType: "tools",
        targetId: "t-1",
        decision: "allow",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("check receives a reader with no write methods at runtime", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const res = await as(t, "owner").mutation(probe.allow, { targetId: "t-1" });
    expect(res.data.writerMethodsOnCheckDb).toEqual([]);
  });

  it("check cannot write even by casting its db; the transaction rolls back", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    await expect(as(t, "owner").mutation(probe.checkWrites, {})).rejects.toThrow();
    expect(await snapshot(t)).toEqual(before);
  });

  it("check deny writes only the deny audit row and returns ok:false", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const before = await snapshot(t);
    const res = await as(t, "owner").mutation(probe.checkDenies, { code: "NOT_FOUND", reason: "tool t-9 not owned" });
    expect(res).toEqual({ ok: false, code: "NOT_FOUND" });
    const after = await snapshot(t);
    for (const n of TABLES) if (n !== "auditEvents") expect(after[n]).toEqual(before[n]);
    expect(after.auditEvents.slice(0, before.auditEvents.length)).toEqual(before.auditEvents);
    const added = after.auditEvents.slice(before.auditEvents.length);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      actor: "user",
      actorId: users.owner,
      action: "probe.checkDenies",
      targetType: "unresolved",
      decision: "deny",
      reason: "tool t-9 not owned",
    });
    expect(added[0]).not.toHaveProperty("targetId");
  });

  it("deny log line carries the same requestId as the audit row; every call gets a fresh one", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const logs = captureLogs();
    await as(t, "owner").mutation(probe.checkDenies, { code: "CONFLICT", reason: "r1" });
    await as(t, "owner").mutation(probe.checkDenies, { code: "CONFLICT", reason: "r2" });
    const rows = (await auditRows(t)).filter((r) => r.action === "probe.checkDenies");
    const lines = logs.filter((l) => l.event === "authz.deny");
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.requestId)).toEqual(rows.map((r) => r.requestId));
    expect(rows[0].requestId).not.toEqual(rows[1].requestId);
    expect(lines[0]).toMatchObject({
      level: "warn",
      _method: "warn",
      fn: "probe.checkDenies",
      actorId: users.owner,
      decision: "deny",
      code: "CONFLICT",
      reason: "r1",
    });
  });

  it("anonymous mutation returns UNAUTHENTICATED, is logged, and writes no audit row", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    expect(await t.mutation(probe.allow, { targetId: "t-1" })).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await snapshot(t)).toEqual(Object.fromEntries(TABLES.map((n) => [n, []])));
    expect(logs.find((l) => l.event === "authz.deny")).toMatchObject({ code: "UNAUTHENTICATED", fn: "probe.allow" });
  });

  it("identity without users row: NOT_PROVISIONED is logged only and writes nothing", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    const res = await t.withIdentity({ subject: "user_ghost", sts: "active", sid: "sess_user_ghost" }).mutation(probe.allow, { targetId: "t-1" });
    expect(res).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect(await snapshot(t)).toEqual(Object.fromEntries(TABLES.map((n) => [n, []])));
    const deny = logs.find((l) => l.event === "authz.deny");
    expect(deny).toMatchObject({ code: "NOT_PROVISIONED", fn: "probe.allow", decision: "deny" });
    expect(deny!.requestId).toMatch(UUID);
    expect(deny).not.toHaveProperty("actorId");
  });

  it("auditTarget: a create's allow row carries the newly inserted id", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    const res = await as(t, "owner").mutation(probe.create, {});
    expect(res.ok).toBe(true);
    const tools = await t.run((ctx) => ctx.db.query("tools").collect());
    expect(tools.map((x) => x._id)).toEqual([res.data.id]);
    const rows = (await auditRows(t)).filter((r) => r.action === "probe.create");
    expect(rows).toEqual([
      expect.objectContaining({ decision: "allow", actorId: users.owner, targetType: "tools", targetId: res.data.id }),
    ]);
  });

  it("without auditTarget the allow row uses plan.audit", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    await as(t, "owner").mutation(probe.allow, { targetId: "from-plan" });
    const rows = (await auditRows(t)).filter((r) => r.action === "probe.allow");
    expect(rows).toEqual([expect.objectContaining({ decision: "allow", targetType: "tools", targetId: "from-plan" })]);
  });

  it("an auditTarget that throws rolls back run's write and writes no audit row", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    for (const failAudit of ["error", "appError"] as const) {
      const p = as(t, "owner").mutation(probe.create, { failAudit });
      await expect(p).rejects.toThrow();
      await expect(p).rejects.not.toBeInstanceOf(ConvexError);
      expect(await snapshot(t)).toEqual(before);
    }
  });

  it("suspended caller: ACCOUNT_SUSPENDED deny row names the suspended actor; check and run never execute", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { suspendedAt: 1, suspendedBy: users.admin, suspensionReason: "spam" }));
    const res = await as(t, "owner").mutation(probe.allow, { targetId: "t-1" });
    expect(res).toEqual({ ok: false, code: "ACCOUNT_SUSPENDED" });
    const rows = (await auditRows(t)).filter((r) => r.action === "probe.allow");
    expect(rows).toEqual([expect.objectContaining({ decision: "deny", actorId: users.owner, reason: "account suspended" })]);
    expect(await t.run((ctx) => ctx.db.query("tools").collect())).toHaveLength(0);
  });

  it("a non-AppError from check propagates, and nothing is written (no audit row either)", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    await expect(as(t, "owner").mutation(probe.checkCrashes, {})).rejects.toThrow();
    expect(await snapshot(t)).toEqual(before);
  });

  it("an AppError thrown by run is not a deny: it propagates and rolls back run's writes", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    for (const appError of [true, false]) {
      const p = as(t, "owner").mutation(probe.runThrows, { appError });
      await expect(p).rejects.toThrow();
      await expect(p).rejects.not.toBeInstanceOf(ConvexError);
      expect(await snapshot(t)).toEqual(before);
    }
  });

  it("adminMutation: assertAdmin runs before check; non-admin gets FORBIDDEN with a deny row", async () => {
    const t = makeProbeT();
    const users = await seedUsers(t);
    expect(await t.mutation(probe.adminOnly, { conflict: false })).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await as(t, "owner").mutation(probe.adminOnly, { conflict: true })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await as(t, "other").mutation(probe.adminOnly, { conflict: false })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await as(t, "admin").mutation(probe.adminOnly, await mintedAs("admin", "probe.adminOnly", { conflict: true }))).toEqual({ ok: false, code: "CONFLICT" });
    expect(await as(t, "admin").mutation(probe.adminOnly, await mintedAs("admin", "probe.adminOnly", { conflict: false }))).toEqual({ ok: true, data: { role: "admin" } });
    const rows = (await auditRows(t)).filter((r) => r.action === "probe.adminOnly");
    expect(rows.map((r) => [r.decision, r.actorId, r.targetType, r.targetId])).toEqual([
      ["deny", users.owner, "unresolved", undefined],
      ["deny", users.other, "unresolved", undefined],
      ["deny", users.admin, "unresolved", undefined],
      ["allow", users.admin, "users", "probe-target"],
    ]);
    expect(rows.slice(0, 2).every((r) => typeof r.reason === "string" && r.reason.length > 0)).toBe(true);
  });

  // 7.4.2 part 2: every admin mutation carries an assertion the Next server minted (convex/lib/assertion.ts).
  describe("the admin assertion", () => {
    const ADMIN_SUB = IDENTITIES.admin.subject;
    const claim = async (args: Record<string, unknown>, over: { action?: string; sub?: string } = {}) => ({
      action: over.action ?? "probe.adminOnly",
      argsHash: await argsHash(args),
      sub: over.sub ?? ADMIN_SUB,
    });
    const adminRows = async (t: T) => (await auditRows(t)).filter((r) => r.action === "probe.adminOnly");
    const spent = (t: T) => t.run((ctx) => ctx.db.query("adminNonces").collect());

    it("an admin mutation without a valid assertion is refused FORBIDDEN and audited; the same call with a minted one passes", async () => {
      const t = makeProbeT();
      const users = await seedUsers(t);
      const logs = captureLogs();
      const otherKey = await mintAssertion("o".repeat(64), await claim({ conflict: false }), Date.now());
      const expired = await mintAssertion(ASSERTION_KEY, await claim({ conflict: false }), Date.now() - 60_001);
      const cases: [Record<string, unknown>, string][] = [
        [{ conflict: false }, "assertion_malformed"],
        [{ conflict: false, assertion: "" }, "assertion_malformed"],
        [{ conflict: false, assertion: "garbage" }, "assertion_malformed"],
        [{ conflict: false, assertion: otherKey }, "assertion_bad_signature"],
        [{ conflict: false, assertion: expired }, "assertion_expired"],
      ];
      for (const [args] of cases) expect(await as(t, "admin").mutation(probe.adminOnly, args)).toEqual({ ok: false, code: "FORBIDDEN" });
      expect((await adminRows(t)).map((r) => [r.decision, r.actorId, r.targetType, r.reason])).toEqual(cases.map(([, reason]) => ["deny", users.admin, "unresolved", reason]));
      expect(logs.filter((l) => l.event === "authz.deny").map((l) => l.reason)).toEqual(cases.map(([, reason]) => reason));
      expect(await spent(t)).toEqual([]); // a refused assertion spends no nonce
      // Neither the token nor the key reaches an audit row or a log line.
      const recorded = JSON.stringify([await auditRows(t), logs]);
      for (const secret of [otherKey, expired, otherKey.split(".")[1], expired.split(".")[0], ASSERTION_KEY]) expect(recorded).not.toContain(secret);

      const good = await mintedAs("admin", "probe.adminOnly", { conflict: false });
      expect(await as(t, "admin").mutation(probe.adminOnly, good)).toEqual({ ok: true, data: { role: "admin" } });
      expect((await spent(t)).map((n) => n.exp)).toEqual([expect.any(Number)]);
      expect(JSON.stringify([await auditRows(t), logs])).not.toContain(good.assertion);
    });

    it("an unset or empty ADMIN_ASSERTION_KEY fails closed: a correctly minted assertion is refused, and the missing key is logged", async () => {
      const t = makeProbeT();
      const users = await seedUsers(t);
      const logs = captureLogs();
      for (const key of ["", undefined]) {
        vi.stubEnv("ADMIN_ASSERTION_KEY", key);
        expect(await as(t, "admin").mutation(probe.adminOnly, await mintedAs("admin", "probe.adminOnly", { conflict: false }))).toEqual({ ok: false, code: "FORBIDDEN" });
      }
      expect((await adminRows(t)).map((r) => [r.actorId, r.reason])).toEqual([
        [users.admin, "assertion_bad_signature"],
        [users.admin, "assertion_bad_signature"],
      ]);
      expect(logs.filter((l) => l.event === "admin.assertion_key_missing").map((l) => [l._method, l.fn])).toEqual([
        ["error", "probe.adminOnly"],
        ["error", "probe.adminOnly"],
      ]);
      expect(await spent(t)).toEqual([]);
    });

    it("a replayed assertion is refused assertion_replayed, also once check has refused its first use", async () => {
      const t = makeProbeT();
      const users = await seedUsers(t);
      const once = await mintedAs("admin", "probe.adminOnly", { conflict: false });
      expect(await as(t, "admin").mutation(probe.adminOnly, once)).toMatchObject({ ok: true });
      expect(await as(t, "admin").mutation(probe.adminOnly, once)).toEqual({ ok: false, code: "FORBIDDEN" });
      const denied = await mintedAs("admin", "probe.adminOnly", { conflict: true });
      expect(await as(t, "admin").mutation(probe.adminOnly, denied)).toEqual({ ok: false, code: "CONFLICT" }); // spends it
      expect(await as(t, "admin").mutation(probe.adminOnly, denied)).toEqual({ ok: false, code: "FORBIDDEN" });
      expect((await adminRows(t)).map((r) => [r.decision, r.actorId, r.reason])).toEqual([
        ["allow", users.admin, undefined],
        ["deny", users.admin, "assertion_replayed"],
        ["deny", users.admin, "probe conflict"],
        ["deny", users.admin, "assertion_replayed"],
      ]);
      expect(await spent(t)).toHaveLength(2);
    });

    it("an assertion for another target, action or admin is refused mismatch, and spends no nonce", async () => {
      const t = makeProbeT();
      const users = await seedUsers(t);
      await t.run((ctx) => ctx.db.patch(users.other, { role: "admin" })); // a second admin
      const args = { conflict: false };
      const forTarget = await mintAssertion(ASSERTION_KEY, await claim({ conflict: true }), Date.now()); // other args
      const forAction = await mintAssertion(ASSERTION_KEY, await claim(args, { action: "admin.users.suspend" }), Date.now());
      const forAdmin = await mintAssertion(ASSERTION_KEY, await claim(args, { sub: IDENTITIES.other.subject }), Date.now());
      for (const assertion of [forTarget, forAction, forAdmin]) {
        expect(await as(t, "admin").mutation(probe.adminOnly, { ...args, assertion })).toEqual({ ok: false, code: "FORBIDDEN" });
      }
      expect((await adminRows(t)).map((r) => [r.actorId, r.reason])).toEqual(Array(3).fill([users.admin, "assertion_mismatch"]));
      expect(await spent(t)).toEqual([]);
      // Control: the second admin's own assertion passes for them.
      expect(await as(t, "other").mutation(probe.adminOnly, { ...args, assertion: forAdmin })).toMatchObject({ ok: true });
    });

    it("is checked after assertAdmin, before check: a non-admin is refused for the role, an admin's bad assertion before check runs", async () => {
      const t = makeProbeT();
      await seedUsers(t);
      expect(await as(t, "owner").mutation(probe.adminOnly, await mintedAs("owner", "probe.adminOnly", { conflict: false }))).toEqual({ ok: false, code: "FORBIDDEN" });
      expect(await as(t, "admin").mutation(probe.adminOnly, { conflict: true, assertion: "garbage" })).toEqual({ ok: false, code: "FORBIDDEN" }); // not CONFLICT
      expect((await adminRows(t)).map((r) => r.reason)).toEqual(["admin role required", "assertion_malformed"]);
    });
  });

  const toolRow = (owner: unknown) => ({ ownerId: owner as never, name: "n", category: "other" as const, condition: "good" as const, description: "d", createdAt: 1, updatedAt: 1 });
  const toolArgs = { name: "n", category: "other", condition: "good", description: "d" } as const;

  it("deny writes audit row with decision deny and returns ok:false", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const id = await t.run(async (ctx) => {
      const id = await ctx.db.insert("tools", toolRow(users.owner));
      await ctx.db.delete(id);
      return id;
    });
    expect(await as(t, "owner").mutation(api.tools.update, { toolId: id, ...toolArgs })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect((await auditRows(t)).filter((r) => r.action === "tools.update")).toEqual([
      expect.objectContaining({ decision: "deny", actorId: users.owner, actor: "user", targetType: "unresolved", reason: expect.any(String) }),
    ]);
  });

  it("anonymous mutation writes no audit row", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const before = (await auditRows(t)).length;
    const id = await t.run((ctx) => ctx.db.insert("tools", toolRow(users.owner)));
    expect(await t.mutation(api.tools.create, toolArgs)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await t.mutation(api.tools.update, { toolId: id, ...toolArgs })).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect((await auditRows(t)).length).toBe(before);
  });
});

// The client must see neither a ConvexError nor the secret; Convex never redacts ConvexError data.
async function expectMasked(p: Promise<unknown>, secret: string) {
  const e = await p.then(
    () => {
      throw new Error("expected rejection");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(Error);
  expect(e).not.toBeInstanceOf(ConvexError);
  expect(`${String(e)} ${JSON.stringify((e as { data?: unknown }).data ?? null)}`).not.toContain(secret);
}

// Every non-AppError reaching a wrapper logs exactly one line (final review M4): wrapper.foreign_convex_error for a
// ConvexError (with its data's key names), wrapper.unexpected_error for anything else. Names only, never values.
describe("unexpected error log lines", () => {
  const LINE_KEYS = ["_method", "at", "errorName", "event", "fn", "level", "requestId"];
  const linesFor = (logs: Line[], fn: string) => logs.filter((l) => String(l.event).startsWith("wrapper.") && l.fn === fn);

  it.each([
    ["a TypeError from check", "checkCrashes", {}, "TypeError"],
    ["an Error from run", "runThrows", { appError: false }, "Error"],
    ["an AppError from run (a bug, not a deny)", "runThrows", { appError: true }, "AppError"],
    ["a thrown non-Error value", "checkThrowsValue", {}, "string"],
  ])("%s: one wrapper.unexpected_error line with requestId, fn and errorName only", async (_label, name, args, errorName) => {
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    await expect(as(t, "owner").mutation(probe[name], args)).rejects.toBeDefined();
    const lines = linesFor(logs, `probe.${name}`);
    expect(lines).toEqual([expect.objectContaining({ event: "wrapper.unexpected_error", level: "error", _method: "error", errorName })]);
    expect(Object.keys(lines[0]).sort()).toEqual(LINE_KEYS);
    expect(lines[0].requestId).toMatch(UUID);
    expect(JSON.stringify(logs)).not.toMatch(/probe bug|must not deny|S3CRET/);
  });

  it("a foreign ConvexError with object data: one foreign_convex_error line with its key names, never its values", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    await expect(as(t, "owner").mutation(probe.checkForeign, {})).rejects.toBeDefined();
    await expect(as(t, "owner").query(probe.queryForeign, {})).rejects.toBeDefined();
    await expect(t.query(probe.publicForeign, {})).rejects.toBeDefined();
    await expect(as(t, "owner").mutation(probe.identityForeign, {})).rejects.toBeDefined();
    for (const fn of ["probe.checkForeign", "testProbe:queryForeign", "testProbe:publicForeign", "probe.identityForeign"]) {
      const lines = linesFor(logs, fn);
      expect(lines).toEqual([expect.objectContaining({ event: "wrapper.foreign_convex_error", errorName: "ConvexError", dataKeys: ["secret"] })]);
      expect(Object.keys(lines[0]).sort()).toEqual([...LINE_KEYS, "dataKeys"].sort());
    }
    expect(JSON.stringify(logs)).not.toContain("S3CRET");
  });

  it("a foreign ConvexError with string data: no dataKeys (a string's indices are not keys), and no value", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    await expect(as(t, "owner").mutation(probe.runForeign, {})).rejects.toBeDefined();
    const lines = linesFor(logs, "probe.runForeign");
    expect(lines).toEqual([expect.objectContaining({ event: "wrapper.foreign_convex_error", errorName: "ConvexError" })]);
    expect(lines[0]).not.toHaveProperty("dataKeys");
    expect(JSON.stringify(logs)).not.toContain("S3CRET");
  });

  it("an AppError deny is a decision, not an unexpected error: no wrapper line", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    await as(t, "owner").mutation(probe.checkDenies, { code: "CONFLICT", reason: "r" });
    await expect(as(t, "owner").query(probe.userReadDenies, {})).rejects.toBeDefined();
    expect(logs.filter((l) => String(l.event).startsWith("wrapper."))).toEqual([]);
  });
});

describe("foreign ConvexError masking", () => {
  const foreignLine = (logs: Line[], fn: string) =>
    logs.find((l) => l.event === "wrapper.foreign_convex_error" && l.fn === fn);

  it("from check: masked, logged, and nothing written (not even a deny row)", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    const logs = captureLogs();
    await expectMasked(as(t, "owner").mutation(probe.checkForeign, {}), "S3CRET");
    expect(await snapshot(t)).toEqual(before);
    const line = foreignLine(logs, "probe.checkForeign");
    expect(line).toMatchObject({ level: "error", _method: "error" });
    expect(line!.requestId).toMatch(UUID);
    expect(JSON.stringify(logs)).not.toContain("S3CRET");
  });

  it("from run: masked and run's write rolled back", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    const logs = captureLogs();
    await expectMasked(as(t, "owner").mutation(probe.runForeign, {}), "S3CRET");
    expect(await snapshot(t)).toEqual(before);
    expect(foreignLine(logs, "probe.runForeign")).toBeDefined();
  });

  it("from auditTarget: masked and the create rolled back", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const before = await snapshot(t);
    await expectMasked(as(t, "owner").mutation(probe.create, { failAudit: "convexError" }), "S3CRET");
    expect(await snapshot(t)).toEqual(before);
  });

  it("from a userQuery handler: masked and logged with fn", async () => {
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    await expectMasked(as(t, "owner").query(probe.queryForeign, {}), "S3CRET");
    expect(foreignLine(logs, "testProbe:queryForeign")).toBeDefined();
  });

  it("from an identityMutation handler: masked and rolled back", async () => {
    const t = makeProbeT();
    await expectMasked(as(t, "owner").mutation(probe.identityForeign, {}), "S3CRET");
    expect(await snapshot(t)).toEqual(Object.fromEntries(TABLES.map((n) => [n, []])));
  });

  it("from a publicQuery handler: masked", async () => {
    const t = makeProbeT();
    await expectMasked(t.query(probe.publicForeign, {}), "S3CRET");
  });
});

describe("publicQuery", () => {
  it("anonymous allow returns data with a UTC today and logs no decision", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 31, 23, 59, 59));
    const t = makeProbeT();
    await seedUsers(t);
    const logs = captureLogs();
    expect(await t.query(probe.publicRead, {})).toEqual({ today: "2026-12-31", users: 3 });
    expect(logs.filter((l) => String(l.event).startsWith("authz."))).toEqual([]);
  });

  it("an AppError becomes ConvexError with data exactly {code}; the reason only goes to the log", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    const err = await convexErrorOf(t.query(probe.publicDenies, {}));
    expect(err.data).toEqual({ code: "INVALID_INPUT" });
    expect(Object.keys(err.data)).toEqual(["code"]);
    expect(`${err.message} ${JSON.stringify(err.data)}`).not.toContain("S3CRET");
    expect(logs.find((l) => l.event === "authz.deny")).toMatchObject({
      fn: "testProbe:publicDenies",
      decision: "deny",
      code: "INVALID_INPUT",
      reason: "S3CRET public reason",
    });
  });
});

describe("log encoder", () => {
  it('encodeLogValue("a\\nb\\u0000") escapes control characters', () => {
    expect(encodeLogValue("a\nb\u0000")).toBe("a\\u000ab\\u0000");
  });

  it("escapes every C0, DEL, C1, line/paragraph separator and bidi control; leaves printable unicode", () => {
    expect(encodeLogValue("\t\u001f\u007f\u0080\u0085\u009f")).toBe("\\u0009\\u001f\\u007f\\u0080\\u0085\\u009f");
    expect(encodeLogValue("x\u2028y\u2029z")).toBe("x\\u2028y\\u2029z");
    expect(encodeLogValue("\u200e\u200f\u202a\u202e\u2066\u2069")).toBe("\\u200e\\u200f\\u202a\\u202e\\u2066\\u2069");
    expect(encodeLogValue("café 😀 Ünïcödé")).toBe("café 😀 Ünïcödé");
  });

  // Final review M5: the encoder escapes everything validation forbids (one shared set), plus the backslash itself,
  // so an escape sequence typed by a user can't pass for an escaped character.
  it("escapes U+061C, U+200B, U+FEFF and the rest of validation's forbidden set", () => {
    const cp = (n: number) => String.fromCodePoint(n);
    expect(encodeLogValue(`a${cp(0x061c)}b${cp(0x200b)}c${cp(0xfeff)}d${cp(0x2060)}`)).toBe("a\\u061cb\\u200bc\\ufeffd\\u2060");
    const missed: string[] = [];
    for (let n = 0; n <= 0xffff; n++) {
      if (n >= 0xd800 && n <= 0xdfff) continue; // lone surrogates: validation rejects them separately
      const c = cp(n);
      const want = "\\u" + n.toString(16).padStart(4, "0");
      if (FORBIDDEN.test(c) && encodeLogValue(c) !== want) missed.push(n.toString(16));
    }
    expect(missed).toEqual([]);
  });

  it("escapes the backslash, so the encoding round-trips unambiguously", () => {
    const decode = (s: string) => s.replace(/\\(\\|u([0-9a-f]{4}))/g, (_m, _e: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : "\\"));
    expect(encodeLogValue("\\")).toBe("\\\\");
    expect(encodeLogValue("\\u000a")).not.toBe(encodeLogValue("\n")); // typed text vs a real newline
    for (const s of ["\\u000a", "\n", "\\\n", "a\\", "\\\\u0000", "\\" + String.fromCodePoint(0x202e), "plain"]) {
      expect(decode(encodeLogValue(s) as string)).toBe(s);
    }
  });

  it("truncates strings over 500 code points without splitting surrogate pairs", () => {
    expect(encodeLogValue("a".repeat(500))).toBe("a".repeat(500));
    expect(encodeLogValue("a".repeat(501))).toBe("a".repeat(500) + "…");
    const out = encodeLogValue("😀".repeat(501)) as string;
    expect(out).toBe("😀".repeat(500) + "…");
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("encodes nested keys and values and never throws on odd values", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(encodeLogValue({ "k\n": ["v\r", { deep: "\u0000" }], n: 1, b: true, nil: null })).toEqual({
      "k\\u000a": ["v\\u000d", { deep: "\\u0000" }],
      n: 1,
      b: true,
      nil: null,
    });
    expect(encodeLogValue(BigInt(10))).toBe("10");
    expect(encodeLogValue(new Error("bad\nthing"))).toBe("Error: bad\\u000athing");
    expect(() => JSON.stringify(encodeLogValue(cyclic))).not.toThrow();
  });

  it("log writes exactly one JSON line per call; fields cannot spoof at, level or event", () => {
    const logs = captureLogs();
    const raw: string[] = [];
    vi.mocked(console.error).mockImplementation((x: string) => raw.push(x));
    log("error", "evt\nx", { level: "info", event: "fake", at: "1970", msg: "line1\nline2" });
    expect(raw).toHaveLength(1);
    expect(raw[0]).not.toMatch(/[\n\r]/);
    const o = JSON.parse(raw[0]);
    expect(o).toMatchObject({ level: "error", event: "evt\\u000ax", msg: "line1\\u000aline2" });
    expect(new Date(o.at).toISOString()).toBe(o.at);
    log("warn", "w", {});
    log("info", "i", {});
    expect(logs.map((l) => [l.event, l._method])).toEqual([
      ["w", "warn"],
      ["i", "log"],
    ]);
  });

  it("log never throws, even when a field getter throws", () => {
    captureLogs();
    const evil = Object.defineProperty({}, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    expect(() => log("warn", "authz.deny", { evil })).not.toThrow();
  });
});

// A pending Clerk session (setup-mfa not done) still gets a session token, with sts "pending" (found by Task 10's
// E2E). Only sts "active" is a completed sign-in, so every non-public entry point denies anything else, fail closed.
describe("session status: only an active (MFA-complete) session reaches the API", () => {
  // sts undefined: the claim is absent, not present-but-undefined.
  const session = (sts: string | undefined, who: keyof typeof IDENTITIES = "owner") => {
    const { subject, name, email, sid } = IDENTITIES[who];
    return sts === undefined ? { subject, name, email, sid } : { subject, name, email, sid, sts };
  };
  const page1 = { paginationOpts: { numItems: 10, cursor: null } };
  const tool = { name: "Drill", category: "power_tools", condition: "good", description: "d" } as const;

  it.each([["pending"], [undefined], ["ACTIVE"], ["expired"]])("users.ensure with sts %s → UNAUTHENTICATED, no row, log only", async (sts) => {
    const t = makeT();
    const logs = captureLogs();
    expect(await t.withIdentity(session(sts)).mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await snapshot(t)).toEqual(Object.fromEntries(TABLES.map((n) => [n, []])));
    expect(logs.find((l) => l.event === "authz.deny")).toMatchObject({ code: "UNAUTHENTICATED", reason: "session_pending", fn: "users.ensure" });
  });

  it.each([["pending"], [undefined]])("users.me for a provisioned user with sts %s → UNAUTHENTICATED", async (sts) => {
    const t = makeT();
    await seedUsers(t);
    const logs = captureLogs();
    expect((await convexErrorOf(t.withIdentity(session(sts)).query(api.users.me, {}))).data).toEqual({ code: "UNAUTHENTICATED" });
    expect(logs.find((l) => l.event === "authz.deny")).toMatchObject({ code: "UNAUTHENTICATED", reason: "session_pending" });
  });

  it.each([["pending"], [undefined]])("a userMutation (tools.create) with sts %s → UNAUTHENTICATED, no write, no audit row", async (sts) => {
    const t = makeT();
    await seedUsers(t);
    const before = await snapshot(t);
    captureLogs();
    expect(await t.withIdentity(session(sts)).mutation(api.tools.create, tool)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await snapshot(t)).toEqual(before);
  });

  it("the pending-session deny log names the subject, in getCaller (query and mutation) and in users.ensure", async () => {
    const t = makeT();
    await seedUsers(t);
    const logs = captureLogs();
    const pending = t.withIdentity(session("pending"));
    await convexErrorOf(pending.query(api.users.me, {}));
    await pending.mutation(api.tools.create, tool);
    await pending.mutation(api.users.ensure, {});
    expect(logs.filter((l) => l.event === "authz.deny").map((l) => [l.fn, l.reason, l.subject])).toEqual([
      ["users:me", "session_pending", IDENTITIES.owner.subject],
      ["tools.create", "session_pending", IDENTITIES.owner.subject],
      ["users.ensure", "session_pending", IDENTITIES.owner.subject],
    ]);
    // No identity, no subject.
    await convexErrorOf(t.query(api.users.me, {}));
    expect(logs.at(-1)).toMatchObject({ event: "authz.deny", reason: "no identity" });
    expect(logs.at(-1)).not.toHaveProperty("subject");
  });

  // Ordering pins (final review M11): the session check comes before the users-row lookup.
  it("a pending session with no users row → UNAUTHENTICATED, not NOT_PROVISIONED", async () => {
    const t = makeT();
    captureLogs();
    const ghost = t.withIdentity({ subject: "user_ghost", name: "Ghost", sts: "pending" });
    expect((await convexErrorOf(ghost.query(api.users.me, {}))).data).toEqual({ code: "UNAUTHENTICATED" });
    expect(await ghost.mutation(api.tools.create, tool)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await snapshot(t)).toEqual(Object.fromEntries(TABLES.map((n) => [n, []])));
  });

  it("a pending session for a suspended user → UNAUTHENTICATED (not ACCOUNT_SUSPENDED), with no audit row", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { suspendedAt: 1, suspendedBy: users.admin, suspensionReason: "spam" }));
    const before = await snapshot(t);
    captureLogs();
    expect((await convexErrorOf(t.withIdentity(session("pending")).query(api.users.me, {}))).data).toEqual({ code: "UNAUTHENTICATED" });
    expect(await t.withIdentity(session("pending")).mutation(api.tools.create, tool)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await snapshot(t)).toEqual(before);
  });

  it("an adminQuery (admin.listLoans) with a pending session → UNAUTHENTICATED, even for an admin", async () => {
    const t = makeT();
    await seedUsers(t);
    captureLogs();
    expect((await convexErrorOf(t.withIdentity(session("pending", "admin")).query(api.admin.listLoans, page1))).data).toEqual({ code: "UNAUTHENTICATED" });
  });

  it("sts active passes every entry point", async () => {
    const t = makeT();
    await seedUsers(t);
    expect(await t.withIdentity(session("active")).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect((await t.withIdentity(session("active")).query(api.users.me, {})).displayName).toBe("Olive Owner");
    expect((await t.withIdentity(session("active")).mutation(api.tools.create, tool)).ok).toBe(true);
    expect((await t.withIdentity(session("active", "admin")).query(api.admin.listLoans, page1)).page).toEqual([]);
  });
});

// Layer 2 wrappers (no caller identity): serviceMutation for n8n's signed write-backs, system* for crons and the outbox.
const NONCE = "0123456789abcdef0123456789abcdef";
// n8nRoute mints the requestId and passes it in; these tests pass their own to prove serviceMutation uses it.
const RID = "11111111-2222-4333-8444-555555555555";
const serviceArgs = (mode: string, eventId = "evt-1", requestId = RID) => ({ nonce: NONCE, eventId, requestId, payload: { mode } });
const nonces = (t: T) => t.run((ctx) => ctx.db.query("usedNonces").collect());
const events = (t: T) => t.run((ctx) => ctx.db.query("automationEvents").collect());
const EMPTY = Object.fromEntries(TABLES.map((n) => [n, []]));
const wrapperLines = (logs: Line[]) => logs.filter((l) => String(l.event).startsWith("wrapper."));

describe("serviceMutation", () => {
  it("allow: returns data, consumes the nonce for 600 s and writes one n8n audit row with no actorId", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    const uuid = vi.spyOn(crypto, "randomUUID");
    const res = await t.mutation(probe.service, serviceArgs("allow"));
    expect(res).toMatchObject({ ok: true, data: { eventId: "evt-1", checkEventId: "evt-1", writerMethodsOnCheckDb: [] } });
    const { now, today, requestId } = res.data;
    expect(requestId).toBe(RID);
    expect(uuid).not.toHaveBeenCalled(); // it mints no id of its own: the caller's requestId is the only one
    expect(today).toBe(todayUtc(now));
    expect(await nonces(t)).toEqual([expect.objectContaining({ nonce: NONCE, expiresAt: now + 600_000 })]);
    expect(await events(t)).toHaveLength(1);
    const rows = await auditRows(t);
    expect(rows).toEqual([
      expect.objectContaining({ requestId, actor: "n8n", action: "probe.service", targetType: "automationEvents", targetId: "evt-1", reason: "probe reason", decision: "allow" }),
    ]);
    expect(rows[0]).not.toHaveProperty("actorId");
    expect(logs).toEqual([]);
  });

  it("the same nonce again is a REPLAY before check runs: logged, with no second audit row or effect", async () => {
    const t = makeProbeT();
    expect(await t.mutation(probe.service, serviceArgs("allow"))).toMatchObject({ ok: true });
    const before = await snapshot(t);
    const logs = captureLogs();
    // deny would deny and checkCrash would throw: REPLAY for both proves check never ran
    for (const mode of ["allow", "deny", "checkCrash"]) {
      expect(await t.mutation(probe.service, serviceArgs(mode, "evt-2", `req-${mode}`))).toEqual({ ok: false, code: "REPLAY" });
    }
    expect(await snapshot(t)).toEqual(before);
    const lines = logs.filter((l) => l.event === "n8n.replay");
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(["_method", "at", "event", "eventId", "fn", "level", "requestId"]);
      expect(l).toMatchObject({ level: "warn", fn: "probe.service", eventId: "evt-2" });
    }
    expect(lines.map((l) => l.requestId)).toEqual(["req-allow", "req-deny", "req-checkCrash"]);
    expect(logs.filter((l) => l.event !== "n8n.replay")).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain(NONCE);
  });

  it("check deny: {ok:false, code}, logged with actor n8n, no audit row or effect, and the nonce stays consumed", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    expect(await t.mutation(probe.service, serviceArgs("deny"))).toEqual({ ok: false, code: "CONFLICT" });
    expect(await auditRows(t)).toEqual([]);
    expect(await events(t)).toEqual([]);
    expect(await nonces(t)).toEqual([expect.objectContaining({ nonce: NONCE })]);
    const deny = logs.filter((l) => l.event === "authz.deny");
    expect(deny).toEqual([
      expect.objectContaining({ level: "warn", fn: "probe.service", actor: "n8n", eventId: "evt-1", decision: "deny", code: "CONFLICT", reason: "probe service deny" }),
    ]);
    expect(deny[0]).not.toHaveProperty("actorId");
    expect(deny[0].requestId).toBe(RID);
    // The deny committed the nonce: the same request in allow mode is now a replay.
    expect(await t.mutation(probe.service, serviceArgs("allow"))).toEqual({ ok: false, code: "REPLAY" });
  });

  it.each([
    ["a TypeError from check", "checkCrash", "wrapper.unexpected_error", "TypeError"],
    ["an Error from run", "runThrows", "wrapper.unexpected_error", "Error"],
    ["an AppError from run (a bug, not a deny)", "runAppError", "wrapper.unexpected_error", "AppError"],
    ["a foreign ConvexError from check", "checkForeign", "wrapper.foreign_convex_error", "ConvexError"],
    ["a foreign ConvexError from run", "runForeign", "wrapper.foreign_convex_error", "ConvexError"],
  ])("%s: masked and rethrown; the whole transaction rolls back, nonce included", async (_label, mode, event, errorName) => {
    const t = makeProbeT();
    const logs = captureLogs();
    await expectMasked(t.mutation(probe.service, serviceArgs(mode)), "S3CRET");
    expect(await snapshot(t)).toEqual(EMPTY);
    const lines = wrapperLines(logs);
    expect(lines).toEqual([expect.objectContaining({ event, errorName, fn: "probe.service", level: "error", requestId: RID })]);
    expect(logs.filter((l) => l.event === "authz.deny" || l.event === "n8n.replay")).toEqual([]);
    expect(JSON.stringify(logs)).not.toMatch(/probe bug|must not deny|S3CRET/);
    // The rollback proof: the same nonce is still unused, so a retry in allow mode goes through.
    expect(await t.mutation(probe.service, serviceArgs("allow"))).toMatchObject({ ok: true });
  });

  it("the payload validator refuses a field the service did not declare; nothing is written", async () => {
    const t = makeProbeT();
    await expect(t.mutation(probe.service, { ...serviceArgs("allow"), payload: { mode: "allow", extra: 1 } })).rejects.toThrow();
    expect(await snapshot(t)).toEqual(EMPTY);
  });
});

describe("system wrappers", () => {
  it("systemMutation: ctx carries db, scheduler, now, today and a fresh requestId; it writes no audit row and logs no decision", async () => {
    const t = makeProbeT();
    const logs = captureLogs();
    const a = await t.mutation(probe.systemWrite, {});
    const b = await t.mutation(probe.systemWrite, {});
    expect(a.scheduler).toBe("function");
    expect(a.requestId).toMatch(UUID);
    expect(b.requestId).not.toBe(a.requestId);
    expect(a.today).toBe(todayUtc(a.now));
    expect(await events(t)).toHaveLength(2);
    expect(await auditRows(t)).toEqual([]);
    expect(logs).toEqual([]);
  });

  // Checked by tsc (npm run typecheck): the @ts-expect-error fails the build if the line ever compiles (R58 M6).
  it("systemMutation's limit names only the global n8nAuthProbe bucket: a keyless per-user bucket doesn't compile", () => {
    const fn = systemMutation({
      action: "t",
      args: {},
      handler: async ({ limit }) => {
        await limit("n8nAuthProbe");
        // @ts-expect-error humanTiming is per user; called here it would become one global row
        await limit("humanTiming");
        return null;
      },
    });
    expect(fn).toBeTypeOf("function");
  });

  const FAILS = [
    ["Error", "error", "wrapper.unexpected_error", "Error"],
    ["AppError", "appError", "wrapper.unexpected_error", "AppError"],
    ["foreign ConvexError", "foreign", "wrapper.foreign_convex_error", "ConvexError"],
  ];

  it.each(FAILS)("systemMutation: a thrown %s is masked, logged once with fn and requestId, and rolled back", async (_l, fail, event, errorName) => {
    const t = makeProbeT();
    const logs = captureLogs();
    await expectMasked(t.mutation(probe.systemWrite, { fail }), "S3CRET");
    expect(await snapshot(t)).toEqual(EMPTY);
    const lines = wrapperLines(logs);
    expect(lines).toEqual([expect.objectContaining({ event, errorName, fn: "probe.systemWrite", level: "error" })]);
    expect(lines[0].requestId).toMatch(UUID);
    expect(JSON.stringify(logs)).not.toMatch(/probe bug|no caller|S3CRET/);
  });

  it("systemQuery: reads with now and today, makes no decision, and a throw is masked and logged with the function's name", async () => {
    const t = makeProbeT();
    await t.mutation(probe.systemWrite, {});
    const logs = captureLogs();
    const r = await t.query(probe.systemRead, {});
    expect(r.events).toBe(1);
    expect(r.today).toBe(todayUtc(r.now));
    expect(logs).toEqual([]);
    for (const [, fail] of FAILS) await expectMasked(t.query(probe.systemRead, { fail }), "S3CRET");
    expect(wrapperLines(logs).map((l) => [l.event, l.errorName, l.fn])).toEqual(FAILS.map(([, , event, errorName]) => [event, errorName, "testProbe:systemRead"]));
    expect(JSON.stringify(logs)).not.toMatch(/probe bug|no caller|S3CRET/);
  });

  // Task 3 deferred minor #4: the function name is resolved before the handler runs, so a metadata syscall that fails
  // after the handler threw can't replace the original error or swallow its wrapper.* line.
  it("systemQuery: a throwing handler logs exactly one wrapper.* line with its fn even if function metadata then fails", async () => {
    const t = makeProbeT();
    const convex = (globalThis as unknown as { Convex: object }).Convex;
    const realGet = Object.getOwnPropertyDescriptor(convex, "asyncSyscall")!.get!;
    vi.spyOn(convex as { asyncSyscall: unknown }, "asyncSyscall", "get").mockImplementation(() => {
      const real = realGet.call(convex) as (op: string, json: string) => Promise<string>;
      return (op: string, json: string) =>
        op === "1.0/getFunctionMetadata" && metaSwitch.down ? Promise.reject(new Error("metadata unavailable")) : real(op, json);
    });
    const logs = captureLogs();
    try {
      const e = await t.query(probe.systemRead, { fail: "metaDown" }).then(
        () => new Error("expected rejection"),
        (err: unknown) => err,
      );
      expect(String(e)).toContain("probe bug in systemRead"); // the original error, not the metadata failure
    } finally {
      metaSwitch.down = false;
    }
    const lines = wrapperLines(logs);
    expect(lines).toEqual([expect.objectContaining({ event: "wrapper.unexpected_error", errorName: "Error", fn: "testProbe:systemRead", level: "error" })]);
    expect(lines[0].requestId).toMatch(UUID);
  });

  it("systemAction: ctx carries runQuery, runMutation, now and its own requestId", async () => {
    const t = makeProbeT();
    const r = await t.action(probe.systemRun, {});
    expect(r.requestId).toMatch(UUID);
    expect(r.wrote.requestId).toMatch(UUID);
    expect(r.wrote.requestId).not.toBe(r.requestId);
    expect(r.read.events).toBe(1);
    expect(typeof r.now).toBe("number");
  });

  it.each(FAILS)("systemAction: a thrown %s is masked and logged once with fn and requestId", async (_l, fail, event, errorName) => {
    const t = makeProbeT();
    const logs = captureLogs();
    await expectMasked(t.action(probe.systemRun, { fail }), "S3CRET");
    const lines = wrapperLines(logs);
    expect(lines).toEqual([expect.objectContaining({ event, errorName, fn: "probe.systemRun", level: "error" })]);
    expect(lines[0].requestId).toMatch(UUID);
    expect(JSON.stringify(logs)).not.toMatch(/probe bug|no caller|S3CRET/);
    // Actions are not transactional: the mutation the action already ran stays committed.
    expect(await events(t)).toHaveLength(1);
  });
});

// A cheap direct check through a test-only router mounted as convex/http. Each case pins one step of the order
// (size, config, signature, UTF-8, envelope, payload, mutation); Task 5 runs the full matrix against every real route.
describe("n8nRoute", () => {
  const KEY = "ab".repeat(32);
  const KEY_ID = "n2c-1";
  const BAD_SIG = `v1=${"0".repeat(64)}`;
  const INVALID_UTF8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
  const GENERIC = { 400: '{"error":"bad_request"}', 401: '{"error":"unauthorized"}', 500: '{"error":"server_error"}' } as const;
  const REJECT_KEYS = ["_method", "at", "event", "level", "reason", "requestId", "route", "status"];
  // n8nRoute's first act is minting the request's one requestId; pinning it proves the same id flows into the mutation.
  const ROUTE_RID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const pinRequestId = () => vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(ROUTE_RID);
  const makeRouteT = () =>
    makeT({
      "../../convex/testProbe.ts": () => import("./probe"),
      "../../convex/http.ts": async () => ({ default: (await import("./probe")).probeHttp }),
    });
  type Body = string | Uint8Array<ArrayBuffer>;
  const sign = async (body: Body, key = KEY) => `v1=${await hmacHex(key, body)}`;
  const bodyFor = (payload: Record<string, unknown>, o: { now?: number; keyId?: string } = {}) =>
    buildBody(o.keyId ?? KEY_ID, "evt-1", payload, o.now ?? Date.now());
  // JSON allows trailing whitespace, so padding keeps a body valid while setting its exact byte size.
  const padTo = (body: string, bytes: number) => body + " ".repeat(bytes - new TextEncoder().encode(body).length);
  async function post(t: T, body: Body, sig?: string | null) {
    const s = sig === undefined ? await sign(body) : sig;
    return t.fetch("/probe", { method: "POST", body, headers: s === null ? {} : { [SIGNATURE_HEADER]: s } });
  }
  async function expectResponse(res: Response, status: number, body: string) {
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(serviceHeadersOf(res.headers)).toEqual(SERVICE_HEADERS);
    expect(await res.text()).toBe(body);
  }
  const rejects = (logs: Line[]) => logs.filter((l) => l.event === "n8n.reject");

  beforeEach(() => {
    vi.stubEnv("LENDLOOP_N2C_KEY", KEY);
    vi.stubEnv("LENDLOOP_N2C_KEY_ID", KEY_ID);
  });

  it("a signed request runs the service mutation: 200 with its data; the identical request again is a replay → 401", async () => {
    const t = makeRouteT();
    const logs = captureLogs();
    const body = bodyFor({ mode: "allow", note: "hi" });
    const res = await post(t, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(serviceHeadersOf(res.headers)).toEqual(SERVICE_HEADERS);
    expect(await res.json()).toMatchObject({ eventId: "evt-1", checkEventId: "evt-1" });
    expect(rejects(logs)).toEqual([]);
    await expectResponse(await post(t, body), 401, GENERIC[401]);
    const reject = rejects(logs);
    expect(reject).toEqual([expect.objectContaining({ route: "probe.route", status: 401, reason: "replay", level: "warn" })]);
    // One requestId joins the route's reject line to the mutation's replay line (ASVS 16.2.1).
    const replay = logs.filter((l) => l.event === "n8n.replay");
    expect(replay).toHaveLength(1);
    expect(reject[0].requestId).toMatch(UUID);
    expect(replay[0].requestId).toBe(reject[0].requestId);
    expect(await auditRows(t)).toHaveLength(1);
    expect(await events(t)).toHaveLength(1);
  });

  // serviceMutation mints no id of its own (its allow test pins that), so the route's one mint is the only id there is.
  it("an allowed request: the audit row and run's ctx carry the requestId the route minted", async () => {
    const t = makeRouteT();
    const uuid = pinRequestId();
    const res = await post(t, bodyFor({ mode: "allow" }));
    expect(res.status).toBe(200);
    expect(uuid).toHaveBeenCalledTimes(1);
    expect(((await res.json()) as { requestId: string }).requestId).toBe(ROUTE_RID);
    expect(await auditRows(t)).toEqual([expect.objectContaining({ requestId: ROUTE_RID, actor: "n8n", decision: "allow" })]);
  });

  it("an unknown field's name is signer-supplied, so the reject reason is just unknown_field and the name is never logged", async () => {
    const t = makeRouteT();
    const logs = captureLogs();
    await expectResponse(await post(t, bodyFor({ mode: "allow", "alice@example.test": "x" })), 400, GENERIC[400]);
    expect(rejects(logs)).toEqual([expect.objectContaining({ status: 400, reason: "unknown_field" })]);
    expect(JSON.stringify(logs)).not.toContain("alice");
    expect(await nonces(t)).toEqual([]);
  });

  // Checked by tsc (npm run typecheck): each @ts-expect-error fails the build if its line ever compiles (R8).
  it("the compiler ties fields and optional to the mutation's payload keys", () => {
    const mode = oneOf("allow");
    const note = text(0, 20);
    expect(n8nRoute({ action: "t", mutation: serviceRef, fields: { mode, note }, optional: ["note"] })).toBeTypeOf("function");
    // @ts-expect-error a payload key (note) without a field check
    n8nRoute({ action: "t", mutation: serviceRef, fields: { mode } });
    // @ts-expect-error a field check for a key the payload doesn't have
    n8nRoute({ action: "t", mutation: serviceRef, fields: { mode, note, extra: mode } });
    // @ts-expect-error mode is required by the mutation, so the route may not treat it as optional
    n8nRoute({ action: "t", mutation: serviceRef, fields: { mode, note }, optional: ["mode"] });
    // @ts-expect-error optional names a key the payload doesn't have
    n8nRoute({ action: "t", mutation: serviceRef, fields: { mode, note }, optional: ["extra"] });
    // An empty payload takes exactly {}: `{}` as a type would let any extra field through (excess checks skip it).
    expect(n8nRoute({ action: "t", mutation: internal.n8n.overdue, fields: {} })).toBeTypeOf("function");
    // @ts-expect-error a field check for a route whose mutation takes an empty payload
    n8nRoute({ action: "t", mutation: internal.n8n.overdue, fields: { extra: mode } });
  });

  it("a body of exactly MAX_BODY_BYTES is accepted", async () => {
    const t = makeRouteT();
    const res = await post(t, padTo(bodyFor({ mode: "allow" }), MAX_BODY_BYTES));
    expect(res.status).toBe(200);
  });

  // R46: the body is never read past the cap. A stream that serves `total` bytes in chunks of `chunk` and records what it
  // served and whether it was cancelled, so a test can prove how far the route read.
  function countingBody(total: number, chunk = 1024, fill?: Uint8Array) {
    const seen = { served: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (seen.served >= total) return c.close();
        const n = Math.min(chunk, total - seen.served);
        c.enqueue(fill ? fill.slice(seen.served, seen.served + n) : new Uint8Array(n).fill(0x20));
        seen.served += n;
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return { stream, seen };
  }
  const postStream = async (t: T, stream: ReadableStream<Uint8Array>, headers: Record<string, string>) =>
    t.fetch("/probe", { method: "POST", body: stream, headers, duplex: "half" } as RequestInit);
  const tooLarge = async (t: T, logs: Line[], res: Response) => {
    await expectResponse(res, 400, GENERIC[400]);
    expect(rejects(logs)).toEqual([expect.objectContaining({ status: 400, reason: "body_too_large" })]);
    expect(await nonces(t)).toEqual([]);
  };

  describe("the body cap is enforced before the body is read (R46)", () => {
    it("content-length exactly MAX_BODY_BYTES with that body → 200", async () => {
      const t = makeRouteT();
      const body = padTo(bodyFor({ mode: "allow" }), MAX_BODY_BYTES);
      const res = await t.fetch("/probe", { method: "POST", body, headers: { [SIGNATURE_HEADER]: await sign(body), "content-length": String(MAX_BODY_BYTES) } });
      expect(res.status).toBe(200);
    });

    it("a stream of exactly MAX_BODY_BYTES in 1000-byte chunks and no content-length → 200 (read to its end)", async () => {
      const t = makeRouteT();
      const body = padTo(bodyFor({ mode: "allow" }), MAX_BODY_BYTES);
      const { stream, seen } = countingBody(MAX_BODY_BYTES, 1000, new TextEncoder().encode(body));
      expect((await postStream(t, stream, { [SIGNATURE_HEADER]: await sign(body) })).status).toBe(200);
      expect(seen).toEqual({ served: MAX_BODY_BYTES, cancelled: false });
    });

    it("content-length MAX_BODY_BYTES + 1 → 400 body_too_large, the body never read", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const { stream, seen } = countingBody(MAX_BODY_BYTES + 1);
      await tooLarge(t, logs, await postStream(t, stream, { "content-length": String(MAX_BODY_BYTES + 1) }));
      expect(seen.served).toBeLessThanOrEqual(1024); // at most the stream's own first fill: nothing was asked of it
      expect(seen.cancelled).toBe(false);
    });

    it("a lying content-length (10, then 1 MiB served) → 400, cut off at the cap and cancelled", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const { stream, seen } = countingBody(1 << 20);
      await tooLarge(t, logs, await postStream(t, stream, { "content-length": "10" }));
      expect(seen.cancelled).toBe(true);
      // the cap plus the chunk that crossed it, and at most one chunk the stream filled ahead
      expect(seen.served).toBeGreaterThan(MAX_BODY_BYTES);
      expect(seen.served).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * 1024);
    });

    it("content-length exactly MAX_BODY_BYTES, then more served → 400, cut off at the cap and cancelled", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const { stream, seen } = countingBody(2 * MAX_BODY_BYTES, 4096);
      await tooLarge(t, logs, await postStream(t, stream, { "content-length": String(MAX_BODY_BYTES) }));
      expect(seen.cancelled).toBe(true);
      expect(seen.served).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * 4096);
    });

    it("no content-length and a 1 MiB stream → 400, cut off at the cap and cancelled", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const { stream, seen } = countingBody(1 << 20);
      await tooLarge(t, logs, await postStream(t, stream, {}));
      expect(seen.cancelled).toBe(true);
      expect(seen.served).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * 1024);
    });

    it.each(["-1", "abc", "1e3", "16.0", "0x10", "10, 10", "+10", "", " "])("content-length %j is no plain non-negative integer → 400, the body never read", async (cl) => {
      const t = makeRouteT();
      const logs = captureLogs();
      const body = bodyFor({ mode: "allow" });
      const { stream, seen } = countingBody(body.length, 1 << 16, new TextEncoder().encode(body));
      const res = await postStream(t, stream, { [SIGNATURE_HEADER]: await sign(body), "content-length": cl });
      if (cl.trim() === "") {
        // the Fetch Headers API trims the value, so an empty or blank header reads as "": still no integer
        expect(new Headers({ "content-length": cl }).get("content-length")).toBe("");
      }
      await tooLarge(t, logs, res);
      expect(seen.cancelled).toBe(false);
    });

    // R58 I3: a client that goes away mid-body. The read throws, so the request is a generic 500 (as arrayBuffer() made
    // it before R46), never a truncated body that would then fail its signature as a probe.
    it("a body stream that errors mid-read → 500 generic, one unexpected_error reject line, no probe counted", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const counter = vi.spyOn(rateLimiter, "limit");
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          if (pulls++ === 0) c.enqueue(new Uint8Array(100).fill(0x20));
          else c.error(new Error("client went away P4YLD"));
        },
      });
      await expectResponse(await postStream(t, stream, {}), 500, GENERIC[500]);
      expect(rejects(logs)).toEqual([expect.objectContaining({ status: 500, reason: "unexpected_error", level: "error" })]);
      expect(Object.keys(rejects(logs)[0]).sort()).toEqual(REJECT_KEYS);
      expect(counter).not.toHaveBeenCalled();
      expect(await nonces(t)).toEqual([]);
      expect(await events(t)).toEqual([]);
      expect(JSON.stringify(logs)).not.toContain("P4YLD");
    });

    it("content-length 0 with an empty body passes the cap (then fails as no signature: 401)", async () => {
      const t = makeRouteT();
      const logs = captureLogs();
      const res = await t.fetch("/probe", { method: "POST", headers: { "content-length": "0" } });
      await expectResponse(res, 401, GENERIC[401]);
      expect(rejects(logs)).toEqual([expect.objectContaining({ status: 401, reason: "bad_signature" })]);
    });
  });

  type Case = { body?: Body; payload?: Record<string, unknown>; now?: number; keyId?: string; sig?: string | null; env?: [string, string | undefined][] };
  it.each<[string, Case, 400 | 401 | 500, string]>([
    ["MAX_BODY_BYTES + 1 with the keys unset → 400 (size is checked first)", { body: padTo(bodyFor({ mode: "allow" }), MAX_BODY_BYTES + 1), env: [["LENDLOOP_N2C_KEY", undefined]] }, 400, "body_too_large"],
    ["the key unset and a bad signature → 500 (config before the signature)", { sig: BAD_SIG, env: [["LENDLOOP_N2C_KEY", undefined]] }, 500, "config_missing"],
    ["the key ID unset → 500", { env: [["LENDLOOP_N2C_KEY_ID", undefined]] }, 500, "config_missing"],
    ["an empty key → 500", { env: [["LENDLOOP_N2C_KEY", ""]] }, 500, "config_missing"],
    ["no signature header → 401", { sig: null }, 401, "bad_signature"],
    ["a malformed signature header → 401", { sig: "v1=XYZ" }, 401, "bad_signature"],
    ["a bad signature over invalid UTF-8 → 401 (the signature before UTF-8)", { body: INVALID_UTF8, sig: BAD_SIG }, 401, "bad_signature"],
    ["a valid signature over invalid UTF-8 → 400", { body: INVALID_UTF8 }, 400, "bad_utf8"],
    ["issuedAt 300 001 ms old → 401", { now: Date.now() - 300_001 }, 401, "stale"],
    ["another key ID → 401", { keyId: "n2c-0" }, 401, "unknown_key"],
    ["an undeclared payload field → 400", { payload: { mode: "allow", extra: "x" } }, 400, "unknown_field"],
    ["a missing payload field → 400", { payload: {} }, 400, "missing_field:mode"],
    ["a payload field that fails its check → 400", { payload: { mode: "checkCrash" } }, 400, "bad_field:mode"],
    ["a check deny → 400 with the code as the reason", { payload: { mode: "deny" } }, 400, "CONFLICT"],
    ["run throws → 500", { payload: { mode: "runThrows" } }, 500, "unexpected_error"],
    ["run throws a foreign ConvexError → 500", { payload: { mode: "runForeign" } }, 500, "unexpected_error"],
  ])("%s", async (_label, c, status, reason) => {
    const t = makeRouteT();
    // P4YLD: a distinctive payload value, asserted absent from every log line below.
    const body = c.body ?? bodyFor({ note: "P4YLD", ...(c.payload ?? { mode: "allow" }) }, { now: c.now, keyId: c.keyId });
    const sig = c.sig === undefined ? await sign(body) : c.sig;
    for (const [k, val] of c.env ?? []) vi.stubEnv(k, val);
    const logs = captureLogs();
    await expectResponse(await post(t, body, sig), status, GENERIC[status]);
    const lines = rejects(logs);
    expect(lines).toEqual([expect.objectContaining({ route: "probe.route", status, reason, level: status === 500 ? "error" : "warn" })]);
    expect(Object.keys(lines[0]).sort()).toEqual(REJECT_KEYS);
    // Every line of the request (reject, config_missing, deny, wrapper.*) carries the one requestId.
    expect(lines[0].requestId).toMatch(UUID);
    expect([...new Set(logs.map((l) => l.requestId))]).toEqual([lines[0].requestId]);
    expect(logs.some((l) => l.event === "n8n.config_missing")).toBe(reason === "config_missing");
    // A deny commits the nonce; every other rejection writes nothing.
    expect(await nonces(t)).toHaveLength(reason === "CONFLICT" ? 1 : 0);
    expect(await auditRows(t)).toEqual([]);
    expect(await events(t)).toEqual([]);
    // Never the key, the signature, the nonce or a payload value in a log line.
    const logged = JSON.stringify(logs);
    for (const secret of [KEY, sig?.slice(3), typeof body === "string" ? (JSON.parse(body) as { nonce: string }).nonce : undefined, "P4YLD", "S3CRET", "probe bug"]) {
      if (secret) expect(logged).not.toContain(secret);
    }
  });

  it("a mutation throw is masked at both layers, and the reject line and both wrapper lines share the route's requestId", async () => {
    const t = makeRouteT();
    const logs = captureLogs();
    pinRequestId();
    await expectResponse(await post(t, bodyFor({ mode: "runForeign" })), 500, GENERIC[500]);
    expect(wrapperLines(logs).map((l) => [l.event, l.fn, l.requestId])).toEqual([
      ["wrapper.foreign_convex_error", "probe.service", ROUTE_RID],
      ["wrapper.unexpected_error", "probe.route", ROUTE_RID],
    ]);
    expect(rejects(logs)).toEqual([expect.objectContaining({ status: 500, reason: "unexpected_error", requestId: ROUTE_RID })]);
  });
});
