// Integration tests against the live compose stack (Task 8): self-hosted Convex, n8n, Mailpit and the Clerk dev
// instance, nothing mocked. They stop and start services, clear Mailpit and seed rows, so never run them alongside
// Playwright. A test that stops a service starts it again in its `finally` (and afterEach makes sure), waiting for
// health. Mailpit is shared and noisy (R17): every email count is scoped to the test's recipient and its own marker.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import { addDays } from "../../convex/lib/dates";
import { MAX_BODY_BYTES, buildBody } from "../../convex/lib/signing";
import { clerkApi } from "../e2e/harness";
import { SERVICE_HEADERS, serviceHeadersOf } from "../fixtures/service-headers";
import {
  ALL_SERVICES,
  C2N_ID,
  N2C_ID,
  N8N,
  NOREPLY,
  NOTIFY_URL,
  NOTIFY_WORKFLOW,
  OPS,
  SITE,
  addressesIn,
  apiUser,
  as,
  cleanupSeeded,
  clearMail,
  compose,
  convexData,
  convexRun,
  credentialCount,
  healthy,
  executionsAfter,
  executionsHolding,
  lastExecutionId,
  mail,
  mailStays,
  mailTo,
  message,
  n8nReady,
  notifyPayload,
  outboxFor,
  post,
  reply,
  restore,
  runOverdue,
  seedOverdueLoan,
  sign,
  signedPost,
  softDeletedAfter,
  unpause,
  until,
  waitForMail,
  workflowIds,
  type ApiUser,
  type AutomationEvent,
  type OutboxRow,
  type Reminder,
  type Seeded,
} from "./helpers";

const runId = Date.now().toString(36);
const mark = (label: string) => `${label} ${runId}`; // the test's tool name: its Mailpit marker
const UNAUTHORIZED = { status: 401, body: { error: "unauthorized" } };
const BAD_REQUEST = { status: 400, body: { error: "bad_request" } };
const NOT_CLAIMABLE = { status: 409, body: { error: "not_claimable" } };
const route = (name: string) => `${SITE}/n8n/${name}`;

const clerkIds: string[] = [];
const seeded: Seeded[] = [];
let lender: ApiUser;
let borrower: ApiUser;
let today: string;

beforeAll(async () => {
  await restore(...ALL_SERVICES);
  lender = await apiUser("lender", runId, clerkIds);
  borrower = await apiUser("borrower", runId, clerkIds);
  today = (await (await as(lender)).query(api.users.me, {})).todayUtc;
});

afterAll(async () => {
  await restore(...ALL_SERVICES);
  // The borrower first: anonymizing them cancels their open requests, so the lender has none left in progress.
  for (const u of [borrower, lender]) if (u?.convexId) convexRun("internal/admin:anonymizeUser", { userId: u.convexId });
  for (const id of clerkIds) await clerkApi().users.deleteUser(id);
});

beforeEach(clearMail);

afterEach(async () => {
  try {
    unpause("n8n"); // the hung-n8n test pauses it; its own finally unpauses first
  } finally {
    await restore(...ALL_SERVICES);
    while (seeded.length > 0) cleanupSeeded(seeded.pop()!);
  }
});

// A real request through the API: the lender lists a tool named `toolName`, the borrower asks for it.
async function request(toolName: string) {
  const tool = await (await as(lender)).mutation(api.tools.create, { name: toolName, category: "power_tools", condition: "good", description: "Task 8" });
  if (!tool.ok) throw new Error(`tools.create: ${tool.code}`);
  const dates = { startDate: addDays(today, 1), endDate: addDays(today, 2) };
  const loan = await (await as(borrower)).mutation(api.loans.request, { toolId: tool.data.id, ...dates });
  if (!loan.ok) throw new Error(`loans.request: ${loan.code}`);
  return { loanId: loan.data.id as string, ...dates };
}

const rowOf = (loanId: string) => {
  const rows = outboxFor(loanId, "request_created");
  if (rows.length > 1) throw new Error(`${rows.length} request_created rows for one loan`);
  return rows[0] as OutboxRow | undefined;
};
const delivered = (loanId: string) => until("the outbox row to be delivered", 60_000, () => (rowOf(loanId)?.status === "delivered" ? rowOf(loanId) : undefined));

// 14.2.6: only the recipient (and the sender) anywhere in the message, and only the needed fields in the text.
async function expectOnlyRecipient(id: string, recipient: string) {
  const m = await message(id);
  expect(m.To.map((a) => a.Address)).toEqual([recipient]);
  expect(m.From.Address).toBe(NOREPLY);
  expect([m.Cc ?? [], m.Bcc ?? [], m.ReplyTo ?? []]).toEqual([[], [], []]);
  expect(await addressesIn(id)).toEqual([NOREPLY, recipient.toLowerCase()].sort());
  return m;
}

const opsMail = async (workflow: string) => {
  const all = (await mail()).filter((m) => m.To.some((a) => a.Address === OPS));
  const texts = await Promise.all(all.map(async (m) => ({ id: m.ID, ...(await message(m.ID)) })));
  return texts.filter((m) => m.Text.includes(`workflow: ${workflow}\n`));
};

describe("the stack", () => {
  it("n8n holds exactly the 3 LendLoop workflows and 3 credentials", () => {
    expect(workflowIds()).toEqual(["lendloopErrorWf1", "lendloopNotify01", "lendloopOverdue1"]);
    expect(credentialCount()).toBe(3);
  });
  // 8.4.2: with no owner, n8n's setup screen makes its first visitor the instance admin.
  it("n8n has an owner account: the setup screen is closed", async () => {
    const settings = (await (await fetch(`${N8N}/rest/settings`)).json()) as { data: { userManagement: { showSetupOnFirstLoad: unknown } } };
    expect(settings.data.userManagement.showSetupOnFirstLoad).toBe(false);
  });
});

describe("Convex → n8n webhook (C2N)", () => {
  // Each refused request names an event with no outbox row: had it been accepted, it would be a 409, not a 401.
  it("refuses unsigned, bad-signature, tampered, stale, future, wrong-key, wrong-keyId and unknown-kind requests: 401, generic body, no email", async () => {
    const m = mark("C2N refused");
    const to = `c2n-${runId}@lendloop.test`;
    const p = notifyPayload({ eventId: `c2n-${runId}:v1:none`, recipientEmail: to, toolName: m });
    const { eventId, ...fields } = p;
    const good = buildBody(C2N_ID, eventId, fields, Date.now());
    const sig = await sign("LENDLOOP_C2N_KEY", good);

    const refused = {
      unsigned: await post(NOTIFY_URL, good),
      "signature of another body": await post(NOTIFY_URL, good, await sign("LENDLOOP_C2N_KEY", `${good} `)),
      "uppercase hex": await post(NOTIFY_URL, good, `v1=${sig.slice(3).toUpperCase()}`),
      "tampered after signing": await post(NOTIFY_URL, good.replace(m, `${m} 2`), sig),
      "stale issuedAt": await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, p, Date.now() - 360_000),
      "future issuedAt": await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, p, Date.now() + 360_000),
      "N2C key": await signedPost(NOTIFY_URL, "LENDLOOP_N2C_KEY", C2N_ID, p),
      "unknown keyId": await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", "c2n-2", p),
      "unknown kind": await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, { ...p, kind: "account_deleted" }),
    };
    for (const [why, r] of Object.entries(refused)) {
      expect(reply(r), why).toEqual(UNAUTHORIZED);
      expect(r.type, why).toMatch(/^application\/json/);
    }
    expect(await mailTo(to, m)).toEqual([]);
  });

  it("a correctly signed request for an event with no outbox row is answered 409, sends nothing, and its failed run is reported to Convex", async () => {
    const m = mark("C2N unknown");
    const to = `c2n-unknown-${runId}@lendloop.test`;
    const before = lastExecutionId();
    const r = await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, notifyPayload({ eventId: `c2n-${runId}:v1:none`, recipientEmail: to, toolName: m }));
    expect(reply(r)).toEqual(NOT_CLAIMABLE);
    await mailStays(to, m, 0, 10_000);
    // Convex refused the claim (400: no such row), so the run went Respond 409 claim failed → Report claim failure and
    // failed into the error workflow, which reported it to Convex (16.5.2). Convex is up, so the sweep may start other
    // notification runs: this is the one that failed.
    const failed = await until("the notification run to fail", 60_000, () => {
      const runs = executionsAfter(before).filter((e) => e.workflowId === "lendloopNotify01" && e.status === "error");
      return runs.length > 0 ? runs : undefined;
    });
    expect(failed).toHaveLength(1);
    // The control for the R16 erasure check in the end-to-end test: n8n keeps a failed run with its data
    // (SAVE_ON_ERROR=all), and the same lookup finds the recipient's address in it.
    expect(executionsHolding(to)).toEqual([{ id: failed[0].id, kept: true }]);
    const execution = `execution=${failed[0].id}`;
    const event = await until("the n8n_error event for that run", 60_000, () =>
      convexData<AutomationEvent>("automationEvents").find((e) => e.kind === "n8n_error" && e.detail.endsWith(` ${execution}`)),
    );
    // The four short fields only: no error message, payload or address, and no loan (the report's eventId is err-<id>).
    expect(event).toEqual({
      _id: expect.any(String),
      _creationTime: expect.any(Number),
      kind: "n8n_error",
      source: "n8n",
      detail: `workflow=${NOTIFY_WORKFLOW} node=Report claim failure error=NodeOperationError ${execution}`,
      at: expect.any(Number),
    });
  });
});

describe("n8n → Convex routes (N2C)", () => {
  it("a signed overdue list is answered 200 with only {forDate, loans}; its replay is refused 401", async () => {
    const s = seedOverdueLoan(`shape-${runId}`, today); // so the per-loan check below has a loan to check
    seeded.push(s);
    const r = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-replay` });
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    const b = JSON.parse(r.text) as { forDate: string; loans: Record<string, unknown>[] };
    expect(Object.keys(b).sort()).toEqual(["forDate", "loans"]);
    expect(b.forDate).toBe(today);
    expect(b.loans.map((l) => l.loanId)).toContain(s.loanId);
    for (const l of b.loans) expect(Object.keys(l).sort()).toEqual(["borrowerDisplayName", "borrowerEmail", "endDate", "loanId", "toolName"]);
    expect(reply(await post(route("overdue"), r.body, r.signature))).toEqual(UNAUTHORIZED);
  });

  it("refuses unsigned, bad-signature, tampered, stale, future, wrong-key and wrong-keyId calls: 401, generic body, no-store", async () => {
    const p = { eventId: `overdue-${runId}-refused` };
    const good = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-control` });
    expect(good.status).toBe(200); // the control: the same call, correctly signed
    const fresh = buildBody(N2C_ID, p.eventId, {}, Date.now());
    const sig = await sign("LENDLOOP_N2C_KEY", fresh);
    const refused = {
      unsigned: await post(route("overdue"), fresh),
      "signature of another body": await post(route("overdue"), fresh, await sign("LENDLOOP_N2C_KEY", `${fresh} `)),
      "tampered after signing": await post(route("overdue"), fresh.replace(p.eventId, `${p.eventId}x`), sig),
      "stale issuedAt": await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, p, Date.now() - 360_000),
      "future issuedAt": await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, p, Date.now() + 360_000),
      "C2N key": await signedPost(route("overdue"), "LENDLOOP_C2N_KEY", N2C_ID, p),
      "unknown keyId": await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", "n2c-2", p),
      "unsigned notifications": await post(route("notifications"), fresh),
      "unsigned reminders": await post(route("reminders"), fresh),
      "unsigned automation-errors": await post(route("automation-errors"), fresh),
    };
    for (const [why, r] of Object.entries(refused)) {
      expect(reply(r), why).toEqual(UNAUTHORIZED);
      expect(r.type, why).toMatch(/^application\/json/);
      expect(r.cache, why).toBe("no-store");
    }
  });

  // R46 on the real runtime: the body is read as a stream up to the cap. Exactly 16 384 signed bytes pass; 16 385 are
  // refused, here by their declared content-length (fetch sets it from the body, so it can't lie).
  it("R46: a signed body of exactly 16 384 bytes → 200; 16 385 bytes → 400 with the generic body", async () => {
    const body = buildBody(N2C_ID, `overdue-${runId}-cap`, {}, Date.now());
    const exact = body + " ".repeat(MAX_BODY_BYTES - new TextEncoder().encode(body).length);
    expect((await post(route("overdue"), exact, await sign("LENDLOOP_N2C_KEY", exact))).status).toBe(200);
    const over = `${exact} `;
    expect(reply(await post(route("overdue"), over, await sign("LENDLOOP_N2C_KEY", over)))).toEqual(BAD_REQUEST);
  });

  // R58 M5: the stream branch on the real runtime. A ReadableStream body goes out chunked with no content-length, so only
  // the streamed cap can refuse it: 1 MiB → 400 with the generic body.
  it("R46: a 1 MiB streamed body with no content-length → 400 with the generic body", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 1 << 20) return c.close();
        c.enqueue(chunk);
        sent += chunk.length;
      },
    });
    const res = await fetch(route("overdue"), { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half", redirect: "manual" } as RequestInit);
    expect({ status: res.status, body: JSON.parse(await res.text()) as unknown }).toEqual(BAD_REQUEST);
  });

  // R47 on the real runtime: refused probes raise one n8n_auth_failures event per minute window, and signed calls still
  // pass. The bucket is global and other tests probe too, so the test sends 25: a window boundary can't split 25 into
  // two runs of 10 or fewer. Any event in the window of the first probe counts, whoever raised it.
  it("R47: a burst of unsigned calls raises an n8n_auth_failures event with only the fixed detail; a signed call still passes", async () => {
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    const fresh = buildBody(N2C_ID, `overdue-${runId}-probe`, {}, Date.now());
    for (let i = 0; i < 25; i++) expect(reply(await post(route(i % 2 ? "overdue" : "reminders"), fresh)), String(i)).toEqual(UNAUTHORIZED);
    expect((await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-after-probes` })).status).toBe(200);
    const event = await until("the n8n_auth_failures event", 30_000, () =>
      convexData<AutomationEvent & { source: string; loanId?: string }>("automationEvents").find((e) => e.kind === "n8n_auth_failures" && e.at >= windowStart),
    );
    expect(event).toMatchObject({ source: "convex", detail: "threshold=10 window=60s" });
    expect(event).not.toHaveProperty("loanId");
  });

  // 15.4.2 on the real backend: the nonce is consumed in the mutation's transaction, so of two identical requests in
  // flight at once exactly one runs. The overdue list changes nothing, so it is the safe route to race.
  it("the same signed request sent twice at once: one 200, and the other is refused as a replay (401)", async () => {
    const body = buildBody(N2C_ID, `overdue-${runId}-parallel`, {}, Date.now());
    const sig = await sign("LENDLOOP_N2C_KEY", body);
    const replies = await Promise.all([post(route("overdue"), body, sig), post(route("overdue"), body, sig)]);
    const [ok, refused] = replies.sort((a, b) => a.status - b.status);
    expect([ok.status, reply(refused)]).toEqual([200, UNAUTHORIZED]);
  });

  it("refuses a signed payload outside the route's allow-list: 400, generic body, no-store", async () => {
    const extra = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-extra`, extra: 1 });
    const badStep = await signedPost(route("notifications"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `x-${runId}`, step: "send", attempt: 1 });
    expect(reply(extra)).toEqual(BAD_REQUEST);
    expect(reply(badStep)).toEqual(BAD_REQUEST);
    expect([extra.cache, badStep.cache]).toEqual(["no-store", "no-store"]);
  });

  // The deployed backend routes a request before any JS runs, so only it shows that the catch-all is reached for every
  // path of the HTTP-actions origin. PROPFIND stands in for the methods Convex's router can't take (fetch refuses TRACE
  // and CONNECT): the backend's own 405, bare.
  it("every HTTP-action reply carries the service headers: 200, 400, 401 and the catch-all's 404; the backend's own 405 carries none", async () => {
    const bare = (method: string, path: string) => fetch(`${SITE}${path}`, { method, redirect: "manual" });
    const ok = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-headers` });
    const extra = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-headers-400`, extra: 1 });
    const unsigned = await post(route("reminders"), buildBody(N2C_ID, `overdue-${runId}-headers-401`, {}, Date.now()));
    expect([ok.status, extra.status, unsigned.status]).toEqual([200, 400, 401]);
    for (const r of [ok, extra, unsigned]) expect(serviceHeadersOf(r.headers), String(r.status)).toEqual(SERVICE_HEADERS);
    const other = [
      ...["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH"].map((m) => [m, "/n8n/overdue"]),
      ["POST", "/n8n/nope"],
      ["GET", "/n8n/"],
      ["POST", "/n8n"],
      ["GET", "/n8n"],
      ["POST", "/other"],
      ["GET", "/"],
    ];
    for (const [method, path] of other) {
      const res = await bare(method, path);
      const body = await res.text();
      expect([res.status, method === "HEAD" ? "" : body], `${method} ${path}`).toEqual([404, method === "HEAD" ? "" : '{"error":"not_found"}']);
      expect(serviceHeadersOf(res.headers), `${method} ${path}`).toEqual(SERVICE_HEADERS);
    }
    const propfind = await bare("PROPFIND", "/n8n/overdue");
    await propfind.arrayBuffer();
    expect(propfind.status).toBe(405);
    expect(propfind.headers.get("x-content-type-options")).toBeNull(); // the vendor residual, recorded by the matrix
  });

  // The harmless race: a loan returned between the list and its claim. Its claim is a skip, not a 400, so the per-loan
  // Claim never fails into the error workflow and no n8n_error is written.
  it("a loan returned between the overdue list and its claim: the claim is 200 {send:false}, and no reminder row", async () => {
    const forDate = (JSON.parse((await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-race-date` })).text) as { forDate: string }).forDate;
    const s = seedOverdueLoan(`race-${runId}`, forDate);
    seeded.push(s);
    const listed = JSON.parse((await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-race` })).text) as { loans: { loanId: string }[] };
    expect(listed.loans.map((l) => l.loanId)).toContain(s.loanId);
    convexRun("internal/admin:closeLoan", { loanId: s.loanId, outcome: "returned" });
    const claim = { eventId: `${s.loanId}:reminder:${forDate}`, loanId: s.loanId, forDate, step: "claim", executionId: `race-${runId}` };
    expect(reply(await signedPost(route("reminders"), "LENDLOOP_N2C_KEY", N2C_ID, claim))).toEqual({ status: 200, body: { send: false } });
    expect(convexData<Reminder>("reminders").filter((r) => r.loanId === s.loanId)).toEqual([]);
  });

  it("a lone surrogate in a signed field is a 400, never a 500, on the real backend", async () => {
    const report = (workflow: string) => ({ workflow, executionId: "task8", node: "task8", errorClass: "Task8Check" });
    const lone = await signedPost(route("automation-errors"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `err-task8-${runId}`, ...report("a\uD800") });
    expect(lone.body).toContain("a\\ud800"); // JSON.stringify escapes it: the bytes are valid UTF-8, the string is not
    expect(reply(lone)).toEqual(BAD_REQUEST);
    // The same surrogate as raw bytes (ED A0 80) instead of the escape is not UTF-8 at all.
    const fresh = buildBody(N2C_ID, `err-task8-${runId}-raw`, report("a\uD800"), Date.now());
    const i = fresh.indexOf("\\ud800");
    const raw = new Uint8Array(Buffer.concat([Buffer.from(fresh.slice(0, i)), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from(fresh.slice(i + 6))]));
    expect(reply(await post(route("automation-errors"), raw, await sign("LENDLOOP_N2C_KEY", raw)))).toEqual(BAD_REQUEST);
    // The control: the same report with a plain name is recorded.
    const control = await signedPost(route("automation-errors"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `err-task8-${runId}-ok`, ...report("task8 control") });
    expect(reply(control)).toEqual({ status: 200, body: {} });
  });
});

describe("end to end: request → outbox → n8n → Mailpit", () => {
  // Poll bounds: waitForMail 120 s + delivered 60 s + mailStays 30 s + n8n's hard delete 180 s = 390 s.
  it("emails the lender exactly once with only their own data, the row is delivered, a re-sent delivered event sends nothing, and n8n keeps neither run", { timeout: 450_000 }, async () => {
    const toolName = mark("Notify Drill");
    const before = lastExecutionId();
    const { loanId, startDate, endDate } = await request(toolName);

    const [got, ...more] = await waitForMail(lender.email, toolName, 120_000);
    expect(more).toHaveLength(0);
    expect(got.Subject).toBe(`New request for "${toolName}"`);
    const m = await expectOnlyRecipient(got.ID, lender.email);
    expect(m.Text).toContain(`A LendLoop member, "${borrower.displayName}", would like to borrow your tool "${toolName}" from ${startDate} to ${endDate}.`);
    expect(m.Text).not.toContain(borrower.email);
    // Delivered on the real runtime: Convex's signed POST, with these fetch options, reached n8n and a 2xx settled the
    // row. That the 60 s bound fires is the hung-n8n test's job.
    const row = await delivered(loanId);

    const resent = await signedPost(
      NOTIFY_URL,
      "LENDLOOP_C2N_KEY",
      C2N_ID,
      notifyPayload({
        eventId: row.eventKey,
        attempt: row.attempts,
        recipientEmail: lender.email,
        recipientDisplayName: lender.displayName,
        counterpartyDisplayName: borrower.displayName,
        toolName,
        startDate,
        endDate,
      }),
    );
    expect(reply(resent)).toEqual(NOT_CLAIMABLE);
    await mailStays(lender.email, toolName, 1, 30_000);
    expect(rowOf(loanId)?.status).toBe("delivered");

    // R16 (14.2.7): both runs (the send and the refused re-send) succeeded, so n8n keeps neither: no kept run holds the
    // lender's address. Each run is soft-deleted as it ends and its row, with whatever data it holds in any encoding
    // (execution_data goes with it, ON DELETE CASCADE), stays only until n8n's next hard-delete tick
    // (EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL: 1 min, R71). So wait for those rows by id, not by content. The bound:
    // the next tick comes within 60 s and the soft-deleted rows are already due (deletedAt is back-dated by the
    // hard-delete buffer, 0 since D14), plus one more 60 s tick in case one had already read its batch, plus 60 s for
    // the poll and the batch = 180 s.
    expect(executionsHolding(lender.email).filter((e) => e.kept)).toEqual([]);
    const unkept = softDeletedAfter(before);
    await until("n8n to hard-delete this test's unkept runs", 180_000, () => (softDeletedAfter(before).some((id) => unkept.includes(id)) ? undefined : true), 10_000);
    expect(executionsHolding(lender.email)).toEqual([]); // no data row at all, even one whose execution row is gone (left join)
  });
});

describe("overdue reminders (lendloopOverdue1 through its Manual Trigger)", () => {
  // Poll bounds: runOverdue 240 s + waitForMail 120 s + runOverdue 240 s + mailStays 10 s = 610 s, plus the CLI seeding.
  it("one email and one sent row per overdue loan however often it runs; a quiet run fails nothing", { timeout: 660_000 }, async () => {
    const listed = await signedPost(route("overdue"), "LENDLOOP_N2C_KEY", N2C_ID, { eventId: `overdue-${runId}-today` });
    const forDate = (JSON.parse(listed.text) as { forDate: string }).forDate; // Convex's today, not this machine's
    const s = seedOverdueLoan(`task8-${runId}`, forDate);
    seeded.push(s);

    // R16: a successful run leaves n8n no row, so its status and id come from the CLI's JSON. A failed run is always
    // kept (SAVE_ON_ERROR=all), so "no kept row" is part of the proof that it succeeded.
    const first = runOverdue();
    expect([first.exitCode, first.status, first.execution, first.errorRuns]).toEqual([0, "success", undefined, []]);
    expect(first.executionId).toMatch(/^\d+$/);
    expect(first.list?.forDate).toBe(forDate);
    // The list carries exactly these fields for the loan: the borrower's own email is the only email (14.2.6).
    expect(first.list?.loans.find((l) => l.loanId === s.loanId)).toEqual({
      loanId: s.loanId,
      borrowerEmail: s.borrowerEmail,
      borrowerDisplayName: s.borrowerName,
      toolName: s.toolName,
      endDate: s.endDate,
    });
    expect(first.items["Split loans"]).toEqual([first.list!.loans.length]);

    // The per-loan path ran to the end: the email went out AND the sent step reached Convex.
    const [got, ...more] = await waitForMail(s.borrowerEmail, s.toolName, 120_000);
    expect(more).toHaveLength(0);
    expect(got.Subject).toBe(`Please return "${s.toolName}"`);
    const msg = await expectOnlyRecipient(got.ID, s.borrowerEmail);
    expect(msg.Text).toContain(`Hi ${s.borrowerName},`);
    expect(msg.Text).toContain(`Your loan of the tool "${s.toolName}" ended on ${s.endDate}.`);
    const reminders = () => convexData<Reminder>("reminders").filter((r) => r.loanId === s.loanId);
    expect(reminders()).toEqual([expect.objectContaining({ forDate, status: "sent", executionId: first.executionId })]);

    // The second run is a quiet day for this loan (and, since every listed loan was reminded, for all of them):
    // Split Out emits nothing, the run succeeds, and no error workflow starts.
    const second = runOverdue();
    expect([second.exitCode, second.status, second.execution, second.errorRuns]).toEqual([0, "success", undefined, []]);
    expect(second.executionId).toMatch(/^\d+$/);
    expect(second.executionId).not.toBe(first.executionId);
    expect(second.list).toEqual({ forDate, loans: [] });
    expect(second.items["Split loans"]).toEqual([0]);

    // A duplicate claim and confirmation straight to Convex change nothing (15.4.2, 2.3.3).
    const step = (stepName: string) => ({ eventId: `${s.loanId}:reminder:${forDate}`, loanId: s.loanId, forDate, step: stepName, executionId: "task8-duplicate" });
    expect(reply(await signedPost(route("reminders"), "LENDLOOP_N2C_KEY", N2C_ID, step("claim")))).toEqual({ status: 200, body: { send: false } });
    expect(reply(await signedPost(route("reminders"), "LENDLOOP_N2C_KEY", N2C_ID, step("sent")))).toEqual({ status: 200, body: {} });
    expect(reminders()).toEqual([expect.objectContaining({ forDate, status: "sent", executionId: first.executionId })]);
    await mailStays(s.borrowerEmail, s.toolName, 1, 10_000);
  });
});

// R64 on the real backend: convex-test is the only other proof that by_status_escalated_end with eq("escalatedAt",
// undefined) finds a loan never escalated. No polling: `convex run` returns once the mutation has committed. Deleting the
// escalation row "as retention would" is left out: the CLI has no single-document delete (`convex import --replace`
// would wipe the whole outbox), and the unit tests cover the row-deleted case (tests/convex/jobs.test.ts, R64).
describe("the escalation marker on the live backend (R64)", () => {
  it("jobs:daily escalates a loan that ended 8 days ago exactly once and stamps escalatedAt; a second run adds nothing", async () => {
    const s = seedOverdueLoan(`esc-${runId}`, today, 8);
    seeded.push(s);
    expect(s.endDate).toBe(addDays(today, -8));
    const escalations = () => outboxFor(s.loanId, "overdue_escalation");
    const loan = () => convexData<{ _id: string; status: string; escalatedAt?: number }>("loans", 300).find((l) => l._id === s.loanId);
    expect(loan()).toMatchObject({ status: "approved" });
    expect(loan()?.escalatedAt).toBeUndefined();

    convexRun("jobs:daily");
    const rows = escalations();
    expect(rows.map((r) => r.eventKey)).toEqual([`${s.loanId}:escalation`]);
    const marked = loan();
    expect(marked).toMatchObject({ status: "approved", escalatedAt: expect.any(Number) });

    convexRun("jobs:daily");
    expect(escalations().map((r) => r._id)).toEqual([rows[0]._id]);
    expect(loan()?.escalatedAt).toBe(marked?.escalatedAt);
  });
});

describe("failures degrade safely", () => {
  it("mailpit down then up: exactly one email arrives after a retry", { timeout: 600_000 }, async () => {
    const toolName = mark("Mailpit Down Drill");
    compose("stop", "mailpit");
    let loanId = "";
    try {
      ({ loanId } = await request(toolName));
      // n8n claimed, the SMTP send failed and n8n reported it: the row waits for its retry.
      const failed = await until("a send_failed attempt while Mailpit is down", 150_000, () => {
        const r = rowOf(loanId);
        return r?.status === "pending" && r.attempts >= 1 && r.lastError === "send_failed" ? r : undefined;
      });
      expect(failed.attempts).toBeGreaterThanOrEqual(1);
    } finally {
      await restore("mailpit");
    }
    const [got, ...more] = await waitForMail(lender.email, toolName, 240_000);
    expect([got.Subject, more.length]).toEqual([`New request for "${toolName}"`, 0]);
    expect((await delivered(loanId)).attempts).toBeGreaterThanOrEqual(2);
    await mailStays(lender.email, toolName, 1, 10_000);
  });

  it("n8n down then up: exactly one email arrives after a retry", { timeout: 600_000 }, async () => {
    const toolName = mark("n8n Down Drill");
    compose("stop", "n8n");
    let loanId = "";
    try {
      ({ loanId } = await request(toolName));
      // A stopped container drops out of Docker's DNS, so the POST fails at once: "network", never "timeout".
      const failed = await until("a failed delivery while n8n is down", 150_000, () => {
        const r = rowOf(loanId);
        return r?.status === "pending" && r.attempts >= 1 && r.lastError === "network" ? r : undefined;
      });
      expect(failed.attempts).toBeGreaterThanOrEqual(1);
      expect(await mailTo(lender.email, toolName)).toEqual([]);
    } finally {
      await restore("n8n", "n8n-runners");
    }
    await n8nReady();
    const [got, ...more] = await waitForMail(lender.email, toolName, 240_000);
    expect([got.Subject, more.length]).toEqual([`New request for "${toolName}"`, 0]);
    expect((await delivered(loanId)).attempts).toBeGreaterThanOrEqual(2);
    await mailStays(lender.email, toolName, 1, 10_000);
  });

  // Paused, n8n still accepts the connection but never answers: the hung peer that the 60 s bound exists for.
  // outbox.sweep writes "timeout" only at attempt 6 or for a malformed count, and an expired 120 s attempt lease
  // re-claims a row without touching lastError. So "timeout" on a young pending row can only come from post()'s 60 s
  // bound (an AbortController plus a Promise.race timer). It proves that bound returns "timeout" on the real runtime,
  // not specifically that the fetch was aborted.
  // Poll bounds: 150 s + healthy 120 s + n8nReady 90 s + waitForMail 240 s + delivered 60 s + mailStays 15 s = 675 s, plus the restore.
  it("n8n hung (paused) then resumed: the 60 s bound settles the attempt as timeout, and exactly one email arrives", { timeout: 720_000 }, async () => {
    const toolName = mark("n8n Hung Drill");
    compose("pause", "n8n");
    let loanId = "";
    try {
      ({ loanId } = await request(toolName));
      const hung = await until("a timed-out delivery while n8n is paused", 150_000, () => {
        const r = rowOf(loanId);
        return r?.status === "pending" && r.lastError === "timeout" ? r : undefined;
      });
      expect(hung.attempts).toBeGreaterThanOrEqual(1);
      expect(hung.attempts).toBeLessThan(6);
      expect(await mailTo(lender.email, toolName)).toEqual([]);
    } finally {
      unpause("n8n"); // at once, so few requests pile up in n8n's buffer
      await healthy("n8n");
      await restore("n8n", "n8n-runners");
    }
    await n8nReady();
    // n8n now answers the requests it buffered. A stale one may still win the claim (the row is pending at that attempt),
    // or the next retry wins. Either way: exactly one email, and the row ends delivered.
    const [got, ...more] = await waitForMail(lender.email, toolName, 240_000);
    expect([got.Subject, more.length]).toEqual([`New request for "${toolName}"`, 0]);
    await delivered(loanId);
    await mailStays(lender.email, toolName, 1, 15_000);
  });

  // runOverdue 240 s + the signed POST through n8n's 3 Claim tries, budgeted 30 s (2 x 5 s waits = 10 s if each try fails
  // at once, as expected when a stopped container leaves Docker's DNS; the 20 s spare covers slower failures) + operator email 120 s + `compose up --wait convex-backend` 120 s (healthcheck: 10 s
  // start + 3 x (5 s + 30 s)) + convexUp 120 s = 630 s.
  it("Convex down: a failed run can't be reported, so the operator gets the four-field email instead", { timeout: 660_000 }, async () => {
    const m = mark("Ops Fallback");
    const to = `ops-check-${runId}@lendloop.test`;
    compose("stop", "convex-backend");
    try {
      // The control for the quiet-run check above: a failing CLI run does start the error workflow.
      const run = runOverdue();
      expect([run.exitCode, run.execution?.status]).toEqual([1, "error"]);
      expect(run.errorRuns.length).toBeGreaterThanOrEqual(1);

      // A notification whose claim can't reach Convex: n8n answers 409, then fails the run into the error workflow,
      // whose report to Convex fails too, so it emails the operator.
      const before = lastExecutionId();
      const r = await signedPost(NOTIFY_URL, "LENDLOOP_C2N_KEY", C2N_ID, notifyPayload({ eventId: `ops-${runId}:v1:none`, recipientEmail: to, toolName: m }));
      expect(reply(r)).toEqual(NOT_CLAIMABLE);
      const notifyRuns = executionsAfter(before).filter((e) => e.workflowId === "lendloopNotify01");
      expect(notifyRuns).toHaveLength(1); // Convex is down, so this is the only notification run: the email is scoped to it
      const [ops, ...more] = await until("the operator email", 120_000, async () => {
        const found = (await opsMail(NOTIFY_WORKFLOW)).filter((x) => x.Text.includes(`\nexecutionId: ${notifyRuns[0].id}\n`));
        return found.length > 0 ? found : undefined;
      });
      expect(more).toHaveLength(0);
      expect(ops.To.map((a) => a.Address)).toEqual([OPS]);
      // The four fields and nothing else: no error message, no payload, no address.
      expect(ops.Text).toMatch(
        new RegExp(`^An n8n execution failed, and reporting it to Convex failed too\\.\\n\\nworkflow: ${NOTIFY_WORKFLOW}\\nexecutionId: \\d+\\nnode: Report claim failure\\nerrorClass: \\w+\\n?$`),
      );
      expect(await addressesIn(ops.id)).toEqual([NOREPLY, OPS].sort());
      expect(ops.Text).not.toContain(m);
      expect(await mailTo(to, m)).toEqual([]);
    } finally {
      await restore("convex-backend");
    }
  });
});
