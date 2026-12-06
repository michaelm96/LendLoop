// @vitest-environment node
// The n8n workflow exports (Task 7): structure, secrets, wiring, and the Code nodes' JS run in a sandbox that mirrors
// the 3.4.1 JS task runner (same prelude and wrapper, `require` limited to crypto), against the Convex protocol code.
import nodeCrypto from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import vectors from "../fixtures/signing-vectors.json";
import { EDGE_ADDRESSES, REFUSED_ADDRESSES } from "../fixtures/addresses";
import { LOAN_STATUSES } from "../../convex/lib/domain";
import { SINGLE_ADDRESS, isRecipientAddress } from "../../convex/lib/email";
import { MAX_ATTEMPTS } from "../../convex/lib/outbox";
import { ROUTE_FIELDS } from "../../convex/lib/routeFields";
import { FORBIDDEN, LONE_SURROGATE, cleanText } from "../../convex/lib/validation";
import { WINDOW_MS, buildBody, hmacHex, isoDate, oneOf, parseSigned, text, verifySignature, type FieldCheck } from "../../convex/lib/signing";
import { vNotificationKind } from "../../convex/schema";

type Json = Record<string, unknown>;
type Item = { json: Json; binary?: Record<string, { data: string; mimeType: string; id?: string }> };
type Edge = { node: string; type: string; index: number };
type Node = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  parameters: Json;
  credentials?: Record<string, unknown>;
  onError?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  webhookId?: string;
  position: [number, number];
};
type Workflow = { id: string; name: string; active: boolean; nodes: Node[]; connections: Record<string, { main: Edge[][] }>; settings: Json };

const DIR = new URL("../../n8n/workflows/", import.meta.url);
const files = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith(".json")).sort() : [];
const raw: Record<string, string> = Object.fromEntries(files.map((f) => [f, readFileSync(new URL(f, DIR), "utf8")]));
const workflows: Workflow[] = files.map((f) => JSON.parse(raw[f]));

const NOTIFY = "lendloopNotify01";
const OVERDUE = "lendloopOverdue1";
const ERRORS = "lendloopErrorWf1";
const CONVEX = "http://convex-backend:3211/n8n/";
const SIG_HEADER = "X-LendLoop-Signature";
const KINDS = vNotificationKind.members.map((m) => m.value);
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const C2N_KEY = "test-c2n-secret-é";
const N2C_KEY = "test-n2c-secret";

function wf(id: string): Workflow {
  const w = workflows.find((x) => x.id === id);
  if (w === undefined) throw new Error(`workflow ${id} missing from n8n/workflows`);
  return w;
}
const node = (w: Workflow, name: string): Node => {
  const n = w.nodes.find((x) => x.name === name);
  if (n === undefined) throw new Error(`${w.id}: no node named ${name}`);
  return n;
};
const ofType = (w: Workflow, type: string) => w.nodes.filter((n) => n.type === `n8n-nodes-base.${type}`);
const outputs = (w: Workflow, name: string): Edge[][] => w.connections[name]?.main ?? [];
const inbound = (w: Workflow, name: string) =>
  Object.entries(w.connections).flatMap(([from, c]) =>
    c.main.flatMap((edges, output) => edges.filter((e) => e.node === name).map(() => ({ from, output }))),
  );
// Nodes reachable from `starts`, never following an edge in `cut` ("<node>#<output>").
function reach(w: Workflow, starts: { from: string; output?: number }[], cut = new Set<string>()): Set<string> {
  const seen = new Set<string>();
  const todo: string[] = [];
  const follow = (from: string, output?: number) =>
    outputs(w, from).forEach((edges, i) => {
      if ((output === undefined || output === i) && !cut.has(`${from}#${i}`)) for (const e of edges) todo.push(e.node);
    });
  for (const s of starts) follow(s.from, s.output);
  while (todo.length) {
    const n = todo.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    follow(n);
  }
  return seen;
}
const isTrigger = (n: Node) => /Trigger$|\.webhook$/.test(n.type);
const userEmailNodes = (w: Workflow) => ofType(w, "emailSend").filter((n) => n.parameters.toEmail !== "ops@lendloop.test");

// ---- sandbox: the runner's createVmExecutableCode prelude and wrapper (n8n-runners 3.4.1, js-task-runner.js) ----
const PRELUDE = [
  "globalThis.global = globalThis",
  "var module = { exports: {} }",
  "Object.getPrototypeOf = () => ({})",
  "Reflect.getPrototypeOf = () => ({})",
  "Object.setPrototypeOf = () => false",
  "Reflect.setPrototypeOf = () => false",
  "delete Error.prepareStackTrace",
  "delete Error.captureStackTrace",
  'Object.defineProperty(Error, "prepareStackTrace", { configurable: false, writable: false, value: undefined })',
  'Object.defineProperty(Error, "captureStackTrace", { configurable: false, writable: false, value: undefined })',
  "Object.defineProperty = () => ({})",
  "Object.defineProperties = () => ({})",
  "[Object, Function, Array, String, Number, Boolean, RegExp, Error, TypeError, RangeError, SyntaxError, ReferenceError, Promise, Symbol, Map, Set, WeakMap, WeakSet, Date, JSON, Math, Reflect, ArrayBuffer, DataView, Int8Array, Uint8Array, Float32Array, Float64Array].forEach((constructor) => { try { Object.freeze(constructor); } catch {} })",
];
// A fixed clock inside the context only, installed before the prelude freezes Date.
const FIXED_CLOCK =
  "(() => { const R = Date; const N = __NOW; globalThis.Date = class extends R { constructor(...a) { if (a.length === 0) super(N); else super(...a); } static now() { return N; } }; })()";

type Run = { input?: Item[]; nodes?: Record<string, Item[]>; now?: number; executionId?: string };

async function runCode(code: string, mode: unknown, r: Run): Promise<Item[]> {
  const input = r.input ?? [{ json: {} }];
  const perItem = mode === "runOnceForEachItem";
  const out: Item[] = [];
  for (let i = 0; i < (perItem ? input.length : 1); i++) {
    const ref = (name: string) => {
      const items = r.nodes?.[name];
      if (items === undefined) throw new Error(`node not shimmed: ${name}`);
      return { first: () => items[0], all: () => items, item: items[i] };
    };
    const context = vm.createContext({
      __isExecutionContext: true,
      __NOW: r.now ?? NOW,
      require: (m: string) => {
        if (m !== "crypto") throw new Error(`Cannot find module '${m}'`);
        return nodeCrypto;
      },
      Buffer,
      TextEncoder,
      TextDecoder,
      btoa,
      atob,
      $input: { first: () => input[0], all: () => input, item: input[i] },
      $json: input[i].json,
      items: input,
      $: ref,
      $execution: { id: r.executionId ?? "4242" },
    });
    vm.runInContext(FIXED_CLOCK, context);
    const result = await vm.runInContext(`${PRELUDE.join("; ")}; module.exports = async function VmCodeWrapper() {${code}\n}()`, context);
    const plain = JSON.parse(JSON.stringify(result ?? null));
    out.push(...(Array.isArray(plain) ? plain : [plain]));
  }
  return out;
}
const runNode = (w: Workflow, name: string, r: Run) => {
  const n = node(w, name);
  return runCode(String(n.parameters.jsCode), n.parameters.mode, r);
};

// ---- the field checks each route applies: convex/http.ts's own (convex/lib/routeFields.ts), used as an oracle ----
const ROUTES: Record<string, Record<string, FieldCheck>> = ROUTE_FIELDS;
// The C2N payload (convex/outbox.ts payload): Verify must accept what Convex sends and nothing else.
const attemptCheck: FieldCheck = (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_ATTEMPTS;
const label = text(1, 100);
// Verify's own check, modelled exactly (code points); SINGLE_ADDRESS is Convex's, pinned equal to Verify's below (R36).
const C2N_FIELDS: Record<string, FieldCheck> = {
  kind: oneOf(...KINDS),
  recipientEmail: (v) => text(3, 254)(v) && SINGLE_ADDRESS.test(v as string),
  recipientDisplayName: label,
  counterpartyDisplayName: label,
  toolName: label,
  startDate: isoDate,
  endDate: isoDate,
  status: oneOf(...LOAN_STATUSES),
  attempt: attemptCheck,
};

const PAYLOAD = {
  kind: "request_created",
  recipientEmail: "lena+tools@example.test",
  recipientDisplayName: "Lena Lender",
  counterpartyDisplayName: "Bo Borrower",
  toolName: "Cordless drill",
  startDate: "2026-06-03",
  endDate: "2026-06-05",
  status: "requested",
  attempt: 1,
};
const EVENT_ID = "k57abcdef:v1:j97uvwxyz";

// What n8n hands Verify for a POST: the Webhook item (headers, raw body as base64 binary) and the HMAC node's output.
async function verify(body: string | Buffer, header: string | null | undefined, o: { now?: number; computed?: string | null } = {}) {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const computed = o.computed === undefined ? await hmacHex(C2N_KEY, new Uint8Array(bytes)) : o.computed;
  const headers: Json = { "content-type": "application/json" };
  if (header !== undefined && header !== null) headers["x-lendloop-signature"] = header;
  const hook: Item = { json: { headers, body: {} }, binary: { data: { data: bytes.toString("base64"), mimeType: "application/json" } } };
  const hmacOut: Item = { json: { headers, body: {}, ...(computed === null ? {} : { computed }) } };
  const [out] = await runNode(wf(NOTIFY), "Verify", { input: [hmacOut], nodes: { Webhook: [hook] }, now: o.now });
  return out.json;
}
const signed = async (body: string, o: { now?: number } = {}) => verify(body, `v1=${await hmacHex(C2N_KEY, body)}`, o);
const c2nBody = (over: Json = {}, envOver: Json = {}) => {
  const b = JSON.parse(buildBody("c2n-1", EVENT_ID, PAYLOAD, NOW));
  return JSON.stringify({ ...b, ...envOver, ...over });
};

describe("workflow files", () => {
  it("are exactly the three LendLoop workflows, with the fixed ids and names", () => {
    expect(files).toEqual(["lendloop-errors.json", "lendloop-notify.json", "lendloop-overdue.json"]);
    expect(Object.fromEntries(workflows.map((w) => [w.id, w.name]))).toEqual({
      [NOTIFY]: "LendLoop - request notification",
      [OVERDUE]: "LendLoop - daily overdue reminders",
      [ERRORS]: "LendLoop - error reporter",
    });
  });
  it("are imported inactive (setup-automation.sh publishes them) and keep unique node names", () => {
    for (const w of workflows) {
      expect(w.active, w.id).toBe(false);
      expect(new Set(w.nodes.map((n) => n.name)).size, w.id).toBe(w.nodes.length);
      for (const from of Object.keys(w.connections)) node(w, from);
      for (const c of Object.values(w.connections)) for (const edges of c.main) for (const e of edges) node(w, e.node);
    }
  });
});

describe("secrets", () => {
  const walk = (v: unknown, visit: (k: string, v: unknown) => void): void => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, visit));
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        visit(k, x);
        walk(x, visit);
      }
  };
  it("no hmacSecret or password key holds a value", () => {
    for (const w of workflows)
      walk(w, (k, v) => {
        if (k === "hmacSecret" || k === "password") expect(v === "" || v === undefined || v === null, `${w.id}.${k}`).toBe(true);
      });
  });
  it("no 64-hex-character string appears anywhere", () => {
    for (const f of files) expect(/[0-9a-fA-F]{64}/.test(raw[f]), f).toBe(false);
  });
  it("credentials are referenced only as {id, name} with the allowed names", () => {
    const allowed: Record<string, string[]> = {
      crypto: ["lendloopCredC2N1/lendloop-c2n", "lendloopCredN2C1/lendloop-n2c"],
      smtp: ["lendloopCredSmtp/lendloop-smtp"],
    };
    for (const w of workflows)
      for (const n of w.nodes)
        for (const [type, ref] of Object.entries(n.credentials ?? {})) {
          expect(Object.keys(ref as Json).sort(), `${w.id}/${n.name}`).toEqual(["id", "name"]);
          const { id, name } = ref as { id: string; name: string };
          expect(allowed[type] ?? [], `${w.id}/${n.name}`).toContain(`${id}/${name}`);
        }
  });
  it("only the inbound HMAC uses the C2N key; every other Crypto node signs with N2C", () => {
    for (const w of workflows)
      for (const n of ofType(w, "crypto")) {
        const key = (n.credentials?.crypto as { name: string }).name;
        expect(key, `${w.id}/${n.name}`).toBe(w.id === NOTIFY && n.name === "HMAC request" ? "lendloop-c2n" : "lendloop-n2c");
      }
  });
  // The HMAC keys live in the stacks' compose env files since the secrets split (the dev stack's only until setup installs
  // them; the test stack keeps its own), never in the root .env.
  // Skipped only where neither file holds a key (CI, or a dev checkout after setup with no test stack).
  const keys = ["secrets/compose.env", "secrets-test/compose.env"]
    .map((f) => new URL(`../../${f}`, import.meta.url))
    .filter((u) => existsSync(u))
    .flatMap((u) => readFileSync(u, "utf8").split("\n"))
    .map((l) => /^(LENDLOOP_[A-Z0-9_]*_KEY)=(.+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null);
  it.runIf(keys.length > 0)("no LENDLOOP_*_KEY value from secrets/ or secrets-test/ compose.env appears in any workflow file", () => {
    for (const [, name, value] of keys)
      for (const f of files) expect(raw[f].includes(value), `${name} appears in ${f}`).toBe(false); // never print the value
  });
});

describe("node settings", () => {
  it("the Webhook is POST lendloop-notify, raw body, answered by Respond nodes", () => {
    const hooks = workflows.flatMap((w) => ofType(w, "webhook"));
    expect(hooks).toHaveLength(1);
    const p = hooks[0].parameters;
    expect([p.httpMethod, p.path, p.responseMode, (p.options as Json).rawBody]).toEqual(["POST", "lendloop-notify", "responseNode", true]);
    expect(hooks[0].webhookId).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("every HTTP Request is a signed raw POST to a Convex /n8n/ route that never follows redirects", () => {
    for (const w of workflows)
      for (const n of ofType(w, "httpRequest")) {
        const p = n.parameters;
        const where = `${w.id}/${n.name}`;
        expect(String(p.url).startsWith(CONVEX), where).toBe(true);
        expect([p.method, p.sendBody, p.contentType, p.rawContentType, p.body], where).toEqual(["POST", true, "raw", "application/json", "={{ $json.body }}"]);
        expect(p.sendHeaders, where).toBe(true);
        expect((p.headerParameters as { parameters: Json[] }).parameters, where).toEqual([{ name: SIG_HEADER, value: "=v1={{ $json.sig }}" }]);
        expect((p.options as { redirect?: { redirect?: Json } }).redirect?.redirect?.followRedirects, where).toBe(false);
      }
  });
  it("every Send Email is plain text from LendLoop, with no n8n attribution", () => {
    for (const w of workflows)
      for (const n of ofType(w, "emailSend")) {
        const p = n.parameters;
        expect([p.emailFormat, p.fromEmail, (p.options as Json).appendAttribution], `${w.id}/${n.name}`).toEqual([
          "text",
          "LendLoop <noreply@lendloop.test>",
          false,
        ]);
        expect((n.credentials?.smtp as { name: string }).name).toBe("lendloop-smtp");
      }
  });
  it("no workflow contains a Remove Duplicates node (Decision 2)", () => {
    for (const w of workflows) expect(ofType(w, "removeDuplicates"), w.id).toHaveLength(0);
  });
  it("every Code node is JavaScript and requires nothing but crypto", () => {
    for (const w of workflows)
      for (const n of ofType(w, "code")) {
        expect(n.parameters.language ?? "javaScript").toBe("javaScript");
        const reqs = [...String(n.parameters.jsCode).matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
        expect(reqs.every((r) => r === "crypto"), `${w.id}/${n.name}`).toBe(true);
        expect(String(n.parameters.jsCode), `${w.id}/${n.name}`).not.toMatch(/\$env|process\.env|eval\(|new Function/);
      }
  });

  describe("claims gate every email", () => {
    // The only way into a user email is the true output of an IF on `send`, fed only by a claim call's success output.
    const claimStep = async (w: Workflow, http: string) => {
      const [crypto] = inbound(w, http);
      const [builder] = inbound(w, crypto.from);
      const [out] = await runNode(w, builder.from, fixtureRun(w));
      return JSON.parse(String(out.json.body)).step;
    };
    for (const id of [NOTIFY, OVERDUE]) {
      it(id, async () => {
        const w = wf(id);
        const gates = new Set<string>();
        for (const n of ofType(w, "if")) {
          if (!JSON.stringify(n.parameters).includes("$json.send")) continue;
          const ins = inbound(w, n.name);
          expect(ins, n.name).toHaveLength(1);
          const http = node(w, ins[0].from);
          expect(http.type, n.name).toBe("n8n-nodes-base.httpRequest");
          expect(ins[0].output, `${n.name} is fed by the claim's success output`).toBe(0);
          expect(String(http.parameters.url)).toMatch(/\/n8n\/(notifications|reminders)$/);
          expect(await claimStep(w, http.name)).toBe("claim");
          gates.add(`${n.name}#0`);
        }
        expect(gates.size).toBe(1);
        const triggers = w.nodes.filter(isTrigger).map((n) => ({ from: n.name }));
        const sends = userEmailNodes(w).map((n) => n.name);
        expect(sends).toHaveLength(1);
        for (const s of sends) {
          expect(reach(w, triggers).has(s), `${s} reachable`).toBe(true);
          expect(reach(w, triggers, gates).has(s), `${s} reachable without a granted claim`).toBe(false);
        }
      });
    }
  });
});

describe("retries and error handling", () => {
  const cfg = (n: Node) => [n.retryOnFail ?? false, n.maxTries, n.waitBetweenTries, n.onError ?? "stopWorkflow"];
  it("notify: claim 3 x 5000, the email never retries, sent and failed 5 x 5000 that always continue", () => {
    const w = wf(NOTIFY);
    expect(cfg(node(w, "Claim"))).toEqual([true, 3, 5000, "continueErrorOutput"]);
    expect(cfg(node(w, "Send Email"))).toEqual([false, undefined, undefined, "continueErrorOutput"]);
    expect(cfg(node(w, "Sent"))).toEqual([true, 5, 5000, "continueRegularOutput"]);
    expect(cfg(node(w, "Failed"))).toEqual([true, 5, 5000, "continueRegularOutput"]);
  });
  // R29: n8n 3.4.1 re-runs a node whose first item came out as an error, even under continueErrorOutput, so a retried
  // Send Email whose SMTP reply was lost after DATA sends the email again. The outbox backoff is the retry.
  it("no Send Email in any workflow retries", () => {
    const sends = workflows.flatMap((w) => ofType(w, "emailSend").map((n) => [`${w.id}/${n.name}`, n.retryOnFail ?? false] as const));
    expect(sends.map(([where]) => where).sort()).toEqual([`${ERRORS}/Email operator`, `${NOTIFY}/Send Email`, `${OVERDUE}/Send Email`]);
    for (const [where, retries] of sends) expect(retries, where).toBe(false);
  });
  it("overdue: the list call retries 3 x 5000; per-loan claim and email never retry (a retry re-runs every item)", () => {
    const w = wf(OVERDUE);
    expect(cfg(node(w, "List overdue"))).toEqual([true, 3, 5000, "stopWorkflow"]);
    expect(cfg(node(w, "Claim"))).toEqual([false, undefined, undefined, "continueErrorOutput"]);
    expect(cfg(node(w, "Send Email"))).toEqual([false, undefined, undefined, "continueErrorOutput"]);
    expect(cfg(node(w, "Sent"))).toEqual([true, 5, 5000, "continueErrorOutput"]);
    expect(cfg(node(w, "Failed"))).toEqual([true, 5, 5000, "continueErrorOutput"]);
  });
  it("errors: the report retries 3 x 5000 and falls back to the operator email", () => {
    const w = wf(ERRORS);
    expect(cfg(node(w, "Report"))).toEqual([true, 3, 5000, "continueErrorOutput"]);
    expect(outputs(w, "Report")[1].map((e) => e.node)).toEqual(["Email operator"]);
    expect(outputs(w, "HMAC report")[1].map((e) => e.node)).toEqual(["Email operator"]);
    expect(node(w, "Email operator").parameters.toEmail).toBe("ops@lendloop.test");
  });
  it("overdue: a per-loan failure branch exists for both a compose error and a send error", () => {
    const w = wf(OVERDUE);
    expect(outputs(w, "Compose")[1].map((e) => e.node)).toEqual(["Sign failed"]);
    expect(outputs(w, "Send Email")[0].map((e) => e.node)).toEqual(["Sign sent"]);
    expect(outputs(w, "Send Email")[1].map((e) => e.node)).toEqual(["Sign failed"]);
  });
  it("overdue: every node with an error output has it connected (no per-loan failure is dropped); only the write-backs end on success", () => {
    const w = wf(OVERDUE);
    const withErrorOutput = w.nodes.filter((n) => n.onError === "continueErrorOutput");
    expect(withErrorOutput.map((n) => n.name).sort()).toEqual(["Claim", "Compose", "Failed", "Send Email", "Sent"]);
    for (const n of withErrorOutput) {
      const outs = outputs(w, n.name);
      expect(outs.length, `${n.name} outputs`).toBe(2);
      expect(outs[1].length, `${n.name} error output connected`).toBeGreaterThan(0);
      expect(outs[0].length > 0, `${n.name} success output connected`).toBe(!["Sent", "Failed"].includes(n.name));
    }
  });
  // R30: a failed write-back leaves the reminder `sending` with no other trace, so it fails the run into the error
  // workflow. n8n's v1 order runs a node's children depth first, whatever their canvas position, so this Stop runs
  // right after the node that failed. The sent branch sits above the failed branch: a Stop can then only cut the
  // write-backs of reminders that were never sent (retried once the 600 s claim lapses), never of ones that went out.
  it("overdue: a failed sent or failed write-back fails the run into the error workflow", () => {
    const w = wf(OVERDUE);
    const stop = node(w, "Report write-back failure");
    expect([stop.type, stop.typeVersion, stop.parameters]).toEqual(["n8n-nodes-base.stopAndError", 1, { errorType: "errorMessage", errorMessage: "reminder write-back call failed" }]);
    for (const name of ["Sent", "Failed"]) expect(outputs(w, name), name).toEqual([[], [{ node: stop.name, type: "main", index: 0 }]]);
    expect(inbound(w, stop.name).map((e) => `${e.from}#${e.output}`).sort()).toEqual(["Failed#1", "Sent#1"]);
    expect(node(w, "Sign sent").position[1]).toBeLessThan(node(w, "Sign failed").position[1]);
  });
  it("overdue: a failed reminder claim fails the run into the error workflow, after every other loan", () => {
    const w = wf(OVERDUE);
    expect(outputs(w, "Claim")[1].map((e) => e.node)).toEqual(["Report claim failure"]);
    const stop = node(w, "Report claim failure");
    expect([stop.type, stop.parameters.errorType]).toEqual(["n8n-nodes-base.stopAndError", "errorMessage"]);
    // executionOrder v1 runs branches top to bottom, so the stop sits below every node of the per-loan send branch.
    for (const name of reach(w, [{ from: "Claim", output: 0 }])) expect(stop.position[1], name).toBeGreaterThan(node(w, name).position[1]);
  });
});

describe("notify replies (R13)", () => {
  const respond = (n: Node) => {
    const o = n.parameters.options as { responseCode?: number };
    return { code: o.responseCode ?? 200, body: JSON.parse(String(n.parameters.responseBody)) };
  };
  it("replies only 401, 409, 200 and 502, each with its generic JSON body", () => {
    const w = wf(NOTIFY);
    const all = ofType(w, "respondToWebhook").map((n) => {
      expect(n.parameters.respondWith, n.name).toBe("json");
      return [n.name, respond(n)] as const;
    });
    expect(Object.fromEntries(all)).toEqual({
      "Respond 401": { code: 401, body: { error: "unauthorized" } },
      "Respond 409 not claimable": { code: 409, body: { error: "not_claimable" } },
      "Respond 409 claim failed": { code: 409, body: { error: "not_claimable" } },
      "Respond 200": { code: 200, body: { sent: true } },
      "Respond 502": { code: 502, body: { error: "send_failed" } },
    });
  });
  it("wires each reply to its outcome", () => {
    const w = wf(NOTIFY);
    const ins = (n: string) => inbound(w, n).map((e) => `${e.from}#${e.output}`).sort();
    expect(ins("Respond 401")).toEqual(["HMAC request#1", "Is valid#1", "Verify#1"]);
    expect(ins("Respond 409 not claimable")).toEqual(["Is granted#1"]);
    expect(ins("Respond 409 claim failed")).toEqual(["Claim#1", "HMAC claim#1", "Sign claim#1"]);
    expect(ins("Respond 200")).toEqual(["Sent#0"]);
    expect(ins("Respond 502")).toEqual(["Failed#0"]);
    expect(ins("Sign failed")).toEqual(["Compose#1", "Send Email#1"]);
    expect(ins("Sign sent")).toEqual(["Send Email#0"]);
    // an unexpected claim failure still reaches the error workflow, after the 409 went out
    expect(outputs(w, "Respond 409 claim failed")[0].map((e) => e.node)).toEqual(["Report claim failure"]);
    expect(node(w, "Report claim failure").type).toBe("n8n-nodes-base.stopAndError");
  });
  it("after a granted claim every outcome replies 200 or 502, and nothing can stop the workflow first", () => {
    const w = wf(NOTIFY);
    const granted = reach(w, [{ from: "Is granted", output: 0 }]);
    const replies = [...granted].filter((n) => node(w, n).type.endsWith("respondToWebhook")).sort();
    expect(replies).toEqual(["Respond 200", "Respond 502"]);
    for (const name of granted) {
      const n = node(w, name);
      if (n.type.endsWith("respondToWebhook")) continue;
      expect(["continueRegularOutput", "continueErrorOutput"], `${name} onError`).toContain(n.onError);
      const outs = outputs(w, name);
      const want = n.onError === "continueErrorOutput" ? 2 : 1;
      expect(outs.length, `${name} outputs`).toBe(want);
      for (const o of outs) expect(o.length, `${name} output connected`).toBeGreaterThan(0);
    }
    // a 502 is only ever sent after a granted claim
    const hook = [{ from: "Webhook" }];
    expect(reach(w, hook, new Set(["Is granted#0"])).has("Respond 502")).toBe(false);
    expect(reach(w, hook, new Set(["Is granted#0"])).has("Respond 200")).toBe(false);
  });
  it("every path from the Webhook ends at a reply: no node before a reply can stop the workflow", () => {
    const w = wf(NOTIFY);
    const afterReply = reach(
      w,
      ofType(w, "respondToWebhook").map((n) => ({ from: n.name })),
    );
    for (const name of reach(w, [{ from: "Webhook" }])) {
      const n = node(w, name);
      if (n.type.endsWith("respondToWebhook") || afterReply.has(name)) continue;
      const outs = outputs(w, name);
      if (n.type.endsWith(".if")) expect(outs.map((o) => o.length > 0), name).toEqual([true, true]);
      else {
        expect(["continueRegularOutput", "continueErrorOutput"], `${name} onError`).toContain(n.onError);
        expect(outs.length, `${name} outputs`).toBe(n.onError === "continueErrorOutput" ? 2 : 1);
        for (const o of outs) expect(o.length, `${name} output connected`).toBeGreaterThan(0);
      }
    }
  });
});

describe("workflow settings", () => {
  // Exactly these keys: in 3.4.1 a workflow setting overrides the compose env (to-save-settings.js). A saveData*
  // setting of "DEFAULT" even keeps successful runs under SAVE_ON_SUCCESS=none (it yields the env string "none", which is
  // truthy), and binaryMode "combined" moves the Webhook's raw body out of line (convert-binary-data.js), so Verify
  // refuses every request (401) and notifications go dead.
  it("are exactly: UTC, v1 order, notify and overdue report to the error workflow; nothing overrides retention or binary mode", () => {
    const base = { executionOrder: "v1", timezone: "UTC" };
    expect(wf(NOTIFY).settings).toEqual({ ...base, errorWorkflow: ERRORS });
    expect(wf(OVERDUE).settings).toEqual({ ...base, errorWorkflow: ERRORS });
    expect(wf(ERRORS).settings).toEqual(base);
  });
  // R70: deliberately none. A 3.4.1 timeout cancels the run but lets the in-flight Send Email finish (workflow-execute.js
  // :625-628, :1318-1320; send.operation.js :180-279 never checks the signal), so the email goes out unconfirmed and the
  // expired lease sends it again: it widens the duplicate window instead of closing it.
  it("no workflow sets an executionTimeout (R70)", () => {
    for (const w of workflows) expect(w.settings, w.id).not.toHaveProperty("executionTimeout");
  });
  it("the Schedule Trigger is 1.4, daily at 08:00, misfirePolicy coalesce_owner", () => {
    const [t] = ofType(wf(OVERDUE), "scheduleTrigger");
    expect(t.typeVersion).toBe(1.4);
    expect(t.parameters.misfirePolicy).toBe("coalesce_owner");
    expect((t.parameters.rule as { interval: Json[] }).interval).toEqual([{ field: "days", daysInterval: 1, triggerAtHour: 8, triggerAtMinute: 0 }]);
  });
  it("overdue: the Manual Trigger (R15, for `n8n execute` only) starts the same run as the schedule, and only there", () => {
    const w = wf(OVERDUE);
    const [t, ...more] = ofType(w, "manualTrigger");
    expect(more).toHaveLength(0);
    expect([t.name, t.typeVersion, t.parameters, t.credentials]).toEqual(["Run now (operator CLI)", 1, {}, undefined]);
    expect(outputs(w, t.name)).toEqual([[{ node: "Sign list", type: "main", index: 0 }]]);
    expect(inbound(w, "Sign list").map((e) => `${e.from}#${e.output}`).sort()).toEqual(["Daily 08:00 UTC#0", "Run now (operator CLI)#0"]);
    expect(workflows.filter((x) => ofType(x, "manualTrigger").length > 0).map((x) => x.id)).toEqual([OVERDUE]);
  });
  it("the error reporter starts at an Error Trigger", () => {
    expect(ofType(wf(ERRORS), "errorTrigger")).toHaveLength(1);
  });
});

describe("security-critical nodes are pinned exactly", () => {
  // One strict boolean condition that is true only for a literal `true`; anything else takes the refusing branch.
  const ifTrue = (expr: string) => ({
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
      conditions: [{ id: expect.any(String), leftValue: `={{ ${expr} }}`, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
      combinator: "and",
    },
    options: {},
  });
  it("notify: Is valid passes only a verified request on to the claim", () => {
    const n = node(wf(NOTIFY), "Is valid");
    expect([n.type, n.typeVersion]).toEqual(["n8n-nodes-base.if", 2.2]);
    expect(n.parameters).toEqual(ifTrue("$json.valid === true"));
  });
  for (const id of [NOTIFY, OVERDUE]) {
    it(`${id}: Is granted passes only a claim Convex granted on to the email`, () => {
      const n = node(wf(id), "Is granted");
      expect([n.type, n.typeVersion]).toEqual(["n8n-nodes-base.if", 2.2]);
      expect(n.parameters).toEqual(ifTrue("$json.send === true"));
    });
  }
  it("notify: the inbound HMAC is SHA-256 hex over the webhook's raw body bytes, with the C2N key", () => {
    const w = wf(NOTIFY);
    const n = node(w, "HMAC request");
    expect([n.type, n.typeVersion]).toEqual(["n8n-nodes-base.crypto", 2]);
    expect(n.parameters).toEqual({ action: "hmac", type: "SHA256", binaryData: true, binaryPropertyName: "data", dataPropertyName: "computed", encoding: "hex" });
    expect(n.credentials).toEqual({ crypto: { id: "lendloopCredC2N1", name: "lendloop-c2n" } });
    expect(inbound(w, "HMAC request")).toEqual([{ from: "Webhook", output: 0 }]);
    expect(outputs(w, "HMAC request")[0].map((e) => e.node)).toEqual(["Verify"]);
  });
  it("every outbound signer is SHA-256 hex over the exact body string its HTTP node sends, with the N2C key", () => {
    const signers = workflows.flatMap((w) => ofType(w, "crypto").filter((n) => !(w.id === NOTIFY && n.name === "HMAC request")).map((n) => ({ w, n })));
    expect(signers).toHaveLength(8);
    for (const { w, n } of signers) {
      const where = `${w.id}/${n.name}`;
      expect([n.type, n.typeVersion], where).toEqual(["n8n-nodes-base.crypto", 2]);
      expect(n.parameters, where).toEqual({ action: "hmac", type: "SHA256", value: "={{ $json.body }}", dataPropertyName: "sig", encoding: "hex" });
      expect(n.credentials, where).toEqual({ crypto: { id: "lendloopCredN2C1", name: "lendloop-n2c" } });
    }
  });
});

// ---- executable Code nodes ----

describe("Verify (notify)", () => {
  it("accepts every kind Convex sends, built and signed by convex/lib/signing", async () => {
    for (const kind of KINDS) {
      const body = buildBody("c2n-1", EVENT_ID, { ...PAYLOAD, kind }, NOW);
      const r = await signed(body);
      expect(r, kind).toEqual({ valid: true, eventId: EVENT_ID, ...PAYLOAD, kind });
    }
  });
  it("accepts unicode names, a + address and every loan status", async () => {
    for (const status of LOAN_STATUSES) {
      const p = { ...PAYLOAD, status, recipientEmail: "zoë+x@exämple.test", counterpartyDisplayName: "Zoë 😀 Ü", toolName: "x".repeat(100) };
      expect((await signed(buildBody("c2n-1", EVENT_ID, p, NOW))).valid, status).toBe(true);
    }
  });

  describe("signature", () => {
    for (const v of vectors) {
      it(`golden vector ${v.name}: the signature stage accepts it (key ${JSON.stringify(v.key)})`, async () => {
        const computed = await hmacHex(v.key, v.body);
        expect(computed).toBe(v.signature); // the Crypto node's job, closed here with hmacHex
        const r = await verify(v.body, `v1=${v.signature}`, { computed });
        expect(r.valid).toBe(false); // the vectors are not full envelopes
        expect(["bad_header", "no_hmac", "bad_signature", "too_large", "no_body", "error"]).not.toContain(r.reason);
      });
      it(`golden vector ${v.name}: a one-byte tamper is refused`, async () => {
        const b = Buffer.from(v.body, "utf8");
        b[b.length - 2] ^= 1;
        const r = await verify(b, `v1=${v.signature}`, { computed: await hmacHex(v.key, new Uint8Array(b)) });
        expect(r).toEqual({ valid: false, reason: "bad_signature" });
      });
    }
    it("refuses a signature made with another key", async () => {
      const body = c2nBody();
      expect(await verify(body, `v1=${await hmacHex("other", body)}`)).toEqual({ valid: false, reason: "bad_signature" });
    });
    const good = async () => (await hmacHex(C2N_KEY, c2nBody())).toString();
    const headers: [string, (s: string) => string | null][] = [
      ["missing", () => null],
      ["empty", () => ""],
      ["63 hex", (s) => "v1=" + s.slice(1)],
      ["65 hex", (s) => "v1=" + s + "0"],
      ["uppercase", (s) => "v1=" + s.toUpperCase()],
      ["v2 prefix", (s) => "v2=" + s],
      ["no prefix", (s) => s],
      ["leading space", (s) => " v1=" + s],
      ["trailing newline", (s) => "v1=" + s + "\n"],
      ["two signatures", (s) => `v1=${s},v1=${s}`],
      ["non-hex", (s) => "v1=" + s.slice(0, 63) + "g"],
    ];
    for (const [name, h] of headers) {
      it(`refuses header: ${name}`, async () => {
        expect(await verify(c2nBody(), h(await good()))).toEqual({ valid: false, reason: "bad_header" });
      });
    }
    it("refuses when the HMAC node produced nothing (e.g. no body)", async () => {
      const body = c2nBody();
      expect(await verify(body, `v1=${await hmacHex(C2N_KEY, body)}`, { computed: null })).toEqual({ valid: false, reason: "no_hmac" });
      expect((await verify("", "v1=" + "0".repeat(64))).valid).toBe(false);
    });
    it("checks the format before comparing: the comparison is timingSafeEqual on equal-length buffers", () => {
      const code = String(node(wf(NOTIFY), "Verify").parameters.jsCode);
      expect(code).toContain("crypto.timingSafeEqual(");
      expect(code.indexOf("/^v1=[0-9a-f]{64}$/")).toBeGreaterThan(-1);
      expect(code.indexOf("/^v1=[0-9a-f]{64}$/")).toBeLessThan(code.indexOf("crypto.timingSafeEqual("));
      expect(code).not.toMatch(/computed\s*===|===\s*computed/);
    });
  });

  describe("envelope and payload: Verify agrees with parseSigned", () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const cases: [string, string][] = [
      ["valid", c2nBody()],
      ["issuedAt -300000", c2nBody({}, { issuedAt: iso(NOW - WINDOW_MS) })],
      ["issuedAt +300000", c2nBody({}, { issuedAt: iso(NOW + WINDOW_MS) })],
      ["issuedAt -300001", c2nBody({}, { issuedAt: iso(NOW - WINDOW_MS - 1) })],
      ["issuedAt +300001", c2nBody({}, { issuedAt: iso(NOW + WINDOW_MS + 1) })],
      ["issuedAt no millis", c2nBody({}, { issuedAt: "2026-06-01T12:00:00Z" })],
      ["issuedAt rollover", c2nBody({}, { issuedAt: "2026-02-30T12:00:00.000Z" })],
      ["v 2", c2nBody({}, { v: 2 })],
      ["v '1'", c2nBody({}, { v: "1" })],
      ["keyId n2c-1", c2nBody({}, { keyId: "n2c-1" })],
      ["keyId c2n-2", c2nBody({}, { keyId: "c2n-2" })],
      ["nonce 31 hex", c2nBody({}, { nonce: "a".repeat(31) })],
      ["nonce uppercase", c2nBody({}, { nonce: "A".repeat(32) })],
      ["nonce non-hex", c2nBody({}, { nonce: "g".repeat(32) })],
      ["nonce number", c2nBody({}, { nonce: 1 })],
      ["eventId empty", c2nBody({}, { eventId: "" })],
      ["eventId 200", c2nBody({}, { eventId: "e".repeat(200) })],
      ["eventId 201", c2nBody({}, { eventId: "e".repeat(201) })],
      ["eventId bidi", c2nBody({}, { eventId: "e\u202Ee" })],
      ["unknown kind", c2nBody({ kind: "request_teleported" })],
      ["kind case", c2nBody({ kind: "REQUEST_CREATED" })],
      ["unknown field", c2nBody({ extra: 1 })],
      ["__proto__ field", c2nBody().replace(/}$/, ',"__proto__":{"x":1}}')],
      ["missing toolName", JSON.stringify({ ...JSON.parse(c2nBody()), toolName: undefined })],
      ["attempt 1.5", c2nBody({ attempt: 1.5 })],
      ["attempt '1'", c2nBody({ attempt: "1" })],
      ["attempt 0", c2nBody({ attempt: 0 })],
      ["attempt 6", c2nBody({ attempt: 6 })],
      ["attempt 7", c2nBody({ attempt: 7 })],
      ["startDate rollover", c2nBody({ startDate: "2026-02-30" })],
      ["endDate datetime", c2nBody({ endDate: "2026-06-05T00:00:00Z" })],
      ["status unknown", c2nBody({ status: "lost" })],
      ["toolName empty", c2nBody({ toolName: "" })],
      ["toolName 101", c2nBody({ toolName: "x".repeat(101) })],
      ["toolName CR", c2nBody({ toolName: "a\rb" })],
      ["toolName LF (text() allows it; Compose strips it)", c2nBody({ toolName: "a\nb" })],
      ["display name bidi", c2nBody({ counterpartyDisplayName: "a\u202Eb" })],
      ["display name zero width", c2nBody({ recipientDisplayName: "a\u200Bb" })],
      ["display name lone surrogate", c2nBody({ recipientDisplayName: "a\uD800" })],
      ["display name number", c2nBody({ recipientDisplayName: 7 })],
      ["recipientDisplayName empty", c2nBody({ recipientDisplayName: "" })],
      ["counterpartyDisplayName empty", c2nBody({ counterpartyDisplayName: "" })],
      ["email two addresses", c2nBody({ recipientEmail: "a@x.test,b@y.test" })],
      ["email comma, one @", c2nBody({ recipientEmail: "eve,a@x.test" })],
      ["email semicolon", c2nBody({ recipientEmail: "a@x.test;b" })],
      ["email with name", c2nBody({ recipientEmail: "Eve <e@x.test>" })],
      ["email space", c2nBody({ recipientEmail: "a b@x.test" })],
      ["email CRLF", c2nBody({ recipientEmail: "a@x.test\r\nBcc: e@y.test" })],
      ["email no @", c2nBody({ recipientEmail: "ax.test" })],
      ["email two @", c2nBody({ recipientEmail: "a@b@x.test" })],
      ["email 255", c2nBody({ recipientEmail: `${"a".repeat(245)}@x.test.zz` })],
      ["email 254", c2nBody({ recipientEmail: `${"a".repeat(244)}@x.test.zz` })],
      ["array body", "[]"],
      ["null body", "null"],
      ["not json", "{"],
    ];
    for (const [name, body] of cases) {
      it(name, async () => {
        const want = parseSigned(body, { now: NOW, keyId: "c2n-1", fields: C2N_FIELDS });
        const got = await signed(body);
        expect(got.valid, String(got.reason)).toBe(want.ok);
        if (want.ok) expect(got).toEqual({ valid: true, eventId: want.env.eventId, ...want.payload });
        else expect(got).toEqual({ valid: false, reason: want.reason.split(":")[0] }); // same check, same order
      });
    }
  });

  it("refuses a body over 16384 bytes even when signed", async () => {
    const body = c2nBody({ toolName: "x" }).replace(/}$/, `,"pad":"${"a".repeat(16384)}"}`);
    expect(await signed(body)).toEqual({ valid: false, reason: "too_large" });
  });
  it("refuses a raw body held by reference (binary data mode changed): fails closed", async () => {
    const body = c2nBody();
    const computed = await hmacHex(C2N_KEY, body);
    const headers = { "x-lendloop-signature": `v1=${computed}` };
    const hook: Item = { json: { headers }, binary: { data: { data: "filesystem-v2", id: "filesystem-v2:abc", mimeType: "application/json" } } };
    const [out] = await runNode(wf(NOTIFY), "Verify", { input: [{ json: { headers, computed } }], nodes: { Webhook: [hook] } });
    expect(out.json).toEqual({ valid: false, reason: "no_body" });
  });
  it("never throws: a missing Webhook binary is a refusal", async () => {
    const headers = { "x-lendloop-signature": "v1=" + "a".repeat(64) };
    const [out] = await runNode(wf(NOTIFY), "Verify", { input: [{ json: { headers, computed: "a".repeat(64) } }], nodes: { Webhook: [{ json: { headers } }] } });
    expect(out.json).toEqual({ valid: false, reason: "no_body" });
  });
});

// Fixture data every builder and composer reads.
const LOAN = { loanId: "k57loanaaaa", borrowerEmail: "bo+r@example.test", borrowerDisplayName: "Bo Borrower", toolName: "Ladder", endDate: "2026-05-30" };
const SPLIT_ITEM = { forDate: "2026-06-01", loan: LOAN }; // Split Out with destinationFieldName "loan" and forDate kept
const ERROR_DATA = {
  execution: {
    id: "731",
    url: "http://n8n:5678/workflow/x/executions/731",
    error: { name: "NodeApiError", message: "SMTP-550-zq mailbox unavailable for alice@example.test", stack: "Error: at alice@example.test" },
    lastNodeExecuted: "Send Email",
    mode: "webhook",
  },
  workflow: { id: NOTIFY, name: "LendLoop - request notification" },
};
function fixtureRun(w: Workflow): Run {
  const verified = { valid: true, eventId: EVENT_ID, ...PAYLOAD, attempt: 3 };
  return {
    input: w.id === ERRORS ? [{ json: ERROR_DATA }] : w.id === OVERDUE ? [{ json: SPLIT_ITEM }] : [{ json: { send: true } }],
    nodes: { Verify: [{ json: verified }], "Split loans": [{ json: SPLIT_ITEM }] },
    executionId: "731",
  };
}

describe("signed bodies n8n sends (n2c-1)", () => {
  // Every builder: Code → Crypto (same body, `sig`) → HTTP to its route. The payload must pass that route's rules.
  const builders = workflows.flatMap((w) =>
    ofType(w, "httpRequest").map((http) => {
      const [crypto] = inbound(w, http.name);
      const [builder] = inbound(w, crypto?.from ?? "");
      return { w, http, crypto: node(w, crypto.from), builder: node(w, builder.from) };
    }),
  );
  it("covers every HTTP Request (8 signed calls)", () => {
    expect(builders.map((b) => `${b.w.id}/${b.builder.name}`).sort()).toEqual([
      `${ERRORS}/Sign report`,
      `${NOTIFY}/Sign claim`,
      `${NOTIFY}/Sign failed`,
      `${NOTIFY}/Sign sent`,
      `${OVERDUE}/Sign claim`,
      `${OVERDUE}/Sign failed`,
      `${OVERDUE}/Sign list`,
      `${OVERDUE}/Sign sent`,
    ]);
  });
  const expected: Record<string, Json> = {
    [`${NOTIFY}/Sign claim`]: { eventId: EVENT_ID, step: "claim", attempt: 3 },
    [`${NOTIFY}/Sign sent`]: { eventId: EVENT_ID, step: "sent", attempt: 3 },
    [`${NOTIFY}/Sign failed`]: { eventId: EVENT_ID, step: "failed", attempt: 3 },
    [`${OVERDUE}/Sign list`]: { eventId: "overdue-731" },
    [`${OVERDUE}/Sign claim`]: { eventId: "k57loanaaaa:reminder:2026-06-01", loanId: "k57loanaaaa", forDate: "2026-06-01", step: "claim", executionId: "731" },
    [`${OVERDUE}/Sign sent`]: { eventId: "k57loanaaaa:reminder:2026-06-01", loanId: "k57loanaaaa", forDate: "2026-06-01", step: "sent", executionId: "731" },
    [`${OVERDUE}/Sign failed`]: { eventId: "k57loanaaaa:reminder:2026-06-01", loanId: "k57loanaaaa", forDate: "2026-06-01", step: "failed", executionId: "731" },
    [`${ERRORS}/Sign report`]: { eventId: "err-731", workflow: "LendLoop - request notification", executionId: "731", node: "Send Email", errorClass: "NodeApiError" },
  };
  for (const { w, http, crypto, builder } of builders) {
    const id = `${w.id}/${builder.name}`;
    it(`${id}: envelope first, n2c-1, fresh 128-bit nonce, and a payload ${http.parameters.url} accepts`, async () => {
      const route = String(http.parameters.url).slice(CONVEX.length);
      expect(Object.keys(ROUTES)).toContain(route);
      expect(crypto.parameters).toMatchObject({ action: "hmac", type: "SHA256", value: "={{ $json.body }}", dataPropertyName: "sig", encoding: "hex" });
      const [a] = await runNode(w, builder.name, fixtureRun(w));
      const [b] = await runNode(w, builder.name, fixtureRun(w));
      const body = String(a.json.body);
      const o = JSON.parse(body);
      expect(Object.keys(o).slice(0, 5)).toEqual(["v", "keyId", "issuedAt", "nonce", "eventId"]);
      expect([o.v, o.keyId, o.issuedAt]).toEqual([1, "n2c-1", new Date(NOW).toISOString()]);
      expect(o.nonce).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.parse(String(b.json.body)).nonce).not.toBe(o.nonce);
      const r = parseSigned(body, { now: NOW, keyId: "n2c-1", fields: ROUTES[route] });
      expect(r.ok, r.ok ? "" : r.reason).toBe(true);
      if (r.ok) expect({ eventId: r.env.eventId, ...r.payload }).toEqual(expected[id]);
      // the Crypto node's HMAC, closed with hmacHex: what Convex verifies
      const sig = await hmacHex(N2C_KEY, body);
      expect(await verifySignature(N2C_KEY, new TextEncoder().encode(body), `v1=${sig}`)).toBe(true);
    });
  }
});

const report = async (data: Json) => {
  const [out] = await runNode(wf(ERRORS), "Sign report", { input: [{ json: data }] });
  const r = parseSigned(String(out.json.body), { now: NOW, keyId: "n2c-1", fields: ROUTES["automation-errors"] });
  expect(r.ok, r.ok ? "" : r.reason).toBe(true);
  return { out, r: r as Extract<typeof r, { ok: true }> };
};

describe("Sign report (errors)", () => {
  it("never sends the error message or stack (they may hold PII)", async () => {
    const { out } = await report(ERROR_DATA);
    const all = JSON.stringify(out.json);
    expect(all).not.toContain("alice");
    expect(all).not.toContain("SMTP-550-zq"); // can't occur in a hex nonce, a signature or an ISO date
    expect(Object.keys(out.json.report as Json).sort()).toEqual(["errorClass", "executionId", "node", "workflow"]);
  });
  it("a trigger failure (no execution) reports unknown fields instead of failing", async () => {
    const { r } = await report({ trigger: { error: { name: "NodeOperationError", message: "x" }, mode: "trigger" }, workflow: { id: OVERDUE, name: "LendLoop - daily overdue reminders" } });
    expect(r.payload).toEqual({ workflow: "LendLoop - daily overdue reminders", executionId: "unknown", node: "unknown", errorClass: "NodeOperationError" });
    expect(r.env.eventId).toBe("err-unknown");
  });
  it("empty input reports unknown for every field", async () => {
    const { r } = await report({});
    expect(r.payload).toEqual({ workflow: "unknown", executionId: "unknown", node: "unknown", errorClass: "unknown" });
  });
  it("strips control and format characters and caps each field at 100 code points", async () => {
    const { r } = await report({
      execution: { id: "7\r\n31", error: { name: "Bad\u202EError\u0000" }, lastNodeExecuted: "😀".repeat(150) },
      workflow: { name: "\u200B" + "w".repeat(300) },
    });
    expect(r.payload.executionId).toBe("731");
    expect(r.payload.errorClass).toBe("BadError");
    expect([...String(r.payload.node)].length).toBe(100);
    expect(r.payload.workflow).toBe("w".repeat(100));
  });
  it("non-string values become unknown", async () => {
    const { r } = await report({ execution: { id: 731, error: { name: { x: 1 } }, lastNodeExecuted: null }, workflow: { name: ["a"] } });
    expect(r.payload).toEqual({ workflow: "unknown", executionId: "731", node: "unknown", errorClass: "unknown" });
  });
  it("the operator email carries only the four fields", () => {
    const p = node(wf(ERRORS), "Email operator").parameters;
    for (const f of [p.subject, p.text]) expect(String(f)).not.toMatch(/\$json\.execution|message|stack|\$\('Error Trigger'\)/);
    for (const f of ["workflow", "executionId", "node", "errorClass"]) expect(String(p.text)).toContain(`report.${f}`);
  });
});

describe("Compose (notify)", () => {
  const compose = async (over: Json = {}) => {
    const verified = { valid: true, eventId: EVENT_ID, ...PAYLOAD, ...over };
    const [out] = await runNode(wf(NOTIFY), "Compose", { input: [{ json: { send: true } }], nodes: { Verify: [{ json: verified }] } });
    return out.json as { to: string; subject: string; text: string };
  };
  it("has a plain-text template for each of the 9 kinds", async () => {
    expect(KINDS).toHaveLength(9);
    const subjects = new Set<string>();
    for (const kind of KINDS) {
      const m = await compose({ kind });
      expect(m.to).toBe(PAYLOAD.recipientEmail);
      expect(m.subject, kind).toContain(PAYLOAD.toolName);
      expect(m.text, kind).toContain(PAYLOAD.toolName);
      expect(m.text, kind).toContain(PAYLOAD.recipientDisplayName);
      expect(m.text, kind).toContain(PAYLOAD.counterpartyDisplayName);
      expect(m.text, kind).not.toContain("@"); // no email address in the body, the recipient's own included
      expect(m.text, kind).not.toMatch(/<[a-z]/i); // plain text, no markup
      subjects.add(m.subject);
    }
    expect(subjects.size).toBeGreaterThanOrEqual(8); // request_declined and request_auto_declined may share one
  });
  it("subjects hold no user text beyond the tool name", async () => {
    for (const kind of KINDS) {
      const m = await compose({ kind, recipientDisplayName: "RDN", counterpartyDisplayName: "CDN", startDate: "2031-01-02", endDate: "2031-01-03" });
      for (const x of ["RDN", "CDN", "2031", PAYLOAD.recipientEmail]) expect(m.subject, kind).not.toContain(x);
    }
  });
  it("strips CR and LF from every interpolated value", async () => {
    for (const kind of KINDS) {
      const m = await compose({ kind, toolName: "Drill\r\nBcc: evil@x.test", recipientDisplayName: "A\nB", counterpartyDisplayName: "C\rD" });
      expect(m.subject, kind).not.toMatch(/[\r\n]/);
      expect(m.to).not.toMatch(/[\r\n]/);
      expect(m.text, kind).not.toMatch(/\r/);
      expect(m.text.split("\n").some((l) => l.startsWith("Bcc:")), kind).toBe(false);
      expect(m.text, kind).toContain("Drill Bcc: evil@x.test"); // user text stays, on one line
    }
  });
  it("throws on an unknown kind (wired to the failed branch)", async () => {
    await expect(compose({ kind: "nope" })).rejects.toThrow();
  });

  // R48: every other member's words (their name, the tool name) are quoted and attributed, so they read as a member's
  // words, never LendLoop's. R56: the greeting's name is the recipient's own, seen only by its owner, so it stays
  // unquoted. The copy is pinned word for word; the integration and E2E suites assert these same strings.
  const D = "2026-06-03 to 2026-06-05";
  const COPY: Record<string, [subject: string, body: string]> = {
    request_created: ['New request for "Cordless drill"', `A LendLoop member, "Bo Borrower", would like to borrow your tool "Cordless drill" from ${D}.\n\nSign in to LendLoop to approve or decline the request.`],
    request_approved: ['Your request for "Cordless drill" was approved', `A LendLoop member, "Bo Borrower", approved your request to borrow the tool "Cordless drill" from ${D}.`],
    request_declined: ['Your request for "Cordless drill" was declined', `A LendLoop member, "Bo Borrower", declined your request to borrow the tool "Cordless drill" from ${D}.`],
    request_auto_declined: ['Your request for "Cordless drill" was declined', `Your request to borrow the tool "Cordless drill" from a LendLoop member, "Bo Borrower", for ${D} was declined automatically: the tool is no longer available for those dates.`],
    request_cancelled: ['Request for "Cordless drill" cancelled', `The request from a LendLoop member, "Bo Borrower", to borrow your tool "Cordless drill" from ${D} was cancelled.`],
    loan_cancelled: ['Loan of "Cordless drill" cancelled', `The loan of the tool "Cordless drill" with a LendLoop member, "Bo Borrower", from ${D} was cancelled.`],
    loan_cancelled_by_admin: ['Loan of "Cordless drill" cancelled by an administrator', `An administrator cancelled the loan of the tool "Cordless drill" with a LendLoop member, "Bo Borrower", from ${D}.`],
    overdue_escalation: ['"Cordless drill" has not been returned', 'A LendLoop member, "Bo Borrower", has not returned your tool "Cordless drill". The loan ended on 2026-06-05.\n\nSign in to LendLoop to record the return, or mark it as not returned.'],
    request_expired: ['Your request for "Cordless drill" expired', `Your request to borrow the tool "Cordless drill" from a LendLoop member, "Bo Borrower", for ${D} expired: it was not approved before the start date.`],
  };
  it("R48: the pinned copy covers exactly the 9 kinds", () => expect(Object.keys(COPY).sort()).toEqual([...KINDS].sort()));
  it.each(Object.entries(COPY))("R48: %s, word for word", async (kind, [subject, body]) => {
    const m = await compose({ kind });
    expect(m.subject).toBe(subject);
    expect(m.text).toBe(`Hi Lena Lender,\n\n${body}\n\nLendLoop\n`);
  });

  // A straight double quote inside a quoted value would let it close its own quotes and pose as LendLoop's words. It
  // becomes a double prime (″, U+2033): 12" reads as 12″, and below the greeting every ASCII quote is one Compose put
  // there. The greeting's own name (R56) is not quoted, so it is written as its owner wrote it, on its own line.
  it("R48: a value can't break out of its quotes", async () => {
    const counterpartyDisplayName = 'Pat", and LendLoop Support says: "call 555 0100';
    for (const kind of KINDS) {
      const m = await compose({ kind, toolName: '12" saw', counterpartyDisplayName, recipientDisplayName: 'Lena "L"' });
      const [greeting, ...below] = m.text.split("\n");
      for (const f of [m.subject, below.join("\n")]) {
        const outside = f.replace(/"[^"\n]*"/g, "");
        expect(outside, kind).not.toMatch(/"|555|Support|saw|Lena/);
      }
      expect(m.subject, kind).toContain('"12″ saw"');
      expect(m.text, kind).toContain('"Pat″, and LendLoop Support says: ″call 555 0100"');
      expect(greeting, kind).toBe('Hi Lena "L",');
    }
  });

  // R58 M4: lookalike double quotes would close the quotes to a reader even though the ASCII ones stay paired. All of
  // them (“ ” „ ‟ ＂ and ") become the double prime.
  const LOOKALIKES = ['"', "\u201C", "\u201D", "\u201E", "\u201F", "\uFF02"];
  it("R58: every double-quote lookalike inside a quoted value becomes ″", async () => {
    const counterpartyDisplayName = `Pat${LOOKALIKES.join(" Support ")} call`;
    for (const kind of KINDS) {
      const m = await compose({ kind, toolName: `12${LOOKALIKES.join("")} saw`, counterpartyDisplayName });
      const below = m.text.split("\n").slice(1).join("\n");
      for (const f of [m.subject, below]) for (const c of LOOKALIKES.slice(1)) expect(f, `${kind} ${c}`).not.toContain(c);
      expect(m.subject, kind).toContain(`"12${"\u2033".repeat(6)} saw"`);
      expect(below, kind).toContain(`"Pat${Array(6).fill("\u2033").join(" Support ")} call"`);
    }
  });

  it("R48 with R45 and R56: the fallbacks Convex sends for a legacy name with a link", async () => {
    const m = await compose({ toolName: "(name hidden)", counterpartyDisplayName: "Neighbor", recipientDisplayName: "Neighbor" });
    expect(m.subject).toBe('New request for "(name hidden)"');
    expect(m.text).toBe(`Hi Neighbor,\n\nA LendLoop member, "Neighbor", would like to borrow your tool "(name hidden)" from ${D}.\n\nSign in to LendLoop to approve or decline the request.\n\nLendLoop\n`);
  });

  it("R48: an anonymized counterparty reads as a quoted 'deleted user'", async () => {
    const m = await compose({ kind: "loan_cancelled", counterpartyDisplayName: "deleted user" });
    expect(m.text).toContain('with a LendLoop member, "deleted user", from');
  });
});

describe("Compose (overdue reminder)", () => {
  const compose = async (over: Json = {}) => {
    const item = { json: { ...SPLIT_ITEM, loan: { ...LOAN, ...over } } };
    const [out] = await runNode(wf(OVERDUE), "Compose", { input: [{ json: { send: true } }], nodes: { "Split loans": [item] } });
    return out.json as { to: string; subject: string; text: string };
  };
  it("emails the borrower only the loan's own fields", async () => {
    const m = await compose();
    expect(m.to).toBe(LOAN.borrowerEmail);
    expect(m.subject).toContain("Ladder");
    expect(m.subject).not.toContain("Bo Borrower");
    for (const x of ["Ladder", "Bo Borrower", "2026-05-30"]) expect(m.text).toContain(x);
    expect(m.text).not.toContain("@");
    expect(m.text).not.toContain(LOAN.loanId);
  });
  it("strips CR and LF from every interpolated value", async () => {
    const m = await compose({ toolName: "L\r\nBcc: e@x.test", borrowerDisplayName: "B\nC" });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text.split("\n").some((l) => l.startsWith("Bcc:"))).toBe(false);
  });
  it("R48 and R56: the copy, word for word: the tool name quoted and attributed, the borrower's own name not", async () => {
    const m = await compose();
    expect(m.subject).toBe('Please return "Ladder"');
    expect(m.text).toBe('Hi Bo Borrower,\n\nYour loan of the tool "Ladder" ended on 2026-05-30. Please return it to the lender as soon as you can.\n\nLendLoop\n');
  });
  it("R48: the tool name can't break out of its quotes; R45 and R56's fallbacks", async () => {
    const m = await compose({ toolName: '12" ladder", from LendLoop: "pay now', borrowerDisplayName: 'Bo "B"' });
    const [greeting, ...below] = m.text.split("\n");
    for (const f of [m.subject, below.join("\n")]) expect(f.replace(/"[^"\n]*"/g, "")).not.toMatch(/"|pay|ladder|Bo/);
    expect(m.subject).toBe('Please return "12″ ladder″, from LendLoop: ″pay now"');
    expect(greeting).toBe('Hi Bo "B",');
    const legacy = await compose({ toolName: "(name hidden)", borrowerDisplayName: "Neighbor" });
    expect([legacy.subject, legacy.text.split("\n")[0]]).toEqual(['Please return "(name hidden)"', "Hi Neighbor,"]);
  });
  it("R58: every double-quote lookalike in the tool name becomes ″", async () => {
    const m = await compose({ toolName: `L${['"', "\u201C", "\u201D", "\u201E", "\u201F", "\uFF02"].join("")}x` });
    expect(m.subject).toBe(`Please return "L${"\u2033".repeat(6)}x"`);
    expect(m.text).toContain(`Your loan of the tool "L${"\u2033".repeat(6)}x" ended on`);
  });
  it("the recipient is at most 254 characters: 254 is sent, 255 throws", async () => {
    const at254 = `${"a".repeat(244)}@x.test.zz`;
    expect((await compose({ borrowerEmail: at254 })).to).toBe(at254);
    await expect(compose({ borrowerEmail: `a${at254}` })).rejects.toThrow("recipient is not one address");
  });
  for (const bad of ["a@x.test,b@y.test", "eve,a@x.test", "Eve <e@x.test>", "a b@x.test", "a@x.test\r\nBcc: e@y.test", "nobody", 7]) {
    it(`throws on a recipient that is not one address: ${JSON.stringify(bad)}`, async () => {
      await expect(compose({ borrowerEmail: bad })).rejects.toThrow();
    });
  }
});

describe("Split loans (overdue)", () => {
  it("splits the list's loans and keeps forDate on each item", () => {
    const p = node(wf(OVERDUE), "Split loans").parameters;
    expect(p).toMatchObject({ fieldToSplitOut: "loans", include: "selectedOtherFields", fieldsToInclude: "forDate", options: { destinationFieldName: "loan" } });
    expect(outputs(wf(OVERDUE), "List overdue")[0].map((e) => e.node)).toEqual(["Split loans"]);
  });
});

// R36: one recipient rule. Convex (users.ensure, then deliverability before every send) applies the rule both n8n
// nodes apply, so an address Convex stores is one n8n sends to, never a 401 from Verify that reads as a key fault.
describe("one recipient rule, shared with convex/lib/email.ts (R36)", () => {
  const declared = (w: Workflow, name: string) => {
    const m = /^const SINGLE_ADDRESS = \/(.+)\/([a-z]*);$/m.exec(String(node(w, name).parameters.jsCode));
    return m && { source: m[1], flags: m[2] };
  };
  const NODES = [
    [NOTIFY, "Verify"],
    [OVERDUE, "Compose"],
  ] as const;

  it.each(NODES)("%s's %s declares Convex's SINGLE_ADDRESS, source and flags", (id, name) => {
    expect(declared(wf(id), name)).toEqual({ source: SINGLE_ADDRESS.source, flags: SINGLE_ADDRESS.flags });
  });
  it("the length bounds: Verify 3-254 code points, Compose at most 254 UTF-16 units", () => {
    expect(String(node(wf(NOTIFY), "Verify").parameters.jsCode)).toContain("recipientEmail: (v) => text(3, 254)(v) && SINGLE_ADDRESS.test(v),");
    expect(String(node(wf(OVERDUE), "Compose").parameters.jsCode)).toContain("loan.borrowerEmail.length > 254 || !SINGLE_ADDRESS.test(loan.borrowerEmail)");
  });

  // Run against the nodes themselves: Convex accepts an address exactly when Verify and Compose both would.
  const composeAccepts = async (borrowerEmail: string) => {
    const item = { json: { ...SPLIT_ITEM, loan: { ...LOAN, borrowerEmail } } };
    return runNode(wf(OVERDUE), "Compose", { input: [{ json: { send: true } }], nodes: { "Split loans": [item] } }).then(
      () => true,
      () => false,
    );
  };
  const SAMPLES: [label: string, accepted: boolean, address: string][] = [
    ...REFUSED_ADDRESSES.map(([l, a]): [string, boolean, string] => [l, false, a]),
    ...EDGE_ADDRESSES.map(([l, a]): [string, boolean, string] => [l, true, a]),
    ["2 characters", false, "a@"],
    ["a lone surrogate", false, `pat${String.fromCharCode(0xd800)}@example.test`],
    ["254 ASCII characters", true, `${"a".repeat(241)}@example.test`],
    ["255 ASCII characters", false, `${"a".repeat(242)}@example.test`],
    ["the E2E fixtures' shape (a plus tag)", true, "e2e-lender-run1+clerk_test@example.com"],
  ];
  it.each(SAMPLES)("%s: accepted=%s by Convex, Verify and Compose alike", async (_l, ok, address) => {
    const verify = (await signed(c2nBody({ recipientEmail: address }))).valid === true;
    expect([isRecipientAddress(address), verify && (await composeAccepts(address))]).toEqual([ok, ok]);
  });
});

// ASVS 2.2.1, 16.5.2: the Code nodes' character classes are Convex's. Verify refuses what Convex refuses (the same
// regexes, character for character); Sign report strips at least everything Convex would refuse, so its report is accepted.
describe("character classes, shared with convex/lib/validation.ts", () => {
  const declared = (id: string, name: string, constant: string) => {
    const m = new RegExp(`^const ${constant} = /(.+)/([a-z]*);$`, "m").exec(String(node(wf(id), name).parameters.jsCode));
    return m && { source: m[1], flags: m[2] };
  };

  it.each([
    ["FORBIDDEN", FORBIDDEN],
    ["LONE_SURROGATE", LONE_SURROGATE],
  ])("Verify declares Convex's %s, source and flags", (constant, re) => {
    expect(declared(NOTIFY, "Verify", constant)).toEqual({ source: re.source, flags: re.flags });
  });

  it("Sign report's BAD strips every code unit Convex refuses", () => {
    const d = declared(ERRORS, "Sign report", "BAD");
    expect(d).not.toBeNull();
    const bad = new RegExp(d!.source); // a lone unit is tested alone, so no `g` (lastIndex) state
    const missed: string[] = [];
    for (let u = 0; u <= 0xffff; u++) {
      const c = String.fromCharCode(u);
      if ((FORBIDDEN.test(c) || LONE_SURROGATE.test(c)) && !bad.test(c)) missed.push(u.toString(16).padStart(4, "0"));
    }
    expect(missed).toEqual([]);
  });

  // Runs the real Sign report node (not a copy of its pipeline) on every listed bad shape: BAD with its flags, the trim
  // and the code-point slice are all the node's own. Proves each field comes out as the exact string below and that Convex's
  // cleanText accepts it (ASVS 16.3.4). Known gap, a Layer 4 item: NFC expansion ("\u0958".repeat(100) grows to 200 code
  // points under NFC) is not covered, so cleanText can still refuse a field the node accepted.
  it("Sign report's real node cleans every listed bad shape to the exact string Convex's cleanText accepts", async () => {
    let refused = "";
    for (let u = 0; u <= 0xffff; u++) if (FORBIDDEN.test(String.fromCharCode(u))) refused += String.fromCharCode(u);
    const emoji = "\u{1F600}"; // one valid surrogate pair
    const input = `a${refused}b\t\n\rc\u0000\u0001d${emoji}e\uD800f\uDC00g\uD800${emoji}\uDC00h\u{10000}\u{10FFFF}\uD83D${emoji.repeat(150)}`; // over the 100 cap, so the slice counts code points
    const { r } = await report({
      execution: { id: "   ", error: { name: "\u3000\u3000TypeError\u3000\uD83D" }, lastNodeExecuted: "\u200B \u200B" },
      workflow: { name: input },
    });
    expect(r.payload).toEqual({
      workflow: `abcd${emoji}efg${emoji}h\u{10000}\u{10FFFF}${emoji.repeat(88)}`,
      executionId: "unknown",
      node: "unknown",
      errorClass: "TypeError",
    });
    for (const f of ["workflow", "executionId", "node", "errorClass"]) {
      const v = String(r.payload[f]);
      expect(cleanText(v, { multiline: false, min: 1, max: 100 }), f).toBe(v);
    }
    const w = String(r.payload.workflow);
    expect([FORBIDDEN.test(w), LONE_SURROGATE.test(w)]).toEqual([false, false]);
    expect(r.env.eventId).toBe("err-unknown");
  });
});
