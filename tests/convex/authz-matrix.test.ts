import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConvexError } from "convex/values";
import { MATRIX, type Role } from "../authz/matrix";
import { renderAuthzDoc } from "../authz/render";
import { WRAPPER } from "../../convex/lib/functions";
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

it("docs/security/authorization.md is generated from the matrix", () => {
  const doc = renderAuthzDoc(MATRIX);
  if (process.env.UPDATE_DOCS === "1") {
    mkdirSync(DOC_DIR, { recursive: true });
    writeFileSync(DOC, doc);
  }
  expect(readFileSync(DOC, "utf8")).toBe(doc);
});

// Matrix completeness (both directions) and kind restrictions, using the same wrapper tag as no-raw-exports.
const loaded = import.meta.glob(["../../convex/**/*.ts", "!../../convex/_generated/**"], { eager: true }) as Record<
  string,
  Record<string, unknown>
>;
const tagged = Object.entries(loaded).flatMap(([path, mod]) =>
  Object.entries(mod)
    .filter(([, x]) => typeof x === "function" && WRAPPER in x)
    .map(([name, x]) => ({
      id: `${path.replace("../../convex/", "").replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`,
      kind: (x as unknown as Record<symbol, string>)[WRAPPER],
    })),
);

describe("matrix completeness", () => {
  it("scan is not vacuous", () => {
    expect(tagged.map((f) => f.id)).toEqual(expect.arrayContaining(["users.ensure", "tools.create"]));
  });
  it("every wrapper-built export has a matrix row, and every row names a real export", () => {
    const exported = tagged.map((f) => f.id).sort();
    const rows = MATRIX.map((r) => r.fn).sort();
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows).toEqual(exported);
  });
  it("identityMutation is used only by users.ensure", () => {
    expect(tagged.filter((f) => f.kind === "identityMutation").map((f) => f.id)).toEqual(["users.ensure"]);
  });
  it("publicQuery is allowed only on the explicit allow-list", () => {
    expect(tagged.filter((f) => f.kind === "publicQuery").map((f) => f.id)).toEqual(["tools.listPublic"]);
  });
});
