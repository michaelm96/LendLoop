// R16, R19, R71, R72 (ASVS 14.2.7, 14.2.4): personal data outside Convex, bounded in docker-compose.yml. n8n 3.4.1
// reads these in @n8n/config's executions.config.js: SAVE_ON_SUCCESS "none" makes a successful run's data unkept (CLI
// runs too), SAVE_MANUAL_EXECUTIONS "false" stops editor runs being saved (mode "manual", which SAVE_ON_SUCCESS doesn't
// cover; with HARD_DELETE_BUFFER 0, n8n no longer holds their data for an hour), PRUNE turns on the soft- and hard-delete
// tasks, MAX_AGE and HARD_DELETE_BUFFER are in hours and PRUNE_HARD_DELETE_INTERVAL in minutes.
// Crashed runs are pruned like failed ones (the prune query skips only new/running/waiting). Mailpit v1.34.1 takes
// MP_MAX_MESSAGES and MP_MAX_AGE (h or d). The binary-data mode is pinned to the 3.4.1 default: there is no inline mode.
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
  // 15.2.3: no API keys and no Swagger UI. /api/v1 still answers the editor's session, and n8n 3.4.1 serves
  // /api/v1/openapi.yml to anyone, until closure task C6b puts n8n behind a proxy.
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
      "\\getenv superuser_password POSTGRES_PASSWORD", // the passwords come from the container's environment
      "\\getenv n8n_password N8N_DB_PASSWORD",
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

  it("compose runs init.sql on a new data directory, and n8n's password reaches it under its own name", () => {
    expect(block("n8n-postgres")).toContain("- ./infra/postgres/init.sql:/docker-entrypoint-initdb.d/init.sql:ro");
    expect(block("n8n-postgres")).toContain("N8N_DB_PASSWORD: ${POSTGRES_PASSWORD:?run scripts/gen-secrets.sh}");
    expect(block("n8n-postgres")).toContain("POSTGRES_PASSWORD: ${POSTGRES_SUPERUSER_PASSWORD:?run scripts/gen-secrets.sh, or scripts/migrate-c6.sh");
    expect(values(block("n8n"), "DB_POSTGRESDB_PASSWORD")).toEqual(["${POSTGRES_PASSWORD}"]);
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
    ["n8n", ["default", "db", "runners", "mail"]],
  ])("%s joins exactly %j", (service, networks) => {
    expect(list(service, "networks")).toEqual(networks);
  });

  it("control: a service with no networks key is on the default network only, and the parser sees the section", () => {
    expect(list("convex-backend", "networks")).toEqual([]);
    expect(NETWORKS).not.toBe("");
  });
});
