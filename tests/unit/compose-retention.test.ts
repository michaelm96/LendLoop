// R16, R19 (ASVS 14.2.7, 14.2.4): personal data outside Convex, bounded in docker-compose.yml. n8n 3.4.1 reads these
// in @n8n/config's executions.config.js: SAVE_ON_SUCCESS "none" makes a successful run's data unkept (CLI runs too: only
// mode "manual" bypasses it), PRUNE turns on the soft- and hard-delete tasks, and MAX_AGE is in hours. Crashed runs are
// pruned like failed ones (the prune query skips only new/running/waiting). Mailpit v1.34.1 takes MP_MAX_MESSAGES and
// MP_MAX_AGE (h or d). The binary-data mode is pinned to the 3.4.1 default: there is no inline mode left to pin.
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
  ["n8n", "N8N_DEFAULT_BINARY_DATA_MODE", "filesystem"],
  ["mailpit", "MP_MAX_MESSAGES", "500"],
  ["mailpit", "MP_MAX_AGE", "7d"],
];

describe("retention outside Convex (R16, R19)", () => {
  it.each(PINS)("%s sets %s to %s, and nothing else in the file sets it", (service, key, value) => {
    expect(values(COMPOSE, key)).toEqual([value]);
    expect(values(block(service), key)).toEqual([value]);
  });
});
