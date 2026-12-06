// @vitest-environment node
// ASVS 13.3.2, 15.2.5, 11.1.1: compose's secrets live in secrets/compose.env and the Convex admin key in
// secrets/convex-admin.env, never in a file Next.js loads, and the HMAC keys leave the host once setup has installed them.
// The scripts run for real by bash in a temp copy of the repo layout, with stub docker, curl and npx first on PATH that
// record every call. No real container, key or Convex deployment is touched, and no value is printed.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, REPO), "utf8");
const SCRIPTS = ["gen-secrets.sh", "gen-automation-keys.sh", "setup-automation.sh", "convex.sh", "migrate-env-split.sh", "compose"];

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
  docker: `#!/bin/bash
echo "docker $*" >> "$REC"
case "$*" in
  "run --rm -i --network none caddy@sha256:"*) cat >/dev/null; printf '$2a$10$%s\\n' "$(printf 'x%.0s' {1..53})" ;;
  "compose ps --status running --services") echo n8n ;;
  "compose cp "*" n8n:/tmp/lendloop-credentials.json") cat "$3" >> "$CREDS" ;;
  "compose --env-file "*" config") [ -z "$SLEEP_MARK" ] || { : > "$SLEEP_MARK"; sleep 5; }; [ "$CONFIG_EXIT" = 0 ] || exit 1; cat "$3" ;;
  "compose config") cat .env ;;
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
  *"%{http_code}"*) printf 401 ;;
esac
`,
  // \`npx convex env set NAME\` records NAME=<stdin>; every call records which admin key and URL it was handed.
  npx: `#!/bin/bash
echo "npx $*" >> "$REC"
echo "url=$CONVEX_SELF_HOSTED_URL key=$CONVEX_SELF_HOSTED_ADMIN_KEY" >> "$NPXENV"
if [ "$1 $2 $3" = "convex env set" ]; then printf '%s=%s\\n' "$4" "$(cat)" >> "$CONVEX_ENV"; fi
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
const RECORDS = ["calls.txt", "creds.json", "convex-env.txt", "npx-env.txt"]; // what the stubs write, per run
const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const runEnv = (d: string, env: Record<string, string>): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  PATH: `${join(d, "bin")}:/usr/bin:/bin`,
  HOME: d,
  REC: join(d, "calls.txt"),
  CREDS: join(d, "creds.json"),
  CONVEX_ENV: join(d, "convex-env.txt"),
  NPXENV: join(d, "npx-env.txt"),
  OWNER: "1",
  CONFIG_EXIT: "0",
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
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(read(".env.local.example"));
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
    expect(readdirSync(d).sort()).toEqual(["bin", "calls.txt", "convex-env.txt", "creds.json", "docker-compose.yml", ".env.local.example", "npx-env.txt", "scripts"].sort());
  });
});

describe("the HMAC keys leave the host once setup has installed them (11.1.1)", () => {
  const dev = () => repo({ "secrets/compose.env": [`${COMPOSE_ENV}\n${KEYS}\n`, 0o600], "secrets/convex-admin.env": [ADMIN, 0o600] });

  it("setup-automation removes the HMAC keys from the host after installing them on the dev stack, and keeps them on the test stack", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh");
    expect(r.status).toBe(0);
    expect(installed(d)).toEqual({ c2n: HEX("a"), n2c: HEX("b"), n8nC2n: HEX("a"), n8nN2c: HEX("b") });
    expect(readFileSync(join(d, "secrets/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n`); // every other line as it was
    expect(mode(join(d, "secrets/compose.env"))).toBe(0o600);
    expect(r.out).not.toContain(HEX("a"));

    const t = repo({ "secrets-test/compose.env": [`${COMPOSE_ENV}\n${KEYS}\n`, 0o600], "secrets-test/convex-admin.env": [ADMIN.replace("3210", "13210"), 0o600] });
    const kept = run(t, "setup-automation.sh", [], { LENDLOOP_ENV_FILE: "secrets-test/compose.env", LENDLOOP_SECRETS_DIR: "secrets-test", LENDLOOP_KEEP_HMAC_KEYS: "1" });
    expect(kept.status).toBe(0);
    expect(installed(t)).toEqual({ c2n: HEX("a"), n2c: HEX("b"), n8nC2n: HEX("a"), n8nN2c: HEX("b") });
    expect(readFileSync(join(t, "secrets-test/compose.env"), "utf8")).toBe(`${COMPOSE_ENV}\n${KEYS}\n`); // the integration helpers sign with them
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

  it("refuses an env file that isn't a secrets*/compose.env, before any call", () => {
    const d = dev();
    const r = run(d, "setup-automation.sh", [], { LENDLOOP_ENV_FILE: ".env.test" });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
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
  it.each<[string, string, (d: string) => void]>([
    ["while compose checks the new file", "SLEEP_MARK", (d) => expect(existsSync(join(d, ".env"))).toBe(false)], // .env is gone
    ["while .env.local's temp copy exists", "SLEEP_GREP", (d) => expect(tempCopies(d)).toHaveLength(1)],
  ])("puts everything back when interrupted %s, leaving no temp file", async (_when, hook, window) => {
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
    process.kill(-child.pid!, "SIGTERM");
    expect(await exited).toBe(1);
    expect(stderr).toContain("put back");
    expect(readFileSync(join(d, ".env"), "utf8")).toBe(OLD_ENV);
    expect(readFileSync(join(d, ".env.local"), "utf8")).toBe(OLD_LOCAL);
    expect(existsSync(join(d, "secrets/compose.env"))).toBe(false);
    expect(existsSync(join(d, "secrets/convex-admin.env"))).toBe(false);
    expect(tempCopies(d)).toEqual([]);
  }, 20_000);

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
