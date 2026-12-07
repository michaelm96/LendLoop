// @vitest-environment node
// scripts/migrate-c6.sh (D13) and scripts/gen-secrets.sh, run by bash against stubs only: a temp copy of the repo layout
// with a dummy .env, and stub docker and curl first on PATH that record every call and answer like a stack on the old
// layout. No real container, volume or database is touched; the script itself was rehearsed on a throwaway project.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO = new URL("../../", import.meta.url);
// A stack set up before C6: its own keys, and none of C6's secrets.
const OLD_ENV = [
  "INSTANCE_NAME=lendloop",
  `INSTANCE_SECRET=${"1".repeat(64)}`,
  `N8N_ENCRYPTION_KEY=${"2".repeat(64)}`,
  `N8N_RUNNERS_AUTH_TOKEN=${"3".repeat(64)}`,
  `POSTGRES_PASSWORD=${"4".repeat(48)}`,
  `LENDLOOP_C2N_KEY=${"a".repeat(64)}`,
];
const GOOD_ROLES = "n8n false SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$600000";
const COUNTS = "credentials_entity 3\\nsettings 9\\nuser 1\\nworkflow_entity 3\\n";
const TOC = ["workflow_entity", "credentials_entity", "user", "settings", "project", "project_relation", "shared_workflow", "shared_credentials", "migrations"]
  .map((t, i) => `${i + 1}; 0 0 TABLE DATA public ${t} n8n\\n`)
  .join("");

// Answers as compose project "lltest" on the old layout would, started from the temp dir. The new volume exists once
// the script has started the new Postgres (or from the start with NDB_EXISTS=1). Every answer can be overridden through
// the environment, the *_EXIT ones to make that command fail.
const docker = `#!/bin/bash
echo "docker $*" >> "$REC"
case "$*" in
  "run --rm -i --network none caddy@sha256:"*) cat >/dev/null; printf '$2a$10$%s\\n' "$(printf 'x%.0s' {1..53})" ;;
  "ps "*) [ -z "$PG" ] || echo "$PG" ;;
  "inspect -f "*"working_dir"*) echo "$WORKDIR" ;;
  "inspect -f "*) echo "$VOLUME" ;;
  "compose up -d --wait --force-recreate") exit "$UP_EXIT" ;;
  "compose stop n8n n8n-runners") exit "$STOP_EXIT" ;;
  "volume inspect lltest_n8n-db") [ "$NDB_EXISTS" = 1 ] || grep -q "compose up -d --wait n8n-postgres" "$REC" || exit 1 ;;
  "exec lltest-n8n-postgres-1 psql"*"rolsuper from pg_roles"*) echo "$SUPER" ;;
  "exec lltest-n8n-postgres-1 psql"*"global:owner"*) echo 1 ;;
  "exec lltest-n8n-postgres-1 psql"*"query_to_xml"*) printf '%b' "$COUNTS" ;;
  "exec lltest-n8n-postgres-1 pg_dump"*) echo "PGDMP fake dump" ;;
  "exec -i lltest-n8n-postgres-1 pg_restore --list") cat >/dev/null; printf '%b' "$TOC" ;;
  "compose exec -T n8n-postgres psql -U postgres -d n8n"*"pg_tables"*) echo "$PUBLIC_TABLES" ;;
  "compose exec -T n8n-postgres pg_restore"*) cat >/dev/null; exit "$RESTORE_EXIT" ;;
  "compose exec -T n8n-postgres psql -U postgres -d postgres"*"pg_authid"*) echo "$ROLES" ;;
  "compose exec -T n8n-postgres psql -U n8n -d n8n"*"query_to_xml"*) [ "$COUNTS_AFTER_EXIT" = 0 ] || exit 1; printf '%b' "$COUNTS_AFTER" ;;
  "compose exec -T n8n-postgres psql -U n8n -d n8n"*"global:owner"*) echo "$OWNER_AFTER" ;;
  "compose exec -T "*" printenv "*) [ "$4" != "$DOWN" ] || exit 1; v="ENV_$6"; [ -n "\${!v+set}" ] || exit 1; printf '%s\\n' "\${!v}" ;;
esac
`;
const curl = `#!/bin/bash
echo "curl $*" >> "$REC"
printf '{"data":{"userManagement":{"showSetupOnFirstLoad":%s}}}' "$SETUP"
`;

type Opts = { env?: string; script?: string; fresh?: boolean; git?: boolean | "root"; answers?: Record<string, string>; files?: Record<string, string>; c6bCompose?: boolean };
let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

// The compose file the history holds before the commit that adds the script: what the way back must save.
const PRE_C6 = "# the compose file from before C6 (test)\n";
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });

// By default a checkout set up before C6, with history: a commit holding PRE_C6, then one adding the scripts; OLD_ENV;
// and .env.local at mode 644 (README §2's old copy step). `git: false` leaves no history, and `git: "root"` only the
// commit adding the scripts, so it has no parent; `fresh` starts with no .env or .env.local, as a new clone does, and
// reads back secrets/compose.env, where a fresh gen-secrets.sh writes since the secrets split; `script` runs gen-secrets.sh
// instead, on the .env layout from before the split unless fresh (LENDLOOP_ENV_FILE=.env); `files` are written first.
function run(args: string[], o: Opts = {}) {
  dir = mkdtempSync(join(tmpdir(), "lendloop-migrate-c6-"));
  for (const d of ["scripts", "bin"]) mkdirSync(join(dir, d));
  if (o.git !== false) gitIn(dir, "init", "-q");
  if (o.git === undefined || o.git === true) {
    writeFileSync(join(dir, "docker-compose.yml"), PRE_C6);
    gitIn(dir, "add", "docker-compose.yml");
    gitIn(dir, "commit", "-q", "-m", "before C6");
  }
  for (const f of ["scripts/migrate-c6.sh", "scripts/gen-secrets.sh", "scripts/gen-automation-keys.sh", "scripts/check-secret-files.sh", "docker-compose.yml", ".env.local.example"]) {
    copyFileSync(new URL(f, REPO), join(dir, f));
  }
  // migrate-c6.sh refuses C6b's compose file: the stubs stand for a checkout of C6's, so drop C6b's marker line unless asked.
  if (o.c6bCompose !== true) {
    const compose = readFileSync(join(dir, "docker-compose.yml"), "utf8");
    writeFileSync(join(dir, "docker-compose.yml"), compose.split("\n").filter((l) => !l.includes("LENDLOOP_SECRET_FILES")).join("\n"));
  }
  if (o.git !== false) {
    gitIn(dir, "add", "scripts", "docker-compose.yml", ".env.local.example");
    gitIn(dir, "commit", "-q", "-m", "C6");
  }
  if (o.fresh !== true) {
    writeFileSync(join(dir, ".env"), o.env ?? `${OLD_ENV.join("\n")}\n`);
    chmodSync(join(dir, ".env"), 0o644);
    writeFileSync(join(dir, ".env.local"), "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\n");
    chmodSync(join(dir, ".env.local"), 0o644);
  }
  for (const [path, body] of Object.entries(o.files ?? {})) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const [name, body] of Object.entries({ docker, curl })) {
    writeFileSync(join(dir, "bin", name), body);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const rec = join(dir, "calls.txt");
  writeFileSync(rec, "");
  const answers = {
    PG: "lltest-n8n-postgres-1",
    WORKDIR: realpathSync(dir),
    VOLUME: "lltest_n8n-pg",
    NDB_EXISTS: "0",
    SUPER: "t",
    COUNTS,
    TOC,
    PUBLIC_TABLES: "0",
    RESTORE_EXIT: "0",
    ROLES: GOOD_ROLES,
    COUNTS_AFTER: COUNTS,
    COUNTS_AFTER_EXIT: "0",
    OWNER_AFTER: "1",
    UP_EXIT: "0",
    STOP_EXIT: "0",
    DOWN: "",
    SETUP: "false",
    ...o.answers,
  };
  const r = spawnSync("/bin/bash", [join(dir, "scripts", o.script ?? "migrate-c6.sh"), ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      NODE_ENV: "test",
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      HOME: dir,
      REC: rec,
      COMPOSE_PROJECT_NAME: "lltest",
      ...(o.script === "gen-secrets.sh" && o.fresh !== true ? { LENDLOOP_ENV_FILE: ".env" } : {}),
      ...answers,
    },
  });
  const calls = readFileSync(rec, "utf8").split("\n").filter(Boolean);
  const envPath = join(dir, o.fresh === true ? "secrets/compose.env" : ".env");
  const env = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, dir, env };
}
const at = (calls: string[], start: string) => calls.findIndex((c) => c.startsWith(start));
const last = (calls: string[], start: string) => calls.findLastIndex((c) => c.startsWith(start));
const START = "docker compose up -d --wait --force-recreate";
const STOP_AFTER_FAILURE = "docker compose stop n8n n8n-runners";
// The way back as printed: absolute, so it works from any directory.
const wayBack = (d: string) =>
  `The way back (removes containers, never volumes): cd ${realpathSync(d)} && docker compose -p lltest -f backups/docker-compose.pre-c6.yml --project-directory . up -d --force-recreate --remove-orphans`;
const UNTIL_RETRY = "until a retry finishes, compose commands on this stack need -f backups/docker-compose.pre-c6.yml --project-directory .";
const RETRY = "to try again after the way back: docker volume rm lltest_n8n-db (never lltest_n8n-pg), then cd ";

describe("scripts/migrate-c6.sh", () => {
  it.each([[[]], [["--ye"]], [["yes"]]])("refuses without --yes (args %j): exit 2, no command run, .env unchanged", (args) => {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage: bash scripts/migrate-c6.sh --yes");
    expect(r.calls).toEqual([]);
    expect(r.env).toBe(`${OLD_ENV.join("\n")}\n`);
  });

  it("checks first, then backs up, restores and checks again before n8n starts, in that order", () => {
    const r = run(["--yes"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const order = [
      "docker ps --filter label=com.docker.compose.project=lltest --filter label=com.docker.compose.service=n8n-postgres",
      "docker inspect -f",
      "docker exec lltest-n8n-postgres-1 psql -U n8n -d n8n -tAc select rolsuper",
      "docker volume inspect lltest_n8n-db",
      "docker run --rm -i --network none caddy@sha256:", // gen-secrets --add-missing hashes Mailpit's new password
      "docker compose stop n8n-runners n8n",
      "docker exec lltest-n8n-postgres-1 psql -U n8n -d n8n -tAc select tablename",
      "docker exec lltest-n8n-postgres-1 pg_dump -U n8n -d n8n --format=custom",
      "docker exec -i lltest-n8n-postgres-1 pg_restore --list",
      "docker compose up -d --wait n8n-postgres",
      "docker compose exec -T n8n-postgres psql -U postgres -d n8n -tAc select count(*) from pg_tables",
      "docker compose exec -T n8n-postgres pg_restore -U n8n -d n8n --no-owner --no-privileges --exit-on-error --single-transaction",
      "docker compose exec -T n8n-postgres psql -U postgres -d postgres",
      "docker compose exec -T n8n-postgres psql -U n8n -d n8n -tAc select tablename",
      START,
    ].map((c) => at(r.calls, c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(r.calls.filter((c) => / (up|down|rm|prune)\b/.test(c))).toHaveLength(2); // nothing else recreates or removes
    expect(at(r.calls, "docker inspect -f {{index .Config.Labels \"com.docker.compose.project.working_dir\"}}")).toBeGreaterThanOrEqual(0); // checked, and it matched
    expect(r.stdout).toContain("migrated: n8n kept its owner and every table's row count (4 tables)");
  });

  it("keeps the dump and counts in backups/, keeps the stack's keys, adds C6's secrets and then the marker, at mode 600, printing none", () => {
    const r = run(["--yes"]);
    expect(r.status).toBe(0);
    const files = readdirSync(join(r.dir, "backups")).sort();
    expect(files.map((f) => f.replace(/\d{8}T\d{6}Z/, "T"))).toEqual(["docker-compose.pre-c6.yml", "n8n-T.counts", "n8n-T.counts.after", "n8n-T.dump"]);
    expect(readFileSync(join(r.dir, "backups", files[0]), "utf8")).toBe(PRE_C6); // the way back's file: the parent commit's
    expect(readFileSync(join(r.dir, "backups", files[3]), "utf8")).toBe("PGDMP fake dump\n");
    const env = r.env.trim().split("\n");
    expect(env.slice(0, OLD_ENV.length)).toEqual(OLD_ENV); // the stack's own keys, unchanged
    expect(env.slice(OLD_ENV.length).map((l) => l.split("=")[0])).toEqual(["POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH", "LENDLOOP_SECRET_FILES", "LENDLOOP_C6_LAYOUT"]);
    expect(env.at(-1)).toBe("LENDLOOP_C6_LAYOUT=c6"); // written last, once every check passed
    expect(statSync(join(r.dir, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(r.dir, ".env.local")).mode & 0o777).toBe(0o600); // was 644
    // not replaced: gen-secrets.sh --add-missing only adds the admin assertion key (7.4.2) it lacked
    expect(readFileSync(join(r.dir, ".env.local"), "utf8")).toMatch(/^CONVEX_SELF_HOSTED_URL=http:\/\/127\.0\.0\.1:3210\nADMIN_ASSERTION_KEY=[0-9a-f]{64}\n$/);
    for (const line of env.slice(1, -1)) expect(r.stdout + r.stderr).not.toContain(line.slice(line.indexOf("=") + 1));
  });

  // Each failure exits 1, never writes the marker, and leaves n8n stopped: either never started again, or stopped again.
  it.each<[string, Record<string, string>, string, boolean]>([
    ["the row counts differ after the restore", { COUNTS_AFTER: "credentials_entity 2\\nsettings 9\\nuser 1\\nworkflow_entity 3\\n" }, "row counts differ after the restore", false],
    ["the roles are wrong", { ROLES: "n8n true SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$600000" }, "unexpected roles: n8n true", false],
    ["the owner is missing after the restore", { OWNER_AFTER: "0" }, "owner account is missing after the restore", false],
    ["the new database is not empty before the restore", { PUBLIC_TABLES: "5" }, "already holds tables in n8n's database", false],
    ["n8n shows its setup screen once started", { SETUP: "true" }, "n8n shows its owner setup screen", true],
    ["the row counts can't be read after the restore", { COUNTS_AFTER_EXIT: "1" }, "could not read the row counts after the restore", false],
    // Through the ERR trap, not fail(): a command that exits non-zero under set -e.
    ["pg_restore fails", { RESTORE_EXIT: "1" }, "migrate-c6: stopped at line", false],
    ["step 6's docker compose up fails", { UP_EXIT: "1" }, "migrate-c6: stopped at line", true],
  ])("fails safe when %s: exit 1, n8n stopped, no marker, the way back and the retry printed", (_label, answers, message, started) => {
    const r = run(["--yes"], { answers });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.env).not.toContain("LENDLOOP_C6_LAYOUT");
    expect(r.stderr).toContain(wayBack(r.dir));
    expect(r.stderr).toContain(UNTIL_RETRY);
    expect(r.stderr).toContain(RETRY + realpathSync(r.dir));
    if (started) expect(r.stderr).toContain("migrate-c6: n8n and its runners are stopped");
    expect(at(r.calls, "docker compose stop n8n-runners n8n")).toBeGreaterThanOrEqual(0); // stopped before the dump
    if (started) {
      expect(last(r.calls, STOP_AFTER_FAILURE)).toBeGreaterThan(at(r.calls, START));
    } else {
      expect(at(r.calls, START)).toBe(-1); // n8n never started again
    }
    if (answers.PUBLIC_TABLES !== undefined) expect(at(r.calls, "docker compose exec -T n8n-postgres pg_restore -U n8n")).toBe(-1);
  });

  it("says so when stopping n8n fails after a failure, rather than claiming it stopped", () => {
    const r = run(["--yes"], { answers: { SETUP: "true", STOP_EXIT: "1" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stopping n8n FAILED, so it may still be running on lltest_n8n-db: docker stop lltest-n8n-1 lltest-n8n-runners-1");
    expect(r.stderr).not.toContain("n8n and its runners are stopped");
    expect(r.stderr).toContain(wayBack(r.dir));
  });

  it("prints the way back when no n8n-postgres runs: after a part-way run, that is how the stack comes back", () => {
    const r = run(["--yes"], { answers: { PG: "" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no running n8n-postgres in compose project lltest");
    expect(r.stderr).toContain(`After a part-way run, that is the way back: cd ${realpathSync(r.dir)} && docker compose -p lltest -f backups/docker-compose.pre-c6.yml`);
    expect(r.calls.filter((c) => / (stop|up|rm|down)\b/.test(c))).toEqual([]);
  });

  it.each<[string, Opts, string]>([
    ["a new volume left from an earlier attempt", { answers: { NDB_EXISTS: "1" } }, "lltest_n8n-db exists already, from an earlier attempt: docker volume rm lltest_n8n-db (never lltest_n8n-pg)"],
    ["Postgres already on the new volume, without the marker", { answers: { VOLUME: "lltest_n8n-db" } }, "an earlier run stopped part-way. n8n's data is still in lltest_n8n-pg"],
    ["a stack already migrated (the marker in .env)", { env: `${OLD_ENV.join("\n")}\nLENDLOOP_C6_LAYOUT=c6\n` }, "this stack is on the C6 layout already"],
    ["n8n's role that is not the superuser", { answers: { SUPER: "f" } }, "not the layout this script moves"],
    [".env without one of the stack's own keys", { env: `${OLD_ENV.filter((l) => !l.startsWith("N8N_ENCRYPTION_KEY=")).join("\n")}\n` }, ".env lacks N8N_ENCRYPTION_KEY"],
    ["a stack compose started from another checkout", { answers: { WORKDIR: "/elsewhere/lendloop" } }, "compose project lltest was started from '/elsewhere/lendloop', not "],
    ["a stack with no compose working_dir label", { answers: { WORKDIR: "" } }, "compose project lltest was started from '', not "],
    ["a directory with no git history, so no way back to save", { git: false }, "no git history for scripts/migrate-c6.sh here"],
    // git show fails after its redirect has created the file: the refusal must remove that empty file.
    ["a history whose commit adding the script has no parent", { git: "root" }, "no git history for scripts/migrate-c6.sh here"],
  ])("refuses %s before changing anything: exit 1, nothing stopped, .env as it was", (_label, o, message) => {
    const r = run(["--yes"], o);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.calls.filter((c) => / (stop|up|rm|down)\b/.test(c) || c.startsWith("docker run "))).toEqual([]);
    expect(r.env).toBe(o.env ?? `${OLD_ENV.join("\n")}\n`);
    // The way back's file is saved before the checks, so it is there unless the history couldn't give it.
    expect(existsSync(join(r.dir, "backups/docker-compose.pre-c6.yml"))).toBe(!message.startsWith("no git history"));
  });

  // Failures before the new Postgres starts: n8n stays stopped, nothing is recreated, and there is no new volume to remove.
  it.each<[string, Record<string, string>, string]>([
    // project_relation stays in the TOC, so the match must be on the whole table name.
    ["the dump lacks one of n8n's core tables", { TOC: TOC.replace(/\d+; 0 0 TABLE DATA public project n8n\\n/, "") }, "holds no data for project: stopping before Postgres changes"],
    // Empty after the restore too, so the row-count diff can't stand in for this check.
    ["no row counts are read", { COUNTS: "", COUNTS_AFTER: "" }, "no table counts read from lltest_n8n-pg"],
  ])("fails before Postgres changes when %s: exit 1, no marker, the way back printed", (_label, answers, message) => {
    const r = run(["--yes"], { answers });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.env).not.toContain("LENDLOOP_C6_LAYOUT");
    expect(r.stderr).toContain(wayBack(r.dir));
    expect(r.stderr).not.toContain(RETRY);
    expect(at(r.calls, "docker compose stop n8n-runners n8n")).toBeGreaterThanOrEqual(0);
    expect(at(r.calls, "docker compose up -d --wait n8n-postgres")).toBe(-1);
    expect(at(r.calls, START)).toBe(-1);
  });
});

describe("scripts/gen-secrets.sh (13.3.2)", () => {
  it("on a fresh checkout writes secrets/compose.env, with the layout marker, the secret files and their marker, and .env.local at mode 600, prints no value, and refuses a second run", () => {
    const r = run([], { script: "gen-secrets.sh", fresh: true });
    expect(r.status).toBe(0);
    expect(statSync(join(r.dir, "secrets/compose.env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(r.dir, ".env"))).toBe(false);
    expect(statSync(join(r.dir, ".env.local")).mode & 0o777).toBe(0o600);
    // The example, with a fresh admin assertion key (7.4.2) in place of its empty line.
    const example = readFileSync(new URL(".env.local.example", REPO), "utf8").replace(/^ADMIN_ASSERTION_KEY=\n/m, "");
    expect(readFileSync(join(r.dir, ".env.local"), "utf8")).toMatch(new RegExp(`^${example.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}ADMIN_ASSERTION_KEY=[0-9a-f]{64}\n$`));
    const env = r.env.trim().split("\n");
    expect(env.map((l) => l.split("=")[0])).toEqual([
      "INSTANCE_NAME", "INSTANCE_SECRET", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN",
      "POSTGRES_PASSWORD", "POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH", "LENDLOOP_C6_LAYOUT", "LENDLOOP_SECRET_FILES",
    ]);
    expect(env.at(-3)).toMatch(/^MAILPIT_UI_AUTH='lendloop:\$2a\$10\$x{53}'$/); // the stub's hash, quoted so compose reads $ literally
    expect(env.at(-1)).toBe("LENDLOOP_SECRET_FILES=c6b"); // after every file is in place
    // One image reference, though both proxies name it: two lines would make docker refuse the reference.
    expect(r.calls).toEqual([expect.stringMatching(/^docker run --rm -i --network none caddy@sha256:[0-9a-f]{64} caddy hash-password --algorithm bcrypt --bcrypt-cost 10$/)]);
    expectFiles(r.dir, r.env);
    for (const line of env.slice(1, -1)) expect(r.stdout + r.stderr).not.toContain(line.slice(line.indexOf("=") + 1));
    const again = spawnSync("/bin/bash", [join(r.dir, "scripts", "gen-secrets.sh")], { encoding: "utf8", env: { NODE_ENV: "test", PATH: "/usr/bin:/bin" } });
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("refusing to overwrite secrets/compose.env");
  });

  it("a fresh run refuses while secrets/ holds a file from an earlier install, and writes nothing", () => {
    const r = run([], { script: "gen-secrets.sh", fresh: true, files: { "secrets/n8n-encryption-key": "9".repeat(64) } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing to overwrite secrets/");
    expect(existsSync(join(r.dir, "secrets/compose.env"))).toBe(false);
    expect(readFileSync(join(r.dir, "secrets/n8n-encryption-key"), "utf8")).toBe("9".repeat(64));
    expect(r.calls).toEqual([]);
  });

  it("gen-automation-keys.sh runs after a fresh gen-secrets.sh, whose markers also start with LENDLOOP_, and refuses a second run", () => {
    const r = run([], { script: "gen-secrets.sh", fresh: true });
    expect(r.status).toBe(0);
    const keys = () => spawnSync("/bin/bash", [join(r.dir, "scripts", "gen-automation-keys.sh")], { encoding: "utf8", env: { NODE_ENV: "test", PATH: "/usr/bin:/bin" } });
    const first = keys();
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    expect(readFileSync(join(r.dir, "secrets/compose.env"), "utf8")).toMatch(/\nLENDLOOP_C2N_KEY=[0-9a-f]{64}\nLENDLOOP_N2C_KEY=[0-9a-f]{64}\nLENDLOOP_C2N_KEY_ID=c2n-1\nLENDLOOP_N2C_KEY_ID=n2c-1\n$/);
    const second = keys();
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("refusing: secrets/compose.env already has LENDLOOP_* keys");
  });

  it("--add-missing treats an empty KEY= as missing, never swallows a name after a last line with no newline, and writes no layout marker", () => {
    const env = `${OLD_ENV.join("\n")}\nMAILPIT_UI_PASSWORD=\nMAILPIT_UI_AUTH=`; // no newline at the end
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
    expect(r.status).toBe(0);
    const lines = r.env.trim().split("\n");
    expect(lines.slice(0, OLD_ENV.length + 2)).toEqual([...OLD_ENV, "MAILPIT_UI_PASSWORD=", "MAILPIT_UI_AUTH="]);
    expect(lines.slice(OLD_ENV.length + 2).map((l) => l.split("=")[0])).toEqual(["POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH", "LENDLOOP_SECRET_FILES"]);
    expect(lines.at(-3)).toMatch(/^MAILPIT_UI_PASSWORD=[0-9a-f]{48}$/); // the last line wins, as compose and the scripts read it
    expectFiles(r.dir, r.env);
  });

  it.each(["INSTANCE_NAME", "INSTANCE_SECRET", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN", "POSTGRES_PASSWORD"])(
    "--add-missing refuses an .env without %s and changes nothing: it never makes a stack's own key",
    (key) => {
      const env = `${OLD_ENV.map((l) => (l.startsWith(`${key}=`) ? `${key}=` : l)).join("\n")}\n`; // present but empty
      const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`.env lacks ${key}`);
      expect(r.env).toBe(env);
      expect(r.calls).toEqual([]); // not even the Mailpit hash
      expect(existsSync(join(r.dir, "secrets"))).toBe(false);
    },
  );

  // Closure task C6b: the move of a stack on the C6 layout. A changed N8N_ENCRYPTION_KEY would lock its owner out of
  // every stored n8n credential, so each file must hold exactly the value compose passed from .env until now.
  it("--add-missing on a C6 stack writes each secret file byte-for-byte from .env, with no newline, at 644 in a 700 directory, then the marker; nothing else changes", () => {
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env: C6_ENV });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.env).toBe(`${C6_ENV}LENDLOOP_SECRET_FILES=c6b\n`); // appended last, once every file is in place
    expect(r.calls).toEqual([]); // no new Mailpit hash: .env had one
    for (const [file, key] of FILES) expect(readFileSync(join(r.dir, "secrets", file), "utf8"), file).toBe(fromEnv(C6_ENV, key));
    expectFiles(r.dir, r.env);
    for (const line of C6_ENV.trim().split("\n")) expect(r.stdout + r.stderr).not.toContain(line.slice(line.indexOf("=") + 1));
    // A second run changes nothing: the files are compared, never rewritten.
    const again = spawnSync("/bin/bash", [join(r.dir, "scripts", "gen-secrets.sh"), "--add-missing"], { encoding: "utf8", env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", LENDLOOP_ENV_FILE: ".env" } });
    expect(again.status).toBe(0);
    expect(readFileSync(join(r.dir, ".env"), "utf8")).toBe(r.env);
    expectFiles(r.dir, r.env);
  });

  // Compose honours `export K=`, `K: v`, indented and spaced lines and takes the last of several (review I2): gen-secrets.sh reads
  // only plain lines, so it refuses any other form of a stack's own key rather than guess which value the stack runs with.
  it.each<[string, string, string]>([
    ["a duplicate", "N8N_ENCRYPTION_KEY", `N8N_ENCRYPTION_KEY=${"7".repeat(64)}\nN8N_ENCRYPTION_KEY=${"2".repeat(64)}`],
    ["an export line", "N8N_ENCRYPTION_KEY", `export N8N_ENCRYPTION_KEY=${"2".repeat(64)}`],
    ["an indented line beside the plain one", "N8N_ENCRYPTION_KEY", `N8N_ENCRYPTION_KEY=${"2".repeat(64)}\n  N8N_ENCRYPTION_KEY=${"7".repeat(64)}`],
    ["spaces around =", "POSTGRES_PASSWORD", `POSTGRES_PASSWORD = ${"4".repeat(48)}`],
    ["a `KEY: value` line beside the plain one (C6b minor N2)", "N8N_ENCRYPTION_KEY", `N8N_ENCRYPTION_KEY=${"2".repeat(64)}\nN8N_ENCRYPTION_KEY: ${"7".repeat(64)}`],
    ["a duplicate superuser password on the C6 layout", "POSTGRES_SUPERUSER_PASSWORD", `POSTGRES_SUPERUSER_PASSWORD=${"5".repeat(48)}\nPOSTGRES_SUPERUSER_PASSWORD=${"8".repeat(48)}`],
  ])("--add-missing refuses %s of a stack's own key and changes nothing", (_what, key, lines) => {
    const env = `${C6_ENV.split("\n").filter((l) => !l.startsWith(`${key}=`)).join("\n").trimEnd()}\n${lines}\n`;
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`.env sets ${key} more than once, or not as one plain ${key}=value line`);
    expect(r.env).toBe(env);
    expect(existsSync(join(r.dir, "secrets"))).toBe(false);
    expect(r.calls).toEqual([]);
  });

  it("--add-missing on the C6 layout refuses an .env without the superuser password: the cluster has one", () => {
    const env = C6_ENV.replace(`POSTGRES_SUPERUSER_PASSWORD=${"5".repeat(48)}\n`, "");
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env lacks POSTGRES_SUPERUSER_PASSWORD");
    expect(r.env).toBe(env);
    expect(r.calls).toEqual([]);
  });

  it("--add-missing checks the values before it appends anything or calls docker (review M6)", () => {
    const env = `${OLD_ENV.map((l) => (l.startsWith("N8N_ENCRYPTION_KEY=") ? `N8N_ENCRYPTION_KEY='${"2".repeat(64)}'` : l)).join("\n")}\n`;
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env's N8N_ENCRYPTION_KEY is not plain lowercase hex: nothing changed");
    expect(r.env).toBe(env); // no POSTGRES_SUPERUSER_PASSWORD or Mailpit lines appended
    expect(r.calls).toEqual([]); // no Mailpit hash made
  });

  // gen-secrets.sh has only ever written plain lowercase hex: anything else would need a guess at how compose read it.
  it.each<[string, string]>([
    ["single-quoted", `'${"2".repeat(64)}'`],
    ["double-quoted", `"${"2".repeat(64)}"`],
    ["a trailing space", `${"2".repeat(64)} `],
    ["a CRLF line end", `${"2".repeat(64)}\r`],
    ["uppercase hex", "A".repeat(64)],
    ["an inline comment", `${"2".repeat(64)} # key`],
  ])("refuses an N8N_ENCRYPTION_KEY with %s, writes no file and no marker", (_what, value) => {
    const env = C6_ENV.replace(`N8N_ENCRYPTION_KEY=${"2".repeat(64)}`, `N8N_ENCRYPTION_KEY=${value}`);
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env's N8N_ENCRYPTION_KEY is not plain lowercase hex");
    expect(r.env).toBe(env);
    expect(existsSync(join(r.dir, "secrets/n8n-encryption-key"))).toBe(false);
  });

  it("refuses a secret file that differs from .env, leaves it as it was, and writes no marker", () => {
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env: C6_ENV, files: { "secrets/n8n-encryption-key": `${"2".repeat(64)}\n` } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("secrets/n8n-encryption-key differs from .env's N8N_ENCRYPTION_KEY");
    expect(readFileSync(join(r.dir, "secrets/n8n-encryption-key"), "utf8")).toBe(`${"2".repeat(64)}\n`);
    expect(r.env).toBe(C6_ENV);
  });

  it("writes no marker when a file can't be written, so compose keeps refusing", () => {
    const r = run(["--add-missing"], { script: "gen-secrets.sh", env: C6_ENV, files: { secrets: "not a directory" } });
    expect(r.status).toBe(1);
    expect(r.env).toBe(C6_ENV);
  });

  it("control: the C6 fixture holds every key a file is made from, as plain hex", () => {
    for (const [, key] of FILES) expect(fromEnv(C6_ENV, key), key).toMatch(/^[0-9a-f]{48,64}$/);
  });
});

// A stack on the C6 layout: what gen-secrets.sh and migrate-c6.sh leave in .env.
const C6_ENV = `${[
  ...OLD_ENV,
  `POSTGRES_SUPERUSER_PASSWORD=${"5".repeat(48)}`,
  `MAILPIT_UI_PASSWORD=${"6".repeat(48)}`,
  `MAILPIT_UI_AUTH='lendloop:$2a$10$${"x".repeat(53)}'`,
  "LENDLOOP_C6_LAYOUT=c6",
].join("\n")}\n`;
const FILES: [file: string, key: string][] = [
  ["n8n-encryption-key", "N8N_ENCRYPTION_KEY"],
  ["n8n-db-password", "POSTGRES_PASSWORD"],
  ["postgres-superuser-password", "POSTGRES_SUPERUSER_PASSWORD"],
  ["n8n-runners-auth-token", "N8N_RUNNERS_AUTH_TOKEN"],
];
const fromEnv = (env: string, key: string) =>
  env
    .split("\n")
    .filter((l) => l.startsWith(`${key}=`))
    .at(-1)
    ?.slice(key.length + 1);
// Exactly the four files, each the env file's value with no newline, at 644, in secrets/ at 700 (review I1). Beside them,
// on the split layout, the env files themselves (compose.env, convex-admin.env), at 600.
function expectFiles(d: string, env: string) {
  expect(statSync(join(d, "secrets")).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(d, "secrets")).filter((f) => !f.endsWith(".env")).sort()).toEqual(FILES.map(([f]) => f).sort());
  for (const [file, key] of FILES) {
    expect(readFileSync(join(d, "secrets", file), "utf8"), file).toBe(fromEnv(env, key));
    expect(statSync(join(d, "secrets", file)).mode & 0o777, file).toBe(0o644);
  }
}

// The pre-flight between gen-secrets.sh --add-missing and docker compose up (review I2): each file against the value the
// running container that uses it holds, through a stub docker that answers printenv from ENV_<VAR>. Prints no value.
describe("scripts/check-secret-files.sh", () => {
  const written = Object.fromEntries(FILES.map(([file, key]) => [`secrets/${file}`, fromEnv(C6_ENV, key) ?? ""]));
  const running = {
    ENV_N8N_ENCRYPTION_KEY: "2".repeat(64),
    ENV_DB_POSTGRESDB_PASSWORD: "4".repeat(48),
    ENV_N8N_RUNNERS_AUTH_TOKEN: "3".repeat(64),
    ENV_POSTGRES_PASSWORD: "5".repeat(48),
  };
  const check = (answers: Record<string, string>, files = written) => run([], { script: "check-secret-files.sh", env: C6_ENV, files, answers: { ...running, ...answers } });
  const noValue = (out: string) => {
    for (const v of [...Object.values(running), "9".repeat(64)]) expect(out).not.toContain(v);
  };

  it("says same for each file the running containers match, and exits 0", () => {
    const r = check({});
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n").slice(0, 4)).toEqual([
      "same: secrets/n8n-encryption-key",
      "same: secrets/n8n-db-password",
      "same: secrets/n8n-runners-auth-token",
      "same: secrets/postgres-superuser-password",
    ]);
    expect(r.calls).toEqual([
      "docker compose exec -T n8n printenv N8N_ENCRYPTION_KEY",
      "docker compose exec -T n8n printenv DB_POSTGRESDB_PASSWORD",
      "docker compose exec -T n8n printenv N8N_RUNNERS_AUTH_TOKEN",
      "docker compose exec -T n8n-postgres printenv POSTGRES_PASSWORD",
    ]);
    noValue(r.stdout + r.stderr);
  });

  it("names the file whose running value differs, exits 1, and tells you not to run up", () => {
    const r = check({ ENV_N8N_ENCRYPTION_KEY: "9".repeat(64) });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("DIFFERS: secrets/n8n-encryption-key");
    expect(r.stdout).toContain("same: secrets/n8n-db-password");
    expect(r.stderr).toContain("do not run docker compose up");
    noValue(r.stdout + r.stderr);
  });

  it("a container that is down, or a variable it doesn't hold, is a difference, not a pass", () => {
    const down = check({ DOWN: "n8n" });
    expect(down.status).toBe(1);
    expect(down.stdout.match(/^DIFFERS: /gm)).toHaveLength(3);
    expect(down.stdout).toContain("same: secrets/postgres-superuser-password");
    const unset = check({ ENV_POSTGRES_PASSWORD: "" });
    expect(unset.status).toBe(1);
    expect(unset.stdout).toContain("DIFFERS: secrets/postgres-superuser-password");
  });

  it("a missing or empty file is a difference, even beside an empty variable in the container (empty = empty)", () => {
    const r = check({}, { ...written, "secrets/n8n-runners-auth-token": "" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("DIFFERS: secrets/n8n-runners-auth-token");
    const both = check({ ENV_N8N_RUNNERS_AUTH_TOKEN: "" }, { ...written, "secrets/n8n-runners-auth-token": "" });
    expect(both.status).toBe(1);
    expect(both.stdout).toContain("DIFFERS: secrets/n8n-runners-auth-token");
  });

  it("a running value with a newline the file lacks is a difference: only printenv's own newline is dropped (C6b minor N1)", () => {
    const r = check({ ENV_N8N_ENCRYPTION_KEY: `${"2".repeat(64)}\n` });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("DIFFERS: secrets/n8n-encryption-key");
    expect(r.stdout).toContain("same: secrets/n8n-db-password");
  });

  it("a file with a newline the running value lacks is a difference: the comparison is byte for byte", () => {
    const r = check({}, { ...written, "secrets/n8n-encryption-key": `${"2".repeat(64)}\n` });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("DIFFERS: secrets/n8n-encryption-key");
  });
});

describe("scripts/migrate-c6.sh on a C6b checkout (review M7)", () => {
  it("refuses before it changes anything: it was rehearsed with C6's compose file only", () => {
    const r = run(["--yes"], { c6bCompose: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("this checkout has closure task C6b's compose file. Run this from C6's commit (git checkout cf6a4cb)");
    expect(r.calls).toEqual([]);
    expect(r.env).toBe(`${OLD_ENV.join("\n")}\n`);
    expect(existsSync(join(r.dir, "backups"))).toBe(false);
  });
});
