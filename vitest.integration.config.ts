import { defineConfig } from "vitest/config";

// The live compose stack (tests/integration): never run it alongside Playwright, since tests stop and start services.
// The Clerk key and the Convex URL and admin key come from .env.local, as in playwright.config.ts.
process.loadEnvFile(".env.local");

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.int.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
