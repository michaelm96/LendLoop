import { test, expect } from "@playwright/test";
import { openApp, statePath } from "./harness";

type Headers = Record<string, string>;

function expectBaselineHeaders(h: Headers) {
  expect(h["x-powered-by"]).toBeUndefined();
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(h["permissions-policy"]).toContain("camera=()");
}

test("baseline security headers on /", async ({ request }) => {
  expectBaselineHeaders((await request.get("/")).headers());
});

test("baseline security headers on a 404 path", async ({ request }) => {
  const res = await request.get("/does-not-exist");
  expect(res.status()).toBe(404);
  expectBaselineHeaders(res.headers());
});

for (const prefix of ["/tools", "/listings", "/requests", "/incoming", "/admin"]) {
  test(`unauthenticated ${prefix} redirects to sign-in with no-store and baseline headers`, async ({ request }) => {
    const res = await request.get(prefix, { maxRedirects: 0 });
    expect([302, 307]).toContain(res.status());
    expect(res.headers()["location"]).toContain("/sign-in");
    // Holds because of the next.config.ts headers() rule; Clerk's own redirect adds no cache-control.
    expect(res.headers()["cache-control"]).toContain("no-store");
    expectBaselineHeaders(res.headers());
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
  await context.close();
});
