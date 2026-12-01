import { test, expect } from "@playwright/test";

test("baseline security headers on /", async ({ request }) => {
  const res = await request.get("/");
  const h = res.headers();
  expect(h["x-powered-by"]).toBeUndefined();
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(h["permissions-policy"]).toContain("camera=()");
});

test("unauthenticated /tools redirects to sign-in and is not publicly cacheable", async ({ request }) => {
  const res = await request.get("/tools", { maxRedirects: 0 });
  expect([302, 307]).toContain(res.status());
  expect(res.headers()["location"]).toContain("/sign-in");
  // Clerk's own protect() redirect cannot carry our no-store header (verified), so only forbid public caching here.
  expect(res.headers()["cache-control"] ?? "").not.toMatch(/public|s-maxage/);
});

// Needs a signed-in session; enable in Task 10 (E2E auth setup). ASVS 14.3.2.
test.fixme("signed-in routes are no-store", async ({ request }) => {
  const res = await request.get("/tools");
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toContain("no-store");
});
