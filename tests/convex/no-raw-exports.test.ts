import { describe, expect, it } from "vitest";
import { anyApi, httpActionGeneric, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import {
  WRAPPER,
  n8nRoute,
  operatorMutation,
  serviceMutation,
  systemAction,
  systemMutation,
  systemQuery,
  userQuery,
} from "../../convex/lib/functions";

// A raw builder (public, internal or http) imported from _generated/server.
const RAW =
  /import\s*{[^}]*\b(query|mutation|action|internalQuery|internalMutation|internalAction|httpAction)\b[^}]*}\s*from\s*["'][./]*_generated\/server["']/;
const FROM_TESTS = /(?:from|import)\s*\(?\s*["'][^"']*\btests\//;
const FUNCTIONS = "../../convex/lib/functions.ts";

const sources = import.meta.glob(["../../convex/**/*.{ts,tsx,js,jsx,mjs}", "!../../convex/_generated/**"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
// convex.config.ts is never imported: app.use() throws outside the Convex runtime, and the CLI evaluates it as the
// component config, never as a function module. The raw-source scans above still read it.
const loaded = import.meta.glob(["../../convex/**/*.{ts,tsx,js,jsx,mjs}", "!../../convex/_generated/**", "!../../convex/convex.config.ts"], {
  eager: true,
}) as Record<string, Record<string, unknown>>;

type Registered = { isQuery?: boolean; isMutation?: boolean; isAction?: boolean; isHttp?: boolean };
// Any registered Convex function, whatever its visibility: public, internal or http.
const isRegistered = (x: unknown): x is Registered => {
  const r = x as Registered;
  return typeof x === "function" && !!(r.isQuery || r.isMutation || r.isAction || r.isHttp);
};
const isTagged = (x: unknown) => typeof x === "function" && WRAPPER in x;

describe("raw builders and deny-by-default", () => {
  it("scans the convex/ tree (not vacuous)", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining([FUNCTIONS, "../../convex/users.ts", "../../convex/lib/authz.ts"]));
    expect(Object.keys(sources).some((p) => p.includes("_generated"))).toBe(false);
  });

  it("no file outside lib/functions.ts imports a raw builder from _generated/server", () => {
    const offenders = Object.entries(sources)
      .filter(([p, src]) => p !== FUNCTIONS && RAW.test(src))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
  });

  it("positive control: the regex matches lib/functions.ts and every raw builder name", () => {
    expect(RAW.test(sources[FUNCTIONS])).toBe(true);
    for (const b of ["query", "mutation", "action", "internalQuery", "internalMutation", "internalAction", "httpAction"]) {
      expect(RAW.test(`import { ${b} } from "./_generated/server";`)).toBe(true);
      expect(RAW.test(`import {\n  x,\n  ${b} as y,\n} from "../_generated/server";`)).toBe(true);
    }
    expect(RAW.test('import { mutationGeneric } from "convex/server";')).toBe(false); // caught by the tag scan below
  });

  it("no file under convex/ imports from tests/ (test probes are never deployed)", () => {
    const offenders = Object.entries(sources)
      .filter(([, src]) => FROM_TESTS.test(src))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
    expect(FROM_TESTS.test('import { x } from "../tests/convex/probe";')).toBe(true);
  });

  it("every registered function in convex/ (public, internal or http) is built by a wrapper", () => {
    const fns = Object.entries(loaded).flatMap(([path, mod]) =>
      Object.entries(mod)
        .filter(([, x]) => isRegistered(x))
        .map(([name, x]) => ({ id: `${path}:${name}`, tagged: isTagged(x) })),
    );
    expect(fns.map((f) => f.id)).toEqual(expect.arrayContaining(["../../convex/users.ts:ensure", "../../convex/users.ts:me"]));
    expect(fns.filter((f) => !f.tagged).map((f) => f.id)).toEqual([]);
  });

  it("negative controls: raw public, internal and http functions are flagged; wrapper-built ones pass", () => {
    const raws = [
      mutationGeneric({ args: {}, handler: async () => null }),
      internalMutationGeneric({ args: {}, handler: async () => null }),
      internalQueryGeneric({ args: {}, handler: async () => null }),
      internalActionGeneric({ args: {}, handler: async () => null }),
      httpActionGeneric(async () => new Response("ok")),
    ];
    for (const raw of raws) {
      expect(isRegistered(raw)).toBe(true);
      expect(isTagged(raw)).toBe(false);
    }
    const wrapped = [
      userQuery({ args: { x: v.optional(v.string()) }, handler: async () => null }),
      operatorMutation({ action: "x", args: {}, check: async () => ({ audit: { targetType: "users" } }), run: async () => null }),
      systemMutation({ action: "x", args: {}, handler: async () => null }),
      systemQuery({ args: {}, handler: async () => null }),
      systemAction({ action: "x", args: {}, handler: async () => null }),
      serviceMutation({ action: "x", args: {}, check: async () => ({ audit: { targetType: "users" } }), run: async () => null }),
      n8nRoute({ action: "x", mutation: anyApi.x.y, fields: {} }),
    ];
    for (const w of wrapped) {
      expect(isRegistered(w)).toBe(true);
      expect(isTagged(w)).toBe(true);
    }
  });
});
