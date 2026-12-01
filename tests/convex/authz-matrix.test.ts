import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConvexError } from "convex/values";
import { MATRIX, type Role } from "../authz/matrix";
import { renderAuthzDoc } from "../authz/render";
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
