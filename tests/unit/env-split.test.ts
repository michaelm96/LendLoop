// @vitest-environment node
// ASVS 13.3.2, 15.2.5, 11.1.1: compose's secrets live in secrets/compose.env and the Convex admin key in
// secrets/convex-admin.env, never in a file Next.js loads, and the HMAC keys leave the host once setup has installed them.
// The scripts run for real by bash in a temp copy of the repo layout, with stub docker, curl and npx first on PATH that
// record every call. No real container, key or Convex deployment is touched, and no value is printed.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_STACK, testStackProblem } from "../test-stack";

const REPO = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, REPO), "utf8");
const SCRIPTS = ["gen-secrets.sh", "gen-automation-keys.sh", "setup-automation.sh", "convex.sh", "migrate-env-split.sh", "compose", "test-stack.sh"];

// Every name whose value is a compose secret, an HMAC key or the Convex admin key.
const COMPOSE_NAMES = ["INSTANCE_NAME", "INSTANCE_SECRET", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN", "POSTGRES_PASSWORD", "POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH"];
const SECRET_NAMES = [...COMPOSE_NAMES, "CONVEX_SELF_HOSTED_ADMIN_KEY", "LENDLOOP_C2N_KEY", "LENDLOOP_N2C_KEY"];
// The env files Next.js loads in development and production: .env, .env.local, .env.development*, .env.production*.
const nextLoads = (name: string) => /^\.env(\.local)?$|^\.env\.(development|production)/.test(name);
const namesIn = (text: string) => SECRET_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(text));
// Every name a file in the temp repo's root that Next.js loads holds, file by file.
const nextLoaded = (d: string) => Object.fromEntries(readdirSync(d).filter(nextLoads).map((f) => [f, namesIn(readFileSync(join(d, f), "utf8"))]));
const mode = (path: string) => statSync(path).mode & 0o777;
const HEX = (c: string) => c.repeat(64);

const settings = JSON.stringify({ data: { userManagement: { showSetupOnFirstLoad: false } } });
const STUBS: Record<string, string> = {
  // Mailpit's hash for gen-secrets.sh; n8n running; each credentials file setup copies in, kept for the test to read;
  // `compose config` prints the env file it would read, so a migration that changes a value changes the fingerprint.
  // Each call's compose target goes to its own record ($COMPOSEENV), so the calls list keeps one line per call. Knobs:
  // UP_EXIT (`compose up -d --wait` fails), CONFIG_DIFF (the new file resolves another configuration), PS_TAIL (`ps`
  // prints that many more lines after n8n, past a pipe's buffer), PS_NO_N8N (n8n alone is not running). A plain
  // `compose config` reads COMPOSE_ENV_FILES when it is set, as compose does.
  docker: `#!/bin/bash
echo "docker $*" >> "$REC"
echo "$COMPOSE_PROJECT_NAME $COMPOSE_FILE $COMPOSE_ENV_FILES" >> "$COMPOSEENV"
case "$*" in
  "run --rm -i --network none caddy@sha256:"*) cat >/dev/null; printf '$2a$10$%s\\n' "$(printf 'x%.0s' {1..53})" ;;
  "compose up -d --wait") echo " Container lendloop-test-n8n-1 Healthy "; exit "$UP_EXIT" ;;
  "compose ps --status running --services") printf '%s\\n' convex-backend convex-dashboard n8n-postgres $([ -n "$PS_NO_N8N" ] || echo n8n) n8n-runners n8n-proxy mailpit mailpit-proxy; [ -z "$PS_TAIL" ] || seq "$PS_TAIL" ;;
  "volume inspect -f {{.CreatedAt}} "*) echo "2026-12-06T00:00:00Z" ;;
  "compose exec -T convex-backend ./generate_admin_key.sh") printf 'Admin key:\\nmade-up-test-admin-key\\n' ;;
  "compose cp "*" n8n:/tmp/lendloop-credentials.json") cat "$3" >> "$CREDS" ;;
  "compose --env-file "*" config") [ -z "$SLEEP_MARK" ] || { : > "$SLEEP_MARK"; sleep 5; }; [ "$CONFIG_EXIT" = 0 ] || exit 1; cat "$3"; [ -z "$CONFIG_DIFF" ] || echo changed ;;
  "compose config") cat "\${COMPOSE_ENV_FILES:-.env}" ;;
esac
`,
  // The real grep, unless SLEEP_GREP is set: then the copy of .env.local without the admin key (mktemp's
  // .env.local.XXXXXX) waits, so a test can interrupt the script while that temp file exists.
  grep: `#!/bin/bash
if [ -n "$SLEEP_GREP" ] && [ "$1" = -vE ]; then : > "$SLEEP_GREP"; sleep 5; fi
PATH=/usr/bin:/bin exec grep "$@"
`,
  curl: `#!/bin/bash
echo "curl $*" >> "$REC"
case "$*" in
  *"/rest/settings"*) [ "$OWNER" = 1 ] && printf '%s' '${settings}' ;;
  *"%{http_code}"*) printf '%s' "$HTTP_CODE" ;;
esac
`,
  // \`npx convex env set NAME\` records NAME=<stdin>; every call records which admin key and URL it was handed.
  npx: `#!/bin/bash
echo "npx $*" >> "$REC"
echo "url=$CONVEX_SELF_HOSTED_URL key=$CONVEX_SELF_HOSTED_ADMIN_KEY" >> "$NPXENV"
if [ "$1 $2 $3" = "convex env set" ]; then printf '%s=%s\\n' "$4" "$(cat)" >> "$CONVEX_ENV"; fi
exit "$NPX_EXIT"
`,
  // The real tools unless a knob is set: NO_SLEEP skips setup-automation's waits, MV_EXIT fails every mv.
  sleep: `#!/bin/bash
[ -z "$NO_SLEEP" ] || exit 0
PATH=/usr/bin:/bin exec sleep "$@"
`,
  mv: `#!/bin/bash
[ -z "$MV_EXIT" ] || exit "$MV_EXIT"
PATH=/usr/bin:/bin exec mv "$@"
`,
};

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

// A temp copy of the repo layout: the scripts, the compose file and the .env.local example, stubs in bin/.
function repo(files: Record<string, [body: string, mode: number]> = {}) {
  const d = mkdtempSync(join(tmpdir(), "lendloop-env-split-"));
  dirs.push(d);
  for (const sub of ["scripts", "bin"]) mkdirSync(join(d, sub));
  for (const s of SCRIPTS) if (existsSync(new URL(`scripts/${s}`, REPO))) copyFileSync(new URL(`scripts/${s}`, REPO), join(d, "scripts", s));
  for (const f of ["docker-compose.yml", ".env.local.example"]) copyFileSync(new URL(f, REPO), join(d, f));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(d, "bin", name), body);
    chmodSync(join(d, "bin", name), 0o755);
  }
  for (const [path, [body, m]] of Object.entries(files)) {
    mkdirSync(join(d, path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(join(d, path), body);
    chmodSync(join(d, path), m);
  }
  return d;
}
const RECORDS = ["calls.txt", "creds.json", "convex-env.txt", "npx-env.txt", "compose-env.txt"]; // what the stubs write, per run
const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const runEnv = (d: string, env: Record<string, string>): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  PATH: `${join(d, "bin")}:/usr/bin:/bin`,
  HOME: d,
  REC: join(d, "calls.txt"),
  CREDS: join(d, "creds.json"),
  CONVEX_ENV: join(d, "convex-env.txt"),
  NPXENV: join(d, "npx-env.txt"),
  COMPOSEENV: join(d, "compose-env.txt"),
  OWNER: "1",
  CONFIG_EXIT: "0",
  UP_EXIT: "0",
  HTTP_CODE: "401",
  NPX_EXIT: "0",
  ...env,
});
function run(d: string, script: string, args: string[] = [], env: Record<string, string> = {}) {
  for (const f of RECORDS) writeFileSync(join(d, f), "");
  const r = spawnSync("/bin/bash", [join(d, "scripts", script), ...args], { cwd: d, encoding: "utf8", timeout: 60_000, env: runEnv(d, env) });
  return { status: r.status, out: r.stdout + r.stderr, stderr: r.stderr, calls: lines(join(d, "calls.txt")) };
}
// What setup installed: the Convex env it set, and the hmacSecret of each n8n credential it imported.
function installed(d: string) {
  const convex = Object.fromEntries(lines(join(d, "convex-env.txt")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const creds = readFileSync(join(d, "creds.json"), "utf8");
  const n8n = (id: string) => new RegExp(`"id": "${id}".*?"hmacSecret": "([0-9a-f]*)"`).exec(creds)?.[1];
  return { c2n: convex.LENDLOOP_C2N_KEY, n2c: convex.LENDLOOP_N2C_KEY, n8nC2n: n8n("lendloopCredC2N1"), n8nN2c: n8n("lendloopCredN2C1") };
}

// A dev stack after gen-secrets.sh and gen-automation-keys.sh, with made-up keys of the right shape.
const COMPOSE_ENV = [
  "INSTANCE_NAME=lendloop",
  `INSTANCE_SECRET=${HEX("1")}`,
  `MAILPIT_UI_PASSWORD=${"6".repeat(48)}`,
  "LENDLOOP_C6_LAYOUT=c6",
  "LENDLOOP_SECRET_FILES=c6b",
].join("\n");
const KEYS = [`LENDLOOP_C2N_KEY=${HEX("a")}`, `LENDLOOP_N2C_KEY=${HEX("b")}`, "LENDLOOP_C2N_KEY_ID=c2n-1", "LENDLOOP_N2C_KEY_ID=n2c-1"].join("\n");
const ADMIN = "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=made-up-admin-key\n";
// The admin assertion key (7.4.2) in the Next server's env file: .env.local on the dev stack, compose.env on the test stack.
const AKEY = (c: string) => `ADMIN_ASSERTION_KEY=${HEX(c)}`;
const ENV_LOCAL = `CLERK_SECRET_KEY=sk_test_x\n${AKEY("c")}\n`;

describe("no compose secret or admin key in any file Next.js loads (13.3.2, 15.2.5)", () => {
  it("no compose secret name appears in any file Next.js loads", () => {
    // The committed examples, then the files gen-secrets.sh and gen-automation-keys.sh write on a fresh checkout.
    const committed = execFileSync("git", ["ls-files", ".env*"], { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean);
    expect(committed).toContain(".env.local.example");
    for (const f of committed) expect(namesIn(read(f)), f).toEqual([]);
    const d = repo();
    const env = { LENDLOOP_SECRETS_DIR: "secrets", LENDLOOP_ENV_FILE: "secrets/compose.env" };
    expect(run(d, "gen-secrets.sh", [], env).status).toBe(0);
    expect(run(d, "gen-automation-keys.sh", [], env).status).toBe(0);
    expect(nextLoaded(d)).toEqual({ ".env.local": [] }); // no root .env at all
    // Control: the values exist, in the file Next.js never loads.
    expect(namesIn(readFileSync(join(d, "secrets/compose.env"), "utf8")).sort()).toEqual([...COMPOSE_NAMES, "LENDLOOP_C2N_KEY", "LENDLOOP_N2C_KEY"].sort());
    expect(namesIn(readFileSync(join(d, "secrets/convex-admin.env"), "utf8"))).toEqual(["CONVEX_SELF_HOSTED_ADMIN_KEY"]);
  });

  it("the test stack's .env.test.local, which every test process and the E2E server load, names no secret", () => {
    const script = read("scripts/test-stack.sh");
    const block = /want=\$\(printf '%s\\n' \\\n([\s\S]*?)\)\n/.exec(script)?.[1];
    expect(block).toContain("LENDLOOP_SECRETS_DIR=$LENDLOOP_SECRETS_DIR");
    expect(namesIn(block!)).toEqual([]);
  });
});

describe("scripts/gen-secrets.sh on the split layout", () => {
  it("gen-secrets writes secrets/compose.env and secrets/convex-admin.env at mode 600", () => {
    const d = repo();
    const r = run(d, "gen-secrets.sh");
    expect(r.status).toBe(0);
    expect(mode(join(d, "secrets"))).toBe(0o700);
    expect(mode(join(d, "secrets/compose.env"))).toBe(0o600);
    expect(mode(join(d, "secrets/convex-admin.env"))).toBe(0o600);
    expect(mode(join(d, ".env.local"))).toBe(0o600);
    expect(lines(join(d, "secrets/compose.env")).map((l) => l.split("=")[0])).toEqual([...COMPOSE_NAMES, "LENDLOOP_C6_LAYOUT", "LENDLOOP_SECRET_FILES"]);
    // The URL of the dev Convex, and an empty key for the operator to fill in (README §2); the CLI refuses it until then.
    expect(readFileSync(join(d, "secrets/convex-admin.env"), "utf8")).toBe("CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=\n");
    // The example, with a fresh ADMIN_ASSERTION_KEY in place of its empty line.
    const local = readFileSync(join(d, ".env.local"), "utf8");
    const key = /^ADMIN_ASSERTION_KEY=([0-9a-f]{64})$/m.exec(local)?.[1];
    expect(key).toBeDefined();
    expect(local).toBe(read(".env.local.example").replace(/^ADMIN_ASSERTION_KEY=\n/m, "") + `ADMIN_ASSERTION_KEY=${key}\n`);
    expect(r.out).not.toContain(key!);
    expect(existsSync(join(d, ".env"))).toBe(false);
    for (const l of lines(join(d, "secrets/compose.env")).slice(1, -2)) expect(r.out).not.toContain(l.slice(l.indexOf("=") + 1));
    const again = run(d, "gen-secrets.sh");
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("refusing to overwrite secrets/compose.env");
  });

  it("on the test layout writes secrets-test/compose.env only: no admin file with the dev URL, no .env.local", () => {
    const d = repo();
    const r = run(d, "gen-secrets.sh", [], { LENDLOOP_SECRETS_DIR: "secrets-test", LENDLOOP_ENV_FILE: "secrets-test/compose.env" });
    expect(r.status).toBe(0);
    expect(mode(join(d, "secrets-test/compose.env"))).toBe(0o600);
    expect(existsSync(join(d, "secrets-test/convex-admin.env"))).toBe(false);
    expect(existsSync(join(d, ".env.local"))).toBe(false);
  });

  it("refuses a fresh run aimed at a root .env, which Next.js loads: writes nothing, prints no value, names secrets/compose.env", () => {
    const d = repo();
    const r = run(d, "gen-secrets.sh", [], { LENDLOOP_ENV_FILE: ".env" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("secrets/compose.env");
    expect(existsSync(join(d, ".env"))).toBe(false);
    expect(existsSync(join(d, "secrets"))).toBe(false);
    expect(r.out).not.toMatch(/[0-9a-f]{32}/);
  });

  // A root .env is a stack set up before the split: a fresh secrets/ beside it would give the stack two sets of keys, and
  // the old ones would stay where Next.js loads them.
  it.each([
    ["no secrets/", {}],
    ["an empty secrets/", { "secrets/.keep": ["", 0o600] as [string, number] }],
  ])("refuses a fresh run while a root .env exists (%s): writes nothing under secrets/, prints no value, names the migration", (_what, extra) => {
    const old = `INSTANCE_NAME=lendloop\nINSTANCE_SECRET=${HEX("1")}\n`;
    const d = repo({ ".env": [old, 0o600], ...extra });
    const before = existsSync(join(d, "secrets")) ? readdirSync(join(d, "secrets")) : null;
    const r = run(d, "gen-secrets.sh");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("a root .env exists: this stack predates the secrets split; run scripts/migrate-env-split.sh --yes (README §1)");
    expect(existsSync(join(d, "secrets")) ? readdirSync(join(d, "secrets")) : null).toEqual(before);
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(old);
    expect(existsSync(join(d, ".env.local"))).toBe(false);
    expect(r.out).not.toContain(HEX("1"));
    expect(r.out).not.toMatch(/[0-9a-f]{32}/);
  });

  it("still takes --add-missing on an existing pre-split .env (the upgrade path)", () => {
    const old = ["INSTANCE_NAME=lendloop", `INSTANCE_SECRET=${HEX("1")}`, `N8N_ENCRYPTION_KEY=${HEX("2")}`, `N8N_RUNNERS_AUTH_TOKEN=${HEX("3")}`, `POSTGRES_PASSWORD=${HEX("4")}`, `POSTGRES_SUPERUSER_PASSWORD=${HEX("5")}`, "LENDLOOP_C6_LAYOUT=c6"];
    const d = repo({ ".env": [`${old.join("\n")}\n`, 0o600] });
    const r = run(d, "gen-secrets.sh", ["--add-missing"], { LENDLOOP_ENV_FILE: ".env" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, ".env"), "utf8")).toContain("MAILPIT_UI_PASSWORD=");
  });

  it.each([
    ["an env file outside its secrets directory", { LENDLOOP_ENV_FILE: "secrets-test/compose.env" }],
    ["a .env.* file other than the legacy .env", { LENDLOOP_ENV_FILE: ".env.test" }],
    ["a path out of the repo", { LENDLOOP_ENV_FILE: "../compose.env" }],
  ])("refuses %s and writes nothing", (_what, env) => {
    const d = repo();
    const r = run(d, "gen-secrets.sh", [], env);
    expect(r.status).toBe(2);
    expect(readdirSync(d).sort()).toEqual(["bin", "calls.txt", "compose-env.txt", "convex-env.txt", "creds.json", "docker-compose.yml", ".env.local.example", "npx-env.txt", "scripts"].sort());
  });
});

describe("the HMAC keys leave the host once setup has installed them (11.1.1)", () => {
  const dev = () => repo({ "secrets/compose.env": [`${COMPOSE_ENV}\n${KEYS}\n`, 0o600], "secrets/convex-admin.env": [ADMIN, 0o600], ".env.local": [ENV_LOCAL, 0o600] });

  it("setup-automation removes the HMAC keys from the host after installing them on the dev stack, and keeps them on the test stack", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh");
    expect(r.status).toBe(0);
    expect(installed(d)).toEqual({ c2n: HEX("a"), n2c: HEX("b"), n8nC2n: HEX("a"), n8nN2c: HEX("b") });
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n`); // every other line as it was
    expect(mode(join(d, "secrets/compose.env"))).toBe(0o600);
    expect(r.out).not.toContain(HEX("a"));

    const t = repo({ "secrets-test/compose.env": [`${COMPOSE_ENV}\n${AKEY("d")}\n${KEYS}\n`, 0o600], "secrets-test/convex-admin.env": [ADMIN.replace("3210", "13210"), 0o600] });
    const kept = run(t, "setup-automation.sh", [], { LENDLOOP_ENV_FILE: "secrets-test/compose.env", LENDLOOP_SECRETS_DIR: "secrets-test", LENDLOOP_KEEP_HMAC_KEYS: "1" });
    expect(kept.status).toBe(0);
    expect(installed(t)).toEqual({ c2n: HEX("a"), n2c: HEX("b"), n8nC2n: HEX("a"), n8nN2c: HEX("b") });
    expect(readFileSync(join(t, "secrets-test/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n${AKEY("d")}\n${KEYS}\n`); // the integration helpers sign with them
    expect(lines(join(t, "npx-env.txt"))[0]).toBe("url=http://127.0.0.1:13210 key=made-up-admin-key"); // the test stack's Convex
  });

  it("re-running setup on the dev stack with no keys on the host generates a fresh pair and installs it on both sides in the same run", () => {
    const d = dev();
    expect(run(d, "setup-automation.sh").status).toBe(0); // installs a…/b…, then removes them from the host
    const second = run(d, "setup-automation.sh");
    expect(second.status).toBe(0);
    const fresh = installed(d);
    expect(fresh.c2n).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh.n2c).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh.c2n).not.toBe(fresh.n2c);
    expect([fresh.c2n, fresh.n2c]).not.toContain(HEX("a")); // neither side is left on the old pair
    expect([fresh.c2n, fresh.n2c]).not.toContain(HEX("b"));
    expect(fresh.n8nC2n).toBe(fresh.c2n); // both sides hold the same new key, direction by direction
    expect(fresh.n8nN2c).toBe(fresh.n2c);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n`); // and the host holds none
    expect(second.out).not.toContain(fresh.c2n);
    const third = run(d, "setup-automation.sh"); // each re-provisioning is a new pair
    expect(third.status).toBe(0);
    expect(installed(d).c2n).not.toBe(fresh.c2n);
  });

  it("generates no key while n8n has no owner: the refusal changes nothing", () => {
    const d = repo({ "secrets/compose.env": [`${COMPOSE_ENV}\n`, 0o600], "secrets/convex-admin.env": [ADMIN, 0o600] });
    const r = run(d, "setup-automation.sh", [], { OWNER: "0" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("n8n has no owner account yet");
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n`);
    expect(r.calls.filter((c) => c.startsWith("npx"))).toEqual([]);
  });

  // A failed run keeps the keys on the host, byte for byte, so the next run installs the same pair: n8n or Convex may
  // already hold them.
  it.each<[string, Record<string, string>, number, string]>([
    ["the webhook never answers 401 (404 for 60 s)", { HTTP_CODE: "404", NO_SLEEP: "1" }, 1, "did not answer an unsigned POST with 401"],
    ["the Convex CLI fails (npx exits 97)", { NPX_EXIT: "97" }, 97, ""],
  ])("a failed run keeps the keys in secrets/compose.env: %s", (_what, knobs, status, message) => {
    const d = dev();
    const r = run(d, "setup-automation.sh", [], knobs);
    expect(r.status).toBe(status);
    expect(r.stderr).toContain(message);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n${KEYS}\n`);
    expect(mode(join(d, "secrets/compose.env"))).toBe(0o600);
    expect(r.out).not.toContain(HEX("a"));
  });

  // `ps | grep -q` under pipefail: grep exits at the first match, and ps, still writing, dies of SIGPIPE, failing the
  // pipeline. With more output than a pipe holds after n8n, that happens every time, not once in a hundred runs.
  // n8n-postgres and n8n-runners still running are not n8n: the match is the whole line.
  it("refuses when n8n is not running, though services whose names contain n8n are, before any other call", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh", [], { PS_NO_N8N: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("n8n is not running");
    expect(r.calls).toEqual(["docker compose ps --status running --services"]);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n${KEYS}\n`);
  });

  it("finds n8n running however much `docker compose ps` prints after it", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh", [], { PS_TAIL: "50000" });
    expect(r.stderr).not.toContain("n8n is not running");
    expect(r.status).toBe(0);
  });

  it("refuses an env file that isn't a secrets*/compose.env, before any call", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh", [], { LENDLOOP_ENV_FILE: ".env.test" });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });
});

describe("ADMIN_ASSERTION_KEY (7.4.2): in the Next server's env file and the Convex env, never NEXT_PUBLIC_", () => {
  const stack = (local?: string) =>
    repo({ "secrets/compose.env": [`${COMPOSE_ENV}\n${KEYS}\n`, 0o600], "secrets/convex-admin.env": [ADMIN, 0o600], ...(local === undefined ? {} : { ".env.local": [local, 0o600] as [string, number] }) });
  const keyIn = (path: string) => /^ADMIN_ASSERTION_KEY=([0-9a-f]{64})$/m.exec(readFileSync(path, "utf8"))?.[1];

  it("setup-automation installs the dev stack's key from .env.local in the Convex env, on stdin, and leaves it in .env.local", () => {
    const d = stack(ENV_LOCAL);
    const r = run(d, "setup-automation.sh");
    expect(r.status, r.stderr).toBe(0);
    expect(lines(join(d, "convex-env.txt"))).toContain(AKEY("c"));
    expect(r.calls).toContain("npx convex env set ADMIN_ASSERTION_KEY"); // the value never in argv
    expect(r.out).not.toContain(HEX("c"));
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(ENV_LOCAL);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).not.toContain("ADMIN_ASSERTION_KEY");
  });

  it.each([
    ["no .env.local", undefined],
    ["no key in .env.local", "CLERK_SECRET_KEY=sk_test_x\n"],
    ["an empty key", "ADMIN_ASSERTION_KEY=\n"],
    ["a key that is not 64 lowercase hex", `ADMIN_ASSERTION_KEY=${"C".repeat(64)}\n`],
  ])("setup-automation refuses with %s, before any Convex call, naming gen-secrets.sh --add-missing", (_what, local) => {
    const d = stack(local);
    const r = run(d, "setup-automation.sh");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env.local has no ADMIN_ASSERTION_KEY of 64 lowercase hex: run bash scripts/gen-secrets.sh --add-missing");
    expect(r.calls.filter((c) => c.startsWith("npx"))).toEqual([]);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n${KEYS}\n`);
  });

  it("gen-secrets --add-missing adds a key to an existing .env.local that lacks one or holds an empty or malformed one, keeps the rest, and keeps a good key", () => {
    // A split dev stack set up before the key existed (the owner's): every own key, the layout markers.
    const old = ["INSTANCE_NAME=lendloop", `INSTANCE_SECRET=${HEX("1")}`, `N8N_ENCRYPTION_KEY=${HEX("2")}`, `N8N_RUNNERS_AUTH_TOKEN=${HEX("3")}`, `POSTGRES_PASSWORD=${HEX("4")}`, `POSTGRES_SUPERUSER_PASSWORD=${HEX("5")}`, "LENDLOOP_C6_LAYOUT=c6", "LENDLOOP_SECRET_FILES=c6b"];
    for (const before of ["CLERK_SECRET_KEY=sk_test_x\n", "CLERK_SECRET_KEY=sk_test_x\nADMIN_ASSERTION_KEY=\n", "export ADMIN_ASSERTION_KEY=short\nCLERK_SECRET_KEY=sk_test_x\n"]) {
      const d = repo({ "secrets/compose.env": [`${old.join("\n")}\n`, 0o600], ".env.local": [before, 0o600] });
      const r = run(d, "gen-secrets.sh", ["--add-missing"]);
      expect(r.status, r.stderr).toBe(0);
      const key = keyIn(join(d, ".env.local"));
      expect(key).toBeDefined();
      expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(`CLERK_SECRET_KEY=sk_test_x\nADMIN_ASSERTION_KEY=${key}\n`);
      expect(mode(join(d, ".env.local"))).toBe(0o600);
      expect(r.out).not.toContain(key!);
      expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).not.toContain("ADMIN_ASSERTION_KEY"); // the dev key lives in .env.local only
      expect(run(d, "gen-secrets.sh", ["--add-missing"]).status).toBe(0);
      expect(keyIn(join(d, ".env.local"))).toBe(key); // a second run keeps it
    }
  });

  it("on the test layout gen-secrets puts the key in secrets-test/compose.env, not .env.local", () => {
    const d = repo({ ".env.local": [ENV_LOCAL, 0o600] });
    const r = run(d, "gen-secrets.sh", [], { LENDLOOP_SECRETS_DIR: "secrets-test", LENDLOOP_ENV_FILE: "secrets-test/compose.env" });
    expect(r.status, r.stderr).toBe(0);
    expect(keyIn(join(d, "secrets-test/compose.env"))).toMatch(/^[0-9a-f]{64}$/);
    expect(keyIn(join(d, "secrets-test/compose.env"))).not.toBe(HEX("c"));
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(ENV_LOCAL);
  });

  it("no NEXT_PUBLIC_ name carries it, and in the app only the server-only minting module reads it", () => {
    const tracked = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => f && existsSync(new URL(f, REPO)) && !f.startsWith("node_modules/"));
    const texts = tracked.filter((f) => /\.(ts|tsx|js|mjs|json|ya?ml|sh|md|example)$/.test(f) || f.startsWith(".env")).map((f) => [f, read(f)] as const);
    expect(texts.filter(([, t]) => /NEXT_PUBLIC_\w*ASSERTION/.test(t)).map(([f]) => f)).toEqual([]);
    const readers = texts.filter(([f, t]) => /^(app|components|lib)\//.test(f) && /ADMIN_ASSERTION_KEY/.test(t)).map(([f]) => f);
    expect(readers).toEqual(["app/(signed-in)/admin/assert.ts"]);
    expect(read("app/(signed-in)/admin/assert.ts")).toMatch(/^import "server-only";/m);
  });
});

describe("every Convex CLI call takes the admin key from secrets/convex-admin.env (15.2.5)", () => {
  it("every script that runs npx convex loads secrets/convex-admin.env", () => {
    const scripts = readdirSync(new URL("scripts/", REPO)).filter((f) => f.endsWith(".sh"));
    const runners = scripts.filter((f) => /\bnpx convex\b/.test(read(`scripts/${f}`).replace(/^\s*#.*$/gm, "")));
    expect(runners).toEqual(["convex.sh"]);
    expect(read("scripts/convex.sh")).toContain("convex-admin.env");
    // The scripts that need the CLI go through it.
    for (const f of ["setup-automation.sh", "test-stack.sh"]) expect(read(`scripts/${f}`), f).toMatch(/bash scripts\/convex\.sh /);
    // So do the tests: no spawn of npx convex of their own, which would fall back to .env.local's key.
    const tests = ["tests/integration/helpers.ts", "tests/e2e/global-setup.ts", "tests/e2e/signout.spec.ts"];
    for (const f of tests) {
      expect(read(f), f).not.toMatch(/"npx",\s*\["convex"/);
      expect(read(f), f).toContain('"scripts/convex.sh"');
    }
  });

  const cli = (admin: string, m = 0o600, env: Record<string, string> = {}) => {
    const d = repo({ "secrets/convex-admin.env": [admin, m] });
    const r = run(d, "convex.sh", ["run", "x:y"], env);
    return { ...r, handed: lines(join(d, "npx-env.txt")) };
  };

  it("hands npx the file's URL and key over any already in the environment, stripping a CRLF line end", () => {
    const r = cli(ADMIN.replaceAll("\n", "\r\n"), 0o600, { CONVEX_SELF_HOSTED_ADMIN_KEY: "dev-key-from-the-shell", CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9" });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual(["npx convex run x:y"]);
    expect(r.handed).toEqual(["url=http://127.0.0.1:3210 key=made-up-admin-key"]);
    expect(r.out).not.toContain("made-up-admin-key");
  });

  it.each<[string, string, number, string]>([
    ["a missing file", "", -1, "no secrets/convex-admin.env"],
    ["a file other users can read", ADMIN, 0o644, "must be mode 600"],
    ["a `KEY: value` line", "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY: made-up-admin-key\n", 0o600, "one plain NAME=value line"],
    ["an export line", `export ${ADMIN}`, 0o600, "one plain NAME=value line"],
    ["another name", `${ADMIN}CLERK_SECRET_KEY=x\n`, 0o600, "one plain NAME=value line"],
    ["an empty key", "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=\n", 0o600, "CONVEX_SELF_HOSTED_ADMIN_KEY is empty"],
    ["no URL", "CONVEX_SELF_HOSTED_ADMIN_KEY=made-up-admin-key\n", 0o600, "CONVEX_SELF_HOSTED_URL"],
  ])("refuses %s, before npx runs", (_what, admin, m, message) => {
    const d = m === -1 ? repo() : repo({ "secrets/convex-admin.env": [admin, m] });
    const r = run(d, "convex.sh", ["run", "x:y"], { CONVEX_SELF_HOSTED_ADMIN_KEY: "dev-key-from-the-shell" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.calls).toEqual([]);
  });
});

describe("scripts/compose: every compose command on the dev stack reads secrets/compose.env", () => {
  it("passes the env file by absolute path and refuses a missing or readable-by-others one", () => {
    const d = repo({ "secrets/compose.env": [`${COMPOSE_ENV}\n`, 0o600] });
    const ok = run(d, "compose", ["ps"]);
    expect(ok.status).toBe(0);
    expect(ok.calls).toEqual([`docker compose --env-file ${join(realpathSync(d), "secrets/compose.env")} ps`]);
    chmodSync(join(d, "secrets/compose.env"), 0o644);
    const loose = run(d, "compose", ["ps"]);
    expect(loose.status).toBe(1);
    expect(loose.stderr).toContain("must be mode 600");
    expect(loose.calls).toEqual([]);
    const none = run(repo(), "compose", ["ps"]);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("scripts/gen-secrets.sh");
    expect(none.calls).toEqual([]);
  });
});

describe("scripts/migrate-env-split.sh: the owner's stack onto the split layout", () => {
  // The owner's stack today: compose's values in .env, the admin key beside the Clerk keys in .env.local.
  const OLD_ENV = `${COMPOSE_ENV}\n${KEYS}\n`;
  const OLD_LOCAL = `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_x\nCLERK_SECRET_KEY=sk_test_x\nNEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210\n${ADMIN}`;
  const owner = (env = OLD_ENV, extra: Record<string, [string, number]> = {}) =>
    repo({ ".env": [env, 0o600], ".env.local": [OLD_LOCAL, 0o600], "secrets/n8n-encryption-key": [HEX("2"), 0o644], ...extra });
  const changers = (calls: string[]) => calls.filter((c) => !/^docker compose (--env-file \S+ )?config$/.test(c));

  it.each([[[]], [["--ye"]]])("refuses without --yes (args %j), changing nothing", (args) => {
    const d = owner();
    const r = run(d, "migrate-env-split.sh", args);
    expect(r.status).toBe(2);
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(r.calls).toEqual([]);
  });

  it("backs up both files at 600, moves compose's values and the admin key out, removes .env, checks compose reads the same values, and recreates nothing", () => {
    const d = owner();
    const r = run(d, "migrate-env-split.sh", ["--yes"]);
    expect(r.status).toBe(0);
    const backups = readdirSync(join(d, "backups")).sort();
    expect(backups).toEqual([expect.stringMatching(/^env-split-\d{8}T\d{6}Z\.env$/), expect.stringMatching(/^env-split-\d{8}T\d{6}Z\.env\.local$/)]);
    expect(readFileSync(join(d, "backups", backups[0]), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, "backups", backups[1]), "utf8")).toBe(OLD_LOCAL);
    for (const b of backups) expect(mode(join(d, "backups", b)), b).toBe(0o600);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(OLD_ENV); // byte for byte: no value changes
    expect(readFileSync(join(d, "secrets/convex-admin.env"), "utf8")).toBe(ADMIN);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(OLD_LOCAL.replace(ADMIN, ""));
    for (const f of ["secrets/compose.env", "secrets/convex-admin.env", ".env.local"]) expect(mode(join(d, f)), f).toBe(0o600);
    expect(existsSync(join(d, ".env"))).toBe(false);
    expect(nextLoaded(d)).toEqual({ ".env.local": [] });
    expect(r.calls).toEqual(["docker compose config", `docker compose --env-file secrets/compose.env config`]);
    expect(changers(r.calls)).toEqual([]);
    for (const v of [HEX("1"), HEX("a"), "made-up-admin-key"]) expect(r.out).not.toContain(v);
  });

  it("puts everything back when compose can't read the new file, and says so", () => {
    const d = owner();
    const r = run(d, "migrate-env-split.sh", ["--yes"], { CONFIG_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("put back");
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(OLD_LOCAL);
    expect(existsSync(join(d, "secrets/compose.env"))).toBe(false);
    expect(existsSync(join(d, "secrets/convex-admin.env"))).toBe(false);
    expect(changers(r.calls)).toEqual([]);
  });

  it("puts everything back when .env.local holds the admin key in a form the move skips (export, `NAME: value`), which Next.js would still load", () => {
    const local = `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_x\nexport CONVEX_SELF_HOSTED_ADMIN_KEY=made-up-admin-key\n`;
    const d = owner(OLD_ENV, { ".env.local": [local, 0o600] });
    const r = run(d, "migrate-env-split.sh", ["--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env.local still names CONVEX_SELF_HOSTED_ADMIN_KEY");
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(local);
    expect(existsSync(join(d, "secrets/compose.env"))).toBe(false);
    expect(r.out).not.toContain("made-up-admin-key");
  });

  // A Ctrl-C (or a closed terminal) after .env is gone must not leave the stack with neither file: the signal goes to the
  // whole foreground process group, so the script and the stub `docker compose config` it waits on both get it.
  const tempCopies = (d: string) => readdirSync(d).filter((f) => f.startsWith(".env.local.") && f !== ".env.local.example"); // mktemp's
  const windows: [string, string, (d: string) => void][] = [
    ["while compose checks the new file", "SLEEP_MARK", (d) => expect(existsSync(join(d, ".env"))).toBe(false)], // .env is gone
    ["while .env.local's temp copy exists", "SLEEP_GREP", (d) => expect(tempCopies(d)).toHaveLength(1)],
  ];
  // Ctrl-C, kill, a closed terminal: each one the trap names.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  it.each(windows.flatMap(([when, hook, window]) => signals.map((signal) => [when, signal, hook, window] as const)))("puts everything back when interrupted %s by %s, leaving no temp file", async (_when, signal, hook, window) => {
    const d = owner();
    for (const f of RECORDS) writeFileSync(join(d, f), "");
    const mark = join(d, "stub-waiting");
    const child = spawn("/bin/bash", [join(d, "scripts/migrate-env-split.sh"), "--yes"], { cwd: d, detached: true, stdio: ["ignore", "pipe", "pipe"], env: runEnv(d, { [hook]: mark }) });
    let stderr = "";
    child.stderr.on("data", (b) => (stderr += b));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    for (let i = 0; i < 200 && !existsSync(mark); i++) await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(mark)).toBe(true);
    window(d);
    process.kill(-child.pid!, signal);
    expect(await exited).toBe(1);
    expect(stderr).toContain("put back");
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(OLD_LOCAL);
    expect(existsSync(join(d, "secrets/compose.env"))).toBe(false);
    expect(existsSync(join(d, "secrets/convex-admin.env"))).toBe(false);
    expect(tempCopies(d)).toEqual([]);
  }, 20_000);

  const putBack = (d: string) => {
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(OLD_LOCAL);
    expect(existsSync(join(d, "secrets/compose.env"))).toBe(false);
    expect(existsSync(join(d, "secrets/convex-admin.env"))).toBe(false);
    expect(tempCopies(d)).toEqual([]);
  };

  it("puts everything back when compose resolves another configuration from the new file, and says so", () => {
    const d = owner();
    const r = run(d, "migrate-env-split.sh", ["--yes"], { CONFIG_DIFF: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("compose resolves another configuration from secrets/compose.env; every file is put back");
    putBack(d);
    expect(changers(r.calls)).toEqual([]);
  });

  it("puts everything back when a step fails midway (mv exits 2), naming the line it stopped at", () => {
    const d = owner();
    const r = run(d, "migrate-env-split.sh", ["--yes"], { MV_EXIT: "2" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/stopped at line \d+; every file is put back/);
    putBack(d);
  });

  // An exported COMPOSE_ENV_FILES replaces .env for compose: the "before" fingerprint must still be .env's, or a stack
  // whose shell exports one would compare against the wrong file.
  it("fingerprints .env alone, ignoring an exported COMPOSE_ENV_FILES", () => {
    const d = owner(OLD_ENV, { "other.env": ["INSTANCE_NAME=other\n", 0o600] });
    const r = run(d, "migrate-env-split.sh", ["--yes"], { COMPOSE_ENV_FILES: "other.env" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(OLD_ENV);
  });

  it.each<[string, () => string, string]>([
    ["no .env", () => repo({ "secrets/compose.env": [OLD_ENV, 0o600] }), "no .env"],
    ["a stack split already", () => owner(OLD_ENV, { "secrets/compose.env": [OLD_ENV, 0o600] }), "secrets/compose.env exists"],
    [
      "a re-run after a split, naming the earlier run's backups",
      () => repo({ "secrets/compose.env": [OLD_ENV, 0o600], "backups/env-split-20261206T000000Z.env": [OLD_ENV, 0o600] }),
      "an earlier run's backups are in backups/",
    ],
    ["a stack not on C6b's layout", () => owner(OLD_ENV.replace("LENDLOOP_SECRET_FILES=c6b\n", "")), "C6b"],
    ["a COMPOSE_* line in .env, which only .env can set", () => owner(`COMPOSE_PROJECT_NAME=x\n${OLD_ENV}`), "COMPOSE_PROJECT_NAME"],
  ])("refuses %s before changing anything", (_what, make, message) => {
    const d = make();
    const files = () => readdirSync(d).filter((f) => !RECORDS.includes(f)).sort();
    const before = files();
    const r = run(d, "migrate-env-split.sh", ["--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(files()).toEqual(before);
    expect(changers(r.calls)).toEqual([]);
  });
});

describe("scripts/test-stack.sh up (U1): every call goes to the test stack, and a second up changes nothing", () => {
  // The Clerk keys the dev stack's .env.local shares (README §2): a publishable key encoding the Frontend API host.
  const HOST = "example.clerk.accounts.dev";
  const LOCAL = `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_${Buffer.from(`${HOST}$`).toString("base64")}\nCLERK_SECRET_KEY=sk_test_x\n`;
  // A fresh checkout: what up hashes (convex/, the lockfile, the workflows) and .env.local; no secrets-test/ yet.
  const checkout = () => repo({ ".env.local": [LOCAL, 0o600], "convex/x.ts": ["export {};\n", 0o644], "package-lock.json": ["{}\n", 0o644], "n8n/workflows/w.json": ["{}\n", 0o644] });
  // Every file up could write, with its text and modification time.
  const snapshot = (d: string) => {
    const out: Record<string, [string, number]> = {};
    const walk = (dir: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, f.name);
        const rel = relative(d, p);
        if (rel === "bin" || RECORDS.includes(rel)) continue;
        if (f.isDirectory()) walk(p);
        else out[rel] = [readFileSync(p, "utf8"), statSync(p).mtimeMs];
      }
    };
    walk(d);
    return out;
  };

  it("aims compose and the Convex CLI at lendloop-test, writes a .env.test.local the guard passes, keeps the HMAC keys, and a second up changes nothing", () => {
    const d = checkout();
    const r = run(d, "test-stack.sh", ["up"]);
    expect(r.status, r.stderr).toBe(0);
    // Every docker call (gen-secrets' Mailpit hash, up, ps, exec, setup's copies) went to the test project and its files.
    const targets = lines(join(d, "compose-env.txt"));
    expect(targets.length).toBeGreaterThan(5);
    expect(new Set(targets)).toEqual(new Set([`${TEST_STACK.project} ${TEST_STACK.composeFile} ${TEST_STACK.envFile}`]));
    // Every Convex CLI call (the issuer, the deploy, setup's six values) to the test Convex, with its own admin key.
    const handed = lines(join(d, "npx-env.txt"));
    expect(handed.length).toBe(8);
    expect(new Set(handed)).toEqual(new Set(["url=http://127.0.0.1:13210 key=made-up-test-admin-key"]));
    expect(r.calls.filter((c) => c.startsWith("npx"))).toEqual([
      "npx convex env set CLERK_JWT_ISSUER_DOMAIN",
      "npx convex deploy -y",
      ...["N8N_WEBHOOK_BASE_URL", "LENDLOOP_C2N_KEY", "LENDLOOP_N2C_KEY", "LENDLOOP_C2N_KEY_ID", "LENDLOOP_N2C_KEY_ID", "ADMIN_ASSERTION_KEY"].map((n) => `npx convex env set ${n}`),
    ]);
    // The test stack's own admin assertion key: in its compose.env (the E2E server's), the same in its Convex, never in .env.local.
    const testKey = /^ADMIN_ASSERTION_KEY=([0-9a-f]{64})$/m.exec(readFileSync(join(d, TEST_STACK.envFile), "utf8"))?.[1];
    expect(testKey).toBeDefined();
    expect(lines(join(d, "convex-env.txt"))).toContain(`ADMIN_ASSERTION_KEY=${testKey}`);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(LOCAL);
    expect(lines(join(d, "convex-env.txt"))[0]).toBe(`CLERK_JWT_ISSUER_DOMAIN=https://${HOST}`);
    // What every test process loads: the guard passes it (test ports, project lendloop-test, LENDLOOP_SECRETS_DIR=secrets-test).
    const envTest = parseEnv(readFileSync(join(d, TEST_STACK.envLocal), "utf8"));
    expect(testStackProblem(envTest, true)).toBeNull();
    expect(envTest.LENDLOOP_SECRETS_DIR).toBe("secrets-test");
    expect(mode(join(d, TEST_STACK.envLocal))).toBe(0o600);
    expect(readFileSync(join(d, "secrets-test/convex-admin.env"), "utf8")).toBe("CONVEX_SELF_HOSTED_URL=http://127.0.0.1:13210\nCONVEX_SELF_HOSTED_ADMIN_KEY=made-up-test-admin-key\n");
    // LENDLOOP_KEEP_HMAC_KEYS reached setup: the keys it installed are still in secrets-test/compose.env.
    const env = readFileSync(join(d, TEST_STACK.envFile), "utf8");
    const { c2n, n2c } = installed(d);
    expect(c2n).toMatch(/^[0-9a-f]{64}$/);
    expect(env).toContain(`LENDLOOP_C2N_KEY=${c2n}\n`);
    expect(env).toContain(`LENDLOOP_N2C_KEY=${n2c}\n`);
    expect(existsSync(join(d, "secrets"))).toBe(false); // never the dev stack's
    expect(r.out).not.toContain("made-up-test-admin-key");
    expect(r.out).not.toMatch(/[0-9a-f]{32}/);

    const before = snapshot(d);
    const again = run(d, "test-stack.sh", ["up"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.out).toContain("test-stack: up to date, nothing changed");
    expect(again.calls.filter((c) => c.startsWith("npx"))).toEqual([]);
    expect(snapshot(d)).toEqual(before);
  });

  it("fails when `docker compose up --wait` fails, before writing the test env or calling Convex", () => {
    const d = checkout();
    const r = run(d, "test-stack.sh", ["up"], { UP_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docker compose up --wait failed");
    expect(existsSync(join(d, TEST_STACK.envLocal))).toBe(false);
    expect(r.calls.filter((c) => c.startsWith("npx"))).toEqual([]);
  });
});
