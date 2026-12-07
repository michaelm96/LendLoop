// @vitest-environment node
// The admin server actions (spec §4.8, Task 9; ASVS 7.4.2): each admin mutation carries an assertion minted here for the
// session's admin, that action and exactly the args sent. Suspension: Convex decides first; Clerk is called only after
// Convex says ok, and only with the clerkUserId Convex returned.
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getToken: vi.fn<() => Promise<string | null>>(),
  banUser: vi.fn<(id: string) => Promise<unknown>>(),
  unbanUser: vi.fn<(id: string) => Promise<unknown>>(),
  fetchMutation: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  fetchQuery: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  order: [] as string[],
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ getToken: h.getToken, userId: ADMIN }),
  clerkClient: async () => ({ users: { banUser: h.banUser, unbanUser: h.unbanUser } }),
}));
vi.mock("convex/nextjs", () => ({ fetchMutation: h.fetchMutation, fetchQuery: h.fetchQuery }));
// Next resolves server-only to an empty module on the server; under vitest its default export throws.
vi.mock("server-only", () => ({}));

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { verifyAssertion, argsHash } from "../../convex/lib/assertion";
import * as actions from "../../app/(signed-in)/admin/actions";
import { removeListingAction, retryClerkBanAction, setTrustedLenderAction, suspendUserAction, unsuspendUserAction } from "../../app/(signed-in)/admin/actions";

const KEY = "s".repeat(64);

const TOKEN = "session-token";
const SERVER = "http://convex-backend:3210"; // CONVEX_SERVER_URL, as compose sets it for the app image (C7b)
const USER_ID = "k57abc123users";
const REASON = "harassment of a lender";
const CLERK_ID = "user_FROM_CONVEX";
const ADMIN = "user_ACTING_ADMIN"; // the session's Clerk user id: the "subject" Convex's own lines carry
const CLERK_ERR = "Clerk exploded with user_FROM_CONVEX in the message";

const fnName = (mock: { mock: { calls: unknown[][] } }, i = 0) =>
  getFunctionName(mock.mock.calls[i][0] as Parameters<typeof getFunctionName>[0]);

let errSpy: ReturnType<typeof vi.spyOn>;
let infoSpy: ReturnType<typeof vi.spyOn>;
const logLines = () => errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
const infoLines = () => infoSpy.mock.calls.map((c: unknown[]) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  h.order.length = 0;
  h.getToken.mockResolvedValue(TOKEN);
  vi.stubEnv("CONVEX_SERVER_URL", SERVER);
  vi.stubEnv("ADMIN_ASSERTION_KEY", KEY);
  h.fetchMutation.mockImplementation(async () => {
    h.order.push("convex");
    return { ok: true, data: { clerkUserId: CLERK_ID } };
  });
  h.fetchQuery.mockImplementation(async () => {
    h.order.push("convex");
    return { clerkUserId: CLERK_ID, suspended: true };
  });
  h.banUser.mockImplementation(async () => {
    h.order.push("clerk");
    return {};
  });
  h.unbanUser.mockImplementation(async () => {
    h.order.push("clerk");
    return {};
  });
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  infoSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
  infoSpy.mockRestore();
  vi.unstubAllEnvs();
});

const expectNoClerk = () => {
  expect(h.banUser).not.toHaveBeenCalled();
  expect(h.unbanUser).not.toHaveBeenCalled();
};

const DENIALS = ["FORBIDDEN", "ACCOUNT_SUSPENDED", "NOT_FOUND", "CONFLICT", "INVALID_INPUT", "UNAUTHENTICATED", "NOT_PROVISIONED"];

// Final review M4: a completed Clerk call leaves one info line naming the operation and the Convex user id only.
describe("Clerk success log lines", () => {
  it.each([
    ["suspendUserAction", () => suspendUserAction(USER_ID, REASON), "clerk.ban.done", "ban"],
    ["unsuspendUserAction", () => unsuspendUserAction(USER_ID), "clerk.unban.done", "unban"],
    ["retryClerkBanAction", () => retryClerkBanAction(USER_ID), "clerk.ban.done", "ban"],
  ] as const)("%s: one success line with op and userId, and no PII", async (_name, call, event, op) => {
    await expect(call()).resolves.toEqual({ ok: true, clerk: "done" });
    const lines = infoLines();
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]);
    expect(line).toEqual({ at: expect.any(String), level: "info", event, op, userId: USER_ID, subject: ADMIN });
    expect(lines[0]).not.toContain(CLERK_ID);
    expect(lines[0]).not.toContain(REASON);
    expect(lines[0]).not.toContain(TOKEN);
    expect(logLines()).toEqual([]);
  });

  it("no success line when Convex refuses or Clerk fails", async () => {
    h.fetchMutation.mockResolvedValueOnce({ ok: false, code: "CONFLICT" });
    await suspendUserAction(USER_ID, REASON);
    h.banUser.mockRejectedValueOnce(new Error(CLERK_ERR));
    await suspendUserAction(USER_ID, REASON);
    expect(infoLines()).toEqual([]);
  });
});

// Final review A-M5: any signed-in user can call these actions with any string. One that isn't shaped like a Convex id is
// refused before it reaches Convex or a log line. Convex here throws as its argument validator would, which unchecked
// would log the string in admin.action.failed.
describe("a userId not shaped like a Convex id", () => {
  const JUNK = ["", "k57abc123USERS", "k57abc 123", "k57abc123users\n{\"level\":\"info\"}", "a".repeat(65)];
  it.each([
    ["suspendUserAction", (id: string) => suspendUserAction(id, REASON)],
    ["unsuspendUserAction", (id: string) => unsuspendUserAction(id)],
    ["retryClerkBanAction", (id: string) => retryClerkBanAction(id)],
  ] as const)("%s: INVALID_INPUT, no Convex or Clerk call, no log line", async (_name, call) => {
    h.fetchMutation.mockRejectedValue(new Error("ArgumentValidationError"));
    h.fetchQuery.mockRejectedValue(new Error("ArgumentValidationError"));
    for (const id of JUNK) await expect(call(id), JSON.stringify(id)).resolves.toEqual({ ok: false, code: "INVALID_INPUT", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expect(h.fetchQuery).not.toHaveBeenCalled();
    expectNoClerk();
    expect([...logLines(), ...infoLines()]).toEqual([]);
  });

  it("the longest id shape (64 lowercase letters and digits) still reaches Convex", async () => {
    const id = "k57".padEnd(64, "a1");
    await expect(unsuspendUserAction(id)).resolves.toEqual({ ok: true, clerk: "done" });
    expect(h.fetchMutation.mock.calls[0][1]).toEqual({ userId: id, assertion: expect.any(String) });
  });
});

describe("suspendUserAction", () => {
  it("Convex ok: calls suspendUser with the caller's token, then bans the Convex-returned clerkUserId", async () => {
    await expect(suspendUserAction(USER_ID, REASON)).resolves.toEqual({ ok: true, clerk: "done" });
    expect(h.fetchMutation).toHaveBeenCalledTimes(1);
    expect(fnName(h.fetchMutation)).toBe("admin:suspendUser");
    expect(h.fetchMutation.mock.calls[0][1]).toEqual({ userId: USER_ID, reason: REASON, assertion: expect.any(String) });
    expect(h.fetchMutation.mock.calls[0][2]).toStrictEqual({ url: SERVER, token: TOKEN });
    expect(h.banUser).toHaveBeenCalledTimes(1);
    expect(h.banUser).toHaveBeenCalledWith(CLERK_ID);
    expect(h.unbanUser).not.toHaveBeenCalled();
    expect(h.order).toEqual(["convex", "clerk"]);
  });

  it.each(DENIALS)("Convex ok:false %s: Clerk is never called and the code passes through", async (code) => {
    h.fetchMutation.mockResolvedValue({ ok: false, code });
    await expect(suspendUserAction(USER_ID, REASON)).resolves.toEqual({ ok: false, code, clerk: "skipped" });
    expectNoClerk();
  });

  it("Clerk ban throws: clerk 'failed', the Convex suspension stands, and one PII-free log line names the failure", async () => {
    h.banUser.mockRejectedValue(new Error(CLERK_ERR));
    await expect(suspendUserAction(USER_ID, REASON)).resolves.toEqual({ ok: true, clerk: "failed" });
    // No compensating call: Convex is the authority and the user stays locked out.
    expect(h.fetchMutation).toHaveBeenCalledTimes(1);
    expect(fnName(h.fetchMutation)).toBe("admin:suspendUser");
    const lines = logLines();
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]);
    expect(line).toMatchObject({ level: "error", event: "clerk.ban.failed", op: "ban", userId: USER_ID, subject: ADMIN });
    expect(lines[0]).not.toContain(CLERK_ID);
    expect(lines[0]).not.toContain(REASON);
    expect(lines[0]).not.toContain("exploded");
  });

  it("no session token: UNAUTHENTICATED and nothing is called", async () => {
    h.getToken.mockResolvedValue(null);
    await expect(suspendUserAction(USER_ID, REASON)).resolves.toEqual({ ok: false, code: "UNAUTHENTICATED", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expect(h.fetchQuery).not.toHaveBeenCalled();
    expectNoClerk();
  });

  it("Convex call throws (network, arg validation): generic failure, no Clerk call, no error text leaks", async () => {
    h.fetchMutation.mockRejectedValue(new Error("ArgumentValidationError: secret detail"));
    const r = await suspendUserAction(USER_ID, REASON);
    expect(r).toEqual({ ok: false, clerk: "skipped" });
    expect(JSON.stringify(r)).not.toContain("secret");
    expectNoClerk();
    expect(logLines().join("\n")).not.toContain("secret detail");
    // Who acted, though Convex never answered: the session's subject, the key Convex's own lines use.
    expect(logLines().map((l: string) => JSON.parse(l))).toEqual([
      { at: expect.any(String), level: "error", event: "admin.action.failed", op: "ban", userId: USER_ID, subject: ADMIN, error: "Error" },
    ]);
  });

  it.each([
    ["userId is not a string", 123, REASON],
    ["userId is an object", { $id: USER_ID }, REASON],
    ["reason is not a string", USER_ID, { text: REASON }],
    ["reason is missing", USER_ID, undefined],
  ])("tampered arguments (%s): INVALID_INPUT, nothing is called", async (_label, userId, reason) => {
    const r = await suspendUserAction(userId as string, reason as string);
    expect(r).toEqual({ ok: false, code: "INVALID_INPUT", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expectNoClerk();
  });

  it("double submit: each call is decided by Convex; a second CONFLICT never re-bans", async () => {
    await suspendUserAction(USER_ID, REASON);
    h.fetchMutation.mockResolvedValue({ ok: false, code: "CONFLICT" });
    await expect(suspendUserAction(USER_ID, REASON)).resolves.toEqual({ ok: false, code: "CONFLICT", clerk: "skipped" });
    expect(h.banUser).toHaveBeenCalledTimes(1);
  });
});

describe("unsuspendUserAction", () => {
  it("Convex ok: calls unsuspendUser with the caller's token, then unbans (never bans) the Convex-returned id", async () => {
    await expect(unsuspendUserAction(USER_ID)).resolves.toEqual({ ok: true, clerk: "done" });
    expect(fnName(h.fetchMutation)).toBe("admin:unsuspendUser");
    expect(h.fetchMutation.mock.calls[0][1]).toEqual({ userId: USER_ID, assertion: expect.any(String) });
    expect(h.fetchMutation.mock.calls[0][2]).toStrictEqual({ url: SERVER, token: TOKEN });
    expect(h.unbanUser).toHaveBeenCalledTimes(1);
    expect(h.unbanUser).toHaveBeenCalledWith(CLERK_ID);
    expect(h.banUser).not.toHaveBeenCalled();
    expect(h.order).toEqual(["convex", "clerk"]);
  });

  it.each(DENIALS)("Convex ok:false %s: Clerk is never called and the code passes through", async (code) => {
    h.fetchMutation.mockResolvedValue({ ok: false, code });
    await expect(unsuspendUserAction(USER_ID)).resolves.toEqual({ ok: false, code, clerk: "skipped" });
    expectNoClerk();
  });

  it("Clerk unban throws: clerk 'failed' and a PII-free clerk.ban.failed line with op unban", async () => {
    h.unbanUser.mockRejectedValue(new Error(CLERK_ERR));
    await expect(unsuspendUserAction(USER_ID)).resolves.toEqual({ ok: true, clerk: "failed" });
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: "clerk.ban.failed", op: "unban", userId: USER_ID });
    expect(lines[0]).not.toContain(CLERK_ID);
    expect(lines[0]).not.toContain("exploded");
  });

  it("no session token: UNAUTHENTICATED and nothing is called", async () => {
    h.getToken.mockResolvedValue(null);
    await expect(unsuspendUserAction(USER_ID)).resolves.toEqual({ ok: false, code: "UNAUTHENTICATED", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expectNoClerk();
  });

  it("tampered userId: INVALID_INPUT, nothing is called", async () => {
    await expect(unsuspendUserAction(["x"] as unknown as string)).resolves.toEqual({ ok: false, code: "INVALID_INPUT", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expectNoClerk();
  });
});

describe("retryClerkBanAction", () => {
  it("still suspended: confirms in Convex first, then bans the Convex-returned clerkUserId; never re-suspends", async () => {
    await expect(retryClerkBanAction(USER_ID)).resolves.toEqual({ ok: true, clerk: "done" });
    expect(fnName(h.fetchQuery)).toBe("admin:confirmSuspended");
    expect(h.fetchQuery.mock.calls[0][1]).toEqual({ userId: USER_ID });
    expect(h.fetchQuery.mock.calls[0][2]).toStrictEqual({ url: SERVER, token: TOKEN });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expect(h.banUser).toHaveBeenCalledWith(CLERK_ID);
    expect(h.order).toEqual(["convex", "clerk"]);
  });

  it("no longer suspended (unsuspended meanwhile): no ban call, reported as CONFLICT", async () => {
    h.fetchQuery.mockResolvedValue({ clerkUserId: CLERK_ID, suspended: false });
    await expect(retryClerkBanAction(USER_ID)).resolves.toEqual({ ok: false, code: "CONFLICT", clerk: "skipped" });
    expectNoClerk();
  });

  it.each(DENIALS)("confirmSuspended throws ConvexError %s: code passes through, no ban", async (code) => {
    h.fetchQuery.mockRejectedValue(new ConvexError({ code }));
    await expect(retryClerkBanAction(USER_ID)).resolves.toEqual({ ok: false, code, clerk: "skipped" });
    expectNoClerk();
  });

  it("confirmSuspended throws a non-ConvexError: generic failure, no ban", async () => {
    h.fetchQuery.mockRejectedValue(new Error("fetch failed: secret"));
    const r = await retryClerkBanAction(USER_ID);
    expect(r).toEqual({ ok: false, clerk: "skipped" });
    expectNoClerk();
  });

  it("Clerk ban throws again: clerk 'failed' with a clerk.ban.failed line", async () => {
    h.banUser.mockRejectedValue(new Error(CLERK_ERR));
    await expect(retryClerkBanAction(USER_ID)).resolves.toEqual({ ok: true, clerk: "failed" });
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: "clerk.ban.failed", op: "ban", userId: USER_ID });
    expect(lines[0]).not.toContain(CLERK_ID);
  });

  it("no session token: UNAUTHENTICATED and nothing is called", async () => {
    h.getToken.mockResolvedValue(null);
    await expect(retryClerkBanAction(USER_ID)).resolves.toEqual({ ok: false, code: "UNAUTHENTICATED", clerk: "skipped" });
    expect(h.fetchQuery).not.toHaveBeenCalled();
    expectNoClerk();
  });

  it("tampered userId: INVALID_INPUT, nothing is called", async () => {
    await expect(retryClerkBanAction(null as unknown as string)).resolves.toEqual({ ok: false, code: "INVALID_INPUT", clerk: "skipped" });
    expect(h.fetchQuery).not.toHaveBeenCalled();
    expectNoClerk();
  });
});

// 7.4.2: what each action sends verifies in Convex for exactly that call, and the assertion never leaves the server.
describe("the admin assertion each mutation action sends", () => {
  const TOOL_ID = "k97tool123tools";
  const CASES = [
    ["suspendUserAction", () => suspendUserAction(USER_ID, REASON), "admin:suspendUser", "admin.users.suspend"],
    ["unsuspendUserAction", () => unsuspendUserAction(USER_ID), "admin:unsuspendUser", "admin.users.unsuspend"],
    ["setTrustedLenderAction", () => setTrustedLenderAction(USER_ID, true), "admin:setTrustedLender", "admin.users.setTrusted"],
    ["removeListingAction", () => removeListingAction(TOOL_ID, REASON), "admin:removeListing", "admin.tools.remove"],
  ] as const;

  it.each(CASES)("%s: verifies for its action, the args sent and the session's admin; it is never returned", async (_name, call, fn, action) => {
    const r = await call();
    expect(r.ok).toBe(true);
    expect(fnName(h.fetchMutation)).toBe(fn);
    const sent = h.fetchMutation.mock.calls[0][1] as Record<string, unknown>;
    const now = Date.now();
    expect(await verifyAssertion(KEY, sent.assertion as string, { action, argsHash: await argsHash(sent), sub: ADMIN }, now)).toMatchObject({ ok: true });
    // Bound to this call: another action, other args or another admin don't verify.
    expect(await verifyAssertion(KEY, sent.assertion as string, { action: "admin.other", argsHash: await argsHash(sent), sub: ADMIN }, now)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyAssertion(KEY, sent.assertion as string, { action, argsHash: await argsHash({ ...sent, extra: 1 }), sub: ADMIN }, now)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyAssertion(KEY, sent.assertion as string, { action, argsHash: await argsHash(sent), sub: "user_OTHER" }, now)).toEqual({ ok: false, reason: "mismatch" });
    expect(JSON.stringify(r)).not.toContain(sent.assertion as string);
    expect([...logLines(), ...infoLines()].join("\n")).not.toContain(sent.assertion as string);
  });

  it.each(CASES)("%s: an unset ADMIN_ASSERTION_KEY fails closed: no Convex call, the generic error, no key or token in the log", async (_name, call) => {
    vi.stubEnv("ADMIN_ASSERTION_KEY", "");
    expect(await call()).toEqual({ ok: false, clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
    expectNoClerk();
    expect(logLines().map((l: string) => JSON.parse(l))).toEqual([expect.objectContaining({ event: "admin.action.failed", error: "Error" })]);
    expect(logLines().join("\n")).not.toContain(TOKEN);
  });
});

describe("setTrustedLenderAction and removeListingAction", () => {
  it("pass Convex's result through: ok, or the denial code; never a Clerk call", async () => {
    h.fetchMutation.mockResolvedValue({ ok: true, data: null });
    await expect(setTrustedLenderAction(USER_ID, false)).resolves.toEqual({ ok: true, clerk: "skipped" });
    h.fetchMutation.mockResolvedValue({ ok: true, data: { declined: 1, cancelled: 0 } });
    await expect(removeListingAction(USER_ID, REASON)).resolves.toEqual({ ok: true, clerk: "skipped" });
    for (const code of DENIALS) {
      h.fetchMutation.mockResolvedValue({ ok: false, code });
      await expect(setTrustedLenderAction(USER_ID, true)).resolves.toEqual({ ok: false, code, clerk: "skipped" });
      await expect(removeListingAction(USER_ID, REASON)).resolves.toEqual({ ok: false, code, clerk: "skipped" });
    }
    expectNoClerk();
  });

  it.each([
    ["trusted is not a boolean", () => setTrustedLenderAction(USER_ID, "true" as unknown as boolean)],
    ["a junk user id", () => setTrustedLenderAction("k57 abc", true)],
    ["reason is not a string", () => removeListingAction(USER_ID, { text: REASON } as unknown as string)],
    ["a junk tool id", () => removeListingAction("../tools", REASON)],
  ])("tampered arguments (%s): INVALID_INPUT, nothing is called", async (_label, call) => {
    await expect(call()).resolves.toEqual({ ok: false, code: "INVALID_INPUT", clerk: "skipped" });
    expect(h.fetchMutation).not.toHaveBeenCalled();
  });
});

// The minting module is reachable from the server actions only: never exported by actions.ts (every export of a
// "use server" file is an endpoint), never imported by a client file, and the admin page calls no admin mutation itself.
describe("the minting boundary", () => {
  const ROOT = new URL("../../", import.meta.url).pathname;
  const files = (dir: string): string[] =>
    readdirSync(join(ROOT, dir)).flatMap((n) => {
      const p = join(dir, n);
      return statSync(join(ROOT, p)).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
    });
  const app = [...files("app"), ...files("components"), ...files("lib")].map((f) => [f, readFileSync(join(ROOT, f), "utf8")] as const);

  it("actions.ts exports only async action functions, none of them mintFor", () => {
    const exported = Object.entries(actions).filter(([, v]) => typeof v === "function").map(([k]) => k).sort();
    expect(exported).toEqual(["removeListingAction", "retryClerkBanAction", "setTrustedLenderAction", "suspendUserAction", "unsuspendUserAction"]);
    expect(readFileSync(join(ROOT, "app/(signed-in)/admin/actions.ts"), "utf8")).not.toMatch(/export\s*\{[^}]*mintFor|export \* from/);
  });

  it("only actions.ts imports assert.ts, assert.ts is server-only and not \"use server\", and no client file imports it", () => {
    const importers = app.filter(([, t]) => /from "[^"]*\/assert"|from "\.\/assert"/.test(t)).map(([f]) => f);
    expect(importers).toEqual(["app/(signed-in)/admin/actions.ts"]);
    const assertTs = readFileSync(join(ROOT, "app/(signed-in)/admin/assert.ts"), "utf8");
    expect(assertTs.split("\n")[0]).toBe('import "server-only";');
    expect(assertTs).not.toMatch(/^\s*["']use server["'];?\s*$/m); // the directive, on a line of its own
    expect(app.filter(([, t]) => /^["']use client["']/.test(t)).filter(([, t]) => /assert"/.test(t) && /admin\/assert|\.\/assert/.test(t)).map(([f]) => f)).toEqual([]);
  });

  it("no client code calls an admin mutation with useMutation", () => {
    expect(app.filter(([, t]) => /useMutation\(\s*api\.admin\./.test(t)).map(([f]) => f)).toEqual([]);
    // Control: the scan sees the admin page, which does use admin queries.
    expect(app.find(([f]) => f === "app/(signed-in)/admin/page.tsx")?.[1]).toMatch(/useQuery\(api\.admin\.automationHealth\)/);
  });
});
