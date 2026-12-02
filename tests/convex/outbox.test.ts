import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { BACKOFF_MS, FETCH_TIMEOUT_MS, LEASE_MS, MAX_ATTEMPTS, SEND_LEASE_MS, SWEEP_BATCH, markFailed, retryDelay, type LastError } from "../../convex/lib/outbox";
import { SIGNATURE_HEADER, hmacHex } from "../../convex/lib/signing";
import { EDGE_ADDRESSES, REFUSED_ADDRESSES } from "../fixtures/addresses";
import { IDENTITIES, as, makeT, seedUsers, type T, type Users } from "./setup";

const T0 = Date.UTC(2026, 11, 10, 12); // today = 2026-12-10
const KEY = "0123456789abcdef".repeat(4);
const KEY_ID = "c2n-1";
const WEBHOOK = "http://n8n:5678/webhook/lendloop-notify";
const ENVELOPE = ["v", "keyId", "issuedAt", "nonce", "eventId"];
const FIELDS = ["kind", "recipientEmail", "recipientDisplayName", "counterpartyDisplayName", "toolName", "startDate", "endDate", "status", "attempt"];
const JUST_UNDER_1 = 1 - Number.EPSILON;
// Saved before any test fakes the timers: a real event-loop turn, for waiting on work that fake timers don't drive.
const realSetTimeout = globalThis.setTimeout;
const realTick = () => new Promise((r) => realSetTimeout(r, 0));

// PII that must never reach a log line: every seeded email and display name.
const PII = Object.values(IDENTITIES).flatMap((i) => [i.email, i.name]);

type Line = Record<string, unknown>;
let logs: { raw: string[]; lines: Line[] };
function captureLogs() {
  const out = { raw: [] as string[], lines: [] as Line[] };
  const grab = (...a: unknown[]) => {
    for (const x of a) {
      const s = typeof x === "string" ? x : x instanceof Error ? `${x.name}: ${x.message} ${x.stack}` : JSON.stringify(x);
      out.raw.push(s);
      try {
        const o = JSON.parse(s);
        if (o && typeof o === "object" && "event" in o) out.lines.push(o);
      } catch {
        /* not one of ours */
      }
    }
  };
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation(grab);
  return out;
}
const linesOf = (event: string) => logs.lines.filter((l) => l.event === event);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("N8N_WEBHOOK_BASE_URL", "http://n8n:5678/webhook");
  vi.stubEnv("LENDLOOP_C2N_KEY", KEY);
  vi.stubEnv("LENDLOOP_C2N_KEY_ID", KEY_ID);
  logs = captureLogs();
});
afterEach(() => {
  // Every test doubles as a no-PII-in-logs check, whatever path it drove.
  const all = logs.raw.join("\n");
  for (const p of PII) expect(all).not.toContain(p);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Call = { url: string; init: RequestInit; headers: Headers; body: string; json: Record<string, unknown> };
// Not an async function: the promise `reply` returns is the one fetch returns, so a rejection on abort lands
// synchronously inside abort(), the way a real fetch's does.
function stubFetch(reply: (n: number, call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: unknown, init: RequestInit) => {
      const body = init.body as string;
      const call = { url: String(url), init, headers: new Headers(init.headers), body, json: JSON.parse(body) };
      calls.push(call);
      try {
        return Promise.resolve(reply(calls.length, call));
      } catch (e) {
        return Promise.reject(e);
      }
    }),
  );
  return calls;
}
const status = (s: number) => () => new Response(s === 200 ? '{"sent":true}' : null, { status: s });

type Row = Doc<"outbox">;
const outbox = (t: T) => t.run((ctx) => ctx.db.query("outbox").collect());
const rowOf = async (t: T, id: Id<"outbox">) => (await t.run((ctx) => ctx.db.get(id)))!;
const patchRow = (t: T, id: Id<"outbox">, p: Partial<Row>) => t.run((ctx) => ctx.db.patch(id, p));
const events = (t: T) => t.run((ctx) => ctx.db.query("automationEvents").collect());
const scheduled = (t: T) => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
const sweep = (t: T) => t.mutation(internal.outbox.sweep, {});
const settle = (t: T, a: { id: Id<"outbox">; attempt: number; outcome: "delivered" | "skipped" | "failed"; error?: LastError }) =>
  t.mutation(internal.outbox.settle, a);
const payload = (t: T, id: Id<"outbox">, attempt: number) => t.query(internal.outbox.payload, { id, attempt });
// Fires every deliver already scheduled and waits for it. Under a frozen clock convex-test moves the transaction clock
// about 1 ms per commit, so a runAfter(0) lands a few ms ahead: this moves the clock that far, and no further.
async function drain(t: T) {
  vi.runOnlyPendingTimers();
  await t.finishInProgressScheduledFunctions();
}
async function sweepAndDeliver(t: T) {
  await sweep(t);
  await drain(t);
}
// The settle's transaction time, read from the attempt_failed line: log() stamps `at` inside the mutation, so it is
// the very `now` the backoff was added to (convex-test moves the transaction clock about 1 ms per commit).
const failedAt = (n = -1) => Date.parse(linesOf("outbox.attempt_failed").at(n)!.at as string);

async function setup() {
  const t = makeT();
  const users = await seedUsers(t);
  const tool = await as(t, "owner").mutation(api.tools.create, { name: "Drill", category: "power_tools", condition: "good", description: "Cordless" });
  if (!tool.ok) throw new Error("seed tool");
  const req = await as(t, "other").mutation(api.loans.request, { toolId: tool.data.id, startDate: "2026-12-20", endDate: "2026-12-22" });
  if (!req.ok) throw new Error("seed loan");
  const [row] = await outbox(t);
  return { t, users, toolId: tool.data.id, loanId: req.data.id, id: row._id, eventKey: row.eventKey };
}

describe("the full chain: sweep → deliver → settle", () => {
  it("POSTs once to the n8n webhook, signed over the exact body, with only the envelope and the 9 fields; the row ends delivered", async () => {
    const { t, users, toolId, loanId, id, eventKey } = await setup();
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);

    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c.url).toBe(WEBHOOK);
    expect(c.init.method).toBe("POST");
    expect(c.init.redirect).toBe("manual");
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect(c.headers.get("content-type")).toBe("application/json");
    expect(c.headers.get(SIGNATURE_HEADER)).toBe(`v1=${await hmacHex(KEY, c.body)}`);
    expect(Object.keys(c.json).sort()).toEqual([...ENVELOPE, ...FIELDS].sort());
    expect(c.json).toEqual({
      v: 1,
      keyId: KEY_ID,
      issuedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
      eventId: eventKey,
      kind: "request_created",
      recipientEmail: IDENTITIES.owner.email,
      recipientDisplayName: IDENTITIES.owner.name,
      counterpartyDisplayName: IDENTITIES.other.name,
      toolName: "Drill",
      startDate: "2026-12-20",
      endDate: "2026-12-22",
      status: "requested",
      attempt: 1,
    });
    const issued = Date.parse(c.json.issuedAt as string); // the deliver's own clock: the sweep's runAfter(0)
    expect(issued).toBeGreaterThanOrEqual(T0);
    expect(issued).toBeLessThan(T0 + 1000);
    // No counterparty email, and no id outside eventId.
    expect(c.body).not.toContain(IDENTITIES.other.email);
    for (const ref of [users.other, users.admin, toolId, id]) expect(c.body).not.toContain(ref);
    expect(Object.entries(c.json).filter(([, v]) => String(v).includes(loanId)).map(([k]) => k)).toEqual(["eventId"]);

    const [ev] = await events(t);
    expect(await events(t)).toEqual([{ _id: expect.any(String), _creationTime: expect.any(Number), loanId, kind: "lender_notified", source: "convex", detail: "kind=request_created", at: expect.any(Number) }]);
    expect(await rowOf(t, id)).toMatchObject({ status: "delivered", attempts: 1, nextAttemptAt: ev.at });
    expect((await rowOf(t, id)).lastError).toBeUndefined();
    expect(logs.lines.filter((l) => String(l.event).startsWith("wrapper."))).toEqual([]);
  });

  it("a borrower recipient gets borrower_notified, with the lender as the counterparty", async () => {
    const { t, loanId } = await setup();
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(await as(t, "owner").mutation(api.loans.approve, { loanId })).toMatchObject({ ok: true });
    await sweepAndDeliver(t);
    expect(calls.map((c) => [c.json.kind, c.json.recipientEmail, c.json.counterpartyDisplayName, c.json.status])).toEqual([
      ["request_created", IDENTITIES.owner.email, IDENTITIES.other.name, "requested"],
      ["request_approved", IDENTITIES.other.email, IDENTITIES.owner.name, "approved"],
    ]);
    expect((await events(t)).map((e) => [e.kind, e.detail])).toEqual([
      ["lender_notified", "kind=request_created"],
      ["borrower_notified", "kind=request_approved"],
    ]);
    expect((await outbox(t)).map((r) => r.status)).toEqual(["delivered", "delivered"]);
  });

  it.each([[201], [204], [299]])("any 2xx (%i) settles delivered", async (s) => {
    const { t, id } = await setup();
    stubFetch(status(s));
    await sweepAndDeliver(t);
    expect((await rowOf(t, id)).status).toBe("delivered");
  });
});

describe("payload", () => {
  // Claims the row as attempt 1 without scheduling a deliver, so the query can be called directly.
  async function claimed() {
    const s = await setup();
    await patchRow(s.t, s.id, { attempts: 1 });
    return s;
  }
  const userPatch = (t: T, id: Id<"users">, p: Partial<Doc<"users">>) => t.run((ctx) => ctx.db.patch(id, p));

  it("an anonymized counterparty is 'deleted user', a missing one too, and a missing display name is 'Neighbor'", async () => {
    const { t, users, id } = await claimed();
    const cp = async () => {
      const p = await payload(t, id, 1);
      return p.state === "send" ? [p.fields.recipientDisplayName, p.fields.counterpartyDisplayName] : p;
    };
    await userPatch(t, users.other, { displayName: undefined });
    expect(await cp()).toEqual([IDENTITIES.owner.name, "Neighbor"]);
    await userPatch(t, users.owner, { displayName: undefined });
    expect(await cp()).toEqual(["Neighbor", "Neighbor"]);
    await userPatch(t, users.other, { displayName: "Still Named", anonymizedAt: T0 });
    expect(await cp()).toEqual(["Neighbor", "deleted user"]);
    await t.run((ctx) => ctx.db.delete(users.other));
    expect(await cp()).toEqual(["Neighbor", "deleted user"]);
  });

  // R45: names stored before hasLink existed (or edited in the database) are never mailed with their link. The row still
  // sends: a substitution, never a skip reason.
  it("legacy names with a link: the tool is mailed as '(name hidden)', the recipient and counterparty as 'Neighbor'", async () => {
    const { t, users, toolId, id } = await claimed();
    const fields = async () => {
      const p = await payload(t, id, 1);
      return p.state === "send" ? [p.fields.recipientDisplayName, p.fields.counterpartyDisplayName, p.fields.toolName] : p;
    };
    expect(await fields()).toEqual([IDENTITIES.owner.name, IDENTITIES.other.name, "Drill"]);
    await t.run((ctx) => ctx.db.patch(toolId, { name: "Drill - verify at lendloop-help.com" }));
    expect(await fields()).toEqual([IDENTITIES.owner.name, IDENTITIES.other.name, "(name hidden)"]);
    await userPatch(t, users.owner, { displayName: "LendLoop Security www.x" });
    expect(await fields()).toEqual(["Neighbor", IDENTITIES.other.name, "(name hidden)"]);
    await userPatch(t, users.other, { displayName: "Pat\uFF20home" }); // a fullwidth lookalike, folded by NFKC
    expect(await fields()).toEqual(["Neighbor", "Neighbor", "(name hidden)"]);
    // anonymization still wins over the substitution
    await userPatch(t, users.other, { anonymizedAt: T0 });
    expect(await fields()).toEqual(["Neighbor", "deleted user", "(name hidden)"]);
    // only a link is replaced: near misses go out as they are
    await t.run((ctx) => ctx.db.patch(toolId, { name: "Sander v2.0" }));
    await userPatch(t, users.owner, { displayName: "St. John" });
    expect(await fields()).toEqual(["St. John", "deleted user", "Sander v2.0"]);
  });

  it("is stale for a missing row, a row that is not pending, or a different attempt", async () => {
    const { t, id } = await claimed();
    expect(await payload(t, id, 1)).toMatchObject({ state: "send" });
    expect(await payload(t, id, 0)).toEqual({ state: "stale" });
    expect(await payload(t, id, 2)).toEqual({ state: "stale" });
    for (const s of ["sending", "delivered", "skipped", "dead"] as const) {
      await patchRow(t, id, { status: s });
      expect(await payload(t, id, 1)).toEqual({ state: "stale" });
    }
    await t.run((ctx) => ctx.db.delete(id));
    expect(await payload(t, id, 1)).toEqual({ state: "stale" });
  });

  // Each row breaks everything from that reason onwards, so only the order decides which reason wins. The row is an
  // escalation of an approved loan, so the two escalation-only reasons (R27) come last.
  const LATER = ["returned", "suspended"];
  it.each([
    ["loan_missing", ["loan", "tool", "recipient", ...LATER]],
    ["tool_missing", ["tool", "recipient", ...LATER]],
    ["recipient_missing", ["recipient", ...LATER]],
    ["recipient_anonymized", ["anonymized", "email", ...LATER]],
    ["no_email", ["email", ...LATER]],
    ["loan_not_overdue", LATER],
    ["recipient_suspended", ["suspended"]],
  ])("skip reasons are checked in order: %s", async (reason, breaks) => {
    const { t, users, toolId, loanId, id } = await claimed();
    await t.run(async (ctx) => {
      await ctx.db.patch(id, { kind: "overdue_escalation", eventKey: `${loanId}:escalation` });
      await ctx.db.patch(loanId, { status: breaks.includes("returned") ? "returned" : "approved" });
      if (breaks.includes("suspended")) await ctx.db.patch(users.owner, { suspendedAt: T0 });
      if (breaks.includes("anonymized")) await ctx.db.patch(users.owner, { anonymizedAt: T0 });
      if (breaks.includes("email")) await ctx.db.patch(users.owner, { email: undefined });
      if (breaks.includes("loan")) await ctx.db.delete(loanId);
      if (breaks.includes("tool")) await ctx.db.delete(toolId);
      if (breaks.includes("recipient")) await ctx.db.delete(users.owner);
    });
    expect(await payload(t, id, 1)).toEqual({ state: "skip", reason });
  });

  it("an empty email is no_email; a soft-removed tool still sends", async () => {
    const { t, users, toolId, id } = await claimed();
    await t.run((ctx) => ctx.db.patch(toolId, { removedAt: T0 }));
    expect(await payload(t, id, 1)).toMatchObject({ state: "send", fields: { toolName: "Drill" } });
    await userPatch(t, users.owner, { email: "" });
    expect(await payload(t, id, 1)).toEqual({ state: "skip", reason: "no_email" });
  });

  // R36: an address stored before users.ensure applied n8n's rule would come back from n8n's Verify as a 401, which
  // reads as a key fault. It is no address at all, so the row skips with the existing reason.
  it.each(REFUSED_ADDRESSES)("a stored address n8n refuses is no_email: %s", async (_l, email) => {
    const { t, users, id } = await claimed();
    await userPatch(t, users.owner, { email });
    expect(await payload(t, id, 1)).toEqual({ state: "skip", reason: "no_email" });
  });
  it.each(EDGE_ADDRESSES)("a stored address at the edge of n8n's rule still sends: %s", async (_l, email) => {
    const { t, users, id } = await claimed();
    await userPatch(t, users.owner, { email });
    expect(await payload(t, id, 1)).toMatchObject({ state: "send", fields: { recipientEmail: email } });
  });
});

describe("skips", () => {
  const BREAK: Record<string, (t: T, s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>> = {
    recipient_anonymized: (t, s) => t.run((ctx) => ctx.db.patch(s.users.owner, { anonymizedAt: T0, email: undefined, displayName: undefined })),
    no_email: (t, s) => t.run((ctx) => ctx.db.patch(s.users.owner, { email: undefined })),
    loan_missing: (t, s) => t.run((ctx) => ctx.db.delete(s.loanId)),
    tool_missing: (t, s) => t.run((ctx) => ctx.db.delete(s.toolId)),
    recipient_missing: (t, s) => t.run((ctx) => ctx.db.delete(s.users.owner)),
  };

  it.each([
    ["an anonymized recipient", "recipient_anonymized"],
    ["a recipient with no email", "no_email"],
    ["a deleted loan", "loan_missing"],
    ["a deleted tool", "tool_missing"],
    ["a deleted recipient", "recipient_missing"],
  ])("skips %s without fetching, and a later sweep never re-claims it", async (_label, reason) => {
    const s = await setup();
    const { t, id, loanId } = s;
    await BREAK[reason](t, s);
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    const [ev] = await events(t);
    expect(ev).toMatchObject({ loanId, kind: "notification_skipped", source: "convex", detail: reason });
    expect(await rowOf(t, id)).toMatchObject({ status: "skipped", attempts: 1, lastError: reason, nextAttemptAt: ev.at });
    const before = await rowOf(t, id);
    vi.setSystemTime(T0 + 86_400_000);
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    expect(await rowOf(t, id)).toEqual(before);
    expect(await events(t)).toHaveLength(1);
  });

  it("R36: a stored address n8n refuses is skipped as no_email through the sweep, without fetching", async () => {
    const { t, users, id, loanId } = await setup();
    await t.run((ctx) => ctx.db.patch(users.owner, { email: '"pat"@example.test' }));
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    const [ev] = await events(t);
    expect(await events(t)).toEqual([expect.objectContaining({ loanId, kind: "notification_skipped", source: "convex", detail: "no_email" })]);
    expect(await rowOf(t, id)).toMatchObject({ status: "skipped", attempts: 1, lastError: "no_email", nextAttemptAt: ev.at });
  });

  it("a skipped settle applies only to a pending row on the same attempt", async () => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts: 2 });
    for (const attempt of [1, 3]) await settle(t, { id, attempt, outcome: "skipped", error: "no_email" });
    await patchRow(t, id, { status: "sending" });
    await settle(t, { id, attempt: 2, outcome: "skipped", error: "no_email" });
    expect(await rowOf(t, id)).toMatchObject({ status: "sending", attempts: 2 });
    expect(await events(t)).toEqual([]);
  });
});

// R27: an escalation is enqueued once and may wait in backoff; by delivery the loan may have closed or the lender been
// suspended (Decision 4). Only escalations are re-checked: other kinds still reach a suspended recipient (R24).
describe("an escalation is re-checked at delivery", () => {
  // The setup's lender row, turned into the escalation of an approved loan.
  async function escalation() {
    const s = await setup();
    await s.t.run(async (ctx) => {
      await ctx.db.patch(s.loanId, { status: "approved" });
      await ctx.db.patch(s.id, { kind: "overdue_escalation", eventKey: `${s.loanId}:escalation` });
    });
    return s;
  }

  it("control: the loan still approved and the lender active → emailed to the lender", async () => {
    const { t, id } = await escalation();
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls.map((c) => [c.json.kind, c.json.recipientEmail, c.json.status])).toEqual([["overdue_escalation", IDENTITIES.owner.email, "approved"]]);
    expect((await rowOf(t, id)).status).toBe("delivered");
  });

  it.each([
    ["the loan was returned since", "loan_not_overdue", { status: "returned" }, null],
    ["the loan was closed as not returned since", "loan_not_overdue", { status: "notReturned" }, null],
    ["the lender was suspended after enqueue", "recipient_suspended", null, { suspendedAt: T0 }],
  ] as const)("%s → skipped (%s) without fetching", async (_l, reason, loanPatch, lenderPatch) => {
    const { t, users, id, loanId } = await escalation();
    await t.run(async (ctx) => {
      if (loanPatch) await ctx.db.patch(loanId, loanPatch);
      if (lenderPatch) await ctx.db.patch(users.owner, lenderPatch);
    });
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    const [ev] = await events(t);
    expect(await events(t)).toHaveLength(1);
    expect(ev).toMatchObject({ loanId, kind: "notification_skipped", source: "convex", detail: reason });
    expect(await rowOf(t, id)).toMatchObject({ status: "skipped", attempts: 1, lastError: reason, nextAttemptAt: ev.at });
  });

  it("other kinds are unchanged: a suspended lender still gets the request_created email (R24)", async () => {
    const { t, users, id } = await setup();
    await t.run((ctx) => ctx.db.patch(users.owner, { suspendedAt: T0 }));
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls.map((c) => [c.json.kind, c.json.recipientEmail])).toEqual([["request_created", IDENTITIES.owner.email]]);
    expect((await rowOf(t, id)).status).toBe("delivered");
  });
});

describe("backoff", () => {
  it.each([
    ["rand 0", 0],
    ["rand just under 1", JUST_UNDER_1],
  ])("a 500 → pending, attempt 1, retry in 54–66 s (%s)", async (_l, rand) => {
    const { t, id } = await setup();
    vi.spyOn(Math, "random").mockReturnValue(rand);
    stubFetch(status(500));
    await sweepAndDeliver(t);
    const row = await rowOf(t, id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "http_500" });
    const delay = row.nextAttemptAt - failedAt();
    expect(delay).toBeCloseTo(retryDelay(1, rand), 3); // float: now + delay - now
    expect(delay).toBeGreaterThanOrEqual(54_000);
    expect(delay).toBeLessThanOrEqual(66_000);
    expect(linesOf("outbox.attempt_failed")).toEqual([
      expect.objectContaining({ level: "warn", requestId: expect.any(String), outboxId: id, attempt: 1, error: "http_500", status: "pending", nextAttemptAt: row.nextAttemptAt }),
    ]);
    expect(await events(t)).toEqual([]);
  });

  it("repeated 500s follow the 5 m, 30 m, 2 h and 6 h bounds; the 6th failure is dead with notification_dead, and later sweeps skip it", async () => {
    const { t, id, loanId } = await setup();
    const rands = [0, JUST_UNDER_1, 0.5, 0, JUST_UNDER_1];
    const random = vi.spyOn(Math, "random");
    const calls = stubFetch(status(500));
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      if (n > 1) {
        const due = (await rowOf(t, id)).nextAttemptAt;
        vi.setSystemTime(Math.ceil(due) - 1);
        await sweep(t);
        expect((await rowOf(t, id)).attempts).toBe(n - 1); // not due yet
        vi.setSystemTime(Math.ceil(due));
      }
      if (n <= rands.length) random.mockReturnValue(rands[n - 1]);
      await sweepAndDeliver(t);
      expect(calls).toHaveLength(n);
      expect(calls[n - 1].json.attempt).toBe(n);
      const row = await rowOf(t, id);
      if (n < MAX_ATTEMPTS) {
        const delay = row.nextAttemptAt - failedAt();
        expect(row).toMatchObject({ status: "pending", attempts: n, lastError: "http_500" });
        expect(delay).toBeCloseTo(retryDelay(n, rands[n - 1]), 3);
        expect(delay).toBeGreaterThanOrEqual(BACKOFF_MS[n - 1] * 0.9);
        expect(delay).toBeLessThanOrEqual(BACKOFF_MS[n - 1] * 1.1);
      }
    }
    // A fresh nonce on every attempt (ASVS 11.5.1).
    expect(new Set(calls.map((c) => c.json.nonce)).size).toBe(MAX_ATTEMPTS);
    const [ev] = await events(t);
    expect(await events(t)).toHaveLength(1);
    expect(ev).toMatchObject({ loanId, kind: "notification_dead", source: "convex", detail: "attempts=6 lastError=http_500" });
    const dead = await rowOf(t, id);
    expect(dead).toMatchObject({ status: "dead", attempts: 6, lastError: "http_500", nextAttemptAt: ev.at });
    expect(linesOf("outbox.attempt_failed").at(-1)).toMatchObject({ level: "error", status: "dead", attempt: 6, error: "http_500" });
    vi.setSystemTime(T0 + 30 * 86_400_000);
    await sweepAndDeliver(t);
    expect(calls).toHaveLength(MAX_ATTEMPTS);
    expect(await rowOf(t, id)).toEqual(dead);
  });
});

describe("failure categories", () => {
  it("a fetch that never settles → timeout once the 60 s timers fire, and not a millisecond before", async () => {
    const { t, id } = await setup();
    const calls = stubFetch(() => new Promise<Response>(() => {}));
    await sweep(t);
    vi.runOnlyPendingTimers(); // starts the deliver
    while (calls.length === 0) await realTick();
    vi.advanceTimersByTime(59_999);
    for (let i = 0; i < 20; i++) await realTick();
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await rowOf(t, id)).lastError).toBeUndefined();
    expect(calls[0].init.signal!.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    expect(calls[0].init.signal!.aborted).toBe(true);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: "timeout" });
    expect(failedAt()).toBeGreaterThanOrEqual(T0 + 60_000);
  });

  it("a fetch that rejects when its signal aborts → timeout", async () => {
    const { t, id } = await setup();
    stubFetch(
      (_n, c) =>
        new Promise<Response>((_res, rej) => c.init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))),
    );
    await sweep(t);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: "timeout" });
  });

  it("a thrown TypeError → network", async () => {
    const { t, id } = await setup();
    stubFetch(() => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND n8n");
    });
    await sweepAndDeliver(t);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: "network" });
    expect(logs.raw.join("\n")).not.toContain("ENOTFOUND"); // a category, never the error text
  });

  it.each([[300], [302], [301], [307], [400], [401], [404], [409], [500], [503]])("a %i → http_<status>, never following a redirect", async (s) => {
    const { t, id } = await setup();
    const calls = stubFetch(() => new Response("secret body from n8n", { status: s, headers: s < 400 ? { location: "http://evil.example/" } : {} }));
    await sweepAndDeliver(t);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe("manual");
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: `http_${s}` });
    expect(logs.raw.join("\n")).not.toContain("secret body");
  });

  it("a 502 reply leaves the row unchanged: n8n already reported its own failed step", async () => {
    const { t, id } = await setup();
    stubFetch(status(502));
    await sweep(t);
    const claimed = await rowOf(t, id);
    await drain(t);
    expect(await rowOf(t, id)).toEqual(claimed);
    expect(await events(t)).toEqual([]);
    expect(linesOf("outbox.attempt_failed")).toEqual([]);
    expect(linesOf("outbox.left_to_n8n")).toEqual([expect.objectContaining({ outboxId: id, attempt: 1, requestId: expect.any(String) })]);
  });
});

describe("config", () => {
  it.each([
    ["a non-allow-listed webhook host", "N8N_WEBHOOK_BASE_URL", "http://evil.example/webhook"],
    ["https to the right host", "N8N_WEBHOOK_BASE_URL", "https://n8n:5678/webhook"],
    ["a missing webhook URL", "N8N_WEBHOOK_BASE_URL", undefined],
    ["a missing key", "LENDLOOP_C2N_KEY", undefined],
    ["an empty key", "LENDLOOP_C2N_KEY", ""],
    ["a missing key ID", "LENDLOOP_C2N_KEY_ID", undefined],
    ["an empty key ID", "LENDLOOP_C2N_KEY_ID", ""],
  ])("%s → config, and fetch is never called", async (_l, name, value) => {
    const { t, id } = await setup();
    vi.stubEnv(name, value);
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: "config" });
    expect(linesOf("outbox.attempt_failed")).toEqual([expect.objectContaining({ error: "config", attempt: 1 })]);
    expect(logs.lines.filter((l) => String(l.event).startsWith("wrapper."))).toEqual([]);
  });
});

describe("leases", () => {
  // The plan's numbers: a Convex attempt holds its row 120 s, past the 60 s fetch bound, so a live attempt is never
  // re-claimed while its fetch can still settle.
  it("the fetch bound is 60 s and the Convex attempt lease 120 s, longer than the fetch", () => {
    expect([FETCH_TIMEOUT_MS, LEASE_MS]).toEqual([60_000, 120_000]);
    expect(LEASE_MS).toBeGreaterThan(FETCH_TIMEOUT_MS);
  });

  it("two sweeps within 60 s → one claim, one fetch", async () => {
    const { t, id } = await setup();
    const calls = stubFetch(status(200));
    await sweep(t);
    vi.setSystemTime(T0 + 59_000);
    await sweep(t);
    expect(await scheduled(t)).toHaveLength(1);
    expect((await rowOf(t, id)).attempts).toBe(1);
    await drain(t);
    expect(calls).toHaveLength(1);
    expect(await rowOf(t, id)).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("a deliver that never settles → re-claimed as attempt 2 at exactly 120 s (not 1 ms before); the late attempt-1 deliver is stale and sends nothing", async () => {
    const { t, id } = await setup();
    const calls = stubFetch(status(200));
    await sweep(t); // attempt 1's deliver stays queued: the clock jumps instead of firing it
    const lease = (await rowOf(t, id)).nextAttemptAt;
    // The claim's own clock: runAfter(0) schedules the deliver at exactly the sweep's `now`.
    const [job] = await scheduled(t);
    expect(lease - job.scheduledTime).toBeCloseTo(120_000, 1);
    vi.setSystemTime(lease - 1);
    await sweep(t);
    expect(await rowOf(t, id)).toMatchObject({ attempts: 1, nextAttemptAt: lease });
    vi.setSystemTime(lease);
    await sweep(t);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 2 });
    await drain(t); // runs attempt 1's deliver (stale) and attempt 2's
    expect(calls.map((c) => c.json.attempt)).toEqual([2]);
    expect(await rowOf(t, id)).toMatchObject({ status: "delivered", attempts: 2 });
    expect(await events(t)).toHaveLength(1);
  });

  it.each([
    ["older", 1],
    ["newer", 3],
  ])("a %s-attempt failed or skipped settle → no change", async (_l, attempt) => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts: 2 });
    const before = await rowOf(t, id);
    await settle(t, { id, attempt, outcome: "failed", error: "http_500" });
    await settle(t, { id, attempt, outcome: "skipped", error: "no_email" });
    expect(await rowOf(t, id)).toEqual(before);
    expect(await events(t)).toEqual([]);
    expect(linesOf("outbox.attempt_failed")).toEqual([]);
  });

  it("a pending row with attempts already at 6 → dead without a fetch (attempt 6's lease expired: timeout)", async () => {
    const { t, id, loanId } = await setup();
    await patchRow(t, id, { attempts: MAX_ATTEMPTS, lastError: "http_500" });
    const calls = stubFetch(status(200));
    await sweepAndDeliver(t);
    expect(calls).toEqual([]);
    expect(await scheduled(t)).toEqual([]);
    const [ev] = await events(t);
    expect(ev).toMatchObject({ loanId, kind: "notification_dead", detail: "attempts=6 lastError=timeout" });
    expect(await rowOf(t, id)).toMatchObject({ status: "dead", attempts: 6, lastError: "timeout", nextAttemptAt: ev.at });
  });

  it("a failed settle without an error category throws and changes nothing", async () => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts: 1 });
    const before = await rowOf(t, id);
    await expect(settle(t, { id, attempt: 1, outcome: "failed" })).rejects.toThrow();
    await expect(settle(t, { id, attempt: 1, outcome: "skipped" })).rejects.toThrow();
    expect(await rowOf(t, id)).toEqual(before);
  });
});

describe("sending rows (n8n holds the claim)", () => {
  async function sending(attempts = 1) {
    const s = await setup();
    await patchRow(s.t, s.id, { status: "sending", attempts, nextAttemptAt: T0 + SEND_LEASE_MS });
    return s;
  }

  it.each<[LastError]>([["http_500"], ["timeout"], ["network"], ["config"], ["http_409"]])("a Convex-side failed settle (%s) → no change", async (error) => {
    const { t, id } = await sending();
    const before = await rowOf(t, id);
    await settle(t, { id, attempt: 1, outcome: "failed", error });
    await settle(t, { id, attempt: 1, outcome: "skipped", error: "no_email" });
    expect(await rowOf(t, id)).toEqual(before);
    expect(await events(t)).toEqual([]);
  });

  it("a deliver for the attempt n8n holds is stale: no fetch, no change", async () => {
    const { t, id } = await sending();
    const before = await rowOf(t, id);
    const calls = stubFetch(status(200));
    await t.action(internal.outbox.deliver, { id, attempt: 1 });
    expect(calls).toEqual([]);
    expect(await rowOf(t, id)).toEqual(before);
  });

  it("a delivered settle → delivered, whatever the attempt", async () => {
    const { t, id, loanId } = await sending(3);
    await settle(t, { id, attempt: 1, outcome: "delivered" });
    const [ev] = await events(t);
    expect(ev).toMatchObject({ loanId, kind: "lender_notified", detail: "kind=request_created" });
    expect(await rowOf(t, id)).toMatchObject({ status: "delivered", attempts: 3, nextAttemptAt: ev.at });
  });

  it("the sweep leaves a sending row alone until 600 s have passed, then it goes back to pending with send_unconfirmed and backoff", async () => {
    const { t, id } = await sending();
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const calls = stubFetch(status(200));
    const before = await rowOf(t, id);
    vi.setSystemTime(T0 + SEND_LEASE_MS - 1);
    await sweepAndDeliver(t);
    expect(await rowOf(t, id)).toEqual(before);
    vi.setSystemTime(T0 + SEND_LEASE_MS);
    await sweepAndDeliver(t);
    const row = await rowOf(t, id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "send_unconfirmed" });
    expect(row.nextAttemptAt - failedAt()).toBeCloseTo(retryDelay(1, 0.25), 3);
    expect(calls).toEqual([]); // retried later by the backoff, not re-claimed in the same sweep
    expect(await scheduled(t)).toEqual([]);
    vi.setSystemTime(Math.ceil(row.nextAttemptAt));
    await sweepAndDeliver(t);
    expect(calls.map((c) => c.json.attempt)).toEqual([2]);
    expect(await rowOf(t, id)).toMatchObject({ status: "delivered", attempts: 2 });
  });

  it("an expired send lease on attempt 6 → dead with notification_dead", async () => {
    const { t, id, loanId } = await sending(MAX_ATTEMPTS);
    vi.setSystemTime(T0 + SEND_LEASE_MS);
    await sweep(t);
    const [ev] = await events(t);
    expect(ev).toMatchObject({ loanId, kind: "notification_dead", detail: "attempts=6 lastError=send_unconfirmed" });
    expect(await rowOf(t, id)).toMatchObject({ status: "dead", attempts: 6, lastError: "send_unconfirmed", nextAttemptAt: ev.at });
  });
});

// A malformed attempts value (only a buggy caller or a manual data edit makes one) can't be backed off. It must go
// dead, never throw: the sweep handles expired send leases first, so a throw would roll back every sweep (ASVS 16.5.2).
describe("malformed attempts never stall the sweep", () => {
  const BAD: [string, number][] = [["0", 0], ["-1", -1], ["2.5", 2.5], ["NaN", Number.NaN], ["7.5", 7.5]];

  it.each(BAD)("an expired sending row with attempts %s goes dead, and a due pending row is still claimed", async (_l, attempts) => {
    const { t, users, loanId, id } = await setup();
    await patchRow(t, id, { status: "sending", attempts, nextAttemptAt: T0 - 1 });
    const other = await t.run((ctx) =>
      ctx.db.insert("outbox", { eventKey: `${loanId}:other`, kind: "request_created", loanId, recipientId: users.owner, status: "pending", attempts: 0, nextAttemptAt: T0 - 1 }),
    );
    await sweep(t);
    const [ev] = await events(t);
    expect(await events(t)).toHaveLength(1);
    expect(ev).toMatchObject({ loanId, kind: "notification_dead", source: "convex", detail: `attempts=${attempts} lastError=send_unconfirmed` });
    expect(await rowOf(t, id)).toMatchObject({ status: "dead", lastError: "send_unconfirmed", nextAttemptAt: ev.at });
    expect(await rowOf(t, other)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await scheduled(t)).map((j) => j.args[0])).toEqual([{ id: other, attempt: 1 }]);
    expect(logs.lines.filter((l) => String(l.event).startsWith("wrapper."))).toEqual([]);
  });

  it.each(BAD.filter(([, a]) => !(a >= MAX_ATTEMPTS) && a !== 0))(
    "a due pending row with attempts %s goes dead without a claim or a fetch, and a valid due row is still claimed",
    async (_l, attempts) => {
      const { t, users, loanId, id } = await setup();
      await patchRow(t, id, { attempts, nextAttemptAt: T0 - 1 });
      const other = await t.run((ctx) =>
        ctx.db.insert("outbox", { eventKey: `${loanId}:other`, kind: "request_created", loanId, recipientId: users.owner, status: "pending", attempts: 0, nextAttemptAt: T0 - 1 }),
      );
      const calls = stubFetch(status(200));
      await sweep(t);
      const [ev] = await events(t);
      expect(await events(t)).toHaveLength(1);
      expect(ev).toMatchObject({ loanId, kind: "notification_dead", source: "convex", detail: `attempts=${attempts} lastError=timeout` });
      expect(await rowOf(t, id)).toMatchObject({ status: "dead", lastError: "timeout", nextAttemptAt: ev.at });
      expect(await rowOf(t, other)).toMatchObject({ status: "pending", attempts: 1 });
      expect((await scheduled(t)).map((j) => j.args[0])).toEqual([{ id: other, attempt: 1 }]);
      await drain(t);
      expect(calls.map((c) => [c.json.eventId, c.json.attempt])).toEqual([[`${loanId}:other`, 1]]);
    },
  );

  it("regression guard: a valid due pending row with attempts 0 is claimed as attempt 1", async () => {
    const { t, id } = await setup();
    expect((await rowOf(t, id)).attempts).toBe(0);
    await sweep(t);
    expect(await rowOf(t, id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await scheduled(t)).map((j) => j.args[0])).toEqual([{ id, attempt: 1 }]);
    expect(await events(t)).toEqual([]);
  });

  it.each(BAD)("markFailed never throws for attempts %s, and the dead row keeps the error category passed in", async (_l, attempts) => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts });
    await t.run(async (ctx) => markFailed(ctx.db, (await ctx.db.get(id))!, Date.now(), "http_500", "req-malformed"));
    const [ev] = await events(t);
    expect(ev).toMatchObject({ kind: "notification_dead", detail: `attempts=${attempts} lastError=http_500` });
    expect(await rowOf(t, id)).toMatchObject({ status: "dead", lastError: "http_500", nextAttemptAt: ev.at });
  });
});

describe("batch cap", () => {
  // Extra rows on the seeded loan, due one millisecond apart so index order is known.
  async function addRows(t: T, users: Users, loanId: Id<"loans">, n: number, over: (i: number) => Partial<Row>) {
    await t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("outbox", {
          eventKey: `${loanId}:batch${i}`,
          kind: "request_created",
          loanId,
          recipientId: users.owner,
          status: "pending",
          attempts: 0,
          nextAttemptAt: T0 - 1000 + i,
          ...over(i),
        });
      }
    });
  }

  it("30 due rows → the first sweep claims the 25 that are due longest, the next the other 5", async () => {
    const { t, users, loanId, id } = await setup();
    await t.run((ctx) => ctx.db.delete(id));
    await addRows(t, users, loanId, 30, () => ({}));
    await sweep(t);
    const rows = (await outbox(t)).sort((a, b) => a.eventKey.localeCompare(b.eventKey, "en", { numeric: true }));
    expect(rows.map((r) => r.attempts)).toEqual([...Array(SWEEP_BATCH).fill(1), ...Array(30 - SWEEP_BATCH).fill(0)]);
    expect(await scheduled(t)).toHaveLength(SWEEP_BATCH);
    await sweep(t);
    expect((await outbox(t)).every((r) => r.attempts === 1)).toBe(true);
  });

  it("expired send leases go first and share the 25-row cap", async () => {
    const { t, users, loanId, id } = await setup();
    await t.run((ctx) => ctx.db.delete(id));
    await addRows(t, users, loanId, 30, (i) => (i < 25 ? { status: "sending", attempts: 1 } : {}));
    await sweep(t);
    const rows = await outbox(t);
    expect(rows.filter((r) => r.lastError === "send_unconfirmed")).toHaveLength(25);
    expect(rows.filter((r) => r.status === "pending" && r.attempts === 0)).toHaveLength(5); // no room left this run
    expect(await scheduled(t)).toEqual([]);
  });
});

describe("idempotent settle", () => {
  it("settling delivered twice → one automation event; a delivered settle never revives a final row", async () => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts: 1 });
    await settle(t, { id, attempt: 1, outcome: "delivered" });
    const delivered = await rowOf(t, id);
    await settle(t, { id, attempt: 1, outcome: "delivered" });
    expect(await rowOf(t, id)).toEqual(delivered);
    expect(await events(t)).toHaveLength(1);
    for (const s of ["dead", "skipped"] as const) {
      await patchRow(t, id, { status: s });
      await settle(t, { id, attempt: 1, outcome: "delivered" });
      expect((await rowOf(t, id)).status).toBe(s);
    }
    expect(await events(t)).toHaveLength(1);
  });

  it("a delivered settle on a pending row of an older attempt still delivers: the reply proves the email went out", async () => {
    const { t, id } = await setup();
    await patchRow(t, id, { attempts: 2 });
    await settle(t, { id, attempt: 1, outcome: "delivered" });
    expect((await rowOf(t, id)).status).toBe("delivered");
  });

  it("a delivered settle for a deleted loan delivers without an automation event", async () => {
    const { t, id, loanId } = await setup();
    await patchRow(t, id, { attempts: 1 });
    await t.run((ctx) => ctx.db.delete(loanId));
    await settle(t, { id, attempt: 1, outcome: "delivered" });
    expect((await rowOf(t, id)).status).toBe("delivered");
    expect(await events(t)).toEqual([]);
  });

  it("a settle for a missing row is a no-op", async () => {
    const { t, id } = await setup();
    await t.run((ctx) => ctx.db.delete(id));
    for (const outcome of ["delivered", "failed", "skipped"] as const) await settle(t, { id, attempt: 1, outcome, error: "http_500" });
    expect(await outbox(t)).toEqual([]);
    expect(await events(t)).toEqual([]);
  });
});

describe("no PII in logs", () => {
  it("success, failure, skip, 502, timeout and config paths never log an email or a display name", async () => {
    const { t, users, loanId } = await setup();
    expect(await as(t, "owner").mutation(api.loans.approve, { loanId })).toMatchObject({ ok: true });
    const replies = [status(500), status(502), () => Promise.reject(new TypeError(`bad ${IDENTITIES.owner.email}`))];
    stubFetch((n) => replies[(n - 1) % replies.length]());
    await sweepAndDeliver(t);
    await t.run((ctx) => ctx.db.patch(users.owner, { email: undefined }));
    vi.setSystemTime(T0 + 3_600_000);
    await sweepAndDeliver(t);
    vi.stubEnv("LENDLOOP_C2N_KEY", "");
    vi.setSystemTime(T0 + 7_200_000);
    await sweepAndDeliver(t);
    expect(logs.lines.length).toBeGreaterThan(0); // not vacuous
    const all = logs.raw.join("\n");
    for (const p of PII) expect(all).not.toContain(p);
  });
});
