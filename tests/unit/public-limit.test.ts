// The public page's per-IP limit (ASVS 2.4.1): lib/publicLimit.ts, and its wiring in proxy.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// proxy.ts runs inside clerkMiddleware; the mock calls the handler straight through with a stub auth, so the test
// sees the proxy's own decisions. createRouteMatcher is Clerk's real one.
const protect = vi.fn();
vi.mock("@clerk/nextjs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/nextjs/server")>()),
  clerkMiddleware: (handler: (auth: unknown, req: NextRequest) => unknown) => (req: NextRequest) => handler({ protect }, req),
}));

type Limit = typeof import("../../lib/publicLimit");
let allow: Limit["allow"];
let clientIp: Limit["clientIp"];
let proxy: (req: NextRequest) => Promise<Response | undefined>;

// Fresh module state for every test: the IP map lives in the module.
beforeEach(async () => {
  vi.resetModules();
  protect.mockReset();
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3210"); // proxy.ts builds its CSP from it on import
  ({ allow, clientIp } = await import("../../lib/publicLimit"));
  proxy = (await import("../../proxy")).default as unknown as typeof proxy;
});

const T0 = 1_800_000_000_000;
const OK = { ok: true, retryAfterSec: 0 };

describe("allow", () => {
  it("60 a minute pass, the 61st is refused until the window ends, then the next window passes", () => {
    for (let i = 0; i < 60; i++) expect(allow("a", T0 + i)).toEqual(OK);
    expect(allow("a", T0 + 60)).toEqual({ ok: false, retryAfterSec: 60 });
    expect(allow("a", T0 + 59_001)).toEqual({ ok: false, retryAfterSec: 1 });
    expect(allow("a", T0 + 59_999)).toEqual({ ok: false, retryAfterSec: 1 }); // rounded up, never 0
    expect(allow("a", T0 + 60_000)).toEqual(OK);
  });

  it("refused requests don't extend the window or count toward the next", () => {
    for (let i = 0; i < 60; i++) allow("a", T0);
    for (let i = 0; i < 100; i++) expect(allow("a", T0 + 30_000).ok).toBe(false);
    for (let i = 0; i < 60; i++) expect(allow("a", T0 + 60_000)).toEqual(OK);
    expect(allow("a", T0 + 60_000).ok).toBe(false);
  });

  it("each IP has its own window", () => {
    for (let i = 0; i < 60; i++) allow("a", T0);
    expect(allow("a", T0).ok).toBe(false);
    expect(allow("b", T0)).toEqual(OK);
  });

  it("holds at most 10 000 IPs: at the cap nothing is dropped; one more drops the oldest window", () => {
    for (let i = 0; i < 60; i++) allow("a", T0);
    for (let i = 1; i < 10_000; i++) expect(allow(`ip${i}`, T0 + 1)).toEqual(OK); // "a" plus 9 999: exactly at the cap
    expect(allow("a", T0 + 2).ok).toBe(false); // still tracked
    expect(allow("new", T0 + 3)).toEqual(OK); // the 10 001st IP drops the oldest window, a's
    expect(allow("a", T0 + 4)).toEqual(OK); // a starts over (and drops ip1)
    for (let i = 1; i < 60; i++) allow("ip2", T0 + 5); // ip2's requests 2 to 60...
    expect(allow("ip2", T0 + 5).ok).toBe(false); // ...and its 61st is refused: it was never dropped
  });

  it("an IP whose window restarted is no longer the oldest, so it is not the one dropped", () => {
    for (let i = 0; i < 9_999; i++) allow(`ip${i}`, T0 + i); // ip0 has the oldest window; one below the cap
    for (let i = 0; i < 60; i++) allow("ip0", T0 + 60_000); // ip0's window restarts and fills
    allow("x1", T0 + 60_001); // at the cap
    allow("x2", T0 + 60_002); // drops ip1, now the oldest window
    expect(allow("ip0", T0 + 60_003).ok).toBe(false); // ip0 is still tracked, still refused
  });
});

describe("clientIp", () => {
  it.each([
    ["203.0.113.9", "203.0.113.9"],
    ["203.0.113.9, 10.0.0.1, 10.0.0.2", "203.0.113.9"],
    ["  2001:db8::1 ,10.0.0.1", "2001:db8::1"],
    [null, "local"],
    ["", "local"],
    ["   ", "local"],
    [" , 10.0.0.1", "local"],
    ["x".repeat(65), "x".repeat(64)],
  ])("%j → %j", (header, ip) => expect(clientIp(header)).toBe(ip));
});

describe("proxy.ts", () => {
  const req = (path: string, init: { method?: string; ip?: string; action?: boolean } = {}) =>
    new NextRequest(`http://localhost${path}`, {
      method: init.method ?? "GET",
      headers: { ...(init.ip === undefined ? {} : { "x-forwarded-for": init.ip }), ...(init.action ? { "Next-Action": "x" } : {}) },
    });

  it("GET / passes 60 a minute per IP, then answers 429 with Retry-After and no-store", async () => {
    for (let i = 0; i < 60; i++) expect(await proxy(req("/", { ip: "203.0.113.9, 10.0.0.1" }))).toBeUndefined();
    const res = (await proxy(req("/", { ip: "203.0.113.9" })))!;
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("Too Many Requests");
    expect(await proxy(req("/", { ip: "198.51.100.7" }))).toBeUndefined(); // another client
    expect(protect).not.toHaveBeenCalled();
  });

  it("without x-forwarded-for every request shares the \"local\" key", async () => {
    for (let i = 0; i < 60; i++) expect(await proxy(req("/"))).toBeUndefined();
    expect((await proxy(req("/")))!.status).toBe(429);
    expect(allow("local", Date.now()).ok).toBe(false);
  });

  it("HEAD / is limited like GET /, in the same window", async () => {
    for (let i = 0; i < 30; i++) {
      expect(await proxy(req("/", { ip: "a" }))).toBeUndefined();
      expect(await proxy(req("/?page=2", { method: "HEAD", ip: "a" }))).toBeUndefined();
    }
    const res = (await proxy(req("/", { method: "HEAD", ip: "a" })))!;
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await proxy(req("/", { ip: "a" })))!.status).toBe(429);
  });

  it("only GET and HEAD / are limited: other methods and paths are not counted", async () => {
    for (let i = 0; i < 70; i++) {
      expect(await proxy(req("/", { method: "POST", ip: "a", action: true }))).toBeUndefined(); // a server action
      expect(await proxy(req("/about", { ip: "a" }))).toBeUndefined();
      expect(await proxy(req("/about", { method: "HEAD", ip: "a" }))).toBeUndefined();
    }
    expect(allow("a", Date.now())).toEqual(OK); // none of those 210 requests counted
  });

  it("protected paths keep auth.protect and no-store, and are never limited", async () => {
    for (let i = 0; i < 70; i++) {
      const res = (await proxy(req("/tools/new", { ip: "a" })))!;
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(protect).toHaveBeenCalledTimes(70);
    expect(await proxy(req("/", { ip: "a" }))).toBeUndefined();
  });
});
