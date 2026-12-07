// Compose-stack plumbing for the integration tests and tests/e2e/automation.spec.ts (Task 8). The HMAC keys are read
// from the test stack's secrets-test/compose.env here and nowhere else, held in memory and never printed: callers name a key, they never see it. Every
// external command gets an args array (no shell). Mailpit is shared and noisy (R17), so a test reads its emails only
// through mailTo, scoped to its own recipient AND a marker it controls (a unique tool name in the subject).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../convex/_generated/api";
import { addDays } from "../../convex/lib/dates";
import { SIGNATURE_HEADER, buildBody, hmacHex } from "../../convex/lib/signing";
import { clerkApi, convexAs, newPassword, newSecret } from "../e2e/harness";
import { addressesInRaw } from "./raw-mail";

// The test stack's URLs and env file, from .env.test.local (loadTestStack in tests/test-stack.ts). No default: every
// default would be the dev stack's (127.0.0.1:5678, secrets/compose.env), so an unset one stops the run here.
function stackEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`${name} is not set: these helpers run on the test stack only (tests/test-stack.ts loads .env.test.local); run scripts/test-stack.sh up`);
  return v;
}
export const N8N = stackEnv("LENDLOOP_N8N_URL");
export const NOTIFY_URL = `${N8N}/webhook/lendloop-notify`;
export const SITE = stackEnv("LENDLOOP_CONVEX_SITE_URL"); // Convex HTTP actions
const CONVEX = stackEnv("CONVEX_SELF_HOSTED_URL");
const MAILPIT = `${stackEnv("LENDLOOP_MAILPIT_URL")}/api/v1`;
export const C2N_ID = "c2n-1"; // fixed: setup-automation.sh refuses any other key id
export const N2C_ID = "n2c-1";
export const OPS = "ops@lendloop.test";
export const NOREPLY = "noreply@lendloop.test";
export const OVERDUE_WORKFLOW = "LendLoop - daily overdue reminders";
export const NOTIFY_WORKFLOW = "LendLoop - request notification";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Polls `probe` until it returns something other than undefined; a bounded wait, never a fixed sleep.
export async function until<T>(what: string, timeoutMs: number, probe: () => T | undefined | Promise<T | undefined>, everyMs = 2_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
    await sleep(everyMs);
  }
}

// ---- the env file's keys and signed requests ----
export type KeyName = "LENDLOOP_C2N_KEY" | "LENDLOOP_N2C_KEY";
let keys: Map<string, string> | undefined;
// The HMAC keys and Mailpit's password from the stack's env file, all hex: secrets-test/compose.env, which the guard
// (tests/test-stack.ts) requires, and where scripts/test-stack.sh keeps the keys. The last line wins, as in
// setup-automation.sh.
const ENV_FILE = stackEnv("LENDLOOP_ENV_FILE");
function fromEnvFile(name: KeyName | "MAILPIT_UI_PASSWORD"): string | undefined {
  keys ??= new Map(
    readFileSync(ENV_FILE, "utf8")
      .split("\n")
      .map((l) => /^(LENDLOOP_[A-Z0-9_]+_KEY|MAILPIT_UI_PASSWORD)=([0-9a-f]+)$/.exec(l.trim()))
      .filter((m) => m !== null)
      .map((m) => [m[1], m[2]]),
  );
  return keys.get(name);
}
function key(name: KeyName): string {
  const k = fromEnvFile(name);
  if (k === undefined || !/^[0-9a-f]{64}$/.test(k)) throw new Error(`${name} is not set in ${ENV_FILE}: run scripts/test-stack.sh up`);
  return k;
}

export const sign = async (keyName: KeyName, body: string | Uint8Array<ArrayBuffer>) => `v1=${await hmacHex(key(keyName), body)}`;

export type Reply = { status: number; type: string | null; cache: string | null; headers: Headers; text: string };
export async function post(url: string, body: string | Uint8Array<ArrayBuffer>, signature?: string): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers[SIGNATURE_HEADER] = signature;
  const res = await fetch(url, { method: "POST", headers, body, redirect: "manual" });
  return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), headers: res.headers, text: await res.text() };
}
// Status and parsed body, for toEqual against the generic replies.
export const reply = (r: Reply) => ({ status: r.status, body: JSON.parse(r.text) as unknown });

export async function signedPost(url: string, keyName: KeyName, keyId: string, payload: { eventId: string } & Record<string, unknown>, now = Date.now()) {
  const { eventId, ...fields } = payload;
  const body = buildBody(keyId, eventId, fields, now);
  const signature = await sign(keyName, body);
  return { ...(await post(url, body, signature)), body, signature };
}

// A C2N notification payload Verify accepts; tests override what they're about.
export const notifyPayload = (o: { eventId: string } & Record<string, unknown>) => ({
  kind: "request_created",
  recipientEmail: "nobody@lendloop.test",
  recipientDisplayName: "Probe",
  counterpartyDisplayName: "Probe",
  toolName: "Probe",
  startDate: "2026-12-03",
  endDate: "2026-12-04",
  status: "requested",
  attempt: 1,
  ...o,
});

// ---- Mailpit ----
type Addr = { Name: string; Address: string };
export type Mail = { ID: string; From: Addr; To: Addr[]; Subject: string; Snippet: string };
export type Message = { From: Addr; To: Addr[]; Cc: Addr[] | null; Bcc: Addr[] | null; ReplyTo: Addr[] | null; Subject: string; Text: string };

// Mailpit asks for a login since C6 (user lendloop, scripts/gen-secrets.sh). A stack set up before it has no password in
// its env file and no login, so nothing is sent.
async function mailpit(path: string, init?: RequestInit): Promise<Response> {
  const password = fromEnvFile("MAILPIT_UI_PASSWORD");
  const auth: Record<string, string> = password === undefined ? {} : { authorization: `Basic ${Buffer.from(`lendloop:${password}`).toString("base64")}` };
  const r = await fetch(`${MAILPIT}${path}`, { ...init, headers: { ...auth, ...(init?.headers as Record<string, string> | undefined) } });
  if (!r.ok) throw new Error(`Mailpit ${init?.method ?? "GET"} ${path}: ${r.status}`);
  return r;
}
export const clearMail = async () => void (await mailpit("/messages", { method: "DELETE" }));
export const mail = async () => ((await (await mailpit("/messages?limit=1000")).json()) as { messages: Mail[] }).messages;
// Text with SMTP's CRLF line ends turned into LF.
export async function message(id: string): Promise<Message> {
  const m = (await (await mailpit(`/message/${id}`)).json()) as Message;
  return { ...m, Text: m.Text.replace(/\r\n/g, "\n") };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// This test's emails: addressed to `to` and carrying `marker` in the subject.
export const mailTo = async (to: string, marker: string) => (await mail()).filter((m) => m.To.some((a) => same(a.Address, to)) && m.Subject.includes(marker));

export const waitForMail = (to: string, marker: string, timeoutMs = 120_000, count = 1) =>
  until(`${count} email(s) to ${to} about ${marker}`, timeoutMs, async () => {
    const m = await mailTo(to, marker);
    return m.length >= count ? m : undefined;
  });

// The count stays exactly `count` for `ms`: fails on the first extra (or missing) email.
export async function mailStays(to: string, marker: string, count: number, ms: number): Promise<void> {
  const end = Date.now() + ms;
  do {
    const n = (await mailTo(to, marker)).length;
    if (n !== count) throw new Error(`expected exactly ${count} email(s) to ${to} about ${marker}, got ${n}`);
    await sleep(2_000);
  } while (Date.now() < end);
}

// Every address anywhere in the raw message, parsed as a mail client reads it (raw-mail.ts; unit-tested in
// tests/unit/raw-mail.test.ts). Message-ID is left out: it is an id in address form, not anyone's address.
export async function addressesIn(id: string): Promise<string[]> {
  return addressesInRaw(await (await mailpit(`/message/${id}/raw`)).text());
}

// ---- docker compose ----
const cmd = (file: string, args: string[]) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
export const compose = (...args: string[]) => cmd("docker", ["compose", ...args]);

const convexUp = () =>
  until("Convex /version", 120_000, async () => {
    try {
      return (await fetch(`${CONVEX}/version`, { signal: AbortSignal.timeout(5_000) })).ok ? true : undefined;
    } catch {
      return undefined;
    }
  });
// Unpauses a paused service. A running service that isn't paused makes `docker compose unpause` fail, and that one
// failure is tolerated; any other is thrown.
export function unpause(service: string): void {
  try {
    compose("unpause", service);
  } catch (e) {
    if (!/Container \w+ is not paused/.test(String((e as { stderr?: unknown }).stderr))) throw e;
  }
}
// Health checks fail while a container is paused, so it can be `unhealthy` right after unpausing, which
// `up --wait` would refuse: wait for the next passing check first.
export const healthy = (service: string) =>
  until(`${service} to be healthy`, 120_000, () => (compose("ps", "--format", "{{.Health}}", service).trim() === "healthy" ? true : undefined));

export const ALL_SERVICES = ["convex-backend", "n8n", "n8n-runners", "mailpit"];
// The host's way in answers again: a container's own health check passes before its proxy reaches it.
const answers = (what: string, probe: () => Promise<unknown>) =>
  until(`${what} to answer`, 120_000, () => probe().then(() => true, () => undefined));
// Starts what is stopped and waits for health (a no-op for running services), then until each restored service answers
// from the host: Convex on /version, n8n on /healthz and Mailpit's API, both through their proxies (intermittent failure:
// the overdue reminder test ran right after the outage test's restore, before n8n and Mailpit answered).
export async function restore(...services: string[]): Promise<void> {
  compose("up", "-d", "--wait", ...services);
  if (services.includes("convex-backend")) await convexUp();
  if (services.includes("n8n"))
    await answers("n8n /healthz", async () => {
      if (!(await fetch(`${N8N}/healthz`, { signal: AbortSignal.timeout(5_000) })).ok) throw new Error("not yet");
    });
  if (services.includes("mailpit")) await answers("Mailpit's API", () => mailpit("/info", { signal: AbortSignal.timeout(5_000) }));
}

// ---- Convex CLI: scripts/convex.sh, with the test Convex's admin key from secrets-test/convex-admin.env ----
const convex = (...args: string[]) => cmd("bash", ["scripts/convex.sh", ...args]);
export function convexRun<T = unknown>(fn: string, args: Record<string, unknown> = {}): T {
  const out = convex("run", fn, JSON.stringify(args)).trim();
  return (out === "" ? null : JSON.parse(out)) as T;
}
export const convexData = <T>(table: string, limit = 300): T[] =>
  convex("data", table, "--limit", String(limit), "--format", "jsonLines")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);

export function convexImport(table: string, docs: object[]): void {
  const dir = mkdtempSync(join(tmpdir(), "lendloop-seed-"));
  try {
    const file = join(dir, `${table}.jsonl`);
    writeFileSync(file, docs.map((d) => JSON.stringify(d)).join("\n") + "\n");
    convex("import", "--table", table, "--append", file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type OutboxRow = { _id: string; eventKey: string; kind: string; loanId: string; status: string; attempts: number; lastError?: string };
export const outboxFor = (loanId: string, kind: string) => convexData<OutboxRow>("outbox").filter((r) => r.loanId === loanId && r.kind === kind);
export type Reminder = { loanId: string; forDate: string; status: string; executionId: string };
export type AutomationEvent = { kind: string; detail: string; at: number };

// ---- n8n ----
// Read-only by default: the session starts every transaction read-only (a statement could still lift it; none here does).
const n8nSql = (sql: string) =>
  compose("exec", "-T", "-e", "PGOPTIONS=-c default_transaction_read_only=on", "n8n-postgres", "psql", "-U", "n8n", "-d", "n8n", "-tAc", sql).trim();
const rows = (sql: string) =>
  n8nSql(sql)
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("|"));
export type Execution = { id: number; workflowId: string; mode: string; status: string };
export const lastExecutionId = () => Number(n8nSql("select coalesce(max(id), 0) from execution_entity"));
// The runs n8n kept, above `id`. Since R16 it keeps failed runs only: a successful one is soft-deleted as it ends
// (deletedAt set) and hard-deleted at the next prune tick, so it never shows here.
export const executionsAfter = (id: number): Execution[] =>
  rows(`select id, "workflowId", mode, status from execution_entity where id > ${Math.trunc(id)} and "deletedAt" is null order by id`).map(
    ([i, workflowId, mode, status]) => ({ id: Number(i), workflowId, mode, status }),
  );
// The runs above `id` that n8n did not keep but has not hard-deleted yet: soft-deleted, their data still in Postgres.
export const softDeletedAfter = (id: number): number[] =>
  rows(`select id from execution_entity where id > ${Math.trunc(id)} and "deletedAt" is not null order by id`).map(([i]) => Number(i));
// Every stored run whose data holds `text` (R16, 14.2.7), read from execution_data itself: a soft-deleted run still
// counts (its data is in Postgres until the hard delete), and so does a data row whose execution row is gone, should the
// ON DELETE CASCADE ever not hold (left join). `kept` = an execution row exists and isn't soft-deleted.
export function executionsHolding(text: string): { id: number; kept: boolean }[] {
  if (!/^[\w.+@-]+$/.test(text)) throw new Error("executionsHolding: the text goes into SQL, so only [A-Za-z0-9_.+@-]");
  return rows(`select d."executionId", e.id is not null and e."deletedAt" is null from execution_data d left join execution_entity e on e.id = d."executionId" where strpos(d.data, '${text}') > 0 order by 1`).map(
    ([id, kept]) => ({ id: Number(id), kept: kept === "t" }),
  );
}
export const workflowIds = () =>
  compose("exec", "-T", "n8n", "n8n", "list:workflow")
    .split("\n")
    .filter((l) => /^\w+\|/.test(l))
    .map((l) => l.split("|")[0])
    .sort();
// Only the row count: never export or print credential data.
export const credentialCount = () => Number(n8nSql("select count(*) from credentials_entity"));

export type OverdueLoan = { loanId: string; borrowerEmail: string; borrowerDisplayName: string; toolName: string; endDate: string };
export type OverdueRun = {
  exitCode: number;
  execution?: Execution; // this run's row, if n8n kept it: a failed run only (R16)
  errorRuns: Execution[]; // kept (failed or cut-off) error-workflow runs started during it: a successful one isn't kept
  // From the run's own JSON on stdout (a successful run only):
  status?: string;
  executionId?: string; // its id, from Sign list's signed body (eventId `overdue-<id>`)
  list?: { forDate: string; loans: OverdueLoan[] }; // what /n8n/overdue returned
  items: Record<string, number[]>; // items per output, per node
};

// Runs lendloopOverdue1 now through its Manual Trigger (R15). `n8n execute` is a second n8n process in the container:
// the server already holds the task broker port and the external runner, so it gets its own broker port and an
// internal JS runner allowed only `crypto`, as the external one is (infra/n8n/n8n-task-runners.json). Same workflow,
// credentials and Convex routes as the schedule. The CLI exits as soon as the run ends, which cuts off an error
// workflow it started (left `running`, later `crashed`): for a CLI run, an error-mode execution appearing is the
// evidence of a failure, never a Convex event or an ops@ email. n8n keeps no successful run (R16), so a success is
// read from the CLI itself: exit 0 and the run's JSON, which n8n prints only for a run without an error (execute.js).
export function runOverdue(): OverdueRun {
  const before = lastExecutionId();
  const env = ["N8N_RUNNERS_MODE=internal", "N8N_RUNNERS_BROKER_PORT=5690", "NODE_FUNCTION_ALLOW_BUILTIN=crypto"].flatMap((e) => ["-e", e]);
  const r = spawnSync("docker", ["compose", "exec", "-T", ...env, "n8n", "n8n", "execute", "--id=lendloopOverdue1", "--rawOutput"], {
    encoding: "utf8",
    maxBuffer: 64 << 20,
    timeout: 240_000,
  });
  const after = executionsAfter(before);
  const exitCode = r.status ?? -1;
  return {
    exitCode,
    execution: after.find((e) => e.workflowId === "lendloopOverdue1" && e.mode === "cli"),
    errorRuns: after.filter((e) => e.workflowId === "lendloopErrorWf1"),
    ...(exitCode === 0 ? cliRun(r.stdout) : { items: {} }),
  };
}

// What `n8n execute --rawOutput` printed for a run: n8n's start-up lines, then the run as JSON.
export function cliRun(stdout: string): Pick<OverdueRun, "status" | "executionId" | "list" | "items"> {
  const at = stdout.indexOf("\n{\n");
  if (at < 0) return { items: {} };
  type NodeRun = { data?: { main: ({ json: unknown }[] | null)[] } };
  const out = JSON.parse(stdout.slice(at + 1)) as { status: string; data: { resultData: { runData: Record<string, NodeRun[]> } } };
  const runData = out.data.resultData.runData;
  const first = (node: string) => runData[node]?.[0].data?.main[0]?.[0]?.json;
  const signed = first("Sign list") as { body?: string } | undefined;
  return {
    status: out.status,
    executionId: /^overdue-(\d+)$/.exec((JSON.parse(signed?.body ?? "{}") as { eventId?: string }).eventId ?? "")?.[1],
    list: first("List overdue") as OverdueRun["list"],
    items: Object.fromEntries(Object.entries(runData).map(([n, runs]) => [n, (runs[0].data?.main ?? []).map((o) => o?.length ?? 0)])),
  };
}

// n8n is back and its Code nodes run again (the runners reconnected): a signed claim for an already delivered row is
// answered 409. An unsigned 401 proves nothing here (a crashed Verify answers 401 too); a 404 means the webhook isn't
// registered yet. The refused claim changes nothing and fires no error workflow.
export async function n8nReady(timeoutMs = 90_000): Promise<void> {
  const row = convexData<OutboxRow>("outbox").find((r) => r.status === "delivered");
  if (row === undefined) throw new Error("no delivered outbox row to probe n8n with");
  await until("n8n to verify and refuse a claim for a delivered row (409)", timeoutMs, async () => {
    try {
      return (await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, notifyPayload({ eventId: row.eventKey }))).status === 409 ? true : undefined;
    } catch {
      return undefined; // not listening yet
    }
  });
}

// ---- users ----
// A real Clerk user (+clerk_test, TOTP enrolled like the E2E harness users) with a session created through the
// Backend API, so these tests need no browser or app: its token carries sts "active" and aud "convex" like a
// browser session's (probe c). The Convex row comes from users.ensure, as in global-setup.ts.
export type ApiUser = { email: string; displayName: string; clerkId: string; sessionId: string; convexId: string };
export async function apiUser(label: string, runId: string, created: string[]): Promise<ApiUser> {
  const clerk = clerkApi();
  const email = `int-${label}-${runId}+clerk_test@example.com`;
  const displayName = `Int${label}${runId}`;
  const u = await clerk.users.createUser({ emailAddress: [email], password: newPassword(), firstName: displayName, totpSecret: newSecret() });
  created.push(u.id); // deleted in afterAll even if a later step fails
  const { id: sessionId } = await clerk.sessions.createSession({ userId: u.id });
  const user: ApiUser = { email, displayName, clerkId: u.id, sessionId, convexId: "" };
  const ensured = await (await as(user)).mutation(api.users.ensure, {});
  if (!ensured.ok) throw new Error(`users.ensure failed for ${label}: ${ensured.code}`);
  const row = convexData<{ _id: string; email?: string }>("users", 50).find((r) => r.email === email);
  if (row === undefined) throw new Error(`no Convex user row for ${label}`);
  user.convexId = row._id;
  return user;
}
// A fresh session token each call (they live 60 s), so a long test never sends an expired one. Convex refuses a token
// without a string sid (no_sid, convex/lib/authz.ts), so fail loudly here, naming the cause, if Clerk ever drops it.
export async function as(u: Pick<ApiUser, "sessionId">): Promise<ConvexHttpClient> {
  const jwt = (await clerkApi().sessions.getToken(u.sessionId, "")).jwt;
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { sid?: unknown };
  if (typeof claims.sid !== "string") throw new Error("the Backend-API session token carries no string sid: Convex would refuse it (no_sid)");
  return convexAs(jwt);
}

// An approved loan that ended `overdueDays` days ago (two by default), between two imported users with unique @lendloop.test emails (probe b:
// `npx convex import --append`, ids read back by unique email and tool name). Nothing is enqueued: no request emails.
export type Seeded = { lenderId: string; borrowerId: string; borrowerEmail: string; borrowerName: string; toolName: string; loanId: string; endDate: string };
export function seedOverdueLoan(marker: string, today: string, overdueDays = 2): Seeded {
  const now = Date.now();
  const user = (role: string) => ({
    tokenIdentifier: `seed|${marker}-${role}`, // no Clerk token can carry it: nobody signs in as a seeded user
    clerkUserId: `seed_${marker}_${role}`,
    role: "user",
    trustedLender: false,
    displayName: `Seed ${role} ${marker}`,
    email: `${role}-${marker}@lendloop.test`,
    createdAt: now,
    lastSeenAt: now,
  });
  convexImport("users", [user("lender"), user("borrower")]);
  const users = convexData<{ _id: string; email?: string }>("users", 50);
  const idOf = (email: string) => users.find((u) => u.email === email)?._id ?? fail(`seeded user ${email} not found`);
  const [lenderId, borrowerId] = [idOf(`lender-${marker}@lendloop.test`), idOf(`borrower-${marker}@lendloop.test`)];
  const toolName = `Remind ${marker}`;
  convexImport("tools", [{ ownerId: lenderId, name: toolName, category: "power_tools", condition: "good", description: "Task 8 seed", createdAt: now, updatedAt: now }]);
  const toolId = convexData<{ _id: string; name: string }>("tools", 50).find((t) => t.name === toolName)?._id ?? fail("seeded tool not found");
  const endDate = addDays(today, -overdueDays);
  convexImport("loans", [{ toolId, lenderId, borrowerId, startDate: addDays(today, -overdueDays - 2), endDate, status: "approved", decidedAt: now, version: 2 }]);
  const loanId = convexData<{ _id: string; toolId: string }>("loans", 50).find((l) => l.toolId === toolId)?._id ?? fail("seeded loan not found");
  return { lenderId, borrowerId, borrowerEmail: `borrower-${marker}@lendloop.test`, borrowerName: `Seed borrower ${marker}`, toolName, loanId, endDate };
}

// Operator cleanup: close the loan if it is still open, then anonymize both users (README "operator commands").
export function cleanupSeeded(s: Seeded): void {
  const loan = convexData<{ _id: string; status: string }>("loans", 300).find((l) => l._id === s.loanId);
  if (loan?.status === "approved") convexRun("internal/admin:closeLoan", { loanId: s.loanId, outcome: "returned" });
  for (const userId of [s.borrowerId, s.lenderId]) convexRun("internal/admin:anonymizeUser", { userId });
}

function fail(why: string): never {
  throw new Error(why);
}
