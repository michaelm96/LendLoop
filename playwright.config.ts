import { defineConfig } from "@playwright/test";
import { loadTestStack, testStackAssertionKey, TEST_STACK } from "./tests/test-stack";

// Every directory and file the run writes is private (0700, 0600): traces hold session cookies, and the html and blob
// reporters copy them into folders they recreate after global setup has made them private. Workers inherit it.
process.umask(0o077);
// The test stack only (U1): .env.test.local's URLs over .env.local's Clerk keys, or a refusal naming
// scripts/test-stack.sh up. Playwright doesn't read env files itself.
loadTestStack();
// Set: the suite runs against the test stack's app image (README §7; the guard allows only that one) and starts no server.
const imageUrl = process.env.PLAYWRIGHT_BASE_URL || undefined;

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  // Tests in a file run in order (flows.spec.ts relies on it: concurrency before suspension); files run in parallel.
  fullyParallel: false,
  retries: 0,
  // No trace here: a trace keeps typed values (passwords, TOTP codes) and session cookies. One spec opts in.
  use: { baseURL: imageUrl ?? "http://localhost:3000" },
  // Firefox and WebKit run the sign-out spec only (D11): client storage after a session ends (14.3.1).
  projects: [
    { name: "chromium" },
    { name: "firefox", use: { browserName: "firefox" }, testMatch: /signout\.spec\.ts/ },
    { name: "webkit", use: { browserName: "webkit" }, testMatch: /signout\.spec\.ts/ },
  ],
  webServer: imageUrl ? undefined : {
    command: "npm run build && npm run start",
    url: "http://localhost:3000",
    // Never a server already on port 3000: it may be built against the dev Convex. Port in use = the run fails.
    reuseExistingServer: false,
    timeout: 240_000,
    // Built into .next-e2e with the test stack's NEXT_PUBLIC_CONVEX_URL, so .next (the owner's build) is left alone. It
    // mints admin assertions with the test stack's own key (7.4.2).
    env: { ...(process.env as Record<string, string>), NEXT_DIST_DIR: TEST_STACK.distDir, ADMIN_ASSERTION_KEY: testStackAssertionKey() },
  },
});
