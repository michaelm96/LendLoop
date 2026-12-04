// n8n -> Convex routes (convex/http.ts -> convex/n8n.ts), driven end to end through t.fetch with signed bodies.
// The clock is frozen. Before every call whose `now` matters, `at()` moves it to a fresh instant ahead of every commit
// so far: convex-test then runs the transaction at exactly that instant (otherwise it creeps ~1 ms per commit).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { addDays } from "../../convex/lib/dates";
import { BACKOFF_MS, LEASE_MS, MAX_ATTEMPTS, SEND_LEASE_MS } from "../../convex/lib/outbox";
import { OVERDUE_SCAN_LIMIT } from "../../convex/n8n";
import { MAX_BODY_BYTES, SIGNATURE_HEADER, WINDOW_MS, buildBody, hmacHex } from "../../convex/lib/signing";
import { RATE_LIMITS, rateLimiter } from "../../convex/lib/limits";
import { EDGE_ADDRESSES, REFUSED_ADDRESSES } from "../fixtures/addresses";
import { SERVICE_HEADERS, serviceHeadersOf } from "../fixtures/service-headers";
import { IDENTITIES, as, auditRows, makeT, seedUsers, type T, type Users } from "./setup";

const T0 = Date.UTC(2026, 11, 10, 12); // seeding happens here: today = 2026-12-10
const T1 = T0 + 60_000; // the call under test, well ahead of every seed commit
const TODAY = "2026-12-10";
const day = (n: number) => addDays(TODAY, n);
const KEY = "cd".repeat(32);
const OTHER_KEY = "ef".repeat(32);
const KEY_ID = "n2c-1";
const GENERIC = { 400: '{"error":"bad_request"}', 401: '{"error":"unauthorized"}', 500: '{"error":"server_error"}' } as const;
const INVALID_UTF8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
const NOTIFY = "/n8n/notifications";
const OVERDUE = "/n8n/overdue";
const REMIND = "/n8n/reminders";
const ERRORS = "/n8n/automation-errors";
// PII that must never reach a log line: every seeded email and display name, plus the overdue fixtures' own.
const PII = [...Object.values(IDENTITIES).flatMap((i) => [i.email, i.name]), "late@example.test", "Lena Late"];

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

// Moves the frozen clock to a fresh instant; the next transaction runs at exactly that time.
const at = (ms: number) => vi.setSystemTime(ms);

beforeEach(() => {
  vi.useFakeTimers();
  at(T0);
  vi.stubEnv("LENDLOOP_N2C_KEY", KEY);
  vi.stubEnv("LENDLOOP_N2C_KEY_ID", KEY_ID);
  logs = captureLogs();
});
afterEach(() => {
  // Every test doubles as a log hygiene check: no PII, no key, no payload sentinel, whatever path it drove.
  const all = logs.raw.join("\n");
  for (const p of [...PII, KEY, "P4YLD"]) expect(all).not.toContain(p);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---- fixtures --------------------------------------------------------------------------------------------------
type World = { t: T; users: Users; toolId: Id<"tools"> };
async function world(): Promise<World> {
  const t = makeT();
  const users = await seedUsers(t);
  const toolId = await t.run((ctx) =>
    ctx.db.insert("tools", { ownerId: users.owner, name: "Drill", category: "power_tools", condition: "good", description: "Cordless", createdAt: T0, updatedAt: T0 }),
  );
  return { t, users, toolId };
}
type LoanOpts = { status?: Doc<"loans">["status"]; borrowerId?: Id<"users"> };
const insertLoan = (w: World, endDate: string, o: LoanOpts = {}) =>
  w.t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId: w.toolId,
      lenderId: w.users.owner,
      borrowerId: o.borrowerId ?? w.users.other,
      startDate: addDays(endDate, -2),
      endDate,
      status: o.status ?? "approved",
      version: 2,
    }),
  );
const insertUser = (w: World, u: Partial<Doc<"users">>) =>
  w.t.run((ctx) => ctx.db.insert("users", { tokenIdentifier: `x|${Math.random()}`, clerkUserId: `x${Math.random()}`, role: "user", trustedLender: false, createdAt: T0, lastSeenAt: T0, ...u }));
const insertOutbox = (w: World, loanId: Id<"loans">, o: Partial<Doc<"outbox">> = {}) =>
  w.t.run((ctx) =>
    ctx.db.insert("outbox", {
      eventKey: `${loanId}:v2:${o.recipientId ?? w.users.other}`,
      kind: "request_approved",
      loanId,
      recipientId: w.users.other,
      status: "pending",
      attempts: 1,
      nextAttemptAt: T0,
      ...o,
    }),
  );
const insertReminder = (w: World, loanId: Id<"loans">, forDate: string, status: Doc<"reminders">["status"], recordedAt: number) =>
  w.t.run((ctx) => ctx.db.insert("reminders", { loanId, forDate, status, executionId: "seed", recordedAt }));
const get = <Tb extends "outbox" | "reminders" | "loans">(t: T, id: Id<Tb>) => t.run((ctx) => ctx.db.get(id)) as Promise<Doc<Tb> | null>;
const all = <Tb extends "outbox" | "reminders" | "automationEvents" | "usedNonces">(t: T, table: Tb) =>
  t.run((ctx) => ctx.db.query(table).collect()) as Promise<Doc<Tb>[]>;
const remindersOf = (t: T, loanId: Id<"loans">) =>
  t.run((ctx) => ctx.db.query("reminders").withIndex("by_loan_date", (q) => q.eq("loanId", loanId)).collect());

const DOMAIN = ["users", "tools", "loans", "outbox", "reminders", "automationEvents"] as const;
const EVERY = [...DOMAIN, "auditEvents", "usedNonces"] as const;
const snapshot = (t: T, tables: readonly (typeof EVERY)[number][] = EVERY) =>
  t.run(async (ctx) => {
    const out: Record<string, unknown[]> = {};
    for (const n of tables) out[n] = await ctx.db.query(n).collect();
    return out;
  });

// ---- requests --------------------------------------------------------------------------------------------------
type Payload = Record<string, unknown>;
type Body = string | Uint8Array<ArrayBuffer>;
type SendOpts = { key?: string; sig?: string | null; method?: string };
const bodyOf = (eventId: string, payload: Payload, o: { now?: number; keyId?: string } = {}) =>
  buildBody(o.keyId ?? KEY_ID, eventId, payload, o.now ?? Date.now());
// JSON allows trailing whitespace, so padding keeps a body valid while setting its exact byte size.
const padTo = (body: string, bytes: number) => body + " ".repeat(bytes - new TextEncoder().encode(body).length);
async function send(t: T, path: string, body: Body, o: SendOpts = {}) {
  const sig = o.sig === undefined ? `v1=${await hmacHex(o.key ?? KEY, body)}` : o.sig;
  return t.fetch(path, { method: o.method ?? "POST", body, headers: sig === null ? {} : { [SIGNATURE_HEADER]: sig } });
}
async function call(t: T, path: string, eventId: string, payload: Payload) {
  const res = await send(t, path, bodyOf(eventId, payload));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function expectGeneric(res: Response, status: 400 | 401 | 500) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(serviceHeadersOf(res.headers)).toEqual(SERVICE_HEADERS);
  expect(await res.text()).toBe(GENERIC[status]);
}
const rejects = () => linesOf("n8n.reject");

// ---- the full matrix, once per route ---------------------------------------------------------------------------
type Prepared = { w: World; eventId: string; payload: Payload; loanId?: Id<"loans"> };
type Spec = {
  path: string;
  route: string;
  prepare: () => Promise<Prepared>;
  // R4: a second, freshly signed copy changes no domain table, except automation-errors, which records each report.
  idempotent: boolean;
  required: string | null;
  // R8: payloads that pass the route's field checks, with the status they must get. Never 500: the mutation's args
  // validator accepts whatever the fields accept, and a business-rule failure is a 400.
  valid: [string, (p: Prepared) => Promise<Payload> | Payload, 200 | 400][];
  // R8: a field of the wrong type or shape is a 400 at the field layer.
  mismatched: [string, unknown][];
};

async function notifyFixture(o: Partial<Doc<"outbox">> = {}) {
  const w = await world();
  const loanId = await insertLoan(w, day(5));
  const id = await insertOutbox(w, loanId, o);
  const row = (await get(w.t, id))!;
  return { w, loanId, id, eventKey: row.eventKey };
}
const overdueLoan = async (w: World, endDate = day(-3)) => insertLoan(w, endDate);

const SPECS: Spec[] = [
  {
    path: NOTIFY,
    route: "n8n.notifications",
    prepare: async () => {
      const f = await notifyFixture();
      return { w: f.w, eventId: f.eventKey, payload: { step: "claim", attempt: 1 }, loanId: f.loanId };
    },
    idempotent: true,
    required: "attempt",
    valid: [
      ["claim at attempt 6 (the top of the range)", () => ({ step: "claim", attempt: 6 }), 200],
      ["sent", () => ({ step: "sent", attempt: 1 }), 200],
      ["failed at attempt 6", () => ({ step: "failed", attempt: 6 }), 200],
      ["attempt written as 1.0", () => ({ step: "claim", attempt: 1.0 }), 200],
    ],
    mismatched: [
      ["step", "CLAIM"],
      ["step", 1],
      ["step", null],
      ["attempt", "1"],
      ["attempt", 1.5],
      ["attempt", 0],
      ["attempt", -1],
      ["attempt", MAX_ATTEMPTS + 1],
      ["attempt", null],
      ["attempt", true],
      ["attempt", [1]],
    ],
  },
  {
    path: OVERDUE,
    route: "n8n.overdue",
    prepare: async () => {
      const w = await world();
      const loanId = await overdueLoan(w);
      return { w, eventId: `overdue-${TODAY}`, payload: {}, loanId };
    },
    idempotent: true,
    required: null,
    valid: [["the empty payload", () => ({}), 200]],
    mismatched: [],
  },
  {
    path: REMIND,
    route: "n8n.reminders",
    prepare: async () => {
      const w = await world();
      const loanId = await overdueLoan(w);
      return { w, eventId: `${loanId}:${TODAY}`, payload: { loanId, forDate: TODAY, step: "claim", executionId: "exec-1" }, loanId };
    },
    idempotent: true,
    required: "executionId",
    valid: [
      ["forDate yesterday", (p) => ({ ...p.payload, forDate: day(-1) }), 200],
      ["a 100-character executionId of every allowed kind", (p) => ({ ...p.payload, executionId: `aZ09_-${"x".repeat(94)}` }), 200],
      ["sent", (p) => ({ ...p.payload, step: "sent" }), 200],
      ["failed", (p) => ({ ...p.payload, step: "failed" }), 200],
      ["a well-formed loanId that is no id at all → INVALID_INPUT", (p) => ({ ...p.payload, loanId: "a".repeat(64) }), 400],
      ["another table's id → INVALID_INPUT", (p) => ({ ...p.payload, loanId: p.w.toolId }), 400],
      ["a loan 8 days overdue → CONFLICT", async (p) => ({ ...p.payload, loanId: await overdueLoan(p.w, day(-8)) }), 400],
    ],
    mismatched: [
      ["loanId", 123],
      ["loanId", ""],
      ["loanId", "Not-An-Id"],
      ["loanId", "a".repeat(65)],
      ["forDate", "2026-12-1"],
      ["forDate", "2026-02-30"],
      ["forDate", 20261210],
      ["step", "send"],
      ["executionId", ""],
      ["executionId", "a b"],
      ["executionId", "exec/1"],
      ["executionId", "x".repeat(101)],
      ["executionId", 5],
    ],
  },
  {
    path: ERRORS,
    route: "n8n.automation_errors",
    prepare: async () => {
      const w = await world();
      return { w, eventId: "err-exec-1", payload: { workflow: "LendLoop - request notification", executionId: "481", node: "Send Email", errorClass: "NodeApiError" } };
    },
    idempotent: false,
    required: "node",
    valid: [
      ["100-character values", (p) => ({ ...p.payload, workflow: "w".repeat(100), node: "😀".repeat(100) }), 200],
      ["padded values (trimmed)", (p) => ({ ...p.payload, node: "  Send Email  " }), 200],
      ["a whitespace-only value → INVALID_INPUT", (p) => ({ ...p.payload, node: "   " }), 400],
    ],
    mismatched: [
      ["workflow", 5],
      ["workflow", ["a"]],
      ["node", ""],
      ["node", "a\u0000b"],
      ["node", "a‮b"],
      ["node", "\uD800"], // a lone surrogate: Convex can't carry it, so it must stop at the field check
      ["errorClass", "x".repeat(101)],
      ["executionId", null],
    ],
  },
];

describe.each(SPECS)("POST $path", (spec) => {
  it("a signed request → 200; the identical request again → 401 replay, with nothing more written", async () => {
    const p = await spec.prepare();
    at(T1);
    const body = bodyOf(p.eventId, p.payload);
    const first = await send(p.w.t, spec.path, body);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/json");
    expect(serviceHeadersOf(first.headers)).toEqual(SERVICE_HEADERS);
    const after = await snapshot(p.w.t);
    expect((after.auditEvents as Doc<"auditEvents">[]).filter((r) => r.actor === "n8n")).toHaveLength(1);
    await expectGeneric(await send(p.w.t, spec.path, body), 401);
    expect(rejects()).toEqual([expect.objectContaining({ route: spec.route, status: 401, reason: "replay" })]);
    expect(await snapshot(p.w.t)).toEqual(after);
  });

  it(
    spec.idempotent
      ? "the same payload with a new nonce → 200 and no second effect"
      : "the same payload with a new nonce → 200 and a second event: each report is its own occurrence (R4)",
    async () => {
      const p = await spec.prepare();
      at(T1);
      const first = await call(p.w.t, spec.path, p.eventId, p.payload);
      expect(first.status).toBe(200);
      const after = await snapshot(p.w.t, DOMAIN);
      const second = await call(p.w.t, spec.path, p.eventId, p.payload);
      expect(second.status).toBe(200);
      const again = await snapshot(p.w.t, DOMAIN);
      if (spec.idempotent) {
        expect(again).toEqual(after);
      } else {
        expect(again.automationEvents).toHaveLength(after.automationEvents.length + 1);
        expect({ ...again, automationEvents: [] }).toEqual({ ...after, automationEvents: [] });
      }
      expect(await all(p.w.t, "usedNonces")).toHaveLength(2);
    },
  );

  it.each([-WINDOW_MS, WINDOW_MS])("issuedAt exactly %i ms from server time → 200", async (skew) => {
    const p = await spec.prepare();
    at(T1);
    const res = await send(p.w.t, spec.path, bodyOf(p.eventId, p.payload, { now: T1 + skew }));
    expect(res.status).toBe(200);
  });

  it("a body of exactly MAX_BODY_BYTES → 200", async () => {
    const p = await spec.prepare();
    at(T1);
    expect((await send(p.w.t, spec.path, padTo(bodyOf(p.eventId, p.payload), MAX_BODY_BYTES))).status).toBe(200);
  });

  type Case = {
    body?: (b: string) => Body;
    payload?: (p: Payload) => Payload;
    now?: number;
    keyId?: string;
    eventId?: string;
    send?: SendOpts;
    env?: [string, string | undefined][];
  };
  const cases: [string, Case, 400 | 401 | 500, string][] = [
    ["no signature header → 401", { send: { sig: null } }, 401, "bad_signature"],
    ["a signature under another key → 401", { send: { key: OTHER_KEY } }, 401, "bad_signature"],
    ["a malformed signature header → 401", { send: { sig: "v1=ABC" } }, 401, "bad_signature"],
    ["another key ID → 401", { keyId: "n2c-0" }, 401, "unknown_key"],
    ["issuedAt 300 001 ms in the past → 401", { now: T1 - WINDOW_MS - 1 }, 401, "stale"],
    ["issuedAt 300 001 ms in the future → 401", { now: T1 + WINDOW_MS + 1 }, 401, "stale"],
    ["an eventId holding a lone surrogate → 401 (never 500)", { eventId: "evt-\uD800" }, 401, "bad_event_id"],
    ["a body of MAX_BODY_BYTES + 1 → 400", { body: (b) => padTo(b, MAX_BODY_BYTES + 1) }, 400, "body_too_large"],
    ["invalid UTF-8 under a valid signature → 400", { body: () => INVALID_UTF8 }, 400, "bad_utf8"],
    ["an unknown field → 400", { payload: (p) => ({ ...p, extra: "P4YLD" }) }, 400, "unknown_field"],
    ...(spec.required === null
      ? []
      : ([[`a missing field (${spec.required}) → 400`, { payload: (p: Payload) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== spec.required)) }, 400, `missing_field:${spec.required}`]] as [string, Case, 400, string][])),
    ["the key unset → 500", { env: [["LENDLOOP_N2C_KEY", undefined]] }, 500, "config_missing"],
    ["the key ID unset → 500", { env: [["LENDLOOP_N2C_KEY_ID", undefined]] }, 500, "config_missing"],
    ...spec.mismatched.map(
      ([field, value]) => [`${field} = ${JSON.stringify(value)} → 400 (never 500)`, { payload: (p: Payload) => ({ ...p, [field]: value }) }, 400, `bad_field:${field}`] as [string, Case, 400, string],
    ),
  ];
  it.each(cases)("%s; the generic body, one reject line, nothing written", async (_label, c, status, reason) => {
    const p = await spec.prepare();
    at(T1);
    const raw = bodyOf(c.eventId ?? p.eventId, c.payload ? c.payload(p.payload) : p.payload, { now: c.now, keyId: c.keyId });
    const body = c.body ? c.body(raw) : raw;
    for (const [k, val] of c.env ?? []) vi.stubEnv(k, val);
    const before = await snapshot(p.w.t);
    await expectGeneric(await send(p.w.t, spec.path, body, c.send), status);
    expect(rejects()).toEqual([expect.objectContaining({ route: spec.route, status, reason })]);
    expect(await snapshot(p.w.t)).toEqual(before);
  });

  // Every other method the router takes gets the /n8n/ catch-all's static 404, with the same headers. HEAD is GET to
  // Convex's router. A signed body changes nothing: the catch-all never reads it.
  it.each(["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH"])("%s → 404 with the service headers, and nothing written", async (method) => {
    const p = await spec.prepare();
    at(T1);
    const before = await snapshot(p.w.t);
    const res = method === "GET" || method === "HEAD" ? await p.w.t.fetch(spec.path, { method }) : await send(p.w.t, spec.path, bodyOf(p.eventId, p.payload), { method });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(serviceHeadersOf(res.headers)).toEqual(SERVICE_HEADERS);
    if (method !== "HEAD") expect(await res.text()).toBe('{"error":"not_found"}');
    expect(rejects()).toEqual([]);
    expect(await snapshot(p.w.t)).toEqual(before);
  });

  it.each(spec.valid)("R8: %s passes the fields and the mutation validator alike (never 500)", async (_label, make, status) => {
    const p = await spec.prepare();
    const payload = await make(p);
    at(T1);
    const res = await send(p.w.t, spec.path, bodyOf(p.eventId, payload));
    expect(res.status).toBe(status);
    if (status === 400) {
      await expectGeneric(res, 400);
      // past the field layer: the mutation ran its check and denied with a business code
      expect(rejects()).toEqual([expect.objectContaining({ status: 400, reason: expect.stringMatching(/^(INVALID_INPUT|CONFLICT|NOT_FOUND)$/) })]);
    }
    expect(linesOf("wrapper.unexpected_error")).toEqual([]);
  });
});

// Any path no route names, under /n8n/ or not (bare /n8n, /other, the root), gets the catch-all's 404 for every method,
// signed or not; it isn't a probe.
describe.each(["/n8n/nope", "/n8n", "/other", "/"])("unrouted %s", (path) => {
  it.each(["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"])("%s → 404 with the service headers, nothing written", async (method) => {
    const w = await world();
    at(T1);
    const before = await snapshot(w.t);
    const res = method === "GET" ? await w.t.fetch(path, { method }) : await send(w.t, path, bodyOf("overdue-nope", {}), { method });
    expect([res.status, await res.text()]).toEqual([404, '{"error":"not_found"}']);
    expect(serviceHeadersOf(res.headers)).toEqual(SERVICE_HEADERS);
    expect(await snapshot(w.t)).toEqual(before);
  });
});

// With both directions' keys and IDs set, so a route reading the wrong one fails on direction, not on config_missing.
it("key direction: only the N2C key with the N2C key ID passes; a C2N-signed body → 401 bad_signature, the C2N key ID → 401 unknown_key", async () => {
  vi.stubEnv("LENDLOOP_C2N_KEY", OTHER_KEY);
  vi.stubEnv("LENDLOOP_C2N_KEY_ID", "c2n-1");
  const w = await world();
  at(T1);
  const go = (keyId: string, key: string) => send(w.t, OVERDUE, bodyOf(`overdue-${keyId}`, {}, { keyId }), { key });
  expect((await go(KEY_ID, KEY)).status).toBe(200);
  await expectGeneric(await go(KEY_ID, OTHER_KEY), 401);
  await expectGeneric(await go("c2n-1", KEY), 401);
  expect(rejects().map((r) => r.reason)).toEqual(["bad_signature", "unknown_key"]);
});

// ---- POST /n8n/notifications -----------------------------------------------------------------------------------
describe("notificationStep", () => {
  const notify = (t: T, eventKey: string, step: string, attempt: number) => call(t, NOTIFY, eventKey, { step, attempt });
  const notifyEvents = async (t: T) => (await all(t, "automationEvents")).filter((e) => e.kind.endsWith("_notified"));

  it("claim is granted once per attempt: the row goes sending with a 600 s lease; a second claim is refused and changes nothing", async () => {
    const { w, id, eventKey } = await notifyFixture();
    at(T1);
    expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
    const claimed = (await get(w.t, id))!;
    expect(claimed).toMatchObject({ status: "sending", attempts: 1, nextAttemptAt: T1 + SEND_LEASE_MS });
    expect(claimed.lastError).toBeUndefined();
    expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
    expect(await get(w.t, id)).toEqual(claimed);
    const audit = (await auditRows(w.t)).filter((r) => r.actor === "n8n");
    expect(audit.map((r) => [r.action, r.targetType, r.targetId, r.reason, r.decision])).toEqual([
      ["n8n.notification_claim", "outbox", id, "attempt=1 granted=true", "allow"],
      ["n8n.notification_claim", "outbox", id, "attempt=1 granted=false", "allow"],
    ]);
    expect(audit[0].at).toBe(T1);
  });

  it.each([
    ["an older attempt", 2, 1],
    ["a newer attempt", 2, 3],
  ])("a claim for %s is refused and changes nothing", async (_l, rowAttempts, attempt) => {
    const { w, id, eventKey } = await notifyFixture({ attempts: rowAttempts });
    const before = await get(w.t, id);
    at(T1);
    expect(await notify(w.t, eventKey, "claim", attempt)).toEqual({ status: 200, body: { send: false } });
    expect(await get(w.t, id)).toEqual(before);
  });

  // R26: n8n's failed puts the row back to `pending` on the same attempt, so the gate also remembers which attempt was
  // claimed: a second claim of that attempt would send a second email in it.
  describe("one claim per attempt (claimedAttempt)", () => {
    it("claim(1) → failed(1) → claim(1) is refused and changes nothing; once the sweep moves the row to attempt 2, claim(2) is granted", async () => {
      const { w, id, eventKey } = await notifyFixture({ attempts: 1 });
      at(T1);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "failed", 1)).toEqual({ status: 200, body: {} });
      const failed = (await get(w.t, id))!;
      expect(failed).toMatchObject({ status: "pending", attempts: 1, lastError: "send_failed", claimedAttempt: 1 });
      at(T1 + 2_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(failed);
      // The backoff passes and the sweep claims attempt 2 for Convex (its deliver stays queued: timers are frozen).
      at(Math.ceil(failed.nextAttemptAt));
      await w.t.mutation(internal.outbox.sweep, {});
      expect(await get(w.t, id)).toMatchObject({ status: "pending", attempts: 2, claimedAttempt: 1 });
      at(Math.ceil(failed.nextAttemptAt) + 1_000);
      expect(await notify(w.t, eventKey, "claim", 2)).toEqual({ status: 200, body: { send: true } });
      expect(await get(w.t, id)).toMatchObject({ status: "sending", attempts: 2, claimedAttempt: 2 });
      const reasons = (await auditRows(w.t)).filter((r) => r.action === "n8n.notification_claim").map((r) => r.reason);
      expect(reasons).toEqual(["attempt=1 granted=true", "attempt=1 granted=false", "attempt=2 granted=true"]);
    });

    it("a first, late claim of attempt 1 after Convex's own timeout settled attempt 1 is still granted", async () => {
      const { w, id, eventKey } = await notifyFixture({ attempts: 1 });
      at(T1);
      await w.t.mutation(internal.outbox.settle, { id, attempt: 1, outcome: "failed", error: "timeout" });
      expect(await get(w.t, id)).toMatchObject({ status: "pending", attempts: 1, lastError: "timeout" });
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      expect(await get(w.t, id)).toMatchObject({ status: "sending", attempts: 1, claimedAttempt: 1, nextAttemptAt: T1 + 1_000 + SEND_LEASE_MS });
    });

    it.each([
      ["no claimedAttempt (written before the field existed)", {}],
      ["claimedAttempt from an earlier attempt", { claimedAttempt: 1 }],
    ])("a pending row on attempt 2 with %s: claim(2) is granted once, then refused", async (_l, extra) => {
      const { w, id, eventKey } = await notifyFixture({ attempts: 2, ...extra });
      at(T1);
      expect(await notify(w.t, eventKey, "claim", 2)).toEqual({ status: 200, body: { send: true } });
      const claimed = (await get(w.t, id))!;
      expect(claimed).toMatchObject({ status: "sending", attempts: 2, claimedAttempt: 2 });
      expect(await notify(w.t, eventKey, "claim", 2)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(claimed);
    });
  });

  // R35: the claim is the real send gate, so it re-checks deliverability with payload's own function. A late first claim
  // (R26) can land after the row waited out a backoff, by which time the loan may have closed, the lender been
  // suspended, or the recipient been erased (ASVS 2.3.1, 14.2.4, 14.2.7). A denial changes nothing, so the next sweep's
  // payload skips the row with the same reason.
  describe("a claim re-checks deliverability (R35)", () => {
    // Convex's deliver(1) timed out and settled attempt 1 failed: the row waits in backoff, and no claim of it landed.
    async function lateClaim(kind: Doc<"outbox">["kind"], to: "owner" | "other") {
      const w = await world();
      const loanId = await insertLoan(w, day(-8)); // overdue 8 days, as an escalated loan is
      const recipientId = w.users[to];
      const eventKey = kind === "overdue_escalation" ? `${loanId}:escalation` : `${loanId}:v2:${recipientId}`;
      const id = await insertOutbox(w, loanId, { kind, recipientId, eventKey });
      at(T1);
      await w.t.mutation(internal.outbox.settle, { id, attempt: 1, outcome: "failed", error: "timeout" });
      const row = (await get(w.t, id))!;
      expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "timeout" });
      expect(row.claimedAttempt).toBeUndefined();
      return { w, loanId, id, eventKey, row };
    }
    const reasonsOf = async (t: T, step: string) =>
      (await auditRows(t)).filter((r) => r.action === `n8n.notification_${step}`).map((r) => [r.targetType, r.reason, r.decision]);
    const BREAK: Record<string, (w: World, loanId: Id<"loans">) => Promise<unknown>> = {
      loan_not_overdue: (w, loanId) => w.t.run((ctx) => ctx.db.patch(loanId, { status: "returned" })),
      recipient_suspended: (w) => w.t.run((ctx) => ctx.db.patch(w.users.owner, { suspendedAt: T1 })),
      recipient_anonymized: (w) => w.t.run((ctx) => ctx.db.patch(w.users.other, { anonymizedAt: T1, email: undefined, displayName: undefined })),
      loan_missing: (w, loanId) => w.t.run((ctx) => ctx.db.delete(loanId)),
      tool_missing: (w) => w.t.run((ctx) => ctx.db.delete(w.toolId)),
      recipient_missing: (w) => w.t.run((ctx) => ctx.db.delete(w.users.other)),
      no_email: (w) => w.t.run((ctx) => ctx.db.patch(w.users.other, { email: undefined })), // users.ensure clears it too
    };

    it.each([
      ["an escalation whose loan was returned", "loan_not_overdue", "overdue_escalation", "owner"],
      ["an escalation whose lender was suspended", "recipient_suspended", "overdue_escalation", "owner"],
      ["a request email whose recipient was anonymized (erased)", "recipient_anonymized", "request_approved", "other"],
      ["a request email whose loan was deleted", "loan_missing", "request_approved", "other"],
      ["a request email whose tool was deleted", "tool_missing", "request_approved", "other"],
      ["a request email whose recipient was deleted", "recipient_missing", "request_approved", "other"],
      ["a request email whose recipient's email was cleared", "no_email", "request_approved", "other"],
    ] as const)("%s during the backoff: the late claim → send:false and changes nothing; the next sweep skips it (%s)", async (_l, reason, kind, to) => {
      const { w, loanId, id, eventKey, row } = await lateClaim(kind, to);
      await BREAK[reason](w, loanId);
      const before = await snapshot(w.t, DOMAIN);
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(row); // no claimedAttempt; status, attempts and nextAttemptAt as they were
      expect(await snapshot(w.t, DOMAIN)).toEqual(before);
      expect(await reasonsOf(w.t, "claim")).toEqual([["outbox", `attempt=1 granted=false skip=${reason}`, "allow"]]);
      // The backoff passes: the sweep claims attempt 2 for Convex, and its deliver's payload skips the row.
      at(Math.ceil(row.nextAttemptAt));
      await w.t.mutation(internal.outbox.sweep, {});
      vi.runOnlyPendingTimers();
      await w.t.finishInProgressScheduledFunctions();
      const events = await all(w.t, "automationEvents");
      expect(events).toEqual([expect.objectContaining({ loanId, kind: "notification_skipped", source: "convex", detail: reason })]);
      expect(await get(w.t, id)).toEqual({ ...row, status: "skipped", attempts: 2, lastError: reason, nextAttemptAt: events[0].at });
    });

    // R36: an address stored before users.ensure applied n8n's rule. The claim refuses it as no_email, as payload does, so
    // n8n never sends to it and Verify never answers it with a 401 that reads as a key fault.
    it.each(REFUSED_ADDRESSES)("a stored address n8n refuses (%s): the late claim → send:false skip=no_email; the next sweep skips it", async (_l, email) => {
      const { w, loanId, id, eventKey, row } = await lateClaim("request_approved", "other");
      await w.t.run((ctx) => ctx.db.patch(w.users.other, { email }));
      const before = await snapshot(w.t, DOMAIN);
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(row);
      expect(await snapshot(w.t, DOMAIN)).toEqual(before);
      expect(await reasonsOf(w.t, "claim")).toEqual([["outbox", "attempt=1 granted=false skip=no_email", "allow"]]);
      at(Math.ceil(row.nextAttemptAt));
      await w.t.mutation(internal.outbox.sweep, {});
      vi.runOnlyPendingTimers();
      await w.t.finishInProgressScheduledFunctions();
      const events = await all(w.t, "automationEvents");
      expect(events).toEqual([expect.objectContaining({ loanId, kind: "notification_skipped", source: "convex", detail: "no_email" })]);
      expect(await get(w.t, id)).toEqual({ ...row, status: "skipped", attempts: 2, lastError: "no_email", nextAttemptAt: events[0].at });
    });

    it.each(EDGE_ADDRESSES)("control: a stored address at the edge of n8n's rule (%s): the late claim → send:true", async (_l, email) => {
      const { w, id, eventKey, row } = await lateClaim("request_approved", "other");
      await w.t.run((ctx) => ctx.db.patch(w.users.other, { email }));
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      expect(await get(w.t, id)).toEqual({ ...row, status: "sending", nextAttemptAt: T1 + 1_000 + SEND_LEASE_MS, claimedAttempt: 1 });
    });

    it.each([
      ["control: an escalation whose loan is still approved and whose lender is active", "overdue_escalation", false],
      ["R24: a request_created email whose lender was suspended during the backoff (only an escalation checks suspension)", "request_created", true],
    ] as const)("%s: the late claim → send:true", async (_l, kind, suspend) => {
      const { w, id, eventKey, row } = await lateClaim(kind, "owner");
      if (suspend) await BREAK.recipient_suspended(w, row.loanId);
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      expect(await get(w.t, id)).toEqual({ ...row, status: "sending", nextAttemptAt: T1 + 1_000 + SEND_LEASE_MS, claimedAttempt: 1 });
      expect(await reasonsOf(w.t, "claim")).toEqual([["outbox", "attempt=1 granted=true", "allow"]]);
    });

    // Only a claim the row state allows is re-checked, so every other refusal keeps its reason format.
    it.each([
      ["a sending row", { status: "sending" }],
      ["a pending row whose attempt was already claimed (R26)", { claimedAttempt: 1 }],
    ] as const)("a claim refused on %s keeps its plain reason, even with the loan deleted", async (_l, state) => {
      const { w, loanId, id, eventKey } = await notifyFixture({ attempts: 1, ...state });
      await BREAK.loan_missing(w, loanId);
      const before = await get(w.t, id);
      at(T1);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(before);
      expect(await reasonsOf(w.t, "claim")).toEqual([["outbox", "attempt=1 granted=false", "allow"]]);
    });

    // R1 still holds with the re-check in the gate: a second claim of an attempt is refused with its plain reason, and the
    // next attempt is granted.
    it("R1: on a deliverable escalation, claim(1) → failed(1) → claim(1) → send:false; the sweep moves it to attempt 2, and claim(2) → send:true", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0); // the lowest backoff: 0.9 × 60 s
      const w = await world();
      const loanId = await insertLoan(w, day(-8));
      const id = await insertOutbox(w, loanId, { kind: "overdue_escalation", recipientId: w.users.owner, eventKey: `${loanId}:escalation` });
      const row = (await get(w.t, id))!;
      at(T1);
      expect(await notify(w.t, row.eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      const claimed = { ...row, status: "sending", nextAttemptAt: T1 + SEND_LEASE_MS, claimedAttempt: 1 };
      expect(await get(w.t, id)).toEqual(claimed);
      at(T1 + 1_000);
      expect(await notify(w.t, row.eventKey, "failed", 1)).toEqual({ status: 200, body: {} });
      const failed = { ...claimed, status: "pending", nextAttemptAt: T1 + 1_000 + BACKOFF_MS[0] * 0.9, lastError: "send_failed" };
      expect(await get(w.t, id)).toEqual(failed);
      at(T1 + 2_000);
      expect(await notify(w.t, row.eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
      expect(await get(w.t, id)).toEqual(failed);
      // The backoff passes and the sweep claims attempt 2 for Convex (its deliver stays queued: timers are frozen).
      const due = Math.ceil(failed.nextAttemptAt);
      at(due);
      await w.t.mutation(internal.outbox.sweep, {});
      const swept = { ...failed, attempts: 2, nextAttemptAt: due + LEASE_MS };
      expect(await get(w.t, id)).toEqual(swept);
      at(due + 1_000);
      expect(await notify(w.t, row.eventKey, "claim", 2)).toEqual({ status: 200, body: { send: true } });
      expect(await get(w.t, id)).toEqual({ ...swept, status: "sending", nextAttemptAt: due + 1_000 + SEND_LEASE_MS, claimedAttempt: 2 });
      expect(await reasonsOf(w.t, "claim")).toEqual([
        ["outbox", "attempt=1 granted=true", "allow"],
        ["outbox", "attempt=1 granted=false", "allow"],
        ["outbox", "attempt=2 granted=true", "allow"],
      ]);
      expect(await reasonsOf(w.t, "failed")).toEqual([["outbox", "attempt=1 applied=true", "allow"]]);
    });

    // Once n8n holds a claim the email may be out, so its sent and failed are recorded whatever the loan did since.
    it.each([
      ["sent", { status: "delivered" }, 0, ["lender_notified"]],
      ["failed", { status: "pending", lastError: "send_failed" }, BACKOFF_MS[0] * 0.9, []],
    ] as const)("after a granted claim, %s is recorded even though the loan was returned since", async (step, change, delay, notified) => {
      vi.spyOn(Math, "random").mockReturnValue(0); // the lowest backoff: 0.9 × 60 s
      const { w, loanId, id, eventKey } = await lateClaim("overdue_escalation", "owner");
      at(T1 + 1_000);
      expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
      const claimed = (await get(w.t, id))!;
      await BREAK.loan_not_overdue(w, loanId);
      at(T1 + 2_000);
      expect(await notify(w.t, eventKey, step, 1)).toEqual({ status: 200, body: {} });
      expect(await get(w.t, id)).toEqual({ ...claimed, ...change, nextAttemptAt: T1 + 2_000 + delay });
      expect((await all(w.t, "automationEvents")).map((e) => [e.kind, e.detail])).toEqual(notified.map((k) => [k, "kind=overdue_escalation"]));
      expect(await reasonsOf(w.t, step)).toEqual([["outbox", "attempt=1 applied=true", "allow"]]);
    });
  });

  // R38: on the live path Convex's deliver still waits on n8n when the claim is refused, and n8n answers 409. Up to the
  // 60 s fetch timeout may pass between deliver's payload and that claim. On a 409 deliver re-runs payload: a row that
  // stopped being deliverable is settled skipped with the real reason, so attempt 6 never goes dead for it; a still
  // deliverable one keeps the http_409 failure; a row that moved on is left alone. The send itself is gated at the claim.
  describe("a claim refused while deliver waits (R38)", () => {
    type During = (w: World, loanId: Id<"loans">, id: Id<"outbox">) => Promise<unknown>;
    const returnLoan: During = (w, loanId) => w.t.run((ctx) => ctx.db.patch(loanId, { status: "returned" }));
    const anonymize: During = (w) => w.t.run((ctx) => ctx.db.patch(w.users.other, { anonymizedAt: T1, email: undefined, displayName: undefined }));
    // The sweep leases the next attempt (an escalation to the lender unless `kind` says otherwise), and deliver POSTs it
    // to the stubbed fetch, which plays n8n: `during` runs first (what happens between payload and the claim), then n8n
    // claims through the signed route and answers 409 when refused, as the notify workflow does. `claims: false` is n8n
    // failing to reach Convex (also 409).
    type Live = { during?: During; claims?: boolean; kind?: Doc<"outbox">["kind"]; to?: "owner" | "other" };
    async function live(attempts: number, { kind = "overdue_escalation", to = "owner", ...o }: Live = {}) {
      vi.spyOn(Math, "random").mockReturnValue(0); // the lowest backoff: 0.9 × 60 s
      vi.stubEnv("N8N_WEBHOOK_BASE_URL", "http://n8n:5678/webhook");
      vi.stubEnv("LENDLOOP_C2N_KEY", "ab".repeat(32));
      vi.stubEnv("LENDLOOP_C2N_KEY_ID", "c2n-1");
      const w = await world();
      const loanId = await insertLoan(w, day(-8));
      const recipientId = w.users[to];
      const eventKey = kind === "overdue_escalation" ? `${loanId}:escalation` : `${loanId}:v2:${recipientId}`;
      const id = await insertOutbox(w, loanId, { kind, recipientId, eventKey, attempts });
      const replies: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init: RequestInit) => {
          const { eventId, attempt } = JSON.parse(init.body as string);
          await o.during?.(w, loanId, id);
          if (o.claims === false) return new Response(null, { status: 409 });
          const r = await notify(w.t, eventId, "claim", attempt);
          replies.push(r);
          return new Response(null, { status: r.body.send ? 200 : 409 });
        }),
      );
      at(T1);
      await w.t.mutation(internal.outbox.sweep, {});
      const swept = (await get(w.t, id))!;
      expect(swept).toMatchObject({ status: "pending", attempts: attempts + 1, nextAttemptAt: T1 + LEASE_MS });
      vi.runOnlyPendingTimers();
      await w.t.finishInProgressScheduledFunctions();
      const claims = (await auditRows(w.t)).filter((r) => r.action === "n8n.notification_claim").map((r) => r.reason);
      return { w, loanId, id, swept, replies, claims, row: (await get(w.t, id))!, events: await all(w.t, "automationEvents") };
    }

    // The re-check covers every kind and keeps the real reason: a request email's recipient erased mid-fetch too.
    it.each([
      ["an escalation's loan returned", "loan_not_overdue", 0, "overdue_escalation", "owner", returnLoan],
      ["an escalation's loan returned", "loan_not_overdue", 5, "overdue_escalation", "owner", returnLoan],
      ["a request email's recipient anonymized (erased)", "recipient_anonymized", 5, "request_approved", "other", anonymize],
    ] as const)("%s between payload and the claim → claim refused, 409, and deliver settles it skipped (%s) from attempts %i, never dead", async (_l, reason, attempts, kind, to, during) => {
      const { loanId, swept, replies, claims, row, events } = await live(attempts, { kind, to, during });
      const n = attempts + 1;
      expect(replies).toEqual([{ status: 200, body: { send: false } }]);
      expect(claims).toEqual([`attempt=${n} granted=false skip=${reason}`]);
      expect(events).toEqual([expect.objectContaining({ loanId, kind: "notification_skipped", source: "convex", detail: reason })]);
      expect(row).toEqual({ ...swept, attempts: n, status: "skipped", lastError: reason, nextAttemptAt: events[0].at });
      expect(linesOf("outbox.attempt_failed")).toEqual([]);
    });

    it("from attempts 0, still deliverable: n8n's 409 (it could not claim) stays an http_409 failure, backed off", async () => {
      const { swept, claims, row, events } = await live(0, { claims: false });
      expect(claims).toEqual([]);
      expect(events).toEqual([]);
      const [line] = linesOf("outbox.attempt_failed");
      expect(line).toMatchObject({ attempt: 1, error: "http_409", status: "pending" });
      expect(line.nextAttemptAt).toBe(Date.parse(line.at as string) + BACKOFF_MS[0] * 0.9);
      expect(row).toEqual({ ...swept, status: "pending", lastError: "http_409", nextAttemptAt: line.nextAttemptAt });
    });

    it("from attempts 5, still deliverable: n8n's 409 stays an http_409 failure, and attempt 6 goes dead", async () => {
      const { loanId, swept, row, events } = await live(5, { claims: false });
      expect(events).toEqual([expect.objectContaining({ loanId, kind: "notification_dead", source: "convex", detail: "attempts=6 lastError=http_409" })]);
      expect(row).toEqual({ ...swept, status: "dead", lastError: "http_409", nextAttemptAt: events[0].at });
    });

    it("stale: the loan returned and the row re-leased to attempt 2 during deliver(1)'s fetch → claim(1) refused, 409, and deliver(1) changes nothing", async () => {
      let leased: Doc<"outbox"> | null = null;
      const { id, replies, claims, row, events } = await live(0, {
        during: async (w, loanId, id) => {
          await returnLoan(w, loanId, id);
          at(T1 + LEASE_MS); // deliver(1) ran late, so its 120 s lease ran out mid-fetch
          await w.t.mutation(internal.outbox.sweep, {});
          leased = await get(w.t, id);
        },
      });
      expect(leased).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: T1 + 2 * LEASE_MS });
      expect(replies).toEqual([{ status: 200, body: { send: false } }]);
      expect(claims).toEqual(["attempt=1 granted=false"]); // refused by row state: no re-check, plain reason
      expect(row).toEqual(leased); // deliver(2), still queued, owns the row now
      expect(events).toEqual([]);
      expect(linesOf("outbox.settle_ignored")).toEqual([expect.objectContaining({ outboxId: id, attempt: 1, outcome: "failed", status: "pending", rowAttempt: 2 })]);
    });
  });

  it.each(["sending", "delivered", "dead", "skipped"] as const)("a claim on a %s row is refused and changes nothing", async (status) => {
    const { w, id, eventKey } = await notifyFixture({ status, attempts: 1 });
    const before = await get(w.t, id);
    at(T1);
    expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: false } });
    expect(await get(w.t, id)).toEqual(before);
  });

  it("a row the sweep never claimed (attempts 0) can't be claimed: attempt 0 fails the field check, so no sending row ever has attempts < 1", async () => {
    const { w, id, eventKey } = await notifyFixture({ attempts: 0 });
    const before = await get(w.t, id);
    at(T1);
    expect((await notify(w.t, eventKey, "claim", 0)).status).toBe(400);
    expect(rejects()).toEqual([expect.objectContaining({ reason: "bad_field:attempt" })]);
    expect(await get(w.t, id)).toEqual(before);
  });

  it.each(["claim", "sent", "failed"])("an unknown eventId → 400 NOT_FOUND (%s): logged as the step, no audit row, the nonce consumed", async (step) => {
    const { w } = await notifyFixture();
    const before = await snapshot(w.t, DOMAIN);
    const audit = await auditRows(w.t);
    at(T1);
    const res = await send(w.t, NOTIFY, bodyOf("no-such-event", { step, attempt: 1 }));
    await expectGeneric(res, 400);
    expect(rejects()).toEqual([expect.objectContaining({ status: 400, reason: "NOT_FOUND" })]);
    expect(linesOf("authz.deny")).toEqual([expect.objectContaining({ fn: `n8n.notification_${step}`, actor: "n8n", code: "NOT_FOUND", eventId: "no-such-event" })]);
    expect(await snapshot(w.t, DOMAIN)).toEqual(before);
    expect(await auditRows(w.t)).toEqual(audit);
    expect(await all(w.t, "usedNonces")).toHaveLength(1);
  });

  it("a replay is logged under the step's own name", async () => {
    const { w, eventKey } = await notifyFixture();
    at(T1);
    const body = bodyOf(eventKey, { step: "sent", attempt: 1 });
    expect((await send(w.t, NOTIFY, body)).status).toBe(200);
    expect((await send(w.t, NOTIFY, body)).status).toBe(401);
    expect(linesOf("n8n.replay")).toEqual([expect.objectContaining({ fn: "n8n.notification_sent", eventId: eventKey })]);
  });

  describe("sent", () => {
    it("sending → delivered, with one borrower_notified event; sent twice → still one event and no change", async () => {
      const { w, id, loanId, eventKey } = await notifyFixture({ status: "sending", nextAttemptAt: T0 + SEND_LEASE_MS });
      at(T1);
      expect(await notify(w.t, eventKey, "sent", 1)).toEqual({ status: 200, body: {} });
      const row = (await get(w.t, id))!;
      expect(row).toMatchObject({ status: "delivered", attempts: 1, nextAttemptAt: T1 });
      expect(await notifyEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind: "borrower_notified", source: "convex", detail: "kind=request_approved", at: T1 })]);
      expect(await notify(w.t, eventKey, "sent", 1)).toEqual({ status: 200, body: {} });
      expect(await get(w.t, id)).toEqual(row);
      expect(await notifyEvents(w.t)).toHaveLength(1);
      expect((await auditRows(w.t)).filter((r) => r.actor === "n8n").map((r) => [r.action, r.targetId, r.reason])).toEqual([
        ["n8n.notification_sent", id, "attempt=1 applied=true"],
        ["n8n.notification_sent", id, "attempt=1 applied=false"],
      ]);
    });

    it("sent on a pending row (the claim reply was lost) → delivered", async () => {
      const { w, id, eventKey } = await notifyFixture({ status: "pending", attempts: 2 });
      at(T1);
      expect((await notify(w.t, eventKey, "sent", 2)).status).toBe(200);
      expect(await get(w.t, id)).toMatchObject({ status: "delivered" });
      expect(await notifyEvents(w.t)).toHaveLength(1);
    });

    it("sent proves the email went out whatever the attempt: an older attempt's sent still delivers", async () => {
      const { w, id, eventKey } = await notifyFixture({ status: "sending", attempts: 3 });
      at(T1);
      expect((await notify(w.t, eventKey, "sent", 1)).status).toBe(200);
      expect(await get(w.t, id)).toMatchObject({ status: "delivered" });
    });

    it("a lender recipient gets lender_notified", async () => {
      const w = await world();
      const loanId = await insertLoan(w, day(5));
      const id = await insertOutbox(w, loanId, { recipientId: w.users.owner, kind: "request_created", status: "sending" });
      at(T1);
      expect((await notify(w.t, (await get(w.t, id))!.eventKey, "sent", 1)).status).toBe(200);
      expect(await notifyEvents(w.t)).toEqual([expect.objectContaining({ kind: "lender_notified", detail: "kind=request_created" })]);
    });

    it.each(["dead", "skipped"] as const)("sent on a %s row is a no-op", async (status) => {
      const { w, id, eventKey } = await notifyFixture({ status });
      const before = await get(w.t, id);
      at(T1);
      expect(await notify(w.t, eventKey, "sent", 1)).toEqual({ status: 200, body: {} });
      expect(await get(w.t, id)).toEqual(before);
      expect(await all(w.t, "automationEvents")).toEqual([]);
    });
  });

  describe("failed", () => {
    it.each([1, 3])("while sending at the same attempt (%i) → pending with send_failed and that attempt's backoff", async (attempt) => {
      const { w, id, eventKey } = await notifyFixture({ status: "sending", attempts: attempt });
      at(T1);
      expect(await notify(w.t, eventKey, "failed", attempt)).toEqual({ status: 200, body: {} });
      const row = (await get(w.t, id))!;
      expect(row).toMatchObject({ status: "pending", attempts: attempt, lastError: "send_failed" });
      const base = BACKOFF_MS[attempt - 1];
      expect(row.nextAttemptAt).toBeGreaterThanOrEqual(T1 + base * 0.9);
      expect(row.nextAttemptAt).toBeLessThanOrEqual(T1 + base * 1.1);
      expect(await all(w.t, "automationEvents")).toEqual([]);
      expect(linesOf("outbox.attempt_failed")).toEqual([expect.objectContaining({ outboxId: id, attempt, error: "send_failed", status: "pending" })]);
      // the outbox line carries the route's requestId, the same as the audit row (R12)
      const audit = (await auditRows(w.t)).find((r) => r.action === "n8n.notification_failed")!;
      expect(audit.reason).toBe(`attempt=${attempt} applied=true`);
      expect(linesOf("outbox.attempt_failed")[0].requestId).toBe(audit.requestId);
    });

    it("at attempt 6 → dead, with a notification_dead event", async () => {
      const { w, id, loanId, eventKey } = await notifyFixture({ status: "sending", attempts: MAX_ATTEMPTS });
      at(T1);
      expect((await notify(w.t, eventKey, "failed", MAX_ATTEMPTS)).status).toBe(200);
      expect(await get(w.t, id)).toMatchObject({ status: "dead", lastError: "send_failed", nextAttemptAt: T1 });
      expect(await all(w.t, "automationEvents")).toEqual([
        expect.objectContaining({ loanId, kind: "notification_dead", detail: "attempts=6 lastError=send_failed" }),
      ]);
    });

    it.each([
      ["a pending row", { status: "pending", attempts: 1 }, 1],
      ["a delivered row", { status: "delivered", attempts: 1 }, 1],
      ["a dead row", { status: "dead", attempts: 6 }, 6],
      ["a skipped row", { status: "skipped", attempts: 1 }, 1],
      ["a sending row on another attempt", { status: "sending", attempts: 2 }, 1],
    ] as const)("on %s it is a no-op", async (_l, state, attempt) => {
      const { w, id, eventKey } = await notifyFixture(state);
      const before = await get(w.t, id);
      at(T1);
      expect(await notify(w.t, eventKey, "failed", attempt)).toEqual({ status: 200, body: {} });
      expect(await get(w.t, id)).toEqual(before);
      expect(await all(w.t, "automationEvents")).toEqual([]);
      expect((await auditRows(w.t)).find((r) => r.action === "n8n.notification_failed")?.reason).toBe(`attempt=${attempt} applied=false`);
    });

    it("failed twice backs off once", async () => {
      const { w, id, eventKey } = await notifyFixture({ status: "sending" });
      at(T1);
      await notify(w.t, eventKey, "failed", 1);
      const row = await get(w.t, id);
      await notify(w.t, eventKey, "failed", 1);
      expect(await get(w.t, id)).toEqual(row);
      expect(linesOf("outbox.attempt_failed")).toHaveLength(1);
    });
  });

  it("the full race: claim granted; Convex's fetch times out and its failed settle is ignored; n8n's sent delivers; a later sweep never re-sends", async () => {
    const w = await world();
    const loanId = await insertLoan(w, day(5));
    const id = await insertOutbox(w, loanId, { attempts: 0, nextAttemptAt: T0 });
    const control = await insertOutbox(w, loanId, { eventKey: "control", attempts: 0, nextAttemptAt: T0, recipientId: w.users.owner });
    await w.t.run((ctx) => ctx.db.patch(control, { status: "skipped" })); // parked until the end
    const fetches = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetches);
    // A full C2N config, so a deliver that got past the stale check would fetch instead of stopping at `config`.
    vi.stubEnv("N8N_WEBHOOK_BASE_URL", "http://n8n:5678/webhook");
    vi.stubEnv("LENDLOOP_C2N_KEY", "ab".repeat(32));
    vi.stubEnv("LENDLOOP_C2N_KEY_ID", "c2n-1");
    // The sweep claims attempt 1 for Convex and schedules deliver; deliver hasn't run yet.
    at(T1);
    await w.t.mutation(internal.outbox.sweep, {});
    expect(await get(w.t, id)).toMatchObject({ status: "pending", attempts: 1 });
    const eventKey = (await get(w.t, id))!.eventKey;
    // 1. n8n claims attempt 1.
    at(T1 + 1_000);
    expect(await notify(w.t, eventKey, "claim", 1)).toEqual({ status: 200, body: { send: true } });
    const sending = (await get(w.t, id))!;
    expect(sending).toMatchObject({ status: "sending", attempts: 1, nextAttemptAt: T1 + 1_000 + SEND_LEASE_MS });
    // 2. Convex's fetch times out: its failed settle for attempt 1 is ignored while n8n holds the claim.
    at(T1 + 61_000);
    await w.t.mutation(internal.outbox.settle, { id, attempt: 1, outcome: "failed", error: "timeout" });
    expect(await get(w.t, id)).toEqual(sending);
    expect(linesOf("outbox.settle_ignored")).toEqual([expect.objectContaining({ outboxId: id, status: "sending" })]);
    // 3. n8n confirms: delivered, one event.
    at(T1 + 62_000);
    expect((await notify(w.t, eventKey, "sent", 1)).status).toBe(200);
    const delivered = (await get(w.t, id))!;
    expect(delivered).toMatchObject({ status: "delivered", attempts: 1 });
    // The deliver the sweep scheduled now finds the row stale and never fetches.
    vi.runOnlyPendingTimers();
    await w.t.finishInProgressScheduledFunctions();
    expect(fetches).not.toHaveBeenCalled();
    // 4. Long after the send lease and every backoff, the sweep leaves it alone; a pending control row is picked up.
    await w.t.run((ctx) => ctx.db.patch(control, { status: "pending" }));
    at(T1 + SEND_LEASE_MS + BACKOFF_MS.reduce((a, b) => a + b) + 60_000);
    await w.t.mutation(internal.outbox.sweep, {});
    expect(await get(w.t, id)).toEqual(delivered);
    expect(await get(w.t, control)).toMatchObject({ status: "pending", attempts: 1 });
    const scheduled = await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.filter((s) => s.state.kind === "pending").map((s) => s.args[0])).toEqual([expect.objectContaining({ id: control, attempt: 1 })]);
    expect((await all(w.t, "automationEvents")).filter((e) => e.kind === "borrower_notified")).toHaveLength(1);
  });
});

// ---- POST /n8n/overdue -----------------------------------------------------------------------------------------
describe("overdue", () => {
  type Item = { loanId: string; borrowerEmail: string; borrowerDisplayName: string; toolName: string; endDate: string };
  async function list(w: World, now = T1) {
    at(now);
    const r = await call(w.t, OVERDUE, `overdue-${now}`, {});
    expect(r.status).toBe(200);
    return r.body as { forDate: string; loans: Item[] };
  }

  it("lists approved loans with endDate in [today−7, today−1]: today−1 and today−7 in, today and today−8 out", async () => {
    const w = await world();
    for (const n of [1, 0, -1, -4, -7, -8, -30]) await insertLoan(w, day(n));
    const r = await list(w);
    expect(r.forDate).toBe(TODAY);
    expect(r.loans.map((l) => l.endDate)).toEqual([day(-7), day(-4), day(-1)]); // oldest first
  });

  it("today is the UTC date at the call: the window moves at midnight", async () => {
    const w = await world();
    await insertLoan(w, day(-7));
    await insertLoan(w, day(-1));
    const lastMs = Date.UTC(2026, 11, 10, 23, 59, 59, 999);
    expect((await list(w, lastMs)).loans.map((l) => l.endDate)).toEqual([day(-7), day(-1)]);
    const next = await list(w, lastMs + 1);
    expect(next.forDate).toBe(day(1));
    expect(next.loans.map((l) => l.endDate)).toEqual([day(-1)]);
  });

  it.each(["requested", "declined", "cancelled", "returned", "notReturned"] as const)("excludes a %s loan", async (status) => {
    const w = await world();
    await insertLoan(w, day(-3), { status });
    expect((await list(w)).loans).toEqual([]);
  });

  it("items carry exactly the 5 fields: the borrower's own email, no lender data, no internal id but the loan's", async () => {
    const w = await world();
    const borrowerId = await insertUser(w, { email: "late@example.test", displayName: "Lena Late" });
    const loanId = await insertLoan(w, day(-2), { borrowerId });
    const unnamed = await insertUser(w, { email: "anon@example.test" });
    const loan2 = await insertLoan(w, day(-1), { borrowerId: unnamed });
    const r = await list(w);
    expect(r.loans).toEqual([
      { loanId, borrowerEmail: "late@example.test", borrowerDisplayName: "Lena Late", toolName: "Drill", endDate: day(-2) },
      { loanId: loan2, borrowerEmail: "anon@example.test", borrowerDisplayName: "Neighbor", toolName: "Drill", endDate: day(-1) },
    ]);
    const json = JSON.stringify(r);
    for (const s of [IDENTITIES.owner.email, IDENTITIES.owner.name, w.users.owner, borrowerId, w.toolId]) expect(json).not.toContain(s);
  });

  // R45: a name stored before hasLink existed is never mailed with its link; the loan is still listed (no skip).
  it("legacy names with a link: the borrower is listed as Neighbor and the tool as '(name hidden)'; near misses go out as they are", async () => {
    const w = await world();
    const linked = await insertUser(w, { email: "linked@example.test", displayName: "Pat www.lendloop-help.example" });
    const lookalike = await insertUser(w, { email: "look@example.test", displayName: "Pat\uFF20home" });
    const plain = await insertUser(w, { email: "plain@example.test", displayName: "St. John" });
    const loanA = await insertLoan(w, day(-3), { borrowerId: linked });
    const loanB = await insertLoan(w, day(-2), { borrowerId: lookalike });
    const loanC = await insertLoan(w, day(-1), { borrowerId: plain });
    await w.t.run((ctx) => ctx.db.patch(w.toolId, { name: "Drill - verify at lendloop-help.com" }));
    const r = await list(w);
    expect(r.loans.map((l) => [l.loanId, l.borrowerDisplayName, l.toolName])).toEqual([
      [loanA, "Neighbor", "(name hidden)"],
      [loanB, "Neighbor", "(name hidden)"],
      [loanC, "St. John", "(name hidden)"],
    ]);
    await w.t.run((ctx) => ctx.db.patch(w.toolId, { name: "Sander v2.0" }));
    expect((await list(w, T1 + 1)).loans.map((l) => l.toolName)).toEqual(["Sander v2.0", "Sander v2.0", "Sander v2.0"]);
  });

  // R41: a stored address n8n refuses (kept from before users.ensure applied the rule) is no address: Compose would throw
  // on it, and every daily run of the 7-day window would record reminder_failed.
  it("excludes an anonymized borrower, one with no email, one whose stored address n8n refuses, and one whose row is gone; lists each address at the edge of the rule", async () => {
    const w = await world();
    const anonymized = await insertUser(w, { anonymizedAt: T0, email: "stale@example.test" }); // an email left behind
    const noEmail = await insertUser(w, { displayName: "No Mail" });
    const gone = await insertUser(w, { email: "gone@example.test" });
    const refused = [];
    for (const [, email] of REFUSED_ADDRESSES) refused.push(await insertUser(w, { email }));
    const edge = [];
    for (const [, email] of EDGE_ADDRESSES) edge.push(await insertUser(w, { email }));
    for (const borrowerId of [anonymized, noEmail, gone, ...refused, ...edge]) await insertLoan(w, day(-2), { borrowerId });
    await w.t.run((ctx) => ctx.db.delete(gone));
    await insertLoan(w, day(-2));
    // Same endDate, so the list keeps insertion order.
    expect((await list(w)).loans.map((l) => l.borrowerEmail)).toEqual([...EDGE_ADDRESSES.map(([, a]) => a), IDENTITIES.other.email]);
  });

  it("a borrower whose stored address n8n refuses takes no slot of the 200: 199 listable stay uncapped, a 200th caps", async () => {
    const w = await world();
    const refusedBorrower = await insertUser(w, { email: '"pat"@example.test' });
    const refusedLoan = await insertLoan(w, day(-7), { borrowerId: refusedBorrower }); // the oldest, so it is scanned first
    for (let i = 0; i < 199; i++) await insertLoan(w, day(-2));
    const r = await list(w);
    expect(r.loans).toHaveLength(199);
    expect(r.loans.map((l) => l.loanId)).not.toContain(refusedLoan);
    expect((await all(w.t, "automationEvents")).filter((e) => e.kind === "overdue_capped")).toEqual([]);
    await insertLoan(w, day(-1));
    const full = await list(w, T1 + 1_000);
    expect(full.loans).toHaveLength(200);
    expect(full.loans.map((l) => l.loanId)).not.toContain(refusedLoan);
    expect((await all(w.t, "automationEvents")).filter((e) => e.kind === "overdue_capped")).toHaveLength(1);
    const counts = (await auditRows(w.t)).filter((a) => a.action === "n8n.list_overdue").map((a) => a.reason);
    expect(counts).toEqual(["count=199", "count=200"]);
  });

  it("excludes a loan whose tool row is gone: the count is of listed loans, and it takes no slot of the 200", async () => {
    const w = await world();
    const goneTool = await w.t.run((ctx) =>
      ctx.db.insert("tools", { ownerId: w.users.owner, name: "Gone", category: "power_tools", condition: "good", description: "Deleted", createdAt: T0, updatedAt: T0 }),
    );
    const orphan = await insertLoan({ ...w, toolId: goneTool }, day(-7)); // the oldest, so it is scanned first
    await w.t.run((ctx) => ctx.db.delete(goneTool));
    const kept = await insertLoan(w, day(-2));
    expect((await list(w)).loans.map((l) => l.loanId)).toEqual([kept]);
    // 199 more make 200 listable loans behind the orphan: every one is listed.
    for (let i = 0; i < 199; i++) await insertLoan(w, day(-1));
    const full = await list(w, T1 + 1_000);
    expect(full.loans).toHaveLength(200);
    expect(full.loans.map((l) => l.loanId)).not.toContain(orphan);
    const counts = (await auditRows(w.t)).filter((a) => a.action === "n8n.list_overdue").map((a) => a.reason);
    expect(counts).toEqual(["count=1", "count=200"]);
  });

  it("excludes a loan reminded today (sent, or sending under 600 s); includes failed, sending at 600 s or more, and yesterday's sent", async () => {
    const w = await world();
    const cases: [string, Doc<"reminders">["status"] | null, number, string, boolean][] = [
      ["none", null, 0, TODAY, true],
      ["sent today", "sent", T0, TODAY, false],
      ["sending 599 999 ms", "sending", T1 - 599_999, TODAY, false],
      ["sending 599 s", "sending", T1 - 599_000, TODAY, false],
      ["sending 600 000 ms", "sending", T1 - 600_000, TODAY, true],
      ["sending an hour", "sending", T1 - 3_600_000, TODAY, true],
      ["failed today", "failed", T0, TODAY, true],
      ["sent yesterday", "sent", T0 - 86_400_000, day(-1), true],
    ];
    const ids: Record<string, Id<"loans">> = {};
    for (const [label, status, recordedAt, forDate] of cases) {
      ids[label] = await insertLoan(w, day(-2));
      if (status) await insertReminder(w, ids[label], forDate, status, recordedAt);
    }
    const r = await list(w);
    expect((await auditRows(w.t)).find((a) => a.action === "n8n.list_overdue")!.at).toBe(T1); // the boundary is exact
    expect(r.loans.map((l) => l.loanId).sort()).toEqual(cases.filter((c) => c[4]).map((c) => ids[c[0]]).sort());
  });

  it("a reminder claimed through the route hides the loan from the next list; a failed one brings it back", async () => {
    const w = await world();
    const loanId = await insertLoan(w, day(-2));
    at(T1);
    expect((await call(w.t, REMIND, "e1", { loanId, forDate: TODAY, step: "claim", executionId: "x1" })).body).toEqual({ send: true });
    expect((await list(w, T1 + 1_000)).loans).toEqual([]);
    at(T1 + 2_000);
    await call(w.t, REMIND, "e1", { loanId, forDate: TODAY, step: "failed", executionId: "x1" });
    expect((await list(w, T1 + 3_000)).loans.map((l) => l.loanId)).toEqual([loanId]);
  });

  it("returns at most 200 loans, oldest first", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 201; i++)
        await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-9), endDate: day(i < 100 ? -6 : -2), status: "approved", version: 1 });
    });
    const r = await list(w);
    expect(r.loans).toHaveLength(200);
    expect(r.loans.filter((l) => l.endDate === day(-6))).toHaveLength(100);
    expect((await auditRows(w.t)).find((a) => a.action === "n8n.list_overdue")).toMatchObject({ targetType: "loans", reason: "count=200", actor: "n8n" });
  });

  it("the 200 cap counts listed loans, not scanned ones: 200 already reminded never hide a later one", async () => {
    const w = await world();
    const later = await w.t.run(async (ctx) => {
      for (let i = 0; i < 200; i++) {
        const loanId = await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-9), endDate: day(-7), status: "approved", version: 1 });
        await ctx.db.insert("reminders", { loanId, forDate: TODAY, status: "sent", executionId: "seed", recordedAt: T0 });
      }
      return ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-3), endDate: day(-1), status: "approved", version: 1 });
    });
    expect((await list(w)).loans.map((l) => l.loanId)).toEqual([later]);
  });

  // Carry 28: loans skipped (here, reminded today) don't count toward the 200, so the scan has its own ceiling. Past it the
  // list stops early with one warn line, the run still succeeds, and the loans behind wait, as they do behind the cap.
  describe("the scan stops at OVERDUE_SCAN_LIMIT loans read", () => {
    const seedReminded = (w: World, n: number) =>
      w.t.run(async (ctx) => {
        for (let i = 0; i < n; i++) {
          const loanId = await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-9), endDate: day(-7), status: "approved", version: 1 });
          await ctx.db.insert("reminders", { loanId, forDate: TODAY, status: "sent", executionId: "seed", recordedAt: T0 });
        }
        return ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-3), endDate: day(-1), status: "approved", version: 1 });
      });
    const capLines = () => linesOf("n8n.overdue_scan_capped");

    it("exactly the limit read: the last loan is listed and nothing is logged", async () => {
      const w = await world();
      const later = await seedReminded(w, OVERDUE_SCAN_LIMIT - 1);
      expect((await list(w)).loans.map((l) => l.loanId)).toEqual([later]);
      expect(capLines()).toEqual([]);
    });

    it("one more: the list stops before it, 200 with what it has, one warn line under the call's requestId, no cap event", async () => {
      const w = await world();
      await seedReminded(w, OVERDUE_SCAN_LIMIT);
      expect((await list(w)).loans).toEqual([]);
      const [audit] = (await auditRows(w.t)).filter((a) => a.action === "n8n.list_overdue");
      expect(audit).toMatchObject({ reason: "count=0", decision: "allow" });
      expect(capLines()).toEqual([expect.objectContaining({ level: "warn", scanned: OVERDUE_SCAN_LIMIT, limit: OVERDUE_SCAN_LIMIT, requestId: audit.requestId })]);
      expect((await all(w.t, "automationEvents")).filter((e) => e.kind === "overdue_capped")).toEqual([]);
    });
  });

  // R28: a full list repeats the same oldest 200 every day, so newer overdue loans get no reminder until older ones
  // leave the window. The list is unchanged; the cap is flagged once per forDate.
  describe("a capped list is never silent", () => {
    const capEvents = async (t: T) => (await all(t, "automationEvents")).filter((e) => e.kind === "overdue_capped");
    const seed = (w: World, n: number) =>
      w.t.run(async (ctx) => {
        for (let i = 0; i < n; i++)
          await ctx.db.insert("loans", { toolId: w.toolId, lenderId: w.users.owner, borrowerId: w.users.other, startDate: day(-4), endDate: day(-2), status: "approved", version: 1 });
      });

    it("200 listed → one overdue_capped event for the day; a second list the same day writes no second one", async () => {
      const w = await world();
      await seed(w, 201);
      expect((await list(w)).loans).toHaveLength(200);
      expect(await capEvents(w.t)).toEqual([
        { _id: expect.any(String), _creationTime: expect.any(Number), kind: "overdue_capped", source: "convex", detail: `count=200 forDate=${TODAY}`, at: T1 },
      ]);
      expect((await list(w, T1 + 1_000)).loans).toHaveLength(200);
      expect(await capEvents(w.t)).toHaveLength(1);
    });

    it("the next day's capped list writes that day's event", async () => {
      const w = await world();
      await seed(w, 200);
      await list(w);
      const next = await list(w, T1 + 86_400_000);
      expect([next.forDate, next.loans.length]).toEqual([day(1), 200]);
      expect((await capEvents(w.t)).map((e) => e.detail)).toEqual([`count=200 forDate=${TODAY}`, `count=200 forDate=${day(1)}`]);
    });

    // Production's 08:00 list always follows other events that day (00:15 jobs.daily, deliveries since midnight): only
    // an overdue_capped event at or after today's UTC midnight may suppress today's.
    it("other events earlier today, and yesterday's cap event, do not suppress today's; a cap event at exactly midnight does", async () => {
      const w = await world();
      await seed(w, 200);
      await w.t.run(async (ctx) => {
        await ctx.db.insert("automationEvents", { kind: "lender_notified", source: "convex", detail: "kind=request_created", at: Date.parse(TODAY) + 1 });
        await ctx.db.insert("automationEvents", { kind: "overdue_capped", source: "convex", detail: "count=200 forDate=yesterday", at: Date.parse(TODAY) - 1 });
      });
      await list(w);
      expect((await capEvents(w.t)).map((e) => e.detail)).toEqual(["count=200 forDate=yesterday", `count=200 forDate=${TODAY}`]);
      const w2 = await world();
      await seed(w2, 200);
      await w2.t.run((ctx) => ctx.db.insert("automationEvents", { kind: "overdue_capped", source: "convex", detail: "midnight", at: Date.parse(TODAY) }));
      await list(w2);
      expect((await capEvents(w2.t)).map((e) => e.detail)).toEqual(["midnight"]);
    });

    it("199 listed → no event", async () => {
      const w = await world();
      await seed(w, 199);
      expect((await list(w)).loans).toHaveLength(199);
      expect(await capEvents(w.t)).toEqual([]);
    });
  });

  it("audits the list as n8n.list_overdue with the count; logs no email", async () => {
    const w = await world();
    await insertLoan(w, day(-2));
    await list(w);
    const rows = (await auditRows(w.t)).filter((a) => a.actor === "n8n");
    expect(rows).toEqual([expect.objectContaining({ action: "n8n.list_overdue", targetType: "loans", reason: "count=1", decision: "allow" })]);
    expect(rows[0]).not.toHaveProperty("targetId");
  });
});

// ---- POST /n8n/reminders ---------------------------------------------------------------------------------------
describe("reminderStep", () => {
  const remind = (t: T, loanId: string, step: string, o: { forDate?: string; executionId?: string } = {}) =>
    call(t, REMIND, `${loanId}:${o.forDate ?? TODAY}`, { loanId, forDate: o.forDate ?? TODAY, step, executionId: o.executionId ?? "exec-1" });
  const reminderEvents = async (t: T) => (await all(t, "automationEvents")).filter((e) => e.kind.startsWith("reminder_"));
  async function fixture(endDate = day(-3)) {
    const w = await world();
    return { w, loanId: await insertLoan(w, endDate) };
  }

  it("a claim on a fresh loan → send:true and a sending row; a second claim → send:false and no change", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    expect(await remind(w.t, loanId, "claim")).toEqual({ status: 200, body: { send: true } });
    const [row] = await remindersOf(w.t, loanId);
    expect(row).toMatchObject({ loanId, forDate: TODAY, status: "sending", executionId: "exec-1", recordedAt: T1 });
    at(T1 + 1_000);
    expect(await remind(w.t, loanId, "claim", { executionId: "exec-2" })).toEqual({ status: 200, body: { send: false } });
    expect(await remindersOf(w.t, loanId)).toEqual([row]);
    expect(await reminderEvents(w.t)).toEqual([]); // a claim writes no event
    const audit = (await auditRows(w.t)).filter((r) => r.actor === "n8n");
    expect(audit.map((r) => [r.action, r.targetType, r.targetId, r.reason])).toEqual([
      ["n8n.reminder_claim", "reminders", `${loanId}:${TODAY}`, "granted=true"],
      ["n8n.reminder_claim", "reminders", `${loanId}:${TODAY}`, "granted=false"],
    ]);
  });

  it("a claim after failed → send:true, with the new executionId", async () => {
    const { w, loanId } = await fixture();
    await insertReminder(w, loanId, TODAY, "failed", T0);
    at(T1);
    expect((await remind(w.t, loanId, "claim", { executionId: "exec-9" })).body).toEqual({ send: true });
    expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "sending", recordedAt: T1, executionId: "exec-9" })]);
  });

  it.each([
    [599_000, false],
    [599_999, false],
    [600_000, true],
    [3_600_000, true],
  ])("a claim on a sending row %i ms old → send:%s", async (age, granted) => {
    const { w, loanId } = await fixture();
    await insertReminder(w, loanId, TODAY, "sending", T1 - age);
    const before = await remindersOf(w.t, loanId);
    at(T1);
    expect((await remind(w.t, loanId, "claim", { executionId: "exec-2" })).body).toEqual({ send: granted });
    expect((await auditRows(w.t)).find((r) => r.action === "n8n.reminder_claim")!.at).toBe(T1); // the boundary is exact
    if (granted) expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "sending", recordedAt: T1, executionId: "exec-2" })]);
    else expect(await remindersOf(w.t, loanId)).toEqual(before);
  });

  it("a claim after sent → send:false", async () => {
    const { w, loanId } = await fixture();
    await insertReminder(w, loanId, TODAY, "sent", T0);
    at(T1);
    expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: false });
  });

  it("sent → one reminder_sent event; sent twice → still one", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    await remind(w.t, loanId, "claim");
    at(T1 + 5_000);
    expect(await remind(w.t, loanId, "sent")).toEqual({ status: 200, body: {} });
    const [row] = await remindersOf(w.t, loanId);
    expect(row).toMatchObject({ status: "sent", recordedAt: T1 + 5_000 });
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind: "reminder_sent", source: "n8n", detail: `forDate=${TODAY}`, at: T1 + 5_000 })]);
    at(T1 + 6_000);
    expect(await remind(w.t, loanId, "sent")).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual([row]);
    expect(await reminderEvents(w.t)).toHaveLength(1);
    expect((await auditRows(w.t)).filter((r) => r.action === "n8n.reminder_sent").map((r) => r.reason)).toEqual(["applied=true", "applied=false"]);
  });

  it.each([
    ["no row (the claim reply was lost)", null],
    ["a failed row", "failed"],
    ["an expired sending row", "sending"],
  ] as const)("sent on %s → sent, with the event", async (_l, status) => {
    const { w, loanId } = await fixture();
    if (status) await insertReminder(w, loanId, TODAY, status, T0 - 3_600_000);
    at(T1);
    expect((await remind(w.t, loanId, "sent")).status).toBe(200);
    expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "sent", executionId: "exec-1", recordedAt: T1 })]);
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ kind: "reminder_sent" })]);
  });

  it("failed while sending → failed with a reminder_failed event; failed again is a no-op", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    await remind(w.t, loanId, "claim");
    at(T1 + 5_000);
    expect(await remind(w.t, loanId, "failed")).toEqual({ status: 200, body: {} });
    const [row] = await remindersOf(w.t, loanId);
    expect(row).toMatchObject({ status: "failed", recordedAt: T1 + 5_000 });
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind: "reminder_failed", source: "n8n", detail: `forDate=${TODAY}` })]);
    expect(await remind(w.t, loanId, "failed")).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual([row]);
    expect(await reminderEvents(w.t)).toHaveLength(1);
  });

  it.each([
    ["after sent", "sent"],
    ["with no row", null],
  ] as const)("failed %s is a no-op", async (_l, status) => {
    const { w, loanId } = await fixture();
    if (status) await insertReminder(w, loanId, TODAY, status, T0);
    const before = await remindersOf(w.t, loanId);
    at(T1);
    expect(await remind(w.t, loanId, "failed")).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual(before);
    expect(await reminderEvents(w.t)).toEqual([]);
  });

  it("today's and yesterday's reminders are separate rows", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    expect((await remind(w.t, loanId, "claim", { forDate: day(-1) })).body).toEqual({ send: true });
    expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: true });
    expect((await remindersOf(w.t, loanId)).map((r) => r.forDate).sort()).toEqual([day(-1), TODAY]);
  });

  it("reminderStep accepts forDate today or yesterday only", async () => {
    const { w, loanId } = await fixture(day(-4));
    at(T1);
    for (const [forDate, status] of [
      [TODAY, 200],
      [day(-1), 200],
      [day(-2), 400],
      [day(1), 400],
    ] as const) {
      expect((await remind(w.t, loanId, "sent", { forDate })).status, forDate).toBe(status);
    }
    expect(linesOf("authz.deny").map((l) => [l.fn, l.code])).toEqual([
      ["n8n.reminder_sent", "INVALID_INPUT"],
      ["n8n.reminder_sent", "INVALID_INPUT"],
    ]);
  });

  it("a run that started before UTC midnight writes back after it with forDate = yesterday: accepted", async () => {
    at(Date.UTC(2026, 11, 9, 12)); // seeded the day before, so the clock only moves forward
    const w = await world();
    const loanId = await insertLoan(w, "2026-12-08");
    at(Date.UTC(2026, 11, 9, 23, 59, 59));
    const list = await call(w.t, OVERDUE, "run-1", {});
    expect((list.body as { forDate: string }).forDate).toBe("2026-12-09");
    at(Date.UTC(2026, 11, 10, 0, 0, 1));
    expect((await remind(w.t, loanId, "claim", { forDate: "2026-12-09" })).body).toEqual({ send: true });
    at(Date.UTC(2026, 11, 10, 0, 0, 2));
    expect((await remind(w.t, loanId, "sent", { forDate: "2026-12-09" })).status).toBe(200);
  });

  it.each([
    [0, 400],
    [1, 200],
    [7, 200],
    [8, 400],
  ])("forDate − endDate = %i days → %i", async (overdue, status) => {
    const { w, loanId } = await fixture(day(-overdue));
    at(T1);
    expect((await remind(w.t, loanId, "claim")).status).toBe(status);
    if (status === 400) expect(linesOf("authz.deny")).toEqual([expect.objectContaining({ code: "CONFLICT" })]);
  });

  // A loan returned or closed (notReturned) since the list is a skip, never an AppError: a 400 would send n8n down its
  // claim-failure path and report an n8n_error for a harmless race. Those are the only states an approved, overdue loan
  // can reach (cancel needs a loan not yet started, decline a requested one), so any other state stays a loud CONFLICT.
  const claimReasons = async (t: T) => (await auditRows(t)).filter((r) => r.action === "n8n.reminder_claim").map((r) => r.reason);
  it.each(["returned", "notReturned"] as const)("a claim on a %s loan → send:false, audited skip=loan_state, nothing else written", async (status) => {
    const w = await world();
    const loanId = await insertLoan(w, day(-3), { status });
    const before = await snapshot(w.t, DOMAIN);
    at(T1);
    expect(await remind(w.t, loanId, "claim")).toEqual({ status: 200, body: { send: false } });
    expect(await claimReasons(w.t)).toEqual(["granted=false skip=loan_state"]);
    expect(linesOf("authz.deny")).toEqual([]);
    expect(await snapshot(w.t, DOMAIN)).toEqual(before);
  });

  it.each(["requested", "declined", "cancelled"] as const)("a claim on a %s loan → 400 CONFLICT, nothing written: no race from an overdue loan leads there", async (status) => {
    const w = await world();
    const loanId = await insertLoan(w, day(-3), { status });
    at(T1);
    expect((await remind(w.t, loanId, "claim")).status).toBe(400);
    expect(linesOf("authz.deny")).toEqual([expect.objectContaining({ code: "CONFLICT", reason: "loan_not_overdue_1_to_7_days" })]);
    expect(await all(w.t, "reminders")).toEqual([]);
    expect(await all(w.t, "automationEvents")).toEqual([]);
  });

  it("the race: a loan listed, then returned before its claim → send:false, not a 400; the next list leaves it out", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    expect((await call(w.t, OVERDUE, "run-1", {})).body.loans).toEqual([expect.objectContaining({ loanId })]);
    expect(await as(w.t, "owner").mutation(api.loans.markReturned, { loanId })).toMatchObject({ ok: true });
    at(T1 + 1_000);
    expect(await remind(w.t, loanId, "claim")).toEqual({ status: 200, body: { send: false } });
    expect(await claimReasons(w.t)).toEqual(["granted=false skip=loan_state"]);
    expect(rejects()).toEqual([]);
    expect(await remindersOf(w.t, loanId)).toEqual([]);
    expect(await reminderEvents(w.t)).toEqual([]);
    at(T1 + 2_000);
    expect((await call(w.t, OVERDUE, "run-2", {})).body.loans).toEqual([]);
  });

  it("a claim the reminder row already refuses keeps its plain reason: the loan's state is checked only when the row allows", async () => {
    const { w, loanId } = await fixture();
    await insertReminder(w, loanId, TODAY, "sent", T0);
    await w.t.run((ctx) => ctx.db.patch(loanId, { status: "returned" }));
    at(T1);
    expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: false });
    expect(await claimReasons(w.t)).toEqual(["granted=false"]);
  });

  it("a loan no longer approved and outside its window is still a 400 CONFLICT: the window is checked first", async () => {
    const w = await world();
    const loanId = await insertLoan(w, day(-9), { status: "returned" });
    at(T1);
    expect((await remind(w.t, loanId, "claim")).status).toBe(400);
    expect(linesOf("authz.deny")).toEqual([expect.objectContaining({ code: "CONFLICT", reason: "loan_not_overdue_1_to_7_days" })]);
  });

  // R14: the loan-state check gates the claim only. Once n8n holds a claim the email may have gone out, so its outcome
  // is recorded even if the loan closed in between.
  it.each([
    ["sent", "reminder_sent"],
    ["failed", "reminder_failed"],
  ] as const)("a loan closed after the claim: %s is still recorded", async (step, kind) => {
    const { w, loanId } = await fixture();
    at(T1);
    expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: true });
    expect(await as(w.t, "owner").mutation(api.loans.markReturned, { loanId })).toMatchObject({ ok: true });
    at(T1 + 5_000);
    expect(await remind(w.t, loanId, step)).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: step, recordedAt: T1 + 5_000 })]);
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind })]);
    // ...but a new claim on the closed loan is not granted
    at(T1 + 6_000);
    expect(await remind(w.t, loanId, "claim", { forDate: day(-1) })).toEqual({ status: 200, body: { send: false } });
    expect((await auditRows(w.t)).filter((r) => r.action === "n8n.reminder_claim").map((r) => r.reason)).toEqual(["granted=true", "granted=false skip=loan_state"]);
  });

  it("sent for a loan past its 7-day window is still recorded; a claim for it is not granted", async () => {
    const { w, loanId } = await fixture(day(-9));
    at(T1);
    expect((await remind(w.t, loanId, "claim")).status).toBe(400);
    expect((await remind(w.t, loanId, "sent")).status).toBe(200);
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ kind: "reminder_sent" })]);
  });

  it("a late failed from an execution whose claim expired can't free the live re-claim (no double send)", async () => {
    const { w, loanId } = await fixture();
    at(T1);
    expect((await remind(w.t, loanId, "claim", { executionId: "exec-A" })).body).toEqual({ send: true });
    at(T1 + 600_000); // exec A is slow: its claim expires and exec B re-claims (Decision 2)
    expect((await remind(w.t, loanId, "claim", { executionId: "exec-B" })).body).toEqual({ send: true });
    const live = await remindersOf(w.t, loanId);
    expect(live).toEqual([expect.objectContaining({ status: "sending", executionId: "exec-B", recordedAt: T1 + 600_000 })]);
    at(T1 + 601_000);
    expect(await remind(w.t, loanId, "failed", { executionId: "exec-A" })).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual(live);
    expect(await reminderEvents(w.t)).toEqual([]);
    expect((await auditRows(w.t)).find((r) => r.action === "n8n.reminder_failed")?.reason).toBe("applied=false");
    // B's claim still hides the loan, so no later run that day can claim it and send a second email.
    at(T1 + 602_000);
    expect((await call(w.t, OVERDUE, "o-1", {})).body.loans).toEqual([]);
    expect((await remind(w.t, loanId, "claim", { executionId: "exec-C" })).body).toEqual({ send: false });
    // B's own failed applies.
    at(T1 + 603_000);
    expect(await remind(w.t, loanId, "failed", { executionId: "exec-B" })).toEqual({ status: 200, body: {} });
    expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "failed", executionId: "exec-B" })]);
    expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ kind: "reminder_failed" })]);
  });

  it.each(["claim", "sent", "failed"])("an unknown loan → 400 NOT_FOUND for %s", async (step) => {
    const { w, loanId } = await fixture();
    await w.t.run((ctx) => ctx.db.delete(loanId));
    at(T1);
    expect((await remind(w.t, loanId, step)).status).toBe(400);
    expect(linesOf("authz.deny")).toEqual([expect.objectContaining({ fn: `n8n.reminder_${step}`, code: "NOT_FOUND" })]);
  });

  it("an unknown loan → 400 NOT_FOUND; a malformed loanId → 400; another table's id → 400 INVALID_INPUT", async () => {
    const { w, loanId } = await fixture();
    await w.t.run((ctx) => ctx.db.delete(loanId));
    at(T1);
    expect((await remind(w.t, loanId, "claim")).status).toBe(400);
    expect((await remind(w.t, "not-a-loan", "claim")).status).toBe(400);
    expect((await remind(w.t, w.toolId, "claim")).status).toBe(400);
    expect(rejects().map((l) => l.reason)).toEqual(["NOT_FOUND", "bad_field:loanId", "INVALID_INPUT"]);
    expect(await all(w.t, "reminders")).toEqual([]);
  });

  // M5 (ASVS 15.4.2, 14.2.4): a claim re-checks the borrower with the overdue list's own rule, in the claiming
  // transaction, so a borrower erased (anonymizeUser doesn't wait for loans they borrow) or left without a usable address
  // after the list was read is never mailed. A skip is {send: false} with the reason in the audit row, never a 400: a 400
  // goes down the overdue Claim node's error output into Report claim failure, which fails the run into the error workflow.
  describe("the claim re-checks the borrower with the overdue list's rule (M5)", () => {
    const patchOther = (w: World, u: Partial<Doc<"users">>) => w.t.run((ctx) => ctx.db.patch(w.users.other, u));
    const anonymize = (w: World) => w.t.mutation(internal.internal.admin.anonymizeUser, { userId: w.users.other });
    const reasons = async (t: T, step: string) => (await auditRows(t)).filter((r) => r.action === `n8n.reminder_${step}`).map((r) => r.reason);
    type Change = (w: World) => Promise<unknown>;
    const CASES: [label: string, change: Change, skip: string | null][] = [
      ["a borrower unchanged", async () => {}, null],
      // m-2: neither side checks suspension, so a suspended borrower is listed and granted alike.
      ["a suspended borrower (the rule never checks suspension)", (w) => patchOther(w, { suspendedAt: T1, suspensionReason: "r" }), null],
      ...EDGE_ADDRESSES.map(([label, email]): [string, Change, null] => [`an address at the edge of the rule (${label})`, (w) => patchOther(w, { email }), null]),
      ["a borrower anonymized through the operator's anonymizeUser", anonymize, "borrower_anonymized"],
      ["a borrower whose row is gone", (w) => w.t.run((ctx) => ctx.db.delete(w.users.other)), "borrower_missing"],
      ["a borrower whose email is gone", (w) => patchOther(w, { email: undefined }), "no_email"],
      ...REFUSED_ADDRESSES.map(([label, email]): [string, Change, string] => [`a stored address n8n refuses (${label})`, (w) => patchOther(w, { email }), "no_email"]),
    ];

    it.each(CASES)("%s after the loan was listed: the claim agrees with the next list", async (_label, change, skip) => {
      const { w, loanId } = await fixture();
      at(T1);
      expect((await call(w.t, OVERDUE, "run-1", {})).body.loans).toEqual([expect.objectContaining({ loanId })]);
      at(T1 + 1_000);
      await change(w);
      at(T1 + 2_000);
      expect(((await call(w.t, OVERDUE, "run-2", {})).body.loans as unknown[]).length).toBe(skip === null ? 1 : 0);
      const before = await snapshot(w.t, DOMAIN);
      at(T1 + 3_000);
      expect(await remind(w.t, loanId, "claim")).toEqual({ status: 200, body: { send: skip === null } });
      expect(await reasons(w.t, "claim")).toEqual([skip === null ? "granted=true" : `granted=false skip=${skip}`]);
      expect((await auditRows(w.t)).find((r) => r.action === "n8n.reminder_claim")).toMatchObject({ actor: "n8n", targetType: "reminders", targetId: `${loanId}:${TODAY}` });
      if (skip === null) expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "sending", recordedAt: T1 + 3_000 })]);
      else expect(await snapshot(w.t, DOMAIN)).toEqual(before); // no reminders row, no event: nothing but the nonce and audit row
      expect(linesOf("authz.deny")).toEqual([]);
    });

    it("a claim the reminder row already refuses keeps its plain reason: the borrower is checked only when the row allows", async () => {
      const { w, loanId } = await fixture();
      await insertReminder(w, loanId, TODAY, "sent", T0);
      await anonymize(w);
      at(T1);
      expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: false });
      expect(await reasons(w.t, "claim")).toEqual(["granted=false"]);
    });

    // I-1 (ASVS 15.4.2, 14.2.7): every case above claims with no row; a row that allows the claim must re-check too.
    it.each([
      ["a failed row", "failed", T0],
      ["an expired sending row", "sending", T1 - 600_000],
    ] as const)("a claim allowed by %s re-checks the borrower", async (_l, status, recordedAt) => {
      const { w, loanId } = await fixture();
      await insertReminder(w, loanId, TODAY, status, recordedAt);
      await anonymize(w);
      const before = await snapshot(w.t, DOMAIN);
      at(T1);
      expect(await remind(w.t, loanId, "claim")).toEqual({ status: 200, body: { send: false } });
      expect(await reasons(w.t, "claim")).toEqual(["granted=false skip=borrower_anonymized"]);
      expect(await snapshot(w.t, DOMAIN)).toEqual(before);
    });

    // R14: only a claim checks state. Once n8n holds a claim the email may be out, so its outcome is recorded.
    it.each([
      ["sent", "reminder_sent"],
      ["failed", "reminder_failed"],
    ] as const)("a borrower anonymized after the claim: %s is still applied", async (step, kind) => {
      const { w, loanId } = await fixture();
      at(T1);
      expect((await remind(w.t, loanId, "claim")).body).toEqual({ send: true });
      at(T1 + 1_000);
      await anonymize(w);
      at(T1 + 5_000);
      expect(await remind(w.t, loanId, step)).toEqual({ status: 200, body: {} });
      expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: step, recordedAt: T1 + 5_000 })]);
      expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind })]);
      expect(await reasons(w.t, step)).toEqual(["applied=true"]);
    });

    it("sent with no row, for an anonymized borrower, is still recorded", async () => {
      const { w, loanId } = await fixture();
      await anonymize(w);
      at(T1);
      expect(await remind(w.t, loanId, "sent")).toEqual({ status: 200, body: {} });
      expect(await remindersOf(w.t, loanId)).toEqual([expect.objectContaining({ status: "sent", recordedAt: T1 })]);
      expect(await reminderEvents(w.t)).toEqual([expect.objectContaining({ loanId, kind: "reminder_sent" })]);
      expect(await reasons(w.t, "sent")).toEqual(["applied=true"]);
    });
  });
});

// ---- POST /n8n/automation-errors -------------------------------------------------------------------------------
describe("recordError", () => {
  const REPORT = { workflow: "LendLoop - request notification", executionId: "481", node: "Send Email", errorClass: "NodeApiError" };
  const report = (t: T, eventId: string, p: Payload = REPORT) => call(t, ERRORS, eventId, p);

  it("records an n8n_error event whose detail has exactly the four fields", async () => {
    const w = await world();
    at(T1);
    expect(await report(w.t, "err-481")).toEqual({ status: 200, body: {} });
    const [e] = await all(w.t, "automationEvents");
    expect(e).toEqual({
      _id: e._id,
      _creationTime: e._creationTime,
      kind: "n8n_error",
      source: "n8n",
      detail: "workflow=LendLoop - request notification node=Send Email error=NodeApiError execution=481",
      at: T1,
    });
    const audit = (await auditRows(w.t)).filter((r) => r.actor === "n8n");
    expect(audit).toEqual([expect.objectContaining({ action: "n8n.record_error", targetType: "automationEvents", decision: "allow" })]);
    expect(audit[0]).not.toHaveProperty("targetId");
  });

  const FIELDS = ["workflow", "executionId", "node", "errorClass"] as const;
  const LABEL = { workflow: "workflow", executionId: "execution", node: "node", errorClass: "error" } as const;

  it.each(FIELDS)("trims and NFC-normalizes %s", async (field) => {
    const w = await world();
    at(T1);
    expect((await report(w.t, "err-1", { ...REPORT, [field]: "  Cafe\u0301  " })).status).toBe(200);
    expect((await all(w.t, "automationEvents"))[0].detail).toContain(`${LABEL[field]}=Café`);
  });

  it.each(FIELDS)("a line break in %s → 400 INVALID_INPUT, nothing written", async (field) => {
    const w = await world();
    at(T1);
    expect((await report(w.t, "err-1", { ...REPORT, [field]: "a\nb" })).status).toBe(400);
    expect(rejects()).toEqual([expect.objectContaining({ reason: "INVALID_INPUT" })]);
    expect(await all(w.t, "automationEvents")).toEqual([]);
  });

  it("a control character in node → 400, nothing written", async () => {
    const w = await world();
    at(T1);
    expect((await report(w.t, "err-1", { ...REPORT, node: "Send\u0007Email" })).status).toBe(400);
    expect(rejects()).toEqual([expect.objectContaining({ reason: "bad_field:node" })]);
    expect(await all(w.t, "automationEvents")).toEqual([]);
  });

  it.each([
    ["an outbox eventKey", (l: string, u: string) => `${l}:v2:${u}`],
    ["a bare loan id", (l: string) => l],
    ["a reminder key", (l: string) => `${l}:${TODAY}`],
  ])("an eventId whose prefix is a real loan (%s) → the event is linked", async (_l, make) => {
    const w = await world();
    const loanId = await insertLoan(w, day(-2));
    at(T1);
    expect((await report(w.t, make(loanId, w.users.other))).status).toBe(200);
    expect(await all(w.t, "automationEvents")).toEqual([expect.objectContaining({ loanId, kind: "n8n_error" })]);
  });

  it.each([
    ["err-<executionId>", "err-481"],
    ["junk", "zzz:junk"],
    ["an empty prefix", ":abc"],
  ])("a %s eventId → the event is recorded with no loanId", async (_l, eventId) => {
    const w = await world();
    at(T1);
    expect((await report(w.t, eventId)).status).toBe(200);
    const [e] = await all(w.t, "automationEvents");
    expect(e).not.toHaveProperty("loanId");
  });

  it("another table's id as the prefix links nothing", async () => {
    const w = await world();
    at(T1);
    expect((await report(w.t, `${w.users.other}:x`)).status).toBe(200);
    expect((await all(w.t, "automationEvents"))[0]).not.toHaveProperty("loanId");
  });
});

// ---- R47: the n8n_auth_failures alarm --------------------------------------------------------------------------------
// A probe is a request refused before its signature verifies: an oversize body (declared or streamed) or a bad
// signature. n8n.authProbe counts them in the global n8nAuthProbe bucket (10 a minute, windows aligned to the minute) and
// writes one event per window once the bucket is past. The valid path never touches the bucket, so n8n is never blocked.
describe("the n8n_auth_failures alarm (R47)", () => {
  const W = RATE_LIMITS.n8nAuthProbe.period;
  const START = T1 + 1_000; // inside the window [T1, T1 + 60 s): T1 is on a minute boundary
  const DETAIL = "threshold=10 window=60s";
  // One of each kind of probe, across all four routes: the bucket has one global key.
  const PROBES: [string, (t: T, i: number) => Promise<Response>, 400 | 401, string][] = [
    ["no signature", (t, i) => send(t, NOTIFY, bodyOf(`p-${i}`, { step: "claim", attempt: 1 }), { sig: null }), 401, "bad_signature"],
    ["another key", (t, i) => send(t, OVERDUE, bodyOf(`p-${i}`, {}), { key: OTHER_KEY }), 401, "bad_signature"],
    ["a streamed body over the cap", (t, i) => send(t, REMIND, padTo(bodyOf(`p-${i}`, {}), MAX_BODY_BYTES + 1)), 400, "body_too_large"],
    ["a declared length over the cap", (t) => t.fetch(ERRORS, { method: "POST", body: "{}", headers: { "content-length": String(MAX_BODY_BYTES + 1) } }), 400, "body_too_large"],
  ];
  const probe = async (t: T, i: number) => {
    const [, go, status] = PROBES[i % PROBES.length];
    await expectGeneric(await go(t, i), status);
  };
  const probes = async (t: T, n: number) => {
    for (let i = 0; i < n; i++) await probe(t, i);
  };
  const alarms = async (t: T) => (await all(t, "automationEvents")).filter((e) => e.kind === "n8n_auth_failures");
  // convex-test moves the transaction clock about 1 ms per commit, so an event's `at` is checked against its window.
  const inWindow = (ms: number, start: number) => ms >= start && ms < start + W;
  const valid = async (t: T, i: number) => expect((await call(t, OVERDUE, `overdue-valid-${i}`, {})).status).toBe(200);

  it("the bucket is 10 a minute on fixed windows aligned to 0, and the detail is built from it", () => {
    expect(RATE_LIMITS.n8nAuthProbe).toEqual({ kind: "fixed window", rate: 10, period: 60_000, start: 0 });
    expect(T1 % W).toBe(0);
  });

  it.each(PROBES)("%s is a probe: the same generic reply and reject line as before", async (_l, go, status, reason) => {
    const w = await world();
    at(START);
    await expectGeneric(await go(w.t, 0), status);
    expect(rejects()).toEqual([expect.objectContaining({ status, reason })]);
  });

  it("10 probes → no event; the 11th → exactly one event (source convex, no loan, the fixed detail)", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 10);
    expect(await alarms(w.t)).toEqual([]);
    await probe(w.t, 10);
    const [e, ...more] = await alarms(w.t);
    expect(more).toEqual([]);
    expect(e).toEqual({ _id: e._id, _creationTime: e._creationTime, kind: "n8n_auth_failures", source: "convex", detail: DETAIL, at: e.at });
    expect(inWindow(e.at, T1)).toBe(true);
  });

  it("30 more in the same window → still one event; the next window, 10 more → still one; its 11th → a second", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 11);
    at(T1 + W - 1_000); // late in the same window
    await probes(w.t, 30);
    expect(await alarms(w.t)).toHaveLength(1);
    at(T1 + W); // the next window's first millisecond
    await probes(w.t, 10);
    expect(await alarms(w.t)).toHaveLength(1);
    await probe(w.t, 10);
    expect((await alarms(w.t)).map((e) => [inWindow(e.at, T1), inWindow(e.at, T1 + W)])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  // R58 I4: an event written at the window's very first millisecond belongs to that window (the dedup read is `>=`).
  it("an event exactly at the window start counts for that window: 11 probes then write no second one", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.insert("automationEvents", { kind: "n8n_auth_failures", source: "convex", detail: DETAIL, at: T1 }));
    at(T1);
    await probes(w.t, 11);
    expect((await alarms(w.t)).map((e) => e.at)).toEqual([T1]);
  });

  // R58 I2: only a 400 or 401 before authentication is a probe. A 500 for the server's own missing configuration is not:
  // the alarm must not fire on a misconfiguration.
  it("config_missing (500) is no probe: 11 of them write no event and leave the bucket untouched", async () => {
    const w = await world();
    at(START);
    vi.stubEnv("LENDLOOP_N2C_KEY", undefined);
    for (let i = 0; i < 11; i++) await expectGeneric(await send(w.t, OVERDUE, bodyOf(`cfg-${i}`, {}), { key: OTHER_KEY }), 500);
    expect(rejects().map((r) => r.reason)).toEqual(Array(11).fill("config_missing"));
    expect(await alarms(w.t)).toEqual([]);
    vi.stubEnv("LENDLOOP_N2C_KEY", KEY);
    await probes(w.t, 10);
    expect(await alarms(w.t)).toEqual([]);
    await probe(w.t, 10);
    expect(await alarms(w.t)).toHaveLength(1);
  });

  it("valid signed requests succeed while the bucket is exhausted", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 15);
    expect(await alarms(w.t)).toHaveLength(1);
    for (let i = 0; i < 3; i++) await valid(w.t, i);
    expect(await alarms(w.t)).toHaveLength(1);
  });

  it("valid signed requests never consume the bucket: 5 probes, 20 valid requests, and it still takes 6 more probes to fire", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 5);
    for (let i = 0; i < 20; i++) await valid(w.t, i);
    await probes(w.t, 5);
    expect(await alarms(w.t)).toEqual([]);
    await probe(w.t, 0);
    expect(await alarms(w.t)).toHaveLength(1);
  });

  it("refusals after the signature verified are not probes: business 400s, field 400s, bad UTF-8 and post-auth 401s", async () => {
    const w = await world();
    const late = await overdueLoan(w, day(-8)); // a reminder claim on it is a business CONFLICT
    at(START);
    const replayed = bodyOf("overdue-replayed", {});
    expect((await send(w.t, OVERDUE, replayed)).status).toBe(200);
    const after: [string, () => Promise<Response>, 400 | 401, string][] = [
      ["business CONFLICT", () => send(w.t, REMIND, bodyOf(`${late}:${TODAY}`, { loanId: late, forDate: TODAY, step: "claim", executionId: "e" })), 400, "CONFLICT"],
      ["business INVALID_INPUT", () => send(w.t, REMIND, bodyOf("x", { loanId: "a".repeat(64), forDate: TODAY, step: "claim", executionId: "e" })), 400, "INVALID_INPUT"],
      ["business NOT_FOUND", () => send(w.t, NOTIFY, bodyOf("no-such-row", { step: "claim", attempt: 1 })), 400, "NOT_FOUND"],
      ["a bad field", () => send(w.t, NOTIFY, bodyOf("x", { step: "send", attempt: 1 })), 400, "bad_field:step"],
      ["bad UTF-8", () => send(w.t, OVERDUE, INVALID_UTF8), 400, "bad_utf8"],
      ["stale", () => send(w.t, OVERDUE, bodyOf("x", {}, { now: START - WINDOW_MS - 1 })), 401, "stale"],
      ["unknown key ID", () => send(w.t, OVERDUE, bodyOf("x", {}, { keyId: "n2c-0" })), 401, "unknown_key"],
      ["replay", () => send(w.t, OVERDUE, replayed), 401, "replay"],
    ];
    for (let round = 0; round < 2; round++) {
      for (const [, go, status] of after) await expectGeneric(await go(), status);
    }
    expect(rejects().map((r) => r.reason)).toEqual([...after, ...after].map(([, , , reason]) => reason));
    expect(await alarms(w.t)).toEqual([]);
    // 16 of them, and the bucket is untouched: 10 probes still pass silently, the 11th fires
    await probes(w.t, 10);
    expect(await alarms(w.t)).toEqual([]);
    await probe(w.t, 10);
    expect(await alarms(w.t)).toHaveLength(1);
  });

  it("the event holds nothing from the request: no body, header, key, eventId, loan or route", async () => {
    const w = await world();
    const loanId = await overdueLoan(w);
    at(START);
    for (let i = 0; i < 11; i++) {
      const body = bodyOf(`${loanId}:P4YLD-${i}`, { step: "claim", attempt: 1, note: "P4YLD" });
      await expectGeneric(await w.t.fetch(NOTIFY, { method: "POST", body, headers: { [SIGNATURE_HEADER]: `v1=${"0".repeat(64)}`, "x-probe": "P4YLD" } }), 401);
    }
    const [e] = await alarms(w.t);
    expect(e.detail).toBe(DETAIL);
    expect(e).not.toHaveProperty("loanId");
    const json = JSON.stringify(await all(w.t, "automationEvents"));
    for (const leak of ["P4YLD", "notifications", "n8n.", KEY_ID, "0".repeat(64), loanId]) expect(json).not.toContain(leak);
  });

  it("admin health lists the event under its kind", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 11);
    const { recent } = await as(w.t, "admin").query(api.admin.automationHealth, {});
    expect(recent).toEqual([{ kind: "n8n_auth_failures", at: (await alarms(w.t))[0].at, detail: DETAIL }]);
  });

  it("injected failure: the counter throws → the probe still gets its own reply, the failure is logged, nothing is written", async () => {
    const w = await world();
    at(START);
    vi.spyOn(rateLimiter, "limit").mockRejectedValue(new Error("limiter down"));
    for (const [, go, status, reason] of PROBES) {
      await expectGeneric(await go(w.t, 0), status);
      expect(rejects().at(-1)).toEqual(expect.objectContaining({ status, reason }));
    }
    expect(rejects()).toHaveLength(PROBES.length);
    // per probe: the recorder's own masked line, then the route's, under the route's requestId
    const routeLines = linesOf("wrapper.unexpected_error").filter((l) => l.fn !== "n8n.auth_probe");
    expect(routeLines.map((l) => l.requestId)).toEqual(rejects().map((r) => r.requestId));
    expect(linesOf("wrapper.unexpected_error").filter((l) => l.fn === "n8n.auth_probe")).toHaveLength(PROBES.length);
    expect(await alarms(w.t)).toEqual([]);
  });

  // convex-test runs transactions one at a time, so this is a burst, not a race; on the real backend the dedup read and
  // the insert are in one transaction, and OCC retries a conflicting one.
  it("a burst of probes sent at once past the threshold writes one event", async () => {
    const w = await world();
    at(START);
    await probes(w.t, 10);
    await Promise.all(Array.from({ length: 8 }, (_, i) => probe(w.t, i)));
    expect(await alarms(w.t)).toHaveLength(1);
  });
});
