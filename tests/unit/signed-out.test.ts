// The page Clerk sends a user to after sign-out (ClerkProvider afterSignOutUrl): clears client storage (ASVS 14.3.1).
import { readFileSync } from "node:fs";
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

// Every other session end in an open tab goes there too (components/SessionEndWatcher.tsx), with Clerk's refresh after a
// session change off: its fallback navigation cancelled the watcher's /signed-out load in Firefox and WebKit (2026-12-07).
// The browsers: Chromium runs every spec, Firefox and WebKit the sign-out spec only (D11).
test("the root layout mounts the session-end watcher inside ClerkProvider, with Clerk's refresh off, and the sign-out spec runs in three browsers", () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  const layout = read("app/layout.tsx");
  expect(layout).toMatch(/<ClerkProvider[\s\S]*__internal_invokeMiddlewareOnAuthStateChange=\{false\}[\s\S]*<SessionEndWatcher \/>[\s\S]*<\/ClerkProvider>/);
  expect(layout.match(/<SessionEndWatcher \/>/g)).toHaveLength(1);
  const watcher = read("components/SessionEndWatcher.tsx");
  expect(watcher).toContain("useAuth({ treatPendingAsSignedOut: false })");
  expect(watcher).toContain('window.location.replace("/signed-out")');
  expect(read("playwright.config.ts")).toContain(
    [
      "  projects: [",
      '    { name: "chromium" },',
      '    { name: "firefox", use: { browserName: "firefox" }, testMatch: /signout\\.spec\\.ts/ },',
      '    { name: "webkit", use: { browserName: "webkit" }, testMatch: /signout\\.spec\\.ts/ },',
      "  ],",
    ].join("\n"),
  );
});
