// ASVS 13.4.1 (C7b): the app image's server reaches Convex by its compose service name, while the browser keeps the public
// URL built into the bundles. Every server-side Convex call (convex/nextjs) takes its address from convexServerOptions.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convexServerOptions } from "../../lib/convexServer";

const ROOT = new URL("../../", import.meta.url);

afterEach(() => vi.unstubAllEnvs());

describe("convexServerOptions", () => {
  it("convexServerOptions prefers CONVEX_SERVER_URL and falls back to NEXT_PUBLIC_CONVEX_URL", () => {
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3210");
    vi.stubEnv("CONVEX_SERVER_URL", "http://convex-backend:3210");
    expect(convexServerOptions("t")).toEqual({ url: "http://convex-backend:3210", token: "t" });
    vi.stubEnv("CONVEX_SERVER_URL", undefined);
    expect(convexServerOptions()).toStrictEqual({ url: "http://127.0.0.1:3210" }); // no token key on a public call
    expect(convexServerOptions("t")).toEqual({ url: "http://127.0.0.1:3210", token: "t" });
  });

  it("throws naming both variables when neither is set (empty counts as unset)", () => {
    vi.stubEnv("CONVEX_SERVER_URL", undefined);
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "");
    expect(() => convexServerOptions()).toThrow("CONVEX_SERVER_URL or NEXT_PUBLIC_CONVEX_URL is not set");
  });
});

// Every call to a convex/nextjs helper, with its arguments, by counting parentheses from the name.
const CALL = /\b(fetchQuery|fetchMutation|fetchAction|preloadQuery)\(/g;
function bareCalls(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(CALL)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < source.length; end++) {
      if (source[end] === "(") depth++;
      else if (source[end] === ")" && --depth === 0) break;
    }
    const call = source.slice(m.index, end + 1);
    if (!call.includes("convexServerOptions(")) out.push(call);
  }
  return out;
}
const serverFiles = (dir: string): string[] =>
  readdirSync(new URL(dir, ROOT), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .map((f) => `${dir}/${f}`);

describe("server-side Convex calls", () => {
  it("no server file calls fetchQuery or fetchMutation without convexServerOptions", () => {
    const files = [...serverFiles("app"), ...serverFiles("lib")];
    const calls = files.flatMap((f) => [...readFileSync(new URL(f, ROOT), "utf8").matchAll(CALL)].map(() => f));
    expect(calls.length).toBeGreaterThanOrEqual(4); // page.tsx and the three admin actions: the scan sees them
    expect(files.flatMap((f) => bareCalls(readFileSync(new URL(f, ROOT), "utf8")).map((c) => `${f}: ${c}`))).toEqual([]);
  });

  it.each([
    ["a call with no options", "await fetchQuery(api.tools.listPublic);", 1],
    ["a call with only a token", "fetchMutation(api.admin.suspendUser, { userId: id }, { token });", 1],
    ["an action", "fetchAction(api.x.y, {}, { token: t(a) })", 1],
    ["a preload", "preloadQuery(api.x.y)", 1],
    ["control: a call with the options", "fetchQuery(api.admin.confirmSuspended, { userId: id }, convexServerOptions(token))", 0],
    ["control: an import", 'import { fetchMutation, fetchQuery } from "convex/nextjs";', 0],
  ])("%s", (_what, source, n) => {
    expect(bareCalls(source)).toHaveLength(n);
  });
});
