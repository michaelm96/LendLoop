// The guard for every E2E and integration run (U1): they go to the test stack, compose project lendloop-test
// (docker-compose.test.yml, brought up by scripts/test-stack.sh), or nowhere. Never to the dev stack: its Convex at
// 127.0.0.1:3210 fills with fixtures, and the outage tests stop its n8n. Prints URLs only, never a key.
import { existsSync } from "node:fs";

export const TEST_STACK = {
  project: "lendloop-test",
  envLocal: ".env.test.local", // written by scripts/test-stack.sh up: the URLs below and the test Convex's admin key
  composeFile: "docker-compose.yml:docker-compose.test.yml",
  distDir: ".next-e2e", // Playwright's webServer builds into it; the specs read the build's manifest from it
  envFile: ".env.test", // the test stack's compose secrets; secrets-test/ holds their files
};
const UP = "run scripts/test-stack.sh up";
// Host ports the dev stack publishes (docker-compose.yml): a URL on one of them is the dev stack's.
const DEV_PORTS: Record<string, string> = {
  CONVEX_SELF_HOSTED_URL: "3210",
  NEXT_PUBLIC_CONVEX_URL: "3210",
  LENDLOOP_CONVEX_SITE_URL: "3211",
  LENDLOOP_N8N_URL: "5678",
  LENDLOOP_MAILPIT_URL: "8025",
};
// C7b: when CONVEX_SERVER_URL lands, add it here (dev port 3210) and to .env.test.local in scripts/test-stack.sh.

type Env = Record<string, string | undefined>;

// Why a run must not start, or null. Checks the values a run actually resolved, so a variable exported in the shell (which
// .env.test.local can't override) is caught too.
export function testStackProblem(env: Env, hasEnvLocal: boolean): string | null {
  if (!hasEnvLocal) return `no ${TEST_STACK.envLocal}: E2E and integration tests run only on the test stack; ${UP}`;
  for (const [key, devPort] of Object.entries(DEV_PORTS)) {
    const value = env[key];
    if (value === undefined || value === "") return `${key} is not set: the helpers would fall back to the dev stack; ${UP}`;
    let port: string;
    try {
      port = new URL(value).port;
    } catch {
      return `${key} is not a URL; ${UP}`;
    }
    if (port === devPort) return `${key}=${value} is the dev stack's; tests never run there: ${UP}`;
  }
  const expected: Env = {
    COMPOSE_PROJECT_NAME: TEST_STACK.project, // the tests stop and start services by compose project
    COMPOSE_FILE: TEST_STACK.composeFile,
    COMPOSE_ENV_FILES: TEST_STACK.envFile, // compose interpolates from this file, not the dev .env
    LENDLOOP_ENV_FILE: TEST_STACK.envFile, // the helpers read the HMAC keys and Mailpit's password from it
  };
  for (const [key, want] of Object.entries(expected)) {
    if (env[key] !== want) return `${key} is ${env[key] === undefined ? "not set" : `"${env[key]}"`}, not "${want}"; ${UP}`;
  }
  return null;
}

// For playwright.config.ts and vitest.integration.config.ts: .env.test.local, then .env.local for the shared Clerk keys
// (process.loadEnvFile never overwrites a variable already set, so the test stack's values win), then the guard.
export function loadTestStack(): void {
  const hasEnvLocal = existsSync(TEST_STACK.envLocal);
  if (hasEnvLocal) process.loadEnvFile(TEST_STACK.envLocal);
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const problem = testStackProblem(process.env, hasEnvLocal);
  if (problem !== null) throw new Error(`refusing to run: ${problem}`);
}

// For the global setups: the test stack answers, and which URLs this run uses (URLs only, for the run log).
export async function assertTestStackUp(suite: string): Promise<void> {
  const convex = process.env.CONVEX_SELF_HOSTED_URL!;
  const n8n = process.env.LENDLOOP_N8N_URL!;
  for (const url of [`${convex}/version`, `${n8n}/healthz`]) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error(`refusing to run: the test stack does not answer at ${url}; ${UP}`);
  }
  console.log(
    `${suite} on the test stack (compose project ${process.env.COMPOSE_PROJECT_NAME}): Convex ${convex}, browser Convex ${process.env.NEXT_PUBLIC_CONVEX_URL}, Convex HTTP actions ${process.env.LENDLOOP_CONVEX_SITE_URL}, n8n ${n8n}, Mailpit ${process.env.LENDLOOP_MAILPIT_URL}`,
  );
}
