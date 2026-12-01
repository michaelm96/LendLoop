import { describe, expect, it } from "vitest";
import { mutationGeneric } from "convex/server";
import { WRAPPER } from "../../convex/lib/functions";

// Brief regex: a raw builder imported from _generated/server.
const RAW = /import\s*{[^}]*\b(query|mutation|action)\b[^}]*}\s*from\s*["'][./]*_generated\/server["']/;
const FROM_TESTS = /(?:from|import)\s*\(?\s*["'][^"']*\btests\//;
const FUNCTIONS = "../../convex/lib/functions.ts";

const sources = import.meta.glob(["../../convex/**/*.ts", "!../../convex/_generated/**"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const loaded = import.meta.glob(["../../convex/**/*.ts", "!../../convex/_generated/**"], { eager: true }) as Record<
  string,
  Record<string, unknown>
>;

type Registered = { isQuery?: boolean; isMutation?: boolean; isAction?: boolean; isPublic?: boolean; [WRAPPER]?: string };
const isPublicFunction = (v: unknown): v is Registered =>
  typeof v === "function" && !!((v as Registered).isQuery || (v as Registered).isMutation || (v as Registered).isAction) && (v as Registered).isPublic === true;

describe("raw builders and deny-by-default", () => {
  it("scans the convex/ tree (not vacuous)", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining([FUNCTIONS, "../../convex/users.ts", "../../convex/lib/authz.ts"]));
    expect(Object.keys(sources).some((p) => p.includes("_generated"))).toBe(false);
  });

  it("no file outside lib/functions.ts imports query, mutation or action from _generated/server", () => {
    const offenders = Object.entries(sources)
      .filter(([p, src]) => p !== FUNCTIONS && RAW.test(src))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
  });

  it("positive control: the regex matches lib/functions.ts", () => {
    expect(RAW.test(sources[FUNCTIONS])).toBe(true);
  });

  it("no file under convex/ imports from tests/ (test probes are never deployed)", () => {
    const offenders = Object.entries(sources)
      .filter(([, src]) => FROM_TESTS.test(src))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
    expect(FROM_TESTS.test('import { x } from "../tests/convex/probe";')).toBe(true);
  });

  it("every public Convex function in convex/ is built by a wrapper", () => {
    const publicFns = Object.entries(loaded).flatMap(([path, mod]) =>
      Object.entries(mod)
        .filter(([, v]) => isPublicFunction(v))
        .map(([name, v]) => ({ id: `${path}:${name}`, tagged: WRAPPER in (v as object) })),
    );
    expect(publicFns.map((f) => f.id)).toEqual(expect.arrayContaining(["../../convex/users.ts:ensure", "../../convex/users.ts:me"]));
    expect(publicFns.filter((f) => !f.tagged).map((f) => f.id)).toEqual([]);
  });

  it("negative control: a raw public mutation is detected as untagged", () => {
    const raw = mutationGeneric({ args: {}, handler: async () => null });
    expect(isPublicFunction(raw)).toBe(true);
    expect(WRAPPER in raw).toBe(false);
  });
});
