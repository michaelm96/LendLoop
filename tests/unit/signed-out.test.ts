// The page Clerk sends a user to after sign-out (ClerkProvider afterSignOutUrl): clears client storage (ASVS 14.3.1).
import { expect, test } from "vitest";
import { GET } from "../../app/signed-out/route";

test("signed-out page clears cache and storage, never cookies, and returns home", async () => {
  const res = GET();
  expect(res.status).toBe(200);
  expect(res.headers.get("clear-site-data")).toBe('"cache", "storage"');
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const html = await res.text();
  expect(html).toContain('<meta http-equiv="refresh" content="0;url=/">');
  expect(html).toContain('<a href="/">');
  expect(html).toContain('<html lang="en">');
});
