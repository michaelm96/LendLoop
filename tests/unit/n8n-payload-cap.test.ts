// R46 + R55: n8n's own body cap, N8N_PAYLOAD_SIZE_MAX in docker-compose.yml. n8n 3.4.1 reads it with Number() and hands
// `${value}mb` to raw-body, which parses it with bytes@3.1.2 (Math.floor(1048576 × value)) and refuses a body only past
// that many bytes. The cap is global: webhooks and the editor's /rest calls (saving or running a workflow) alike, so
// every workflow export must fit with room to grow, or the editor breaks before a test does.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES } from "../../convex/lib/signing";

const COMPOSE = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
const WORKFLOWS = new URL("../../n8n/workflows/", import.meta.url);
// bytes@3.1.2's parse: a string it doesn't match comes back null, and raw-body then applies no limit at all.
const BYTES_UNIT = /^((-|\+)?(\d+(?:\.\d+)?)) *(kb|mb|gb|tb|pb)$/i;

// The n8n service's block: from `  n8n:` to the next top-level service or section.
const n8nBlock = /^ {2}n8n:\n([\s\S]*?)(?=^ {2}\S|^\S)/m.exec(COMPOSE)?.[1] ?? "";
const declared = [...COMPOSE.matchAll(/^\s+N8N_PAYLOAD_SIZE_MAX: "([^"]*)"/gm)].map((m) => m[1]);
const value = declared[0];
const capBytes = Math.floor(1048576 * Number(value));

describe("N8N_PAYLOAD_SIZE_MAX (R46, R55)", () => {
  it("is set once, on the n8n service, to 1/16 MiB", () => {
    expect(declared).toEqual(["0.0625"]);
    expect(n8nBlock).toMatch(/^\s+N8N_PAYLOAD_SIZE_MAX: "0\.0625"/m);
  });

  it("is a value bytes@3.1.2 parses (else raw-body would apply no limit)", () => {
    expect(Number.isFinite(Number(value)) && Number(value) > 0).toBe(true);
    expect(`${String(Number(value))}mb`).toMatch(BYTES_UNIT);
  });

  it("still accepts Convex's whole signed body: the cap in bytes is at least MAX_BODY_BYTES", () => {
    expect(capBytes).toBe(65_536);
    expect(capBytes).toBeGreaterThanOrEqual(MAX_BODY_BYTES);
  });

  const exports = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".json"));
  it("finds the three workflow exports", () => expect(exports.sort()).toEqual(["lendloop-errors.json", "lendloop-notify.json", "lendloop-overdue.json"]));
  it.each(exports)("%s, as compact JSON, is at most half the cap, so the editor can still save and run it", (file) => {
    const compact = JSON.stringify(JSON.parse(readFileSync(new URL(file, WORKFLOWS), "utf8")));
    expect(new TextEncoder().encode(compact).length).toBeLessThanOrEqual(capBytes / 2);
  });
});
