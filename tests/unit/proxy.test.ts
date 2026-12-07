// @vitest-environment node
// proxy.ts's method and file-extension allow-lists (ASVS 4.1.4, 13.4.7) and its refusal log lines (ASVS 16.3.3). The
// node environment because Next's matcher compiler (next/experimental/testing/server) needs Node's modules.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { cspDirectives } from "../../lib/csp";

// As in public-limit.test.ts: the mock calls the handler straight through with a stub auth, so the test sees the
// proxy's own decisions. It also keeps the options proxy.ts hands Clerk, which carry the nonce CSP.
const protect = vi.fn();
const userId = vi.hoisted(() => ({ value: "user_1" as string | null, pending: false })); // the session auth() sees
// As Clerk's middleware: a pending session reads as signed out unless the caller passes treatPendingAsSignedOut: false.
const authFn = Object.assign(
  async (opts?: { treatPendingAsSignedOut?: boolean }) => ({ userId: userId.pending && opts?.treatPendingAsSignedOut !== false ? null : userId.value }),
  { protect },
);
const clerk = vi.hoisted(() => ({ options: undefined as unknown }));
vi.mock("@clerk/nextjs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/nextjs/server")>()),
  clerkMiddleware: (handler: (auth: unknown, req: NextRequest) => unknown, options: unknown) => {
    clerk.options = options;
    return (req: NextRequest) => handler(authFn, req);
  },
}));

let proxy: (req: NextRequest) => Promise<Response | undefined>;
let config: { matcher: string[] };
let warn: ReturnType<typeof vi.fn<(line: string) => void>>;

beforeEach(async () => {
  vi.resetModules();
  vi.restoreAllMocks();
  protect.mockReset();
  userId.value = "user_1";
  userId.pending = false;
  clerk.options = undefined; // set again by the import below
  // Every refusal writes a line. Captured, not printed: once Next's matcher compiler is loaded, a real console call
  // loads Next's request storage, which needs AsyncLocalStorage that this environment doesn't install.
  warn = vi.fn<(line: string) => void>();
  vi.spyOn(console, "warn").mockImplementation(warn);
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3210");
  const mod = await import("../../proxy");
  proxy = mod.default as unknown as typeof proxy;
  config = mod.config;
});

const req = (path: string, method = "GET", headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${path}`, { method, headers });

// What only Playwright checked before (final review B-I1): CI runs vitest alone.
describe("Clerk's nonce CSP (ASVS 3.4.3)", () => {
  it("is Clerk's strict policy with the app's directives, enforced: exactly these options, so no reportOnly", () => {
    expect(clerk.options).toStrictEqual({ contentSecurityPolicy: { strict: true, directives: cspDirectives("http://127.0.0.1:3210") } });
  });
});

describe("protected paths", () => {
  it.each(["/tools", "/listings", "/requests", "/incoming", "/admin"])("GET %s calls auth.protect and answers no-store", async (path) => {
    const res = (await proxy(req(path)))!;
    expect(protect).toHaveBeenCalledTimes(1);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each(["/", "/signed-out"])("GET %s is public: auth.protect is never called", async (path) => {
    expect(await proxy(req(path))).toBeUndefined();
    expect(protect).not.toHaveBeenCalled();
  });
});

describe("method allow-list", () => {
  it.each(["PUT", "DELETE", "PATCH", "POST", "PROPFIND"])("%s on a page path → 405 with Allow, before auth", async (method) => {
    for (const path of ["/", "/tools", "/does-not-exist", "/signed-out"]) {
      const res = (await proxy(req(path, method)))!;
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).toBe("Method Not Allowed");
    }
    expect(protect).not.toHaveBeenCalled();
  });

  it("a signed-out server action on a protected path gets 401 and one log line, never Clerk's cross-origin redirect", async () => {
    userId.value = null; // signed out
    const res = (await proxy(req("/listings", "POST", { "next-action": "abc", "x-forwarded-for": "203.0.113.9" })))!;
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(protect).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])) as unknown)).toEqual([
      expect.objectContaining({ event: "proxy.action_unauthenticated", path: "/listings", method: "POST" }),
    ]);
    // Controls: a signed-out page load still goes to auth.protect (Clerk's sign-in redirect); a signed-in action passes.
    await proxy(req("/listings"));
    expect(protect).toHaveBeenCalledTimes(1);
    userId.value = "user_1";
    await proxy(req("/listings", "POST", { "next-action": "abc" }));
    expect(protect).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a pending session's server action (MFA setup not done) also gets 401: auth() is called with Clerk's default, pending as signed out", async () => {
    userId.pending = true;
    const res = (await proxy(req("/listings", "POST", { "next-action": "abc" })))!;
    expect(res.status).toBe(401);
    expect(protect).not.toHaveBeenCalled();
    // Control: the same session read with pending counted as signed in has a userId, which would reach auth.protect.
    expect((await authFn({ treatPendingAsSignedOut: false })).userId).toBe("user_1");
  });

  it("POST with Next-Action (a server action) passes to Next", async () => {
    expect(await proxy(req("/", "POST", { "Next-Action": "abc" }))).toBeUndefined();
    await proxy(req("/admin", "POST", { "next-action": "abc" }));
    expect(protect).toHaveBeenCalledTimes(1); // reached the protected-path check, not refused
  });

  it("GET and HEAD pass", async () => {
    expect(await proxy(req("/does-not-exist"))).toBeUndefined();
    expect(await proxy(req("/does-not-exist", "HEAD"))).toBeUndefined();
  });

  it("OPTIONS on a page path → 204 with Allow, answered by the proxy (not rendered, not redirected to sign-in)", async () => {
    for (const path of ["/", "/tools"]) {
      const res = (await proxy(req(path, "OPTIONS")))!;
      expect(res.status).toBe(204);
      expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    }
    expect(protect).not.toHaveBeenCalled();
  });

  it("paths under /api/ are left to their route handlers, which answer 405 themselves", async () => {
    for (const method of ["PUT", "POST", "DELETE", "OPTIONS"]) expect(await proxy(req("/api/client-error", method))).toBeUndefined();
    expect((await proxy(req("/apix", "PUT")))!.status).toBe(405); // only the /api/ directory, not the prefix
  });
});

describe("file-extension allow-list", () => {
  // Next also serves a file by its decoded path, so an encoded dot (/x%2Ebak finds x.bak) must not slip past.
  it.each(["/x.bak", "/x.map", "/x.zip", "/x.css.map", "/x.js.map", "/x.json", "/x.svg", "/x.png", "/x.html", "/.env", "/_next/static/x.map", "/a/b.txt", "/x.", "/x%2Ebak", "/x%2ebak", "/_next/static/x.js%2Emap", "/a%2Fb.bak"])(
    "GET %s → 404 from the proxy",
    async (path) => {
      const res = (await proxy(req(path)))!;
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).toBe("Not Found");
    },
  );

  it.each(["/_next/static/chunks/a.js", "/_next/static/chunks/a.css", "/favicon.ico", "/x.JS", "/a.b/c", "/.git/config", "/tools"])(
    "GET %s is not refused by extension",
    async (path) => {
      const res = await proxy(req(path));
      expect(res?.status ?? 200).not.toBe(404);
    },
  );
});

describe("next dev", () => {
  it("serves its chunks' source maps; every other refusal stands, and other environments stay strict", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "development");
    const dev = (await import("../../proxy")).default as unknown as typeof proxy;
    expect(await dev(req("/_next/static/chunks/a._.js.map"))).toBeUndefined();
    for (const path of ["/x.bak", "/x.zip", "/x%2Ebak"]) expect((await dev(req(path)))!.status).toBe(404);
    expect((await dev(req("/", "PUT")))!.status).toBe(405);
    expect((await proxy(req("/_next/static/chunks/a._.js.map")))!.status).toBe(404); // loaded under NODE_ENV=test
  });
});

describe("matcher", () => {
  const runs = (url: string) => unstable_doesMiddlewareMatch({ config, url });

  it.each(["/_next/static/chunks/a.js", "/_next/static/css/a.css", "/favicon.ico", "/_next/static/media/favicon.0b3bf435.ico"])(
    "skips served file %s (the allow-list itself)",
    (url) => expect(runs(url)).toBe(false),
  );

  it.each(["/", "/tools", "/x.bak", "/x.zip", "/x.css.map", "/x.js.map", "/x.json", "/x.png", "/x.svg", "/x.html", "/_next", "/_next/static/x.map", "/api/client-error", "/api/x.js"])(
    "runs the proxy on %s",
    (url) => expect(runs(url)).toBe(true),
  );
});

describe("refusal log lines", () => {
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

  it("a 405 writes one line: requestId, event, path, method, client; never the address", async () => {
    await proxy(req("/tools", "PUT", { "x-forwarded-for": "203.0.113.9, 10.0.0.1" }));
    expect(warn).toHaveBeenCalledTimes(1);
    const [line] = lines(warn);
    expect(line).toEqual({
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      path: "/tools",
      method: "PUT",
      client: expect.stringMatching(/^[0-9a-f]{16}$/),
      at: expect.any(String),
      level: "warn",
      event: "proxy.method_refused",
    });
    expect(String(warn.mock.calls[0][0])).not.toContain("203.0.113.9");
  });

  it("a 429 on / writes one line naming the client the limiter counted", async () => {
    for (let i = 0; i < 60; i++) await proxy(req("/", "GET", { "x-forwarded-for": "198.51.100.7" }));
    expect(warn).not.toHaveBeenCalled();
    expect((await proxy(req("/", "HEAD", { "x-forwarded-for": "198.51.100.7" })))!.status).toBe(429);
    await proxy(req("/", "PUT", { "x-forwarded-for": "198.51.100.7, 10.0.0.1" })); // same first hop, same client
    const [limited, refused] = lines(warn);
    expect(limited).toEqual(expect.objectContaining({ event: "proxy.rate_limited", path: "/", method: "HEAD" }));
    expect(refused.client).toBe(limited.client);
  });

  it("the client tag is keyed: one per address, and not the address's plain SHA-256", async () => {
    const tag = async (ip: string) => {
      warn.mockClear();
      await proxy(req("/", "PUT", { "x-forwarded-for": ip }));
      return lines(warn)[0].client as string;
    };
    const a = await tag("203.0.113.9");
    expect(await tag("203.0.113.9")).toBe(a);
    expect(await tag("203.0.113.10")).not.toBe(a);
    const plain = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("203.0.113.9"))).toString("hex");
    expect(plain.startsWith(a)).toBe(false);
  });

  it("each refusal gets its own requestId; allowed requests and extension 404s write nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await proxy(req("/", "PUT"));
    await proxy(req("/", "PUT"));
    await proxy(req("/"));
    await proxy(req("/x.bak"));
    const [a, b] = lines(warn);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(a.requestId).not.toBe(b.requestId);
    expect(log).not.toHaveBeenCalled();
  });
});
