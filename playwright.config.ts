import { defineConfig } from "@playwright/test";

// Playwright doesn't read .env.local; setup and the tests need the Clerk keys and the Convex URL from it.
process.loadEnvFile(".env.local");

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  // Tests in a file run in order (flows.spec.ts relies on it: concurrency before suspension); files run in parallel.
  fullyParallel: false,
  retries: 0,
  use: { baseURL: "http://localhost:3000" },
  webServer: {
    command: "npm run build && npm run start",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
  },
});
