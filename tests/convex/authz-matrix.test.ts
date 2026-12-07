import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROUTABLE_HTTP_METHODS, httpActionGeneric, httpRouter, type HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { HTTP_ROUTES, MATRIX, OPERATOR_FUNCTIONS, SYSTEM_FUNCTIONS, type Role } from "../authz/matrix";
import { renderAuthzDoc } from "../authz/render";
import { api } from "../../convex/_generated/api";
import crons from "../../convex/crons";
import http from "../../convex/http";
import { WRAPPER } from "../../convex/lib/functions";
import * as probeModule from "./probe";
import { makeT, seedUsers } from "./setup";

const ROLES: Role[] = ["anonymous", "owner", "other", "admin"];
const DOC_DIR = new URL("../../docs/security/", import.meta.url);
const DOC = new URL("authorization.md", DOC_DIR);

describe.each(MATRIX)("$fn", (row) => {
  it.each(ROLES)("%s", async (who) => {
    const t = makeT();
    const fx = { users: await seedUsers(t) };
    const expected = row[who];
    const p = row.invoke(t, who, fx);
    if (row.kind === "mutation") {
      const res = await p;
      if (expected === "allow") expect(res).toMatchObject({ ok: true });
      else expect(res).toEqual({ ok: false, code: expected.slice("deny:".length) });
    } else if (expected === "allow") {
      await p;
    } else {
      const err = await p.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConvexError);
      expect((err as ConvexError<{ code: string }>).data).toEqual({ code: expected.slice("deny:".length) });
    }
  });
});

// The pseudo-role: the admin, sending no assertion (7.4.2). The deny is audited like any other.
describe.each(MATRIX.filter((r) => r.adminNoAssertion !== undefined))("$fn: admin without an assertion", (row) => {
  it(`is ${row.adminNoAssertion}, audited assertion_malformed`, async () => {
    const t = makeT();
    const fx = { users: await seedUsers(t) };
    expect(await row.invoke(t, "admin", fx, false)).toEqual({ ok: false, code: row.adminNoAssertion!.slice("deny:".length) });
    const rows = await t.run((ctx) => ctx.db.query("auditEvents").collect());
    expect(rows.at(-1)).toMatchObject({ actorId: fx.users.admin, decision: "deny", reason: "assertion_malformed" });
  });
});

it("docs/security/authorization.md is generated from the matrix", () => {
  const doc = renderAuthzDoc(MATRIX, OPERATOR_FUNCTIONS, SYSTEM_FUNCTIONS, HTTP_ROUTES);
  if (process.env.UPDATE_DOCS === "1") {
    mkdirSync(DOC_DIR, { recursive: true });
    writeFileSync(DOC, doc);
  }
  expect(readFileSync(DOC, "utf8")).toBe(doc);
});

// Matrix completeness (both directions) and kind restrictions, using the same wrapper tag as no-raw-exports.
// Visibility comes from Convex's own registration flags, never from the file path: a public function placed under
// internal/ still lands in the public set and fails the MATRIX comparison.
// convex.config.ts (the component config) defines no functions and only loads in the Convex runtime.
const loaded = import.meta.glob(["../../convex/**/*.ts", "!../../convex/_generated/**", "!../../convex/convex.config.ts"], { eager: true }) as Record<
  string,
  Record<string, unknown>
>;
const tagged = Object.entries(loaded).flatMap(([path, mod]) =>
  Object.entries(mod)
    .filter(([, x]) => typeof x === "function" && WRAPPER in x)
    .map(([name, x]) => {
      const reg = x as unknown as { isPublic?: boolean; isInternal?: boolean };
      return {
        id: `${path.replace("../../convex/", "").replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`,
        kind: (x as unknown as Record<symbol, string>)[WRAPPER],
        isPublic: reg.isPublic === true,
        isInternal: reg.isInternal === true,
      };
    }),
);
const ids = (fs: typeof tagged) => fs.map((f) => f.id).sort();
const OPS = OPERATOR_FUNCTIONS.map((o) => o.fn).sort();
const SYS = SYSTEM_FUNCTIONS.map((s) => s.fn).sort();

// Shared by the real checks and their controls below, so the checks are not vacuous while the registries are empty.
const SYSTEM_KINDS = new Set(["systemMutation", "systemQuery", "systemAction", "serviceMutation"]);
const kindOf = (x: unknown) => (typeof x === "function" ? (x as unknown as Record<symbol, unknown>)[WRAPPER] : undefined);
const systemKinds = (fs: { id: string; kind: unknown }[]) =>
  fs.filter((f) => SYSTEM_KINDS.has(f.kind as string)).map((f) => `${f.id} ${String(f.kind)}`).sort();
const routesOf = (r: HttpRouter) => r.getRoutes().map(([path, method]) => `${method} ${path}`).sort();
// An exact path must be an n8nRoute; a prefix ("/*") must be the httpNotFound catch-all.
const untaggedRoutes = (r: HttpRouter) =>
  r.getRoutes().filter(([path, , h]) => kindOf(h) !== (path.endsWith("*") ? "httpNotFound" : "n8nRoute")).map(([path, method]) => `${method} ${path}`);
// HTTP_ROUTES' "*" is every method Convex's router takes.
const expected = () => HTTP_ROUTES.flatMap((r) => (r.method === "*" ? ROUTABLE_HTTP_METHODS : [r.method]).map((m) => `${m} ${r.path}`)).sort();

describe("matrix completeness", () => {
  it("scan is not vacuous", () => {
    expect(tagged.map((f) => f.id)).toEqual(expect.arrayContaining(["users.ensure", "tools.create", "admin.removeListing", "internal.admin.setRole"]));
  });
  it("every wrapper-built function is exactly one of public or internal", () => {
    expect(tagged.filter((f) => f.isPublic === f.isInternal).map((f) => f.id)).toEqual([]);
  });
  it("every public wrapper-built export has a matrix row, and every row names a real public export", () => {
    const rows = MATRIX.map((r) => r.fn).sort();
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows).toEqual(ids(tagged.filter((f) => f.isPublic)));
  });
  it("the internal functions are exactly OPERATOR_FUNCTIONS and SYSTEM_FUNCTIONS, disjoint, each listed once", () => {
    const all = [...OPS, ...SYS].sort();
    expect(new Set(all).size).toBe(all.length);
    expect(ids(tagged.filter((f) => f.isInternal))).toEqual(all);
    expect(ids(tagged.filter((f) => f.kind === "operatorMutation"))).toEqual(OPS);
  });
  it("every system-kind function is in SYSTEM_FUNCTIONS with its kind, and every entry exists with that kind", () => {
    expect(systemKinds(tagged)).toEqual(SYSTEM_FUNCTIONS.map((s) => `${s.fn} ${s.kind}`).sort());
  });
  it("every cron job targets a SYSTEM_FUNCTIONS entry whose trigger names the job", () => {
    // Convex records each job's target as "module/path:export"; SYSTEM_FUNCTIONS ids use dots.
    const jobs = Object.entries(crons.crons).map(([job, c]) => ({ job, fn: c.name.replace(/[:/]/g, ".") }));
    expect(jobs.map((j) => j.job)).toContain("outbox-sweep"); // not vacuous
    for (const { job, fn } of jobs) expect(SYSTEM_FUNCTIONS.find((s) => s.fn === fn)?.trigger, `${job} → ${fn}`).toContain(job);
  });
  it("the cron schedules are the plan's: the outbox sweep every minute, the loan jobs daily at 00:15 UTC, retention daily at 03:00 UTC, the nonce purge hourly at :30", () => {
    expect(Object.fromEntries(Object.entries(crons.crons).map(([job, c]) => [job, c.schedule]))).toEqual({
      "outbox-sweep": { type: "interval", minutes: 1 },
      "loan-jobs": { type: "daily", hourUTC: 0, minuteUTC: 15 },
      retention: { type: "daily", hourUTC: 3, minuteUTC: 0 },
      "nonce-purge": { type: "hourly", minuteUTC: 30 },
    });
  });
  it("the HTTP routes are exactly HTTP_ROUTES, every exact route is built by n8nRoute and every prefix route is httpNotFound", () => {
    expect(routesOf(http)).toEqual(expected());
    expect(routesOf(http)).toContain("GET /*"); // not vacuous
    expect(untaggedRoutes(http)).toEqual([]);
  });
  it("controls: the system-kind scan finds each probe with its kind; the route check flags a raw handler and passes n8nRoute", () => {
    const probes = Object.entries(probeModule).map(([id, x]) => ({ id, kind: kindOf(x) }));
    expect(systemKinds(probes)).toEqual(["service serviceMutation", "systemRead systemQuery", "systemRun systemAction", "systemWrite systemMutation"]);
    expect(routesOf(probeModule.probeHttp)).toEqual(["POST /probe"]);
    expect(untaggedRoutes(probeModule.probeHttp)).toEqual([]);
    const raw = httpRouter();
    raw.route({ path: "/raw", method: "POST", handler: httpActionGeneric(async () => new Response("ok")) });
    raw.route({ pathPrefix: "/raw/", method: "GET", handler: httpActionGeneric(async () => new Response("ok")) });
    expect(untaggedRoutes(raw)).toEqual(["POST /raw", "GET /raw/*"]);
  });
  it("operator functions are absent from the generated client api type", () => {
    // `api` is anyApi at runtime, so any path resolves here; the registration flags above are the runtime check.
    // This line is the compile-time one: tsc fails if `internal` ever appears in the public api.
    // @ts-expect-error internal/admin is internal, so the public api has no `internal` module
    expect(api.internal).toBeDefined();
  });
  it("exactly the adminMutation functions have an admin-without-an-assertion column", () => {
    const admins = ids(tagged.filter((f) => f.kind === "adminMutation"));
    expect(admins).toContain("admin.suspendUser"); // not vacuous
    expect(MATRIX.filter((r) => r.adminNoAssertion !== undefined).map((r) => r.fn).sort()).toEqual(admins);
  });
  it("identityMutation is used only by users.ensure and users.endSession", () => {
    expect(tagged.filter((f) => f.kind === "identityMutation").map((f) => f.id).sort()).toEqual(["users.endSession", "users.ensure"]);
  });
  it("publicQuery is allowed only on the explicit allow-list", () => {
    expect(tagged.filter((f) => f.kind === "publicQuery").map((f) => f.id)).toEqual(["tools.listPublic"]);
  });
});
