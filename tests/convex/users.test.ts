import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import { EDGE_ADDRESSES, REFUSED_ADDRESSES } from "../fixtures/addresses";
import { IDENTITIES, as, auditRows, makeT, seedUsers, type T } from "./setup";

// Freeze only Date so exact timestamps are deterministic; convex-test still needs real setTimeout.
// Start before every date a test sets: convex-test's transaction clock never runs backwards, so a
// start at the real clock would pin later, earlier-dated setSystemTime calls to the real "now".
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 10, 1));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function userBySubject(t: T, subject: string) {
  return t.run((ctx) =>
    ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkUserId", subject))
      .unique(),
  );
}

// Takes deliberately ill-typed claims (non-string name/email) to test the provisioning boundary.
// A completed session with a sid unless the identity says otherwise.
async function ensureAs(t: T, identity: Record<string, unknown>) {
  return t.withIdentity({ sts: "active", sid: `sess_${String(identity.subject)}`, ...identity } as Parameters<T["withIdentity"]>[0]).mutation(api.users.ensure, {});
}

describe("users.ensure", () => {
  it("ensure creates user with role user", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 1, 9));
    const t = makeT();
    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    const u = await userBySubject(t, IDENTITIES.owner.subject);
    const _id = u!._id;
    expect(u).toEqual({
      _id,
      _creationTime: expect.any(Number),
      tokenIdentifier: `https://convex.test|${IDENTITIES.owner.subject}`,
      clerkUserId: IDENTITIES.owner.subject,
      role: "user",
      trustedLender: false,
      displayName: "Olive Owner",
      email: "owner@example.test",
      createdAt: Date.UTC(2026, 11, 1, 9),
      lastSeenAt: Date.UTC(2026, 11, 1, 9),
    });
    const rows = await auditRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor: "user",
      actorId: _id,
      action: "user.first_seen",
      targetType: "users",
      targetId: _id,
      decision: "allow",
    });
    expect(rows[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("ensure twice keeps one row and updates lastSeenAt", async () => {
    const t = makeT();
    vi.setSystemTime(Date.UTC(2026, 11, 1, 9));
    await as(t, "owner").mutation(api.users.ensure, {});
    vi.setSystemTime(Date.UTC(2026, 11, 2, 9));
    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    const all = await t.run((ctx) => ctx.db.query("users").collect());
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ createdAt: Date.UTC(2026, 11, 1, 9), lastSeenAt: Date.UTC(2026, 11, 2, 9) });
    expect((await auditRows(t)).map((r) => r.action)).toEqual(["user.first_seen"]);
  });

  it("ensure ignores role in identity claims", async () => {
    const t = makeT();
    await ensureAs(t, { ...IDENTITIES.owner, role: "admin", trustedLender: true, suspendedAt: 1, anonymizedAt: 1 });
    const u = await userBySubject(t, IDENTITIES.owner.subject);
    expect(u).toMatchObject({ role: "user", trustedLender: false });
    expect(u).not.toHaveProperty("suspendedAt");
    expect(u).not.toHaveProperty("anonymizedAt");
  });

  it("ensure never changes role or trustedLender of an existing row", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.admin, { trustedLender: true }));
    await ensureAs(t, { ...IDENTITIES.admin, role: "user", trustedLender: false });
    expect(await t.run((ctx) => ctx.db.get(users.admin))).toMatchObject({ role: "admin", trustedLender: true });
  });

  it("ensure tolerates missing name and email", async () => {
    const t = makeT();
    expect(await ensureAs(t, { subject: "user_bare" })).toEqual({ ok: true, data: null });
    const u = await userBySubject(t, "user_bare");
    expect(u!.displayName).toBe("Neighbor");
    expect(u).not.toHaveProperty("email");
    await ensureAs(t, { subject: "user_empty", name: "", email: "" });
    const e = await userBySubject(t, "user_empty");
    expect(e!.displayName).toBe("Neighbor");
    expect(e).not.toHaveProperty("email");
  });

  it("ensure rejects any client-supplied fields (no mass assignment)", async () => {
    const t = makeT();
    const extra = { role: "admin" } as unknown as Record<string, never>;
    await expect(as(t, "owner").mutation(api.users.ensure, extra)).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
  });

  it("ensure stores clerkUserId from identity.subject", async () => {
    const t = makeT();
    await ensureAs(t, { subject: "user_2abcDEF", issuer: "https://clerk.example", name: "Sam" });
    const u = await userBySubject(t, "user_2abcDEF");
    expect(u).toMatchObject({ clerkUserId: "user_2abcDEF", tokenIdentifier: "https://clerk.example|user_2abcDEF" });
  });

  it("anonymous ensure returns UNAUTHENTICATED, logs, and writes nothing", async () => {
    const t = makeT();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await t.mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
    expect(await auditRows(t)).toHaveLength(0);
    const lines = warn.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toContainEqual(
      expect.objectContaining({ event: "authz.deny", fn: "users.ensure", code: "UNAUTHENTICATED", decision: "deny" }),
    );
  });
});

describe("display name and email cleaning", () => {
  const cases: [string, unknown, string][] = [
    ["60 code points kept", "😀".repeat(60), "😀".repeat(60)],
    ["61 code points truncated to 60", "😀".repeat(61), "😀".repeat(60)],
    ["61 ascii truncated", "a".repeat(60) + "b", "a".repeat(60)],
    ["trimmed", "  Pat  ", "Pat"],
    ["NFC normalized", "Jose\u0301", "Jos\u00e9"],
    ["whitespace only", "   ", "Neighbor"],
    ["bidi override", "\u202eevil", "Neighbor"],
    ["zero width", "a\u200bb", "Neighbor"],
    ["line break", "a\nb", "Neighbor"],
    ["lone surrogate", "a\uD800b", "Neighbor"],
    ["non-string", 42, "Neighbor"],
    // R45: a name with a link is mailed from LendLoop's own sender, so it is never stored
    ["R45 the phishing name (a bare domain)", "LendLoop Security - verify at lendloop-help.com", "Neighbor"],
    ["R45 www.", "www.pat", "Neighbor"],
    ["R45 @", "pat@home", "Neighbor"],
    ["R45 a scheme", "Pat http://x", "Neighbor"],
    ["R45 fullwidth full stop", "pat\uFF0Ecom", "Neighbor"],
    ["R45 a link that fits in the 60 kept", "a".repeat(54) + " x.com", "Neighbor"],
    ["R45 a link cut off past 60 is gone with the cut", "a".repeat(59) + " x.com", "a".repeat(59)],
    ["R45 near miss: St. John", "St. John", "St. John"],
    ["R45 near miss: initials", "J.R.R. Tolkien", "J.R.R. Tolkien"],
  ];
  it.each(cases)("display name: %s", async (_label, name, expected) => {
    const t = makeT();
    await ensureAs(t, { subject: "user_n", name });
    expect((await userBySubject(t, "user_n"))!.displayName).toBe(expected);
  });

  const emails: [string, unknown, string | undefined][] = [
    ["plain", "pat@example.test", "pat@example.test"],
    ["254 chars kept", "a".repeat(241) + "@example.test", "a".repeat(241) + "@example.test"],
    ["255 chars dropped", "a".repeat(242) + "@example.test", undefined],
    ["header injection", "pat@example.test\r\nBcc: x@evil.test", undefined],
    ["space", "pat @example.test", undefined],
    ["no at", "pat.example.test", undefined],
    ["two ats", "a@b@c", undefined],
    ["bidi", "pat\u202e@example.test", undefined],
    ["non-string", 7, undefined],
    // R36: the one rule n8n applies, so a stored address is one n8n sends to.
    ["2 characters (one under the minimum)", "a@", undefined],
    ["a lone surrogate", `pat${String.fromCharCode(0xd800)}@example.test`, undefined],
    ...REFUSED_ADDRESSES.map(([label, a]): [string, unknown, undefined] => [`refused by n8n: ${label}`, a, undefined]),
    ...EDGE_ADDRESSES.map(([label, a]): [string, unknown, string] => [`kept: ${label}`, a, a]),
  ];
  it.each(emails)("email: %s", async (_label, email, expected) => {
    const t = makeT();
    await ensureAs(t, { subject: "user_e", name: "E", email });
    expect((await userBySubject(t, "user_e"))!.email).toBe(expected);
  });

  it("R36: re-syncing with an address n8n refuses clears the stored one (it is stored as no email)", async () => {
    const t = makeT();
    await ensureAs(t, { subject: "user_e", name: "E", email: "pat@example.test" });
    expect((await userBySubject(t, "user_e"))!.email).toBe("pat@example.test");
    await ensureAs(t, { subject: "user_e", name: "E", email: '"pat"@example.test' });
    expect(await userBySubject(t, "user_e")).not.toHaveProperty("email");
  });

  it("R45: a re-sync whose new name holds a link replaces the stored name with Neighbor", async () => {
    const t = makeT();
    await ensureAs(t, { subject: "user_r", name: "Pat" });
    expect((await userBySubject(t, "user_r"))!.displayName).toBe("Pat");
    await ensureAs(t, { subject: "user_r", name: "Pat - lendloop-help.com" });
    expect((await userBySubject(t, "user_r"))!.displayName).toBe("Neighbor");
  });
});

describe("re-sync and reactivation", () => {
  it("normal re-sync updates a changed email and name without a new audit row", async () => {
    const t = makeT();
    await as(t, "owner").mutation(api.users.ensure, {});
    await ensureAs(t, { ...IDENTITIES.owner, name: "Olive Renamed", email: "new@example.test" });
    expect(await userBySubject(t, IDENTITIES.owner.subject)).toMatchObject({
      displayName: "Olive Renamed",
      email: "new@example.test",
    });
    await ensureAs(t, { subject: IDENTITIES.owner.subject, name: "Olive Renamed" });
    expect(await userBySubject(t, IDENTITIES.owner.subject)).not.toHaveProperty("email");
    expect((await auditRows(t)).map((r) => r.action)).toEqual(["user.first_seen"]);
  });

  it("anonymized user who signs in again is reactivated with the current identity's data", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { anonymizedAt: 5, anonymizedBy: "retention", displayName: undefined, email: undefined }));
    vi.setSystemTime(Date.UTC(2026, 11, 3, 8));
    await ensureAs(t, { ...IDENTITIES.owner, name: "Olive Back", email: "back@example.test" });
    const u = await t.run((ctx) => ctx.db.get(users.owner));
    expect(u).not.toHaveProperty("anonymizedAt");
    expect(u).not.toHaveProperty("anonymizedBy");
    expect(u).toMatchObject({ displayName: "Olive Back", email: "back@example.test", lastSeenAt: Date.UTC(2026, 11, 3, 8) });
    const rows = (await auditRows(t)).filter((r) => r.action === "user.reactivated");
    expect(rows).toEqual([
      expect.objectContaining({ actor: "user", actorId: users.owner, targetType: "users", targetId: users.owner, decision: "allow" }),
    ]);
  });
  it.each([
    ["the operator anonymized", { anonymizedBy: "operator" as const }],
    ["a legacy anonymized row with no anonymizedBy", {}],
  ])("ensure refuses a row %s and leaves it unchanged", async (_label, by) => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { anonymizedAt: 5, displayName: undefined, email: undefined, ...by }));
    const before = await t.run((ctx) => ctx.db.get(users.owner));
    const sessionsBefore = await t.run((ctx) => ctx.db.query("sessions").collect());
    const logs: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void logs.push(JSON.parse(String(a[0]))));
    vi.setSystemTime(Date.UTC(2026, 11, 3, 8));
    expect(await ensureAs(t, { ...IDENTITIES.owner, name: "Olive Back", email: "back@example.test" })).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect(await t.run((ctx) => ctx.db.get(users.owner))).toEqual(before);
    expect(await t.run((ctx) => ctx.db.query("sessions").collect())).toEqual(sessionsBefore);
    expect(logs).toContainEqual(expect.objectContaining({ event: "authz.deny", fn: "users.ensure", code: "NOT_PROVISIONED", reason: "operator_erased" }));
    expect((await auditRows(t)).filter((r) => r.action === "users.ensure")).toEqual([
      expect.objectContaining({ actor: "user", actorId: users.owner, action: "users.ensure", decision: "deny", reason: "operator_erased" }),
    ]);
  });

  it("ensure refuses a second time without growing anything but the audit trail", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { anonymizedAt: 5, anonymizedBy: "operator" }));
    for (let i = 0; i < 2; i++) expect(await ensureAs(t, IDENTITIES.owner)).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect((await auditRows(t)).filter((r) => r.action === "users.ensure")).toHaveLength(2);
    expect(await t.run((ctx) => ctx.db.get(users.owner))).toMatchObject({ anonymizedAt: 5, anonymizedBy: "operator" });
  });
});

describe("anonymized callers (spec 6.8)", () => {
  const TOOL = { name: "Drill", category: "power_tools", condition: "good", description: "d" } as const;
  const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ConvexError<{ code: string }>).data;

  it("an anonymized row is NOT_PROVISIONED (query throws; mutation denies log-only) until ensure reactivates it", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { anonymizedAt: 5, anonymizedBy: "retention", displayName: undefined, email: undefined }));
    expect(await code(as(t, "owner").query(api.users.me, {}))).toEqual({ code: "NOT_PROVISIONED" });
    const before = await auditRows(t);
    expect(await as(t, "owner").mutation(api.tools.create, TOOL)).toEqual({ ok: false, code: "NOT_PROVISIONED" });
    expect(await auditRows(t)).toEqual(before);
    expect(await t.run((ctx) => ctx.db.query("tools").collect())).toEqual([]);

    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect((await auditRows(t)).filter((r) => r.action === "user.reactivated")).toHaveLength(1);
    expect(await as(t, "owner").query(api.users.me, {})).toMatchObject({ displayName: "Olive Owner" });
    expect(await as(t, "owner").mutation(api.tools.create, TOOL)).toMatchObject({ ok: true });
  });

  it("an anonymized, suspended user is still suspended after reactivation", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { anonymizedAt: 5, anonymizedBy: "retention", email: undefined, suspendedAt: 1, suspendedBy: "operator", suspensionReason: "abuse" }));
    expect(await code(as(t, "owner").query(api.users.me, {}))).toEqual({ code: "NOT_PROVISIONED" });
    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await code(as(t, "owner").query(api.users.me, {}))).toEqual({ code: "ACCOUNT_SUSPENDED" });
  });
});

describe("suspension", () => {
  it("suspended user me throws ACCOUNT_SUSPENDED", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { suspendedAt: 1, suspendedBy: users.admin, suspensionReason: "spam" }));
    const err = await as(t, "owner")
      .query(api.users.me, {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConvexError);
    expect((err as ConvexError<{ code: string }>).data).toEqual({ code: "ACCOUNT_SUSPENDED" });
    expect(await as(t, "other").query(api.users.me, {})).toMatchObject({ role: "user" });
  });

  it("ensure does not clear suspension", async () => {
    const t = makeT();
    const users = await seedUsers(t);
    const suspension = { suspendedAt: 1, suspendedBy: "operator" as const, suspensionReason: "abuse" };
    await t.run((ctx) => ctx.db.patch(users.owner, suspension));
    expect(await as(t, "owner").mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
    expect(await t.run((ctx) => ctx.db.get(users.owner))).toMatchObject(suspension);
  });
});

describe("users.me", () => {
  it("me returns todayUtc", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 10, 23, 30));
    const t = makeT();
    await seedUsers(t);
    const me = await as(t, "owner").query(api.users.me, {});
    expect(me).toEqual({ displayName: "Olive Owner", role: "user", trustedLender: false, todayUtc: "2026-12-10" });
    expect(Object.keys(me).sort()).toEqual(["displayName", "role", "todayUtc", "trustedLender"]);
  });

  it("me reflects role from the users table", async () => {
    const t = makeT();
    await seedUsers(t);
    expect(await as(t, "admin").query(api.users.me, {})).toMatchObject({ role: "admin" });
  });
});
