import { test, expect, type APIResponse } from "@playwright/test";
import { flushedCspViolations, openApp, statePath } from "./harness";

type Headers = Record<string, string>;

function expectBaselineHeaders(h: Headers) {
  expect(h["x-powered-by"]).toBeUndefined();
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(h["permissions-policy"]).toContain("camera=()");
  expect(h["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
  expect(h["cross-origin-resource-policy"]).toBe("same-origin");
}

const NONCE = /'nonce-([A-Za-z0-9+/]{22,}={0,2})'/;

// The response's one nonce-based CSP (Clerk's strict policy, ASVS 3.4.3). Other CSP headers may sit beside it.
function noncePolicy(res: APIResponse): string {
  const all = res.headersArray().filter((h) => h.name.toLowerCase() === "content-security-policy").map((h) => h.value);
  const withNonce = all.filter((v) => NONCE.test(v));
  expect(withNonce, `CSP headers: ${JSON.stringify(all)}`).toHaveLength(1);
  const policy = withNonce[0];
  for (const part of ["'strict-dynamic'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) expect(policy).toContain(part);
  expect(policy).not.toContain("'unsafe-eval'");
  // By token: script-src keeps host sources such as https://js.stripe.com, which are fine.
  const scriptSrc = policy.split(";").map((d) => d.trim().split(/\s+/)).find(([name]) => name === "script-src");
  expect(scriptSrc).toBeDefined();
  expect(scriptSrc).not.toContain("http:");
  expect(scriptSrc).not.toContain("https:");
  return policy;
}
const nonceOf = (res: APIResponse) => noncePolicy(res).match(NONCE)![1];

// Every <script> opening tag in the HTML carries this response's nonce.
async function expectScriptsNonced(res: APIResponse) {
  const nonce = nonceOf(res);
  const tags = (await res.text()).match(/<script\b[^>]*>/gi) ?? [];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) expect(tag).toContain(`nonce="${nonce}"`);
}

test("baseline security headers on /", async ({ request }) => {
  const res = await request.get("/");
  expectBaselineHeaders(res.headers());
  noncePolicy(res);
});

test("baseline security headers on a 404 path", async ({ request }) => {
  const res = await request.get("/does-not-exist");
  expect(res.status()).toBe(404);
  expectBaselineHeaders(res.headers());
  noncePolicy(res);
});

test("each response gets its own nonce", async ({ request }) => {
  expect(nonceOf(await request.get("/"))).not.toBe(nonceOf(await request.get("/")));
});

test("every script tag carries the response's nonce", async ({ request }) => {
  await expectScriptsNonced(await request.get("/"));
});

test("/ is not cacheable", async ({ request }) => {
  expect((await request.get("/")).headers()["cache-control"]).toContain("no-store");
});

// proxy.ts never sees static files or paths its matcher skips, so next.config.ts's fallback CSP is their only one.
// /missing.js is a skipped path that doesn't exist: Next serves its HTML 404 page there, without the proxy.
test("responses the proxy skips carry the fallback CSP and nosniff", async ({ request }) => {
  const chunk = (await (await request.get("/")).text()).match(/<script[^>]*src="(\/_next\/static\/[^"]+)"/)![1];
  for (const [path, status] of [[chunk, 200], ["/favicon.ico", 200], ["/missing.js", 404]] as const) {
    const res = await request.get(path);
    expect(res.status()).toBe(status);
    expect(res.headers()["content-security-policy"]).toBe("frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'none'");
    expect(res.headers()["x-content-type-options"]).toBe("nosniff");
  }
  expect((await request.get("/missing.js")).headers()["content-type"]).toContain("text/html");
});

// ASVS 4.1.4: pages take GET, HEAD and OPTIONS, and POST only as a server action (with Next-Action). proxy.ts refuses
// the rest before auth, so /tools answers 405, not a sign-in redirect.
const ALLOW = "GET, HEAD, OPTIONS";
const PAGES = ["/", "/tools", "/does-not-exist"];

for (const method of ["PUT", "DELETE", "PATCH", "POST"]) {
  test(`${method} on a page answers 405 with Allow`, async ({ request }) => {
    for (const path of PAGES) {
      const res = await request.fetch(path, { method, maxRedirects: 0 });
      expect(res.status(), path).toBe(405);
      expect(res.headers()["allow"]).toBe(ALLOW);
      expect(res.headers()["content-type"]).toBe("text/plain; charset=utf-8");
      expectBaselineHeaders(res.headers());
      noncePolicy(res);
    }
  });
}

test("OPTIONS on a page answers 204 with Allow", async ({ request }) => {
  for (const path of PAGES) {
    const res = await request.fetch(path, { method: "OPTIONS", maxRedirects: 0 });
    expect(res.status(), path).toBe(204);
    expect(res.headers()["allow"]).toBe(ALLOW);
    expectBaselineHeaders(res.headers());
  }
});

// ASVS 13.4.4. TRACE never reaches proxy.ts: Next can't build a WHATWG Request for it and answers 500 itself.
test("TRACE is refused and echoes nothing", async ({ request }) => {
  for (const path of PAGES) {
    const res = await request.fetch(path, { method: "TRACE", headers: { "x-trace-probe": "echo-marker-7f3a" } });
    expect(res.status(), path).toBe(500);
    expect(await res.text()).not.toContain("echo-marker-7f3a");
  }
});

// Route handlers answer 405 for the methods they don't export, so the method rule skips /api/. Nothing lives there yet,
// so Next's own 404 shows the proxy let the request through.
test("paths under /api/ are left to their route handlers", async ({ request }) => {
  for (const method of ["PUT", "POST"]) expect((await request.fetch("/api/nonexistent", { method })).status(), method).toBe(404);
});

// ASVS 13.4.7: the web tier serves .js, .css and .ico only (proxy.ts's matcher skips exactly those). Any other extension
// is refused by the proxy before Next looks for a file; its nonce CSP shows the proxy answered, as a skipped path has none.
// Next also finds a file by its decoded path, hence the encoded dot.
test("files outside the extension allow-list answer the proxy's 404", async ({ request }) => {
  for (const path of ["/x.bak", "/x.map", "/x.zip", "/x.css.map", "/_next/static/x.map", "/x%2Ebak"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(404);
    expect(res.headers()["content-type"]).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("Not Found");
    expectBaselineHeaders(res.headers());
    noncePolicy(res);
  }
});

// ASVS 13.4.3. Next drops the trailing slash with a 308 first; a listing would be a 200.
test("no directory listing for /public/, /_next/ or /_next/static/", async ({ request }) => {
  for (const path of ["/public/", "/_next/", "/_next/static/"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(404);
    expect(await res.text()).not.toContain("Index of");
  }
});

// ASVS 16.5.1, 13.4.2: under next start, error responses carry no stack frame or server path, and no page mounts the dev
// overlay (next dev puts a <nextjs-portal> on every page).
const STACK = /\n\s+at |\.next\/server|node_modules\/|webpack-internal:/;
test("error responses show no stack and no dev overlay", async ({ request, browser }) => {
  const errors = [
    await request.fetch("/", { method: "TRACE" }), // Next fails to build the request
    await request.post("/", { headers: { "Next-Action": "0".repeat(42) } }), // an unknown server action
    await request.get("/%"), // a malformed URL
  ];
  for (const res of errors) {
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toMatch(STACK);
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  await openApp(page, "/does-not-exist");
  await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
  await expect(page.locator("nextjs-portal")).toHaveCount(0);
  expect(await page.content()).not.toMatch(STACK);
  await context.close();
});

for (const prefix of ["/tools", "/listings", "/requests", "/incoming", "/admin"]) {
  test(`unauthenticated ${prefix} redirects to sign-in with no-store and baseline headers`, async ({ request }) => {
    const res = await request.get(prefix, { maxRedirects: 0 });
    expect([302, 307]).toContain(res.status());
    expect(res.headers()["location"]).toContain("/sign-in");
    // Holds because of the next.config.ts headers() rule; Clerk's own redirect adds no cache-control.
    expect(res.headers()["cache-control"]).toContain("no-store");
    expectBaselineHeaders(res.headers());
    noncePolicy(res);
  });
}

for (const path of ["/", "/session-tasks/setup-mfa"]) {
  test(`${path} is public (no redirect to sign-in)`, async ({ request }) => {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    expect(res.headers()["location"]).toBeUndefined();
  });
}

// A signed-in response: only an authenticated request gets past Clerk's redirect to the page itself.
test("signed-in /tools response is no-store", async ({ browser }) => {
  const context = await browser.newContext({ storageState: statePath("lender") });
  const page = await context.newPage();
  await openApp(page, "/tools"); // the browser refreshes the 60 s session cookie first
  const res = await page.request.get("/tools", { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toContain("no-store");
  expectBaselineHeaders(res.headers());
  await expectScriptsNonced(res);
  await expect(page.locator(".cl-userButtonTrigger")).toBeVisible(); // Clerk's UI, which loads images, has rendered
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});
