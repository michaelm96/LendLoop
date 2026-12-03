// @vitest-environment node
// scripts/migrate-c6.sh (D13), run by bash against stubs only: a temp copy of the repo layout with a dummy .env, and stub
// docker and curl first on PATH that record every call and answer like the old layout. No real container, volume or
// database is touched; the script's commands were rehearsed by hand on a throwaway compose project instead.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO = new URL("../../", import.meta.url);
const OLD_ENV = ["INSTANCE_NAME=lendloop", `INSTANCE_SECRET=${"1".repeat(64)}`, `POSTGRES_PASSWORD=${"2".repeat(48)}`, `LENDLOOP_C2N_KEY=${"a".repeat(64)}`];
const ROLES = "n8n false SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$100000";

// Answers as the old layout would. TOC is what `pg_restore --list` prints for the dump.
const docker = `#!/bin/bash
echo "docker $*" >> "$REC"
case "$*" in
  "run --rm -i --network none caddy@sha256:"*) cat >/dev/null; printf '$2a$10$%s\\n' "$(printf 'x%.0s' {1..53})" ;;
  "compose ps --status running --services") printf 'n8n-postgres\\nn8n\\n' ;;
  *"rolsuper from pg_roles"*) echo "$SUPER" ;;
  *"count(*) from workflow_entity"*) echo "3 workflows, 3 credentials" ;;
  *"pg_dump "*) echo "PGDMP fake dump" ;;
  *"pg_restore --list"*) printf '%b' "$TOC" ;;
  *"from pg_authid"*) echo '${ROLES}' ;;
esac
`;
const curl = `#!/bin/bash
echo "curl $*" >> "$REC"
printf '%s' '{"data":{"userManagement":{"showSetupOnFirstLoad":false}}}'
`;
const GOOD_TOC = "1; 0 0 TABLE DATA public workflow_entity n8n\\n2; 0 0 TABLE DATA public credentials_entity n8n\\n";

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

// By default a checkout set up before C6: an .env without C6's secrets, and .env.local at mode 644 (README §2's old copy
// step). `fresh` starts with neither, as a new clone does; `script` runs gen-secrets.sh instead.
function run(args: string[], o: { super?: string; toc?: string; script?: string; fresh?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), "lendloop-migrate-c6-"));
  for (const d of ["scripts", "bin"]) mkdirSync(join(dir, d));
  for (const f of ["scripts/migrate-c6.sh", "scripts/gen-secrets.sh", "docker-compose.yml", ".env.local.example"]) copyFileSync(new URL(f, REPO), join(dir, f));
  if (o.fresh !== true) {
    writeFileSync(join(dir, ".env"), `${OLD_ENV.join("\n")}\n`);
    chmodSync(join(dir, ".env"), 0o644);
    writeFileSync(join(dir, ".env.local"), "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\n");
    chmodSync(join(dir, ".env.local"), 0o644);
  }
  for (const [name, body] of Object.entries({ docker, curl })) {
    writeFileSync(join(dir, "bin", name), body);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const rec = join(dir, "calls.txt");
  const r = spawnSync("/bin/bash", [join(dir, "scripts", o.script ?? "migrate-c6.sh"), ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: { NODE_ENV: "test", PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir, REC: rec, SUPER: o.super ?? "t", TOC: o.toc ?? GOOD_TOC },
  });
  const calls = existsSync(rec) ? readFileSync(rec, "utf8").trim().split("\n") : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, dir };
}
const at = (calls: string[], start: string) => calls.findIndex((c) => c.startsWith(start));

describe("scripts/migrate-c6.sh", () => {
  it.each([[[]], [["--ye"]], [["yes"]]])("refuses without --yes (args %j): exit 2, no command run, .env unchanged", (args) => {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage: bash scripts/migrate-c6.sh --yes");
    expect(r.calls).toEqual([]);
    expect(readFileSync(join(r.dir, ".env"), "utf8")).toBe(`${OLD_ENV.join("\n")}\n`);
  });

  it("backs up and checks the dump before anything changes Postgres, then restores and recreates, in that order", () => {
    const r = run(["--yes"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const order = [
      "docker run --rm -i --network none caddy@sha256:", // gen-secrets --add-missing hashes Mailpit's new password
      "docker compose ps --status running --services",
      "docker compose exec -T n8n-postgres psql -U n8n -d n8n -tAc select rolsuper",
      "docker compose stop n8n-runners n8n",
      "docker compose exec -T n8n-postgres pg_dump -U n8n -d n8n --format=custom",
      "docker compose exec -T n8n-postgres pg_restore --list",
      "docker compose up -d --wait n8n-postgres",
      "docker compose exec -T n8n-postgres pg_restore -U n8n -d n8n --no-owner --no-privileges --exit-on-error --single-transaction",
      "docker compose up -d --wait --force-recreate",
    ].map((c) => at(r.calls, c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(r.calls.filter((c) => / (up|down|rm|volume)\b/.test(c))).toHaveLength(2); // nothing else recreates or removes
    expect(r.stdout).toContain("migrated: n8n kept its owner, 3 workflows, 3 credentials");
  });

  it("keeps the dump in backups/ and adds only the new secrets to .env; .env and .env.local end at mode 600; prints no value", () => {
    const r = run(["--yes"]);
    const dumps = readdirSync(join(r.dir, "backups"));
    expect(dumps).toHaveLength(1);
    expect(readFileSync(join(r.dir, "backups", dumps[0]), "utf8")).toBe("PGDMP fake dump\n");
    const env = readFileSync(join(r.dir, ".env"), "utf8").trim().split("\n");
    expect(env.slice(0, OLD_ENV.length)).toEqual(OLD_ENV); // what was there is unchanged
    expect(env.slice(OLD_ENV.length).map((l) => l.split("=")[0])).toEqual(["N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN", "POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH"]);
    expect(statSync(join(r.dir, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(r.dir, ".env.local")).mode & 0o777).toBe(0o600); // was 644
    expect(readFileSync(join(r.dir, ".env.local"), "utf8")).toBe("CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\n"); // not replaced
    for (const line of env) expect(r.stdout + r.stderr).not.toContain(line.split("=")[1]);
  });

  it("stops before any change to Postgres when the dump lacks n8n's tables", () => {
    const r = run(["--yes"], { toc: "1; 0 0 TABLE DATA public workflow_entity n8n\\n" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("holds no data for credentials_entity: stopping before Postgres changes");
    expect(at(r.calls, "docker compose up")).toBe(-1);
    expect(at(r.calls, "docker compose exec -T n8n-postgres pg_restore -U n8n")).toBe(-1);
  });

  it("refuses a stack already on the C6 layout, before stopping anything", () => {
    const r = run(["--yes"], { super: "f" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("already on the C6 layout");
    expect(at(r.calls, "docker compose stop")).toBe(-1);
  });
});

describe("scripts/gen-secrets.sh (13.3.2)", () => {
  it("on a fresh checkout writes .env and .env.local at mode 600, prints no value, and refuses a second run", () => {
    const r = run([], { script: "gen-secrets.sh", fresh: true });
    expect(r.status).toBe(0);
    expect(statSync(join(r.dir, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(r.dir, ".env.local")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(r.dir, ".env.local"), "utf8")).toBe(readFileSync(new URL(".env.local.example", REPO), "utf8"));
    const env = readFileSync(join(r.dir, ".env"), "utf8").trim().split("\n");
    expect(env.map((l) => l.split("=")[0])).toEqual([
      "INSTANCE_NAME", "INSTANCE_SECRET", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN",
      "POSTGRES_PASSWORD", "POSTGRES_SUPERUSER_PASSWORD", "MAILPIT_UI_PASSWORD", "MAILPIT_UI_AUTH",
    ]);
    expect(env.at(-1)).toMatch(/^MAILPIT_UI_AUTH='lendloop:\$2a\$10\$x{53}'$/); // the stub's hash, quoted so compose reads $ literally
    for (const line of env.slice(1)) expect(r.stdout + r.stderr).not.toContain(line.slice(line.indexOf("=") + 1));
    const again = spawnSync("/bin/bash", [join(r.dir, "scripts", "gen-secrets.sh")], { encoding: "utf8", env: { NODE_ENV: "test", PATH: "/usr/bin:/bin" } });
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("refusing to overwrite .env");
  });
});
