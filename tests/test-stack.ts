// The guard for every E2E and integration run (U1): they go to the test stack, compose project lendloop-test
// (docker-compose.test.yml, brought up by scripts/test-stack.sh), or nowhere. Never to the dev stack: its Convex at
// 127.0.0.1:3210 fills with fixtures, and the outage tests stop its n8n. Prints URLs only, never a key.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

export const TEST_STACK = {
  project: "lendloop-test",
  envLocal: ".env.test.local", // written by scripts/test-stack.sh up: the URLs below and the compose target, no secret
  composeFile: "docker-compose.yml:docker-compose.test.yml",
  distDir: ".next-e2e", // Playwright's webServer builds into it; the specs read the build's manifest from it
  envFile: "secrets-test/compose.env", // the test stack's compose secrets and HMAC keys
  secretsDir: "secrets-test", // its compose secret files and convex-admin.env, which scripts/convex.sh reads
};
const UP = "run scripts/test-stack.sh up";
// Host ports the dev stack publishes (docker-compose.yml): a URL on one of them is the dev stack's.
const DEV_PORTS: Record<string, string> = {
  CONVEX_SELF_HOSTED_URL: "3210",
  NEXT_PUBLIC_CONVEX_URL: "3210",
  CONVEX_SERVER_URL: "3210", // the E2E server's own Convex calls (lib/convexServer.ts)
  LENDLOOP_CONVEX_SITE_URL: "3211",
  LENDLOOP_N8N_URL: "5678",
  LENDLOOP_MAILPIT_URL: "8025",
};
// PLAYWRIGHT_BASE_URL runs E2E against a server Playwright doesn't start: only the test stack's app image
// (docker-compose.test.yml), which compose builds against the test Convex. Anything else may use the dev Convex.
const TEST_APP_URL = "http://127.0.0.1:13000";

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
  const base = env.PLAYWRIGHT_BASE_URL;
  if (base !== undefined && base !== "") {
    let u: URL | undefined;
    try {
      u = new URL(base);
    } catch {}
    const app = new URL(TEST_APP_URL);
    if (u?.protocol !== app.protocol || u.port !== app.port || !["127.0.0.1", "localhost"].includes(u.hostname))
      return `PLAYWRIGHT_BASE_URL=${base} is not the test stack's app image (${TEST_APP_URL}); unset it to have Playwright build and start the app (README §7)`;
  }
  const expected: Env = {
    COMPOSE_PROJECT_NAME: TEST_STACK.project, // the tests stop and start services by compose project
    COMPOSE_FILE: TEST_STACK.composeFile,
    COMPOSE_ENV_FILES: TEST_STACK.envFile, // compose interpolates from this file, not the dev .env
    LENDLOOP_ENV_FILE: TEST_STACK.envFile, // the helpers read the HMAC keys and Mailpit's password from it
    LENDLOOP_SECRETS_DIR: TEST_STACK.secretsDir, // scripts/convex.sh takes the test Convex's admin key from it
  };
  for (const [key, want] of Object.entries(expected)) {
    if (env[key] !== want) return `${key} is ${env[key] === undefined ? "not set" : `"${env[key]}"`}, not "${want}"; ${UP}`;
  }
  // 15.2.5: the admin key reaches only the Convex CLI, through scripts/convex.sh; never every test process and the E2E
  // server, which inherit this environment.
  if (env.CONVEX_SELF_HOSTED_ADMIN_KEY !== undefined) return `CONVEX_SELF_HOSTED_ADMIN_KEY is set in the environment: unset it; the tests take the admin key from ${TEST_STACK.secretsDir}/convex-admin.env`;
  return null;
}

// The keys the test stack shares with the dev stack's .env.local: the Clerk development instance's, and nothing else.
// A checkout set up before the secrets split still holds the dev Convex's URL and admin key there.
const SHARED = ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"];
export function sharedFromEnvLocal(text: string): Env {
  const all = parseEnv(text);
  return Object.fromEntries(SHARED.filter((k) => all[k] !== undefined).map((k) => [k, all[k]]));
}

// Next.js's E2E server loads .env.local itself, so a Convex admin key there (15.2.5) or the dev Convex URL reaches every
// process. Why a run must not start, or null. Never prints a value. By line, in every form @next/env loads: `export
// NAME=`, indented, spaced and `NAME: value` lines (parseEnv skips the last).
export function envLocalProblem(text: string): string | null {
  const named = ["CONVEX_SELF_HOSTED_ADMIN_KEY", "CONVEX_SELF_HOSTED_URL"].filter((k) => new RegExp(`^\\s*(export\\s+)?${k}\\s*[=:]`, "m").test(text));
  return named.length === 0 ? null : `.env.local names ${named.join(" and ")}: remove them (the key belongs only in secrets/convex-admin.env); run scripts/migrate-env-split.sh --yes (README §1)`;
}

// For playwright.config.ts and vitest.integration.config.ts: .env.test.local, then the shared Clerk keys from .env.local
// (neither overwrites a variable already set, so the test stack's values win), then the guard.
export function loadTestStack(): void {
  // Next.js loads a root .env too, so the E2E server would hold the dev stack's compose secrets.
  if (existsSync(".env")) throw new Error("refusing to run: a root .env exists, and Next.js would load the dev stack's compose secrets from it into the E2E server; run scripts/migrate-env-split.sh --yes (README §1)");
  const hasEnvLocal = existsSync(TEST_STACK.envLocal);
  if (hasEnvLocal) process.loadEnvFile(TEST_STACK.envLocal);
  if (existsSync(".env.local")) {
    const text = readFileSync(".env.local", "utf8");
    const bad = envLocalProblem(text);
    if (bad !== null) throw new Error(`refusing to run: ${bad}`);
    for (const [k, v] of Object.entries(sharedFromEnvLocal(text))) process.env[k] ??= v;
  }
  const problem = testStackProblem(process.env, hasEnvLocal);
  if (problem !== null) throw new Error(`refusing to run: ${problem}`);
  // Before Playwright starts its webServer (a build, then a 4-minute wait that a stopped stack only times out), and before
  // --list. Once per run: Playwright's workers load this config too.
  if (process.env.TEST_WORKER_INDEX === undefined) {
    const down = testStackDown(process.env);
    if (down !== null) throw new Error(`refusing to run: ${down}`);
  }
}

// Why the test stack's Convex and n8n don't answer, or null. Synchronous (a child node fetches), as config loading can't
// await. Called only once testStackProblem passed, so the URLs are the test stack's.
export function testStackDown(env: Env): string | null {
  const urls = [`${env.CONVEX_SELF_HOSTED_URL}/version`, `${env.LENDLOOP_N8N_URL}/healthz`];
  const probe = `Promise.all(${JSON.stringify(urls)}.map((u) => fetch(u, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? "" : u), () => u))).then((d) => process.stdout.write(d.filter(Boolean).join(" ")))`;
  const r = spawnSync(process.execPath, ["-e", probe], { encoding: "utf8", timeout: 15_000 });
  const down = r.status === 0 ? r.stdout.trim() : urls.join(" ");
  return down === "" ? null : `the test stack does not answer at ${down}; ${UP}`;
}

// The E2E server's ADMIN_ASSERTION_KEY: the test stack's own, from its compose.env, where scripts/test-stack.sh up made it
// and installed it in the test Convex. Handed to the server Playwright starts, so it wins over any dev key in .env.local,
// which Next.js would load otherwise; never put in this process's environment. Never printed.
export function testStackAssertionKey(): string {
  const key = existsSync(TEST_STACK.envFile) ? parseEnv(readFileSync(TEST_STACK.envFile, "utf8")).ADMIN_ASSERTION_KEY : undefined;
  if (key === undefined || !/^[0-9a-f]{64}$/.test(key)) throw new Error(`refusing to run: ${TEST_STACK.envFile} has no ADMIN_ASSERTION_KEY; ${UP}`);
  return key;
}

// For the global setups: the test stack answers, and which URLs this run uses (URLs only, for the run log).
export async function assertTestStackUp(suite: string): Promise<void> {
  const convex = process.env.CONVEX_SELF_HOSTED_URL!;
  const n8n = process.env.LENDLOOP_N8N_URL!;
  const down = testStackDown(process.env); // again: the stack may have stopped while Playwright built the app
  if (down !== null) throw new Error(`refusing to run: ${down}`);
  console.log(
    `${suite} on the test stack (compose project ${process.env.COMPOSE_PROJECT_NAME}): Convex ${convex}, browser Convex ${process.env.NEXT_PUBLIC_CONVEX_URL}, Convex HTTP actions ${process.env.LENDLOOP_CONVEX_SITE_URL}, n8n ${n8n}, Mailpit ${process.env.LENDLOOP_MAILPIT_URL}`,
  );
}

// Playwright's output directories, its html and blob reports' and playwright/.auth, private: a kept trace
// (automation.spec.ts) is a zip holding the run users' session cookies, a report copies it, and playwright/.auth holds the
// saved sessions. A 0700 directory keeps them from other local users. Created, or tightened if it exists (an earlier run or
// checkout may have left it loose), with every regular file already in it set to 0600. Global setup calls it: Playwright
// removes the output directories just before global setup, so any earlier call would be undone. The reporters recreate
// their folders after it, which playwright.config.ts's umask covers.
export function privateOutputDirs(dirs: Iterable<string>): void {
  for (const dir of new Set(dirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    for (const f of readdirSync(dir, { withFileTypes: true })) if (f.isFile()) chmodSync(join(dir, f.name), 0o600);
  }
}

// Adds a line to an error's message and to the stack's copy of it, once. V8 formats `stack` lazily, from the message as it
// is at the first read: read before the change, or the line would show twice.
export function appendToError(e: Error, line: string): void {
  const stack = e.stack;
  const head = `${e.name}: ${e.message}`;
  e.message += `\n${line}`;
  if (stack?.startsWith(head)) e.stack = `${e.name}: ${e.message}${stack.slice(head.length)}`;
}
