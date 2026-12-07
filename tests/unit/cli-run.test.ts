// @vitest-environment node
// The parts of tests/integration/helpers.ts that need no stack (R16): cliRun, which reads a run from `n8n execute
// --rawOutput`, and executionsHolding's SQL guard and query. child_process is mocked, so nothing reaches docker.
import { execFileSync } from "node:child_process";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cliRun, executionsHolding } from "../integration/helpers";

// The helpers take the test stack's URLs and env file from the environment, with no dev-stack default: set here, before
// the import above runs (vi.hoisted), to the test stack's values. Nothing is reached.
const STACK = vi.hoisted(() => {
  const env = {
    LENDLOOP_N8N_URL: "http://127.0.0.1:15678",
    LENDLOOP_CONVEX_SITE_URL: "http://127.0.0.1:13211",
    CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:13210",
    LENDLOOP_MAILPIT_URL: "http://127.0.0.1:18025",
    LENDLOOP_ENV_FILE: "secrets-test/compose.env",
  };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  return { env, before };
});
afterAll(() => {
  for (const [k, v] of Object.entries(STACK.before)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});

vi.mock("node:child_process", async (original) => ({ ...(await original<typeof import("node:child_process")>()), execFileSync: vi.fn() }));
const exec = vi.mocked(execFileSync);
beforeEach(() => exec.mockReset());

// What the CLI prints for a run without an error: start-up lines, then the run as JSON (execute.js: this.log(JSON.stringify(data, null, 2))).
const stdout = (runData: object) =>
  `Initializing n8n process\nn8n ready\n${JSON.stringify({ data: { resultData: { runData } }, mode: "cli", startedAt: "2026-12-03T08:00:00.000Z", stoppedAt: "2026-12-03T08:00:01.000Z", status: "success" }, null, 2)}\n`;
// One run of a node with one output holding these items' json.
const node = (...items: unknown[]) => [{ data: { main: [items.map((json) => ({ json }))] } }];
const signList = (eventId: string) => node({ body: JSON.stringify({ v: 1, keyId: "n2c-1", eventId }) });
const forDate = "2026-12-03";
const LOAN = { loanId: "k57loan", borrowerEmail: "b@lendloop.test", borrowerDisplayName: "B", toolName: "Ladder", endDate: "2026-12-01" };

describe("cliRun", () => {
  it("reads the status, this run's id from Sign list's signed body, the list and the item counts", () => {
    const list = { forDate, loans: [LOAN] };
    const r = cliRun(stdout({ "Sign list": signList("overdue-964"), "List overdue": node(list), "Split loans": node({ forDate, loan: LOAN }) }));
    expect(r).toEqual({ status: "success", executionId: "964", list, items: { "Sign list": [1], "List overdue": [1], "Split loans": [1] } });
  });
  it("a quiet run: Split loans emits nothing", () => {
    const r = cliRun(stdout({ "Sign list": signList("overdue-965"), "List overdue": node({ forDate, loans: [] }), "Split loans": node() }));
    expect([r.executionId, r.list, r.items["Split loans"]]).toEqual(["965", { forDate, loans: [] }, [0]]);
  });
  it("no id unless the eventId is exactly overdue-<digits>", () => {
    for (const eventId of ["overdue-", "overdue-12a", "x-overdue-12", "12"]) expect(cliRun(stdout({ "Sign list": signList(eventId) })).executionId, eventId).toBeUndefined();
    expect(cliRun(stdout({})).executionId).toBeUndefined();
  });
  it("output with no run JSON (the CLI prints none for a failed run) gives only empty items", () => {
    expect(cliRun("Initializing n8n process\nExecution was NOT successful. See log message for details.\n")).toEqual({ items: {} });
  });
});

describe("executionsHolding", () => {
  it.each(["x' or '1'='1", "a%b", "a b", "a\\b", "a;b", ""])("refuses %j before any docker call: it goes into SQL", (text) => {
    expect(() => executionsHolding(text)).toThrow(/only/);
    expect(exec).not.toHaveBeenCalled();
  });
  // F6: an inner join would hide an execution_data row whose execution row is gone, and the erasure check would pass.
  it("reads execution_data with a left join: a data row with no execution row counts, as not kept", () => {
    exec.mockReturnValue("7|t\n8|f\n9|f\n");
    expect(executionsHolding("a.b+c_d@example.com")).toEqual([
      { id: 7, kept: true },
      { id: 8, kept: false },
      { id: 9, kept: false },
    ]);
    const [file, args] = exec.mock.calls[0] as [string, string[]];
    expect([file, args.includes("PGOPTIONS=-c default_transaction_read_only=on")]).toEqual(["docker", true]);
    const sql = args.at(-1);
    expect(sql).toMatch(/ from execution_data d left join execution_entity e on e\.id = d\."executionId" /);
    expect(sql).toContain(`select d."executionId", e.id is not null and e."deletedAt" is null from`);
    expect(sql).toContain(`where strpos(d.data, 'a.b+c_d@example.com') > 0`);
  });
});

describe("the helpers refuse to run without the test stack's env", () => {
  it.each(Object.keys(STACK.env).flatMap((name) => [[name, "unset"], [name, "empty"]]))("importing them with %s %s throws, naming it and scripts/test-stack.sh up", async (name, how) => {
    const saved = process.env[name];
    if (how === "unset") delete process.env[name];
    else process.env[name] = "";
    vi.resetModules();
    try {
      await expect(import("../integration/helpers")).rejects.toThrow(new RegExp(`^${name} is not set: .*scripts/test-stack\\.sh up$`));
    } finally {
      process.env[name] = saved;
    }
  });
});
