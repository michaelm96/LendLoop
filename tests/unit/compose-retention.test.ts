// R16, R19, R71, R72 (ASVS 14.2.7, 14.2.4): personal data outside Convex, bounded in docker-compose.yml. n8n 3.4.1
// reads these in @n8n/config's executions.config.js: SAVE_ON_SUCCESS "none" makes a successful run's data unkept (CLI
// runs too), SAVE_MANUAL_EXECUTIONS "false" stops editor runs being saved (mode "manual", which SAVE_ON_SUCCESS doesn't
// cover; with HARD_DELETE_BUFFER 0, n8n no longer holds their data for an hour), PRUNE turns on the soft- and hard-delete
// tasks, MAX_AGE and HARD_DELETE_BUFFER are in hours and PRUNE_HARD_DELETE_INTERVAL in minutes.
// Crashed runs are pruned like failed ones (the prune query skips only new/running/waiting). Mailpit v1.34.1 takes
// MP_MAX_MESSAGES and MP_MAX_AGE (h or d). The binary-data mode is pinned to the 3.4.1 default: there is no inline mode.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const COMPOSE = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");

// A service's block: from `  <service>:` to the next top-level service or section.
const block = (service: string) => new RegExp(`^ {2}${service}:\\n([\\s\\S]*?)(?=^ {2}\\S|^\\S)`, "m").exec(COMPOSE)?.[1] ?? "";
// Every value set for `key`, in `text`, with YAML quotes and a trailing comment dropped.
const values = (text: string, key: string) => [...text.matchAll(new RegExp(`^\\s+${key}: ("[^"]*"|\\S+)`, "gm"))].map((m) => m[1].replace(/^"(.*)"$/, "$1"));

const PINS: [service: string, key: string, value: string][] = [
  ["n8n", "EXECUTIONS_DATA_SAVE_ON_SUCCESS", "none"],
  ["n8n", "EXECUTIONS_DATA_SAVE_ON_ERROR", "all"],
  ["n8n", "EXECUTIONS_DATA_PRUNE", "true"],
  ["n8n", "EXECUTIONS_DATA_MAX_AGE", "168"],
  ["n8n", "EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL", "1"],
  ["n8n", "EXECUTIONS_DATA_HARD_DELETE_BUFFER", "0"], // D14: hours; a pruned run's data goes at the next tick, not an hour later
  ["n8n", "EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS", "false"],
  ["n8n", "N8N_DEFAULT_BINARY_DATA_MODE", "filesystem"],
  ["mailpit", "MP_MAX_MESSAGES", "500"],
  ["mailpit", "MP_MAX_AGE", "7d"],
];

describe("retention outside Convex (R16, R19)", () => {
  it.each(PINS)("%s sets %s to %s, and nothing else in the file sets it", (service, key, value) => {
    expect(values(COMPOSE, key)).toEqual([value]);
    expect(values(block(service), key)).toEqual([value]);
  });

  // Each must stay at n8n's default, set nowhere in the file:
  // - EXECUTIONS_TIMEOUT (default -1) is the fallback for every workflow without its own executionTimeout
  //   (workflow-runner.js:419), so it would bring back R70's unconfirmed sends; EXECUTIONS_TIMEOUT_MAX only caps it.
  // - N8N_EXECUTION_DATA_STORAGE_MODE defaults to "database" (n8n-core storage.config.js:30, read at :81): run data in
  //   execution_data, where the integration erasure checks look. "filesystem", "s3" or "azure" would hide it from them.
  it.each(["EXECUTIONS_TIMEOUT", "EXECUTIONS_TIMEOUT_MAX", "N8N_EXECUTION_DATA_STORAGE_MODE"])("%s is not set", (key) => {
    expect(values(COMPOSE, key)).toEqual([]);
  });
});

// Not retention: hardening pins, kept here because they read the same compose file.
const HARDENING: [service: string, key: string, value: string][] = [
  ["n8n", "N8N_BLOCK_ENV_ACCESS_IN_NODE", "true"], // Code nodes cannot read the container's environment
  // File nodes reach only ~/.n8n-files, so not /run/secrets, and never n8n's own files (@n8n/config security.config.js:
  // both are n8n's defaults; an empty N8N_RESTRICT_FILE_ACCESS_TO would lift the restriction)
  ["n8n", "N8N_RESTRICT_FILE_ACCESS_TO", "~/.n8n-files"],
  ["n8n", "N8N_BLOCK_FILE_ACCESS_TO_N8N_FILES", "true"],
  // 15.2.3: no API keys and no Swagger UI. n8n 3.4.1 still serves /api/v1/openapi.yml to anyone, so its proxy answers
  // 404 for all of /api (infra/n8n/Caddyfile, pinned below).
  ["n8n", "N8N_PUBLIC_API_DISABLED", "true"],
  ["n8n", "N8N_PUBLIC_API_SWAGGERUI_DISABLED", "true"],
  ["n8n", "DB_POSTGRESDB_USER", "n8n"], // n8n logs in as its own role, which init.sql makes (13.2.2)
  ["n8n-postgres", "POSTGRES_USER", "postgres"], // the image's superuser, which n8n never gets
  ["mailpit", "MP_UI_AUTH_FILE", "/run/secrets/mailpit-ui-auth"], // 14.2.6: the UI and API ask for a login
];

describe("n8n hardening pins", () => {
  it.each(HARDENING)("%s sets %s to %s, and nothing else in the file sets it", (service, key, value) => {
    expect(values(COMPOSE, key)).toEqual([value]);
    expect(values(block(service), key)).toEqual([value]);
  });
});

const INIT_SQL = readFileSync(new URL("../../infra/postgres/init.sql", import.meta.url), "utf8");
const CADDYFILE = readFileSync(new URL("../../infra/mailpit/Caddyfile", import.meta.url), "utf8");
// A service's `key: [a, b]` list, or [] when it has none.
const list = (service: string, key: string) =>
  new RegExp(`^ {4}${key}: \\[(.*)\\]$`, "m").exec(block(service))?.[1].split(",").map((s) => s.trim().replace(/^"(.*)"$/, "$1")) ?? [];
// The top-level `networks:` section, and each network's own lines.
const NETWORKS = /^networks:\n((?: {2}.*\n)*)/m.exec(COMPOSE)?.[1] ?? "";
const network = (name: string) => new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n)*)`, "m").exec(NETWORKS)?.[1] ?? "";

// init.sql's statements and psql commands, comments and blank lines dropped.
const statements = (sql: string) =>
  sql
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("--"));

describe("Postgres: n8n's role is not a superuser; its verifier takes 100,000 iterations, the superuser's 600,000 (13.2.2, 11.4.2)", () => {
  // Exactly these, in this order: a GRANT, an ALTER ROLE n8n SUPERUSER, a dropped REVOKE or a skipped re-hash all fail.
  it("init.sql makes n8n a login role with no superuser, role or database rights, owning only its database", () => {
    expect(statements(INIT_SQL)).toEqual([
      "SET log_min_error_statement = panic;", // a failing statement's text, which holds a password, stays out of the log
      "\\getenv superuser_password POSTGRES_PASSWORD", // the entrypoint read it from POSTGRES_PASSWORD_FILE
      "\\set n8n_password `cat /run/secrets/n8n-db-password`", // n8n's, from its compose secret file
      "SET scram_iterations = 600000;", // the superuser's verifier at Appendix C's count; nothing uses it over SCRAM
      "ALTER ROLE CURRENT_USER PASSWORD :'superuser_password';",
      "RESET scram_iterations;", // n8n's verifier at the server's 100,000
      "CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'n8n_password';",
      "CREATE DATABASE n8n OWNER n8n;",
      "REVOKE ALL ON DATABASE n8n FROM PUBLIC;",
      "REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;",
    ]);
  });

  it("control: the statement list drops comments and blank lines only, so an added GRANT shows", () => {
    expect(statements(`-- note\n\nGRANT postgres TO n8n; -- tail\n  SET x = 1;`)).toEqual(["GRANT postgres TO n8n; -- tail", "SET x = 1;"]);
  });

  it("compose refuses to run without the C6 layout marker, so an older stack can't start on this file by accident", () => {
    expect(list("n8n-postgres", "labels")).toEqual(["lendloop.layout=${LENDLOOP_C6_LAYOUT:?run scripts/migrate-c6.sh on a stack set up before C6}"]);
    expect(COMPOSE.match(/LENDLOOP_C6_LAYOUT/g)).toHaveLength(1);
  });

  it("compose runs init.sql on a new data directory, and both passwords reach it as files", () => {
    expect(block("n8n-postgres")).toContain("- ./infra/postgres/init.sql:/docker-entrypoint-initdb.d/init.sql:ro");
    expect(values(block("n8n-postgres"), "POSTGRES_PASSWORD_FILE")).toEqual(["/run/secrets/postgres-superuser-password"]);
    expect(values(block("n8n"), "DB_POSTGRESDB_PASSWORD_FILE")).toEqual(["/run/secrets/n8n-db-password"]);
  });

  // Not 600,000 (Appendix C): n8n's pg client refuses a SCRAM count over 100,000 and n8n can't raise its cap, so a higher
  // value locks n8n out of its database (docker-compose.yml's comment). Raise it only with a pg client that accepts it.
  it("the server makes SCRAM verifiers with 100,000 iterations, the most n8n's pg client accepts", () => {
    expect(list("n8n-postgres", "command")).toEqual(["postgres", "-c", "scram_iterations=100000"]);
  });
});

describe("Mailpit: a login, and a no-store proxy in front of its UI and API (14.2.6, 14.3.2, 13.4.5)", () => {
  it("Mailpit publishes no port and reads its login file from a compose secret", () => {
    expect(block("mailpit")).not.toMatch(/^ {4}ports:/m);
    expect(list("mailpit", "secrets")).toEqual(["mailpit-ui-auth"]);
    expect(COMPOSE).toMatch(/^secrets:\n {2}mailpit-ui-auth:\n {4}environment: MAILPIT_UI_AUTH$/m);
  });

  it("the proxy is Caddy pinned by digest, the only way in from the host, on 127.0.0.1:8025", () => {
    expect(block("mailpit-proxy")).toMatch(/^ {4}image: caddy@sha256:[0-9a-f]{64} /m);
    expect(list("mailpit-proxy", "ports")).toEqual(["127.0.0.1:8025:8025"]);
    expect(block("mailpit-proxy")).toContain("- ./infra/mailpit/Caddyfile:/etc/caddy/Caddyfile:ro");
  });

  it("the Caddyfile forwards to Mailpit, stamps every answer no-store, and turns off the admin API and the Server header", () => {
    expect(CADDYFILE).toMatch(/^\s+reverse_proxy mailpit:8025 \{\n\s+header_down Cache-Control "no-store"\n\s+\}$/m);
    expect(CADDYFILE).toMatch(/^\s+admin off$/m);
    expect(CADDYFILE).toMatch(/^\s+header -Server$/m);
  });
});

describe("internal networks for Postgres, the task runners and Mailpit's backend side (15.2.5, 13.2.4)", () => {
  it.each(["db", "runners", "mail"])("network %s is internal: no route out of the host", (name) => {
    expect(network(name)).toBe("    internal: true\n");
  });

  it.each<[string, string[]]>([
    ["n8n-postgres", ["db"]],
    ["n8n-runners", ["runners"]],
    ["mailpit", ["mail"]],
    ["mailpit-proxy", ["default", "mail"]],
    ["n8n", ["automation", "db", "runners", "mail"]],
    ["n8n-proxy", ["default", "automation"]],
    ["convex-backend", ["default", "automation"]], // keeps its route out: it fetches Clerk's signing keys
  ])("%s joins exactly %j", (service, networks) => {
    expect(list(service, "networks")).toEqual(networks);
  });

  it("control: a service with no networks key is on the default network only, and the parser sees the section", () => {
    expect(list("convex-dashboard", "networks")).toEqual([]);
    expect(NETWORKS).not.toBe("");
  });
});

// Closure task C6b. n8n publishes nothing and has no route out of the host: every network it joins is internal, so it
// reaches only Postgres (db), its runners (runners), Mailpit's SMTP (mail) and Convex's /n8n/* routes, which reach it
// back (automation, both by service name: http://convex-backend:3211 and http://n8n:5678). Its proxy is the host's way in.
const N8N_CADDYFILE = readFileSync(new URL("../../infra/n8n/Caddyfile", import.meta.url), "utf8");
const caddyStatements = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

describe("n8n behind a proxy, with no route out (13.4.5, 14.3.2, 13.2.4, 15.2.5)", () => {
  it("n8n publishes no port; its proxy publishes the one it had, 127.0.0.1:5678, so every URL that used it still works", () => {
    expect(block("n8n")).not.toMatch(/^ {4}ports:/m);
    expect(list("n8n-proxy", "ports")).toEqual(["127.0.0.1:5678:5678"]);
  });

  it("every network n8n joins is internal: no default network, no route out", () => {
    const joined = list("n8n", "networks");
    expect(joined).not.toContain("default");
    expect(joined.length).toBeGreaterThan(0);
    for (const name of joined) expect(network(name), name).toBe("    internal: true\n");
  });

  it("the proxy is Mailpit's Caddy image, the same digest, and mounts infra/n8n/Caddyfile", () => {
    const image = (service: string) => /^ {4}image: (caddy@sha256:[0-9a-f]{64}) /m.exec(block(service))?.[1];
    expect(image("n8n-proxy")).toBeDefined();
    expect(image("n8n-proxy")).toBe(image("mailpit-proxy"));
    expect(block("n8n-proxy")).toContain("- ./infra/n8n/Caddyfile:/etc/caddy/Caddyfile:ro");
  });

  // Exactly these, in this order (comments and blank lines dropped). Caddy keeps the three handle blocks apart and tries
  // the two with a matcher first, in this order: /api, any case, any number of leading slashes, is a 404 (nothing in this
  // repo uses n8n's public API, and n8n serves /api/v1/openapi.yml to anyone); /rest answers get no-store; the rest,
  // /webhook and the editor's /rest/push websocket included, passes as it is (reverse_proxy carries websockets by itself).
  it("the Caddyfile: a 404 for /api, no-store on /rest, everything else passed to n8n unchanged; no admin API, no Server header", () => {
    expect(caddyStatements(N8N_CADDYFILE)).toEqual([
      "{",
      "admin off",
      "auto_https off",
      "}",
      ":5678 {",
      "header -Server",
      "@api path_regexp (?i)^/+api(/|$)",
      "handle @api {",
      "respond 404",
      "}",
      "@rest path_regexp (?i)^/+rest(/|$)",
      "handle @rest {",
      "reverse_proxy n8n:5678 {",
      'header_down Cache-Control "no-store"',
      "}",
      "}",
      "handle {",
      "reverse_proxy n8n:5678",
      "}",
      "}",
    ]);
  });

  it.each<[string, boolean]>([
    ["/api/v1/openapi.yml", true],
    ["/API/V1/openapi.yml", true],
    ["//api/v1/workflows", true],
    ["/api", true],
    ["/api/", true],
    ["/apidocs", false],
    ["/webhook/api/v1", false],
    ["/rest/settings", false],
  ])("the /api matcher on %s: %s", (path, blocked) => {
    expect(/^\/+api(\/|$)/i.test(path)).toBe(blocked);
  });

  it("nothing in this repo calls n8n's public API, so blocking all of /api breaks nothing", () => {
    const callers = execFileSync("git", ["grep", "-l", "-e", "/api/v1", "--", "scripts", "n8n", "convex", "app", "lib", "tests/integration", "tests/e2e"], {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    // smoke-infra checks the 404 itself; helpers.ts calls Mailpit's API, not n8n's.
    expect(callers.sort()).toEqual(["scripts/smoke-infra.sh", "tests/integration/helpers.ts"]);
    expect(readFileSync(new URL("../../tests/integration/helpers.ts", import.meta.url), "utf8")).toMatch(/const MAILPIT = `\$\{process\.env\.LENDLOOP_MAILPIT_URL \?\? "http:\/\/127\.0\.0\.1:8025"\}\/api\/v1`;/);
  });
});

// 13.3.2: n8n, its runners and Postgres read their secrets from compose secret files (*_FILE), never from their
// environment; each container gets only the files it names. Convex's backend has no file variant (its
// read_credentials.sh reads INSTANCE_SECRET from the environment), so it keeps the variable. Mailpit's login hash was
// already a file, made by compose from .env.
const FILE_SECRETS = ["n8n-encryption-key", "n8n-db-password", "postgres-superuser-password", "n8n-runners-auth-token"];
const SECRETS = /^secrets:\n((?: {2}.*\n?)*)/m.exec(COMPOSE)?.[1] ?? "";

describe("compose secret files (13.3.2)", () => {
  it.each<[string, string[]]>([
    ["n8n", ["n8n-encryption-key", "n8n-db-password", "n8n-runners-auth-token"]],
    ["n8n-runners", ["n8n-runners-auth-token"]],
    ["n8n-postgres", ["postgres-superuser-password", "n8n-db-password"]], // the n8n role's for init.sql only
    ["mailpit", ["mailpit-ui-auth"]],
    ["n8n-proxy", []],
    ["mailpit-proxy", []],
    ["convex-backend", []],
    ["convex-dashboard", []],
    ["app", []],
  ])("%s gets exactly the secret files %j", (service, secrets) => {
    expect(list(service, "secrets")).toEqual(secrets);
    expect(block(service)).not.toMatch(/^ {4}secrets:\n/m); // no long-form list the parser would miss
  });

  it("every service block is one the per-container test above covers", () => {
    const services = [...COMPOSE.matchAll(/^ {2}([a-z0-9-]+):\n/gm)].map((m) => m[1]).filter((s) => block(s).includes("image:") || block(s).includes("build:"));
    expect(services.sort()).toEqual(["app", "convex-backend", "convex-dashboard", "mailpit", "mailpit-proxy", "n8n", "n8n-postgres", "n8n-proxy", "n8n-runners"]);
  });

  it.each(FILE_SECRETS)("secret %s is a file in the gitignored secrets/ directory", (name) => {
    expect(SECRETS).toContain(`  ${name}:\n    file: ./secrets/${name}\n`);
  });

  it("n8n reads its encryption key, database password and runner token from files, and its environment holds none of them", () => {
    expect(values(block("n8n"), "N8N_ENCRYPTION_KEY_FILE")).toEqual(["/run/secrets/n8n-encryption-key"]);
    expect(values(block("n8n"), "DB_POSTGRESDB_PASSWORD_FILE")).toEqual(["/run/secrets/n8n-db-password"]);
    expect(values(block("n8n"), "N8N_RUNNERS_AUTH_TOKEN_FILE")).toEqual(["/run/secrets/n8n-runners-auth-token"]);
    // n8n reads a plain variable before its _FILE (@n8n/config readEnv: `envName in process.env`), even an empty one,
    // and an empty key then falls back to the copy on n8n-data: any of these would make the file a dead letter.
    for (const name of ["N8N_ENCRYPTION_KEY", "DB_POSTGRESDB_PASSWORD", "N8N_RUNNERS_AUTH_TOKEN"]) {
      expect(block("n8n"), name).not.toMatch(new RegExp(`^\\s+-?\\s*${name}[:=]`, "m"));
    }
  });

  it("the runners read their token from the file, and Postgres its superuser password, with no plain variable beside it", () => {
    expect(values(block("n8n-runners"), "N8N_RUNNERS_AUTH_TOKEN_FILE")).toEqual(["/run/secrets/n8n-runners-auth-token"]);
    expect(block("n8n-runners")).not.toMatch(/^\s+-?\s*N8N_RUNNERS_AUTH_TOKEN[:=]/m);
    expect(block("n8n-postgres")).not.toMatch(/^\s+-?\s*(POSTGRES_PASSWORD|N8N_DB_PASSWORD)[:=]/m); // both forms make the entrypoint exit 1
  });

  it("no service takes a moved secret from .env any more; Convex's backend keeps INSTANCE_SECRET (no file variant)", () => {
    for (const name of ["N8N_ENCRYPTION_KEY", "POSTGRES_PASSWORD", "POSTGRES_SUPERUSER_PASSWORD", "N8N_RUNNERS_AUTH_TOKEN"]) {
      expect(COMPOSE, name).not.toContain(`\${${name}`);
    }
    expect(values(block("convex-backend"), "INSTANCE_SECRET")).toEqual(["${INSTANCE_SECRET:?use"]);
  });

  it("compose refuses to run until gen-secrets.sh has written the files, and says to run it", () => {
    expect(list("n8n", "labels")).toEqual(["lendloop.secrets=${LENDLOOP_SECRET_FILES:?use scripts/compose (README §1) or run scripts/gen-secrets.sh --add-missing}"]);
    expect(COMPOSE.match(/LENDLOOP_SECRET_FILES/g)).toHaveLength(1);
  });

  it("the secrets/ directory stays out of git and out of the app image's build context", () => {
    expect(readFileSync(new URL("../../.gitignore", import.meta.url), "utf8").split("\n")).toContain("/secrets/");
    expect(readFileSync(new URL("../../.dockerignore", import.meta.url), "utf8").split("\n")).toContain("secrets");
  });

  it("control: the plain-variable check sees an empty value, a list entry and a commented-out name stays harmless", () => {
    const re = /^\s+-?\s*N8N_ENCRYPTION_KEY[:=]/m;
    expect(re.test('      N8N_ENCRYPTION_KEY: ""')).toBe(true);
    expect(re.test("      - N8N_ENCRYPTION_KEY=x")).toBe(true);
    expect(re.test("      N8N_ENCRYPTION_KEY_FILE: /run/secrets/x")).toBe(false);
  });
});
