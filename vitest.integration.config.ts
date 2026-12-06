import { defineConfig } from "vitest/config";
import { loadTestStack } from "./tests/test-stack";

// The live compose stack (tests/integration), on the test stack only (U1): .env.test.local's URLs and compose project
// over .env.local's Clerk keys (the admin key stays in secrets-test/convex-admin.env, which scripts/convex.sh reads), or a
// refusal naming scripts/test-stack.sh up. Never run it alongside Playwright,
// since tests stop and start services.
loadTestStack();

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.int.test.ts"],
    globalSetup: ["./tests/integration/global-setup.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
