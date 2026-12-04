// next.config.ts's response headers: the baseline on every path, including the fallback CSP for responses proxy.ts
// never sees, and no-store on signed-in pages (ASVS 3.4.x, 14.3.2). The values tests/e2e/headers.spec.ts expects, checked
// here too because CI runs vitest only (final review B-I1). Exact, so a weakened or dropped header fails.
import { expect, it } from "vitest";
import nextConfig from "../../next.config";

it("sends no X-Powered-By", () => {
  expect(nextConfig.poweredByHeader).toBe(false);
});

it("sets exactly the baseline headers on every path and no-store on the signed-in prefixes", async () => {
  expect(await nextConfig.headers!()).toEqual([
    {
      source: "/(.*)",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'none'" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
        { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
      ],
    },
    { source: "/(tools|listings|requests|incoming|admin)(.*)", headers: [{ key: "Cache-Control", value: "no-store" }] },
  ]);
});
