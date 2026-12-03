// R16, R19, R71, R72 (ASVS 14.2.7, 14.2.4): personal data outside Convex, bounded in docker-compose.yml. n8n 3.4.1
// reads these in @n8n/config's executions.config.js: SAVE_ON_SUCCESS "none" makes a successful run's data unkept (CLI
// runs too), SAVE_MANUAL_EXECUTIONS "false" stops editor runs being saved (mode "manual", which SAVE_ON_SUCCESS doesn't
// cover; n8n still holds their data for its 1 h hard-delete buffer), PRUNE turns on the soft- and hard-delete tasks,
// MAX_AGE is in hours and PRUNE_HARD_DELETE_INTERVAL in minutes.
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

// Not retention: a hardening pin, kept here because it reads the same compose file.
const HARDENING: [service: string, key: string, value: string][] = [
  ["n8n", "N8N_BLOCK_ENV_ACCESS_IN_NODE", "true"], // Code nodes cannot read the container's environment
];

describe("n8n hardening pins", () => {
  it.each(HARDENING)("%s sets %s to %s, and nothing else in the file sets it", (service, key, value) => {
    expect(values(COMPOSE, key)).toEqual([value]);
    expect(values(block(service), key)).toEqual([value]);
  });
});
