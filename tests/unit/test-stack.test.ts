// @vitest-environment node
// U1: E2E and integration runs go to their own compose project, lendloop-test (docker-compose.test.yml,
// scripts/test-stack.sh), never to the dev stack: its own ports, volumes and secret files, and a guard that refuses a run
// aimed at the dev Convex or a missing test stack, naming the fix.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { TEST_STACK, appendToError, envLocalProblem, loadTestStack, privateOutputDirs, sharedFromEnvLocal, testStackAssertionKey, testStackDown, testStackProblem } from "../test-stack";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const BASE = read("docker-compose.yml");
const TEST = read("docker-compose.test.yml");

// A service's block in a compose file: from `  <service>:` to the next top-level service or section.
const block = (text: string, service: string) => new RegExp(`^ {2}${service}:\\n([\\s\\S]*?)(?=^ {2}\\S|^\\S)`, "m").exec(`${text}\n_end:\n`)?.[1] ?? "";
// Every "host_ip:host_port:container_port" a block publishes, list or flow style.
const ports = (text: string) => [...text.matchAll(/"(127\.0\.0\.1:\d+:\d+|\d+:\d+|[\d.]+:\d+:\d+)"/g)].map((m) => m[1]);
const services = (text: string) => {
  const section = /^services:\n([\s\S]*?)(?=^\S)/m.exec(`${text}\n_end:\n`)?.[1] ?? "";
  return [...section.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
};

describe("the test stack's compose file (docker-compose.test.yml)", () => {
  it("names its own project, lendloop-test, so every volume and network is lendloop-test_*", () => {
    expect(TEST).toMatch(/^name: lendloop-test$/m);
    expect(TEST_STACK.project).toBe("lendloop-test");
  });

  it("every service that publishes a port in the dev file gets its own, on 127.0.0.1, none the dev stack's", () => {
    const devPorts = services(BASE).flatMap((s) => ports(block(BASE, s)).map((p) => p.split(":").at(-2)));
    const publishing = services(BASE).filter((s) => ports(block(BASE, s)).length > 0);
    expect(publishing.sort()).toEqual(["app", "convex-backend", "convex-dashboard", "mailpit-proxy", "n8n-proxy"]);
    for (const s of publishing) {
      const own = ports(block(TEST, s));
      expect(block(TEST, s), s).toMatch(/^ {4}ports: !override/m); // replaces the dev list, never adds to it
      expect(own.length, s).toBe(ports(block(BASE, s)).length);
      for (const p of own) {
        expect(p, s).toMatch(/^127\.0\.0\.1:\d+:\d+$/);
        expect(devPorts, `${s} ${p}`).not.toContain(p.split(":")[1]);
      }
    }
    expect(ports(block(TEST, "convex-backend"))).toEqual(["127.0.0.1:13210:3210", "127.0.0.1:13211:3211"]);
    expect(ports(block(TEST, "n8n-proxy"))).toEqual(["127.0.0.1:15678:5678"]);
    expect(ports(block(TEST, "mailpit-proxy"))).toEqual(["127.0.0.1:18025:8025"]);
    expect(ports(block(TEST, "convex-dashboard"))).toEqual(["127.0.0.1:16791:6791"]);
  });

  it("reuses no dev volume: no volume names, no external volumes, no service volume lists of its own", () => {
    expect(TEST).not.toMatch(/^volumes:/m);
    expect(TEST).not.toMatch(/external:|^\s+name:/m);
    for (const s of services(TEST)) expect(block(TEST, s), s).not.toMatch(/^ {4}volumes:/m);
  });

  it("hands its containers its own secret files, from secrets-test/, never the dev stack's secrets/", () => {
    const devFiles = [...BASE.matchAll(/^ {2}([a-z0-9-]+):\n {4}file: \.\/secrets\//gm)].map((m) => m[1]);
    expect(devFiles.length).toBe(4);
    for (const name of devFiles) expect(TEST, name).toContain(`  ${name}:\n    file: ./secrets-test/${name}\n`);
    expect(TEST).not.toMatch(/\.\/secrets\//);
  });

  it("points Convex's own origins and the dashboard at the test ports", () => {
    expect(block(TEST, "convex-backend")).toContain("CONVEX_CLOUD_ORIGIN: http://127.0.0.1:13210");
    expect(block(TEST, "convex-backend")).toContain("CONVEX_SITE_ORIGIN: http://127.0.0.1:13211");
    expect(block(TEST, "convex-dashboard")).toContain("NEXT_PUBLIC_DEPLOYMENT_URL: http://127.0.0.1:13210");
    // The app image inlines the browser's Convex URL at build: the test Convex's, whatever .env.local holds.
    expect(block(TEST, "app")).toMatch(/^ {4}build:\n {6}args:\n {8}NEXT_PUBLIC_CONVEX_URL: http:\/\/127\.0\.0\.1:13210\n/m);
  });
});

// The env a test run sees once .env.test.local has been loaded over .env.local.
const GOOD = {
  CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:13210",
  NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:13210",
  CONVEX_SERVER_URL: "http://127.0.0.1:13210", // the E2E server's own Convex calls (lib/convexServer.ts)
  LENDLOOP_CONVEX_SITE_URL: "http://127.0.0.1:13211",
  LENDLOOP_N8N_URL: "http://127.0.0.1:15678",
  LENDLOOP_MAILPIT_URL: "http://127.0.0.1:18025",
  COMPOSE_PROJECT_NAME: "lendloop-test",
  COMPOSE_FILE: "docker-compose.yml:docker-compose.test.yml",
  COMPOSE_ENV_FILES: "secrets-test/compose.env",
  LENDLOOP_ENV_FILE: "secrets-test/compose.env",
  LENDLOOP_SECRETS_DIR: "secrets-test",
};

describe("the guard: a run goes to the test stack or nowhere", () => {
  it("passes the test stack's env", () => {
    expect(testStackProblem(GOOD, true)).toBeNull();
  });

  it("refuses when .env.test.local is missing: the stack was never brought up", () => {
    expect(testStackProblem(GOOD, false)).toMatch(/\.env\.test\.local.*scripts\/test-stack\.sh up/);
  });

  it.each([
    ["CONVEX_SELF_HOSTED_URL", "http://127.0.0.1:3210"],
    ["CONVEX_SELF_HOSTED_URL", "http://localhost:3210"],
    ["NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3210"],
    ["NEXT_PUBLIC_CONVEX_URL", "http://localhost:3210/"],
    ["NEXT_PUBLIC_CONVEX_URL", "http://[::1]:3210"],
    ["CONVEX_SERVER_URL", "http://127.0.0.1:3210"],
  ])("refuses %s=%s, the dev Convex, naming scripts/test-stack.sh up", (key, value) => {
    const problem = testStackProblem({ ...GOOD, [key]: value }, true);
    expect(problem).toContain("scripts/test-stack.sh up");
    expect(problem).toContain(key);
  });

  it.each([
    ["CONVEX_SELF_HOSTED_URL", undefined],
    ["NEXT_PUBLIC_CONVEX_URL", ""],
    ["CONVEX_SERVER_URL", undefined], // the E2E server would fall back to NEXT_PUBLIC_CONVEX_URL, which .env.local may hold
    ["LENDLOOP_N8N_URL", undefined], // the helpers would fall back to the dev stack's 127.0.0.1:5678
    ["LENDLOOP_N8N_URL", "http://127.0.0.1:5678"],
    ["LENDLOOP_MAILPIT_URL", "http://127.0.0.1:8025"],
    ["LENDLOOP_CONVEX_SITE_URL", "http://127.0.0.1:3211"],
    ["COMPOSE_PROJECT_NAME", "moonjelly"], // the tests stop and start services by compose project
    ["COMPOSE_PROJECT_NAME", undefined],
    ["COMPOSE_ENV_FILES", "secrets/compose.env"], // compose would interpolate the dev stack's values
    ["LENDLOOP_ENV_FILE", undefined], // the helpers would read the dev stack's keys
    ["LENDLOOP_SECRETS_DIR", "secrets"], // scripts/convex.sh would take the dev stack's admin key
    ["CONVEX_SELF_HOSTED_URL", "not a url"],
  ])("refuses %s=%s", (key, value) => {
    expect(testStackProblem({ ...GOOD, [key]: value }, true)).toContain("scripts/test-stack.sh up");
  });

  // PLAYWRIGHT_BASE_URL runs E2E against a server Playwright didn't start: only the test stack's app image, on 13000,
  // which compose builds against the test Convex. Never 3000 (whatever answers there) or 3001 (the owner's dev server).
  it.each([
    ["http://127.0.0.1:3000", false],
    ["http://localhost:3001", false],
    ["http://127.0.0.1:13000/", true],
    ["http://localhost:13000", true],
    ["https://127.0.0.1:13000", false],
    ["http://example.com:13000", false],
    ["not a url", false],
  ])("PLAYWRIGHT_BASE_URL=%s passes only if it is the test stack's app image (%s)", (url, ok) => {
    const problem = testStackProblem({ ...GOOD, PLAYWRIGHT_BASE_URL: url }, true);
    if (ok) expect(problem).toBeNull();
    else expect(problem).toMatch(/^PLAYWRIGHT_BASE_URL=.* is not the test stack's app image \(http:\/\/127\.0\.0\.1:13000\)/);
  });

  it("the E2E and integration entry points call the guard and load .env.test.local over .env.local", () => {
    for (const config of ["playwright.config.ts", "vitest.integration.config.ts"]) {
      const text = read(config);
      expect(text, config).toMatch(/^import \{[^}]*\bloadTestStack\b[^}]*\} from "\.\/tests\/test-stack";$/m);
      expect(text, config).toMatch(/^loadTestStack\(\);$/m);
      expect(text, config).not.toMatch(/loadEnvFile\(/); // only through the guard
    }
    const guard = read("tests/test-stack.ts");
    expect(guard).toContain("process.loadEnvFile(TEST_STACK.envLocal)");
    expect(guard).not.toContain('process.loadEnvFile(".env.local")'); // only the Clerk keys, below
  });

  it("refuses an admin key in the environment (15.2.5): every test process and the E2E server would inherit it", () => {
    expect(testStackProblem({ ...GOOD, CONVEX_SELF_HOSTED_ADMIN_KEY: "a-key-from-the-shell" }, true)).toBe(
      "CONVEX_SELF_HOSTED_ADMIN_KEY is set in the environment: unset it; the tests take the admin key from secrets-test/convex-admin.env",
    );
  });

  // .env.local may still hold the dev stack's admin key (a checkout set up before the secrets split): every test process
  // and Playwright's webServer would inherit it.
  it("takes only the shared Clerk keys from .env.local, never the dev stack's Convex URL or admin key", () => {
    const local = "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_x\nCLERK_SECRET_KEY=sk_test_x\nCONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=dev-key\nNEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210\n";
    expect(sharedFromEnvLocal(local)).toEqual({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_x", CLERK_SECRET_KEY: "sk_test_x" });
    expect(sharedFromEnvLocal("")).toEqual({});
  });
});

describe("the guard refuses a .env.local that names the Convex admin key or URL (15.2.5)", () => {
  it("refuses either name, pointing at the migration, and never prints a value", () => {
    for (const name of ["CONVEX_SELF_HOSTED_ADMIN_KEY", "CONVEX_SELF_HOSTED_URL"]) {
      const problem = envLocalProblem(`CLERK_SECRET_KEY=sk_test_x\n${name}=value-do-not-print\n`);
      expect(problem).toContain(name);
      expect(problem).toContain("scripts/migrate-env-split.sh --yes");
      expect(problem).not.toContain("value-do-not-print");
    }
  });

  // @next/env loads these forms too (migrate-env-split.sh's check matches the same lines); node's parseEnv skips the colon one.
  it.each([
    ["NAME: value", "CONVEX_SELF_HOSTED_ADMIN_KEY: value-do-not-print"],
    ["export NAME=value", "export CONVEX_SELF_HOSTED_ADMIN_KEY=value-do-not-print"],
    ["an indented, spaced NAME = value", "  CONVEX_SELF_HOSTED_URL = value-do-not-print"],
  ])("refuses the form %s, which Next.js loads too", (_form, line) => {
    const problem = envLocalProblem(`CLERK_SECRET_KEY=sk_test_x\n${line}\n`);
    expect(problem).toMatch(/CONVEX_SELF_HOSTED_(ADMIN_KEY|URL)/);
    expect(problem).not.toContain("value-do-not-print");
  });

  it("passes a .env.local with only the Clerk keys, an empty one, and a name only in a comment", () => {
    expect(envLocalProblem("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_x\nCLERK_SECRET_KEY=sk_test_x\n")).toBeNull();
    expect(envLocalProblem("")).toBeNull();
    expect(envLocalProblem("# CONVEX_SELF_HOSTED_ADMIN_KEY=gone\n")).toBeNull();
  });
});

// Next.js loads a root .env too, so the E2E server would hold the dev stack's compose secrets (a checkout not yet split).
describe("the guard refuses a checkout with a root .env (15.2.5)", () => {
  it("loadTestStack refuses before reading anything, pointing at the migration", () => {
    const cwd = process.cwd();
    const d = mkdtempSync(join(tmpdir(), "lendloop-root-env-"));
    try {
      writeFileSync(join(d, ".env"), "INSTANCE_SECRET=value-do-not-print\n");
      process.chdir(d);
      expect(() => loadTestStack()).toThrow(/^refusing to run: a root \.env exists.*scripts\/migrate-env-split\.sh --yes/);
      expect(() => loadTestStack()).not.toThrow(/value-do-not-print/);
    } finally {
      process.chdir(cwd);
      rmSync(d, { recursive: true, force: true });
    }
  });

  // Checked before the test stack's own file: without .env.test.local the guard would refuse anyway, but naming the
  // wrong fix, and with it the E2E server would still load the dev admin key from .env.local.
  it("loadTestStack refuses a .env.local naming the Convex admin key, pointing at the migration and printing no value", () => {
    const cwd = process.cwd();
    const d = mkdtempSync(join(tmpdir(), "lendloop-env-local-"));
    try {
      writeFileSync(join(d, ".env.local"), "CLERK_SECRET_KEY=sk_test_x\nCONVEX_SELF_HOSTED_ADMIN_KEY=value-do-not-print\n");
      process.chdir(d);
      expect(() => loadTestStack()).toThrow(/^refusing to run: \.env\.local names CONVEX_SELF_HOSTED_ADMIN_KEY: .*scripts\/migrate-env-split\.sh --yes/);
      expect(() => loadTestStack()).not.toThrow(/value-do-not-print/);
    } finally {
      process.chdir(cwd);
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("the E2E server's ADMIN_ASSERTION_KEY (7.4.2)", () => {
  it("is the test stack's own, from secrets-test/compose.env, handed to Playwright's server only; a missing or malformed one refuses, printing no value", () => {
    const cwd = process.cwd();
    const d = mkdtempSync(join(tmpdir(), "lendloop-assertion-key-"));
    try {
      process.chdir(d);
      expect(() => testStackAssertionKey()).toThrow(/^refusing to run: secrets-test\/compose\.env has no ADMIN_ASSERTION_KEY; run scripts\/test-stack\.sh up/);
      mkdirSync("secrets-test");
      writeFileSync(TEST_STACK.envFile, "INSTANCE_NAME=lendloop\nADMIN_ASSERTION_KEY=value-do-not-print\n");
      expect(() => testStackAssertionKey()).toThrow(/has no ADMIN_ASSERTION_KEY/);
      expect(() => testStackAssertionKey()).not.toThrow(/value-do-not-print/);
      writeFileSync(TEST_STACK.envFile, `INSTANCE_NAME=lendloop\nADMIN_ASSERTION_KEY=${"ab".repeat(32)}\n`);
      expect(testStackAssertionKey()).toBe("ab".repeat(32));
    } finally {
      process.chdir(cwd);
      rmSync(d, { recursive: true, force: true });
    }
    expect(read("playwright.config.ts")).toMatch(/webServer: imageUrl \? undefined : \{[\s\S]*env: \{ \.\.\.\(process\.env as Record<string, string>\), NEXT_DIST_DIR: TEST_STACK\.distDir, ADMIN_ASSERTION_KEY: testStackAssertionKey\(\) \}/);
  });
});

describe("E2E builds into its own directory, so the owner's next build keeps the dev Convex", () => {
  // A trace keeps every typed value (account-page.spec.ts types passwords, the sign-in helpers TOTP codes) and the
  // session cookies, in a world-readable zip: only a spec that types no secret opts in.
  // Screenshots, videos and HARs hold typed values or cookies too. What the guard finds, in every Playwright config at the
  // root, package.json, tests/test-stack.ts and every file under tests/e2e (nested too): a trace, video, screenshot,
  // recordVideo or recordHar key (bare or quoted, or shorthand), tracing.start(Chunk), routeFromHAR, or a --trace, --video,
  // --screenshot or --ui (UI mode records traces) flag. Not found: an option built elsewhere and spread in.
  const RECORDING = new RegExp(
    [
      String.raw`["']?\b(trace|video|screenshot|recordVideo|recordHar)\b["']?\s*:`,
      String.raw`[{,]\s*(trace|video|screenshot|recordVideo|recordHar)\s*(?=[,}])`,
      String.raw`\btracing\.start`,
      String.raw`\brouteFromHAR\b`,
      String.raw`--(trace|video|screenshot|ui)\b`,
    ].join("|"),
    "g",
  );
  const recordingIn = (text: string) => [...text.matchAll(RECORDING)].map((m) => text.slice(text.lastIndexOf("\n", m.index) + 1).split("\n")[0].trim());
  // Every recording line under `root` (a checkout), as `file: line`.
  function recordingLines(root: string): string[] {
    const configs = readdirSync(root).filter((f) => /^playwright\b.*\.[cm]?[jt]s$/.test(f));
    const e2e = readdirSync(join(root, "tests/e2e"), { recursive: true, encoding: "utf8" }).map((f) => join("tests/e2e", f));
    const files = [...configs, "package.json", "tests/test-stack.ts", ...e2e].filter((f) => statSync(join(root, f)).isFile());
    return files.flatMap((f) => recordingIn(readFileSync(join(root, f), "utf8")).map((l) => `${f}: ${l}`));
  }

  it("the global config records no trace; only automation.spec.ts opts in", () => {
    const use = /^ {2}use: (\{[^\n]*\}),$/m.exec(read("playwright.config.ts"))?.[1];
    expect(use).toBe('{ baseURL: imageUrl ?? "http://localhost:3000" }');
    expect(recordingLines(fileURLToPath(new URL("../../", import.meta.url)))).toEqual(['tests/e2e/automation.spec.ts: test.use({ trace: "retain-on-failure" });']);
  });

  it("the guard reads every Playwright config at the root and every file under tests/e2e, nested too", () => {
    const d = mkdtempSync(join(tmpdir(), "lendloop-guard-"));
    try {
      mkdirSync(join(d, "tests/e2e/nested/deeper"), { recursive: true });
      writeFileSync(join(d, "package.json"), "{}");
      writeFileSync(join(d, "tests/test-stack.ts"), "");
      writeFileSync(join(d, "playwright.config.ts"), "use: { baseURL },\n");
      writeFileSync(join(d, "playwright.ci.config.mjs"), "use: { trace: 'on' },\n");
      writeFileSync(join(d, "tests/e2e/nested/deeper/x.spec.ts"), "test.use({ video: 'on' });\n");
      expect(recordingLines(d)).toEqual(["playwright.ci.config.mjs: use: { trace: 'on' },", "tests/e2e/nested/deeper/x.spec.ts: test.use({ video: 'on' });"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it.each([
    ["a project-level option", "  projects: [{ name: 'x', use: { video: 'on' } }],"],
    ["a quoted key", `test.use({ "trace": "on" });`],
    ["a single-quoted key", `use: { 'screenshot': 'only-on-failure' },`],
    ["recordVideo", "const c = await browser.newContext({ recordVideo: { dir: 'v' } });"],
    ["recordHar", "browser.newContext({ recordHar: { path: 'h.har' } })"],
    ["a shorthand key", "const trace = 'on';\nexport default defineConfig({ use: { trace } });"],
    ["a shorthand key over lines", "use: {\n  baseURL,\n  video\n},"],
    ["tracing.start", "await context.tracing.start({ screenshots: true });"],
    ["tracing.startChunk", "await context.tracing.startChunk();"],
    ["routeFromHAR", "await page.routeFromHAR('h.har', { update: true });"],
    ["--trace", `"test:e2e": "playwright test --trace on",`],
    ["--ui", `"test:ui": "playwright test --ui",`],
    ["--ui-port", `"test:ui": "playwright test --ui-port=0",`],
  ])("the guard finds %s", (_form, text) => {
    expect(recordingIn(text)).not.toEqual([]);
  });

  it("the guard passes what records nothing", () => {
    for (const text of [`await page.screenshot({ path: "x.png" });`, `const traceId = "t";`, `headers: { "x-trace-probe": "1" }`, `{ method: "TRACE" }`])
      expect(recordingIn(text), text).toEqual([]);
  });

  // A kept trace is a 0644 zip holding session cookies: its directory is 0700, made so after Playwright clears it.
  // playwright/.auth holds the saved sessions (storageState writes them 0644) and TOTP secrets: private too, files included,
  // however an earlier run or checkout left them.
  it("global setup makes Playwright's output directories and playwright/.auth private (0700, files 0600), creating or tightening them", () => {
    const d = mkdtempSync(join(tmpdir(), "lendloop-output-"));
    try {
      const loose = join(d, "test-results");
      mkdirSync(loose, { mode: 0o755 });
      chmodSync(loose, 0o755);
      writeFileSync(join(loose, "lender.json"), "{}", { mode: 0o644 });
      chmodSync(join(loose, "lender.json"), 0o644);
      const fresh = join(d, "other", "test-results");
      privateOutputDirs([loose, fresh, loose]);
      expect([loose, fresh].map((p) => statSync(p).mode & 0o777)).toEqual([0o700, 0o700]);
      expect(statSync(join(loose, "lender.json")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
    const setup = read("tests/e2e/global-setup.ts");
    // First thing in global setup, which runs after Playwright removes the output directories and before any test. The
    // html and blob reporters' folders too: a report copies kept traces into them, and an earlier run may have left one.
    expect(setup).toMatch(
      /^export default async function globalSetup\(config: FullConfig\): Promise<void> \{\n {2}privateOutputDirs\(\[\.\.\.config\.projects\.map\(\(p\) => p\.outputDir\), "playwright-report", "blob-report", AUTH_DIR\]\);/m,
    );
    expect(setup).not.toMatch(/mkdirSync\(AUTH_DIR/);
  });

  // Only regular files are set to 0600: a subdirectory set so could no longer be listed, and chmod follows a symlink, so a
  // link in the directory would change its target, which may be anywhere.
  it("privateOutputDirs leaves subdirectories and symlink targets alone", () => {
    const d = mkdtempSync(join(tmpdir(), "lendloop-output-"));
    try {
      const dir = join(d, "test-results");
      mkdirSync(join(dir, "a-test"), { recursive: true });
      chmodSync(join(dir, "a-test"), 0o755);
      writeFileSync(join(d, "outside.txt"), "x");
      chmodSync(join(d, "outside.txt"), 0o644);
      symlinkSync(join(d, "outside.txt"), join(dir, "link"));
      privateOutputDirs([dir]);
      expect(statSync(join(dir, "a-test")).mode & 0o777).toBe(0o755);
      expect(statSync(join(d, "outside.txt")).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // The reporters remove and recreate their folders as they write (onEnd, after global setup), and storageState writes
  // files 0644 under the default umask: the config sets umask 077, so every directory and file the run writes is private.
  it("the Playwright config sets umask 077 before anything is written", () => {
    expect(read("playwright.config.ts")).toMatch(/^process\.umask\(0o077\);\n(\/\/.*\n)*loadTestStack\(\);/m);
  });

  // A later loosening (a chmod by hand, a checkout, a change that writes with a looser mode) shows on the next unit run.
  // Skipped where no E2E run has made the directory (CI).
  const authDir = fileURLToPath(new URL("../../playwright/.auth", import.meta.url));
  it.skipIf(!existsSync(authDir))("playwright/.auth, where a run left it, is 0700 with every file 0600", () => {
    expect(read("tests/e2e/harness.ts")).toContain('export const AUTH_DIR = "playwright/.auth";');
    const dir = authDir;
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const loose = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && (statSync(join(dir, f.name)).mode & 0o777) !== 0o600);
    expect(loose.map((f) => f.name)).toEqual([]);
  });

  it("Playwright's webServer builds with NEXT_DIST_DIR=.next-e2e and never reuses a server already on port 3000", () => {
    const config = read("playwright.config.ts");
    expect(config).toContain("NEXT_DIST_DIR: TEST_STACK.distDir");
    expect(TEST_STACK.distDir).toBe(".next-e2e");
    expect(config).toMatch(/reuseExistingServer: false/);
  });

  it("the specs read the build's manifest from TEST_STACK.distDir, never a literal .next/", () => {
    expect(read("tests/e2e/flows.spec.ts")).toContain("${TEST_STACK.distDir}/server/server-reference-manifest.json");
    for (const f of readdirSync(new URL("../e2e", import.meta.url))) expect(read(`tests/e2e/${f}`), f).not.toMatch(/["'`]\.next\//);
  });

  it("next.config.ts maps NEXT_DIST_DIR to distDir, defaulting to .next", async () => {
    vi.stubEnv("NEXT_DIST_DIR", ".next-e2e");
    vi.resetModules();
    expect((await import("../../next.config")).default.distDir).toBe(".next-e2e");
    vi.unstubAllEnvs();
    delete process.env.NEXT_DIST_DIR;
    vi.resetModules();
    expect((await import("../../next.config")).default.distDir).toBe(".next");
  });

  it("build cleans the standalone env copy in whichever dist dir it built", () => {
    const { scripts } = JSON.parse(read("package.json"));
    expect(scripts.build).toBe('next build && rm -f "${NEXT_DIST_DIR:-.next}"/standalone/.env*');
  });

  it(".next-e2e and secrets-test stay out of git, the app image and lint", () => {
    expect(read(".gitignore").split("\n")).toEqual(expect.arrayContaining(["/.next-e2e/", "/secrets-test/"]));
    expect(read(".dockerignore").split("\n")).toEqual(expect.arrayContaining([".next-e2e", "secrets-test"]));
    expect(read("eslint.config.mjs")).toContain('".next-e2e/**"');
  });
});

describe("testStackDown: the stack must answer, before Playwright builds or lists anything", () => {
  it("names each URL that does not answer, and scripts/test-stack.sh up", () => {
    const down = testStackDown({ CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9", LENDLOOP_N8N_URL: "http://127.0.0.1:9" });
    expect(down).toBe("the test stack does not answer at http://127.0.0.1:9/version http://127.0.0.1:9/healthz; run scripts/test-stack.sh up");
  });
});

// automation.spec.ts adds a cleanup failure to the test's own error. V8 formats `stack` lazily, from the message as it is
// at the first read, so the line must be added once, whether or not anything read the stack before.
describe("appendToError", () => {
  it.each([
    ["unread", false],
    ["already read", true],
  ])("adds the line once to the message and once to the stack (stack %s)", (_case, readFirst) => {
    const e = new Error("boom");
    if (readFirst) void e.stack;
    appendToError(e, "Also: the loan is left open");
    expect(e.message).toBe("boom\nAlso: the loan is left open");
    expect(e.stack!.split("\n").slice(0, 2)).toEqual(["Error: boom", "Also: the loan is left open"]);
    expect(e.stack!.match(/Also:/g)).toHaveLength(1);
    expect(e.stack).toContain("test-stack.test.ts"); // the frames are kept
  });
});
