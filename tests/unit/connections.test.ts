// docs/security/connections.md's settings table (ASVS 13.1.2, 13.1.3, 13.2.6, 15.1.3): every row is pinned to the value
// the code, the compose file or the workflow exports actually use, so the table can't drift from them. A "not set"
// row is pinned by the setting's absence. Values only n8n's installed source holds come from docs/automation.md's
// "Observed on the running stack" section.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MINUTE } from "@convex-dev/rate-limiter";
import { LIMITS } from "../../convex/lib/domain";
import { RATE_LIMITS } from "../../convex/lib/limits";
import { BACKOFF_MS, FETCH_TIMEOUT_MS, LEASE_MS, MAX_ATTEMPTS, SEND_LEASE_MS, SWEEP_BATCH, retryDelay } from "../../convex/lib/outbox";
import { RETENTION } from "../../convex/lib/retention";
import { MAX_BODY_BYTES, WINDOW_MS } from "../../convex/lib/signing";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const DOC = read("docs/security/connections.md");
const COMPOSE = read("docker-compose.yml");

type Node = { name: string; type: string; parameters: Record<string, unknown>; retryOnFail?: boolean; maxTries?: number; waitBetweenTries?: number };
type Workflow = { nodes: Node[]; settings: Record<string, unknown> };
const WORKFLOWS: Record<string, Workflow> = Object.fromEntries(
  ["notify", "overdue", "errors"].map((w) => [w, JSON.parse(read(`n8n/workflows/lendloop-${w}.json`)) as Workflow]),
);
const node = (w: string, name: string) => {
  const n = WORKFLOWS[w].nodes.find((x) => x.name === name);
  if (n === undefined) throw new Error(`${w}: no node named ${name}`);
  return n;
};
const allNodes = Object.values(WORKFLOWS).flatMap((w) => w.nodes);
const ofType = (type: string) => allNodes.filter((n) => n.type === `n8n-nodes-base.${type}`);
const tries = (n: Node) => (n.retryOnFail === true ? n.maxTries! : 1);
// One value shared by every item, or a throw: a row that groups nodes must stay true for each of them.
const same = <T,>(values: T[]): T => {
  if (new Set(values).size !== 1) throw new Error(`values differ: ${values.join(", ")}`);
  return values[0];
};

// A constant's numeric value read from source, for files a unit test can't import cheaply.
const constIn = (path: string, name: string): number => {
  const m = new RegExp(`const ${name} = ([\\d_]+)\\b`).exec(read(path));
  if (m === null) throw new Error(`${path}: no const ${name}`);
  return Number(m[1].replaceAll("_", ""));
};
// Every value compose sets for `key` (quotes dropped), as in tests/unit/compose-retention.test.ts.
const composeValues = (key: string) => [...COMPOSE.matchAll(new RegExp(`^\\s+${key}: ("[^"]*"|\\S+)`, "gm"))].map((m) => m[1].replace(/^"(.*)"$/, "$1"));
const notSet = (key: string, label: string) => (composeValues(key).length === 0 && !COMPOSE.includes(key) ? label : `${key} is set`);
// The runner container also takes settings from its launcher config's env-overrides, so a runner setting is "not set"
// only when neither compose nor that file sets it.
type RunnerConfig = { "task-runners": { "runner-type": string; "env-overrides"?: Record<string, string> }[] };
const RUNNERS = JSON.parse(read("infra/n8n/n8n-task-runners.json")) as RunnerConfig;
const notSetForRunners = (key: string, label: string) => {
  const set = RUNNERS["task-runners"].filter((r) => key in (r["env-overrides"] ?? {})).map((r) => r["runner-type"]);
  return set.length > 0 ? `${key} is set for the ${set.join(", ")} runner` : notSet(key, label);
};
// The backoff's spread, from both ends of every step: retryDelay at rand 0 and just under 1.
const jitter = () =>
  `±${same(BACKOFF_MS.flatMap((ms, i) => [1 - retryDelay(i + 1, 0) / ms, retryDelay(i + 1, 1 - Number.EPSILON) / ms - 1]).map((x) => Math.round(x * 1000) / 10))} %`;

const n = (x: number) => x.toLocaleString("en-US");
const secs = (ms: number) => `${n(ms / 1000)} s`;
const dur = (ms: number) => (ms < 3_600_000 ? `${ms / 60_000} min` : `${ms / 3_600_000} h`);
const perPeriod = (rate: number, period: number) => `${rate} ${period === MINUTE ? "a minute" : period === 60 * MINUTE ? "an hour" : `per ${period} ms`}`;

// The first capture of `re` in `text`, or a throw naming what is missing. Pins read sources lazily, so a source that
// changed shape fails its own row, not the whole file.
const capture = (re: RegExp, text: string, what: string): string => {
  const m = re.exec(text);
  if (m === null) throw new Error(`${what}: ${re} not found`);
  return m[1];
};
const sweepMinutes = () => Number(capture(/crons\.interval\("outbox-sweep", \{ minutes: (\d+) \}/, read("convex/crons.ts"), "convex/crons.ts"));
const payloadMiB = () => Number(same(composeValues("N8N_PAYLOAD_SIZE_MAX")));
const n8nWindow = () => Number(capture(/Math\.abs\(Date\.now\(\) - ms\) > (\d+)\)/, node("notify", "Verify").parameters.jsCode as string, "notify Verify"));
const n8nHttpDefault = () =>
  Number(capture(/with no timeout option, a request times out after ([\d,]+) ms/, read("docs/automation.md"), "docs/automation.md").replaceAll(",", ""));
const httpNodes = ofType("httpRequest");
const mailpitAge = () => capture(/^(\d+)d$/, same(composeValues("MP_MAX_AGE")), "MP_MAX_AGE");
const publicPerWindow = () => Number(capture(/const MAX_PER_WINDOW = (\d+);/, read("lib/publicLimit.ts"), "lib/publicLimit.ts"));
const publicWindow = () => Number(capture(/const WINDOW_MS = ([\d_]+);/, read("lib/publicLimit.ts"), "lib/publicLimit.ts").replaceAll("_", ""));
const bucket = (name: keyof typeof RATE_LIMITS) => {
  const b = RATE_LIMITS[name];
  return b.kind === "token bucket" ? `${perPeriod(b.rate, b.period)}, bursts of ${b.capacity}` : perPeriod(b.rate, b.period);
};

// The table's rows, keyed "<connection or function> | <setting>", each with the value its source gives.
const PINS: Record<string, () => string> = {
  "Convex → n8n webhook | Request timeout": () => secs(FETCH_TIMEOUT_MS),
  "Convex → n8n webhook | Attempts per notification": () => String(MAX_ATTEMPTS),
  "Convex → n8n webhook | Backoff after a failed attempt": () => BACKOFF_MS.map(dur).join(", "),
  "Convex → n8n webhook | Backoff jitter": jitter,
  "Convex → n8n webhook | Attempt lease": () => secs(LEASE_MS),
  "Convex → n8n webhook | Send lease": () => secs(SEND_LEASE_MS),
  "Convex → n8n webhook | Attempts started": () => (sweepMinutes() === 1 ? `at most ${SWEEP_BATCH} a minute` : `at most ${SWEEP_BATCH} every ${sweepMinutes()} minutes`),
  "Convex → n8n webhook | Body limit at n8n": () => `${n(payloadMiB() * 1_048_576)} bytes`,
  "Convex → n8n webhook | Freshness window at n8n": () => `±${secs(n8nWindow())}`,
  "n8n → Convex /n8n/* | Request timeout": () => (httpNodes.some((x) => "timeout" in ((x.parameters.options ?? {}) as object)) ? "a node sets a timeout" : secs(n8nHttpDefault())),
  "n8n → Convex /n8n/* | Tries, notify Claim": () => String(tries(node("notify", "Claim"))),
  "n8n → Convex /n8n/* | Tries, notify Sent and Failed": () => String(same([node("notify", "Sent"), node("notify", "Failed")].map(tries))),
  "n8n → Convex /n8n/* | Tries, overdue List overdue": () => String(tries(node("overdue", "List overdue"))),
  "n8n → Convex /n8n/* | Tries, overdue Claim": () => String(tries(node("overdue", "Claim"))),
  "n8n → Convex /n8n/* | Tries, overdue Sent and Failed": () => String(same([node("overdue", "Sent"), node("overdue", "Failed")].map(tries))),
  "n8n → Convex /n8n/* | Tries, errors Report": () => String(tries(node("errors", "Report"))),
  "n8n → Convex /n8n/* | Wait between tries": () => secs(same(httpNodes.filter((x) => x.retryOnFail === true).map((x) => x.waitBetweenTries!))),
  "n8n → Convex /n8n/* | Body limit at Convex": () => `${n(MAX_BODY_BYTES)} bytes`,
  "n8n → Convex /n8n/* | Freshness window at Convex": () => `±${secs(WINDOW_MS)}`,
  "n8n → Mailpit SMTP | Tries per email": () => String(same(ofType("emailSend").map(tries))),
  "n8n → Mailpit SMTP | Connection and socket timeouts": () =>
    ofType("emailSend").every((x) => Object.keys((x.parameters.options ?? {}) as object).every((k) => k === "appendAttribution")) ? "not set (nodemailer defaults)" : "a node sets an option",
  "Mailpit | Messages kept": () => `${same(composeValues("MP_MAX_MESSAGES"))}, none older than ${mailpitAge()} days`,
  "n8n | Concurrent production executions": () => notSet("N8N_CONCURRENCY_PRODUCTION_LIMIT", "not set (no limit)"),
  "n8n | Execution timeout": () =>
    Object.values(WORKFLOWS).some((w) => "executionTimeout" in w.settings) ? "a workflow sets one" : notSet("EXECUTIONS_TIMEOUT", "not set (no timeout)"),
  "n8n → task runners | Concurrent tasks per runner": () => notSetForRunners("N8N_RUNNERS_MAX_CONCURRENCY", "not set (n8n default)"),
  "n8n → task runners | Task timeout": () => notSetForRunners("N8N_RUNNERS_TASK_TIMEOUT", "not set (n8n default)"),
  "n8n → Postgres | Pool size": () => notSet("DB_POSTGRESDB_POOL_SIZE", "not set (n8n default)"),
  "n8n → Postgres | Connection timeout": () => notSet("DB_POSTGRESDB_CONNECTION_TIMEOUT", "not set (n8n default)"),
  "Postgres | Max connections": () => notSet("max_connections", "not set (Postgres default)"),
  "Browser → Next.js public page | Requests per client IP": () => perPeriod(publicPerWindow(), publicWindow()),
  "Browser → Next.js public page | Client IPs tracked": () => n(constIn("lib/publicLimit.ts", "MAX_KEYS")),
  "Convex user functions | Bucket humanTiming": () => bucket("humanTiming"),
  "Convex user functions | Bucket toolCreate": () => bucket("toolCreate"),
  "Convex user functions | Bucket toolWrite": () => bucket("toolWrite"),
  "Convex user functions | Bucket loanRequest": () => bucket("loanRequest"),
  "Convex user functions | Bucket loanAction": () => bucket("loanAction"),
  "Convex user functions | Bucket adminAction": () => bucket("adminAction"),
  "Convex user functions | Bucket ensure": () => bucket("ensure"),
  "Convex user functions | Bucket endSession": () => bucket("endSession"),
  "Convex user functions | Page size": () => `at most ${LIMITS.pageMax}`,
  "tools.listPublic | Tools returned": () => `at most ${constIn("convex/tools.ts", "LIST_MAX")}`,
  "tools.listPublic | Tools read": () => `at most ${n(constIn("convex/tools.ts", "PUBLIC_SCAN_LIMIT"))}`,
  "tools.listPublic | Owner and availability reads": () => `at most ${n(constIn("convex/tools.ts", "PUBLIC_READ_LIMIT"))}`,
  "n8n.overdue | Loans listed": () => `at most ${constIn("convex/n8n.ts", "OVERDUE_MAX")}`,
  "n8n.overdue | Loans read": () => `at most ${n(constIn("convex/n8n.ts", "OVERDUE_SCAN_LIMIT"))}`,
  "jobs.daily | Escalations and request expiries": () => `at most ${constIn("convex/jobs.ts", "CAP")} each a run`,
  "jobs.daily | Loans scanned for escalation": () => `at most ${n(constIn("convex/jobs.ts", "ESCALATION_SCAN_LIMIT"))}`,
  "retention.run | Deletions per table per pass": () => `at most ${RETENTION.perTable}`,
  "retention.run | Passes per step per run": () => `at most ${RETENTION.maxPasses}`,
  "retention.run | Anonymizations a run": () => `at most ${RETENTION.anonymizations}`,
  "retention.purgeNonces | Nonces deleted a run": () => `at most ${n(RETENTION.nonces)} of each kind (n8n and admin assertion)`,
  "admin.health | Rows counted per status": () => `at most ${n(constIn("convex/lib/dto.ts", "HEALTH_COUNT_CAP"))}`,
  "Loan activity (convex/lib/dto.ts) | Events read per loan": () => `at most ${constIn("convex/lib/dto.ts", "ACTIVITY_SCAN")}`,
};

// The "## Settings" table: | Connection or function | Setting | Value | Source |, keyed "<first> | <second>".
function settingsRows(doc: string): { key: string; value: string; source: string }[] {
  const start = doc.indexOf("\n## Settings\n");
  if (start === -1) return [];
  const lines = doc.slice(start).split("\n");
  const first = lines.findIndex((l) => l.startsWith("|"));
  const rows = [];
  for (const l of lines.slice(first + 2)) {
    if (!l.startsWith("|")) break;
    const [what, setting, value, source] = l.slice(1, -1).split(" | ").map((c) => c.trim());
    rows.push({ key: `${what} | ${setting}`, value, source });
  }
  return rows;
}

// The rows whose value differs from its pin, plus rows with no pin and pins with no row. A pin whose source can't be
// read reports that as its value.
function drift(table: Map<string, string>, pins: Record<string, () => string>): string[] {
  const source = (k: string) => {
    try {
      return pins[k]();
    } catch (e) {
      return `unreadable (${e instanceof Error ? e.message : String(e)})`;
    }
  };
  return [
    ...[...table.keys()].filter((k) => !(k in pins)).map((k) => `no pin: ${k}`),
    ...Object.keys(pins).filter((k) => !table.has(k)).map((k) => `no row: ${k}`),
    ...[...table].filter(([k, v]) => k in pins && source(k) !== v).map(([k, v]) => `${k}: doc says ${v}, source says ${source(k)}`),
  ];
}

const ROWS = settingsRows(DOC);
const TABLE = new Map(ROWS.map((r) => [r.key, r.value]));

describe("connections.md settings are pinned to their sources", () => {
  it("every row has a pin, every pin a row, and each value matches its source", () => {
    expect(drift(TABLE, PINS)).toEqual([]);
  });

  it("every row cites its source: a backticked path#needle, or a URL for a vendor default", () => {
    expect(ROWS.filter((r) => !/`[^`]+`|https:\/\//.test(r.source ?? "")).map((r) => r.key)).toEqual([]);
  });

  // Controls: the parser finds the rows, and a changed value or an unpinned row fails.
  it("control: the table parses into every pinned row", () => {
    expect(TABLE.size).toBe(Object.keys(PINS).length);
    expect(TABLE.get("Convex → n8n webhook | Request timeout")).toBe("60 s");
  });

  it("control: a value that no longer matches its source fails", () => {
    const changed = new Map(TABLE).set("Convex → n8n webhook | Request timeout", "10 s");
    expect(drift(changed, PINS)).toEqual(["Convex → n8n webhook | Request timeout: doc says 10 s, source says 60 s"]);
  });

  it("control: a row without a pin, and a pin without a row, fail", () => {
    const extra = new Map(TABLE).set("Clerk Backend API | Rate limit", "1000 per 10 s");
    expect(drift(extra, PINS)).toEqual(["no pin: Clerk Backend API | Rate limit"]);
    const missing = new Map(TABLE);
    missing.delete("Postgres | Max connections");
    expect(drift(missing, PINS)).toEqual(["no row: Postgres | Max connections"]);
  });

  it("control: a source that changed shape fails its own row, not the whole file", () => {
    const pins = { ...PINS, "Convex → n8n webhook | Request timeout": () => node("notify", "No such node").name };
    expect(drift(TABLE, pins)).toEqual(["Convex → n8n webhook | Request timeout: doc says 60 s, source says unreadable (notify: no node named No such node)"]);
  });

  it("control: a setting compose sets is not reported as not set", () => {
    expect(notSet("N8N_PAYLOAD_SIZE_MAX", "not set")).toBe("N8N_PAYLOAD_SIZE_MAX is set");
    expect(notSet("N8N_NO_SUCH_SETTING", "not set")).toBe("not set");
    expect(notSetForRunners("NODE_FUNCTION_ALLOW_BUILTIN", "not set")).toBe("NODE_FUNCTION_ALLOW_BUILTIN is set for the javascript runner");
    expect(notSetForRunners("N8N_PAYLOAD_SIZE_MAX", "not set")).toBe("N8N_PAYLOAD_SIZE_MAX is set");
  });

  it("control: the jitter pin reads both ends of every backoff step", () => {
    expect(jitter()).toBe("±10 %");
    expect(retryDelay(5, 1 - Number.EPSILON) / BACKOFF_MS[4]).toBeCloseTo(1.1);
  });
});

// The test stack's host ports, as "Communication needs" lists them: exactly the ones docker-compose.test.yml publishes,
// and every one on 127.0.0.1.
describe("connections.md names the test stack's ports", () => {
  it("lists exactly the host ports docker-compose.test.yml publishes, all on 127.0.0.1", () => {
    const published = [...read("docker-compose.test.yml").matchAll(/"([^":]+):(\d+):\d+"/g)];
    expect(published.map((m) => m[1])).toEqual(published.map(() => "127.0.0.1"));
    const sentence = capture(/(The test stack, compose project `lendloop-test`[^\n]*?with its own volumes and networks\.)/, DOC, "connections.md");
    const listed = [...sentence.replace(/`[^`]*`/g, "").matchAll(/\b(\d{5})\b/g)].map((m) => m[1]);
    expect(listed.sort()).toEqual(published.map((m) => m[2]).sort());
  });
});
