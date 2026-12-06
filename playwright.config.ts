import { defineConfig } from "@playwright/test";
import { loadTestStack, TEST_STACK } from "./tests/test-stack";

// The test stack only (U1): .env.test.local's URLs over .env.local's Clerk keys, or a refusal naming
// scripts/test-stack.sh up. Playwright doesn't read env files itself.
loadTestStack();

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  // Tests in a file run in order (flows.spec.ts relies on it: concurrency before suspension); files run in parallel.
  fullyParallel: false,
  retries: 0,
  // A failed test keeps its trace in test-results/ (gitignored): the reminder-line flake has no known cause yet.
  use: { baseURL: "http://localhost:3000", trace: "retain-on-failure" },
  webServer: {
    command: "npm run build && npm run start",
    url: "http://localhost:3000",
    // Never a server already on port 3000: it may be built against the dev Convex. Port in use = the run fails.
    reuseExistingServer: false,
    timeout: 240_000,
    // Built into .next-e2e with the test stack's NEXT_PUBLIC_CONVEX_URL, so .next (the owner's build) is left alone.
    env: { ...(process.env as Record<string, string>), NEXT_DIST_DIR: TEST_STACK.distDir },
  },
});
