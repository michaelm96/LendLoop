// Browser E2E of the notification flow (Task 8, owner decision 2026-12-02): a UI action, its outbox row, n8n, and the
// email in Mailpit, on the real stack. Delivery waits for the 1-minute outbox sweep, so each test allows at least 5 minutes
// (more where its own poll bounds add up to more) and
// polls the Mailpit API with a bound (never a fixed sleep). Only notify-lender and notify-borrower act here, so nothing
// mixes with flows.spec.ts; every email count is scoped to this test's recipient and its own tool name (R17).
import { test as base, errors, expect, type Page } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import { addDays } from "../../convex/lib/dates";
import { NOREPLY, addressesIn, clearMail, compose, convexData, convexImport, convexRun, mailStays, mailTo, message, n8nReady, outboxFor, restore, runOverdue, until, waitForMail, type Reminder } from "../integration/helpers";
import { testStackProblem } from "../test-stack";
import { convexAs, cspViolations, openApp, readRun, runUser, statePath, tokenOf, type Role } from "./harness";

// `as(role, path)` opens the app in that user's saved session; every context closes after the test (as in flows.spec.ts).
const test = base.extend<{ as: (role: Role, path?: string) => Promise<Page> }>({
  as: async ({ browser }, provide) => {
    const opened: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await provide(async (role, path = "/") => {
      const context = await browser.newContext({ storageState: statePath(role) });
      opened.push(context);
      const page = await context.newPage();
      await openApp(page, path);
      return page;
    });
    for (const c of opened) await c.close();
    expect(opened.flatMap(cspViolations)).toEqual([]); // the CSP guard in openApp
  },
});

// A failed test keeps its trace in test-results/ (gitignored): the reminder-line flake has no known cause yet. Only this
// spec, which types dates and tool names, never a password or a code (the global config sets no trace). The trace still
// holds the run users' Clerk session cookies, the Clerk testing token and Convex auth JWTs: global setup makes
// test-results/ 0700 (privateOutputDirs), and teardown deletes the users.
test.use({ trace: "retain-on-failure" });

const LENDER = "notify-lender";
const BORROWER = "notify-borrower";
type Tool = { id: string; name: string; today: string };

test.beforeEach(async () => {
  test.setTimeout(300_000);
  await clearMail();
});
test.afterEach(async () => {
  await restore("n8n", "n8n-runners", "mailpit"); // whatever a test stopped is running again
});

// The lender's tool, listed through the API; its name is this test's Mailpit marker.
async function lenderTool(page: Page, label: string): Promise<Tool> {
  const lender = convexAs(await tokenOf(page));
  const name = `${label} ${readRun().runId}`;
  const r = await lender.mutation(api.tools.create, { name, category: "power_tools", condition: "good", description: "E2E notification fixture" });
  if (!r.ok) throw new Error(`tools.create failed: ${r.code}`);
  return { id: r.data.id, name, today: (await lender.query(api.users.me, {})).todayUtc };
}

// The borrower asks for tomorrow and the day after, in the UI; the request succeeds at once, n8n or not.
async function requestInUi(page: Page, tool: Tool, how: "click" | "dblclick" = "click") {
  await page.goto("/tools");
  const card = page.getByRole("article", { name: tool.name });
  await card.getByLabel("Start date").fill(addDays(tool.today, 1));
  await card.getByLabel("End date").fill(addDays(tool.today, 2));
  await card.getByRole("button", { name: /^Request/ })[how]();
  await expect(card.getByRole("status")).toHaveText("Request sent.");
}

// The borrower's loans of this tool, through their own API view.
async function myLoans(page: Page, tool: Tool) {
  const { page: loans } = await convexAs(await tokenOf(page)).query(api.loans.myRequests, { paginationOpts: { numItems: 50, cursor: null } });
  return loans.filter((l) => l.tool.name === tool.name);
}

async function act(page: Page, path: "/incoming" | "/requests", tool: Tool, button: RegExp, done: string) {
  await page.goto(path);
  const row = page.getByRole("main").getByRole("listitem").filter({ hasText: tool.name });
  await row.getByRole("button", { name: button }).click();
  await expect(row.getByRole("status")).toHaveText(done);
}

// Exactly one email to `to` with this subject; only the recipient's address (and the sender's) anywhere in it (14.2.6).
async function oneEmail(to: string, subject: string, timeoutMs = 120_000) {
  const [got, ...more] = await waitForMail(to, subject, timeoutMs);
  expect(more).toHaveLength(0);
  expect(got.Subject).toBe(subject);
  const m = await message(got.ID);
  expect(m.To.map((a) => a.Address)).toEqual([to]);
  expect([m.From.Address, m.Cc ?? [], m.Bcc ?? [], m.ReplyTo ?? []]).toEqual([NOREPLY, [], [], []]);
  expect(await addressesIn(got.ID)).toEqual([NOREPLY, to.toLowerCase()].sort());
  return m;
}

// F-12: the party's loan row shows `text` in its automation activity. A bounded poll that reloads the page each time, so
// the text comes from a fresh query, not only from the live subscription. One probe takes at most 15 s (10 s load +
// 5 s for the row); `until` may pass its deadline check just before 30 s, sleep 2 s, then probe once more: 47 s per call.
// Only a timeout (the page or the row not there yet) retries; anything else fails at once with its own message: a
// failed navigation, or not exactly one row for the tool.
const ACTIVITY_POLL_MS = 30_000;
const rowShows = (page: Page, path: "/incoming" | "/requests", tool: Tool, text: string) =>
  until(`${path} to show "${text}" on ${tool.name}`, ACTIVITY_POLL_MS, async () => {
    const row = page.getByRole("main").getByRole("listitem").filter({ hasText: tool.name });
    try {
      await page.goto(path, { timeout: 10_000 });
      await row.first().waitFor({ timeout: 5_000 }); // the list loads after the page
    } catch (e) {
      if (e instanceof errors.TimeoutError) return undefined;
      throw e;
    }
    const texts = await row.allTextContents(); // no wait: the list is loaded
    if (texts.length !== 1) throw new Error(`expected exactly one ${path} row for ${tool.name}, found ${texts.length}`);
    return texts[0].includes(text) ? true : undefined;
  });

const delivered = (loanId: string, kind: string) =>
  until(`the ${kind} row to be delivered`, 60_000, () => {
    const rows = outboxFor(loanId, kind);
    return rows.length === 1 && rows[0].status === "delivered" ? rows[0] : undefined;
  });

test("request then approve: one email each, to the right person, naming the tool and the other party only", async ({ as }) => {
  // Poll bounds, every poll counted one way. `until`: its bound + one 2 s sleep + one last probe. `mailStays`: its span +
  // one last probe + one 2 s sleep. Probe allowances: a Mailpit read 1 s and an `npx convex data` read 10 s (the helpers
  // set no timeout), a rowShows probe 15 s (enforced).
  //   per side: email 120+2+1 = 123 s, delivered 60+2+10 = 72 s, activity row 30+2+15 = 47 s = 242 s; two sides = 484 s
  //   holds: 2 x (10+1+2) = 26 s; all polls = 510 s
  // Plus 40 s for the UI, the hooks and the four Mailpit reads outside a poll = 550 s.
  test.setTimeout(550_000);
  const [lender, borrower] = [runUser(LENDER), runUser(BORROWER)];
  const lenderPage = await as(LENDER);
  const tool = await lenderTool(lenderPage, "Notify Happy Saw");
  const borrowerPage = await as(BORROWER);
  await requestInUi(borrowerPage, tool);

  const created = await oneEmail(lender.email, `New request for "${tool.name}"`);
  expect(created.Text).toContain(`A LendLoop member, "${borrower.firstName}", would like to borrow your tool "${tool.name}" from ${addDays(tool.today, 1)} to ${addDays(tool.today, 2)}.`);
  const [loan] = await myLoans(borrowerPage, tool);
  await delivered(loan.id, "request_created");
  await rowShows(lenderPage, "/incoming", tool, "Lender notified"); // F-12, after the real n8n delivery

  await act(lenderPage, "/incoming", tool, /^Approve/, "Request approved.");
  const approved = await oneEmail(borrower.email, `Your request for "${tool.name}" was approved`);
  expect(approved.Text).toContain(`A LendLoop member, "${lender.firstName}", approved your request to borrow the tool "${tool.name}"`);
  await delivered(loan.id, "request_approved");
  await rowShows(borrowerPage, "/requests", tool, "Borrower notified");
  // Held, not counted once: a duplicate send would land after the row is delivered.
  await mailStays(borrower.email, tool.name, 1, 10_000);
  await mailStays(lender.email, tool.name, 1, 10_000); // nothing more to the lender
});

test("double-clicking Request makes one loan and one email", async ({ as }) => {
  const lender = runUser(LENDER);
  const tool = await lenderTool(await as(LENDER), "Notify Double Drill");
  const borrowerPage = await as(BORROWER);
  await requestInUi(borrowerPage, tool, "dblclick");

  expect(await myLoans(borrowerPage, tool)).toHaveLength(1);
  await oneEmail(lender.email, `New request for "${tool.name}"`);
  await mailStays(lender.email, tool.name, 1, 15_000); // a second loan would have been emailed in the same sweep
  expect(await myLoans(borrowerPage, tool)).toHaveLength(1);
});

test("the borrower cancels: the lender gets exactly one cancellation email", async ({ as }) => {
  const lender = runUser(LENDER);
  const tool = await lenderTool(await as(LENDER), "Notify Cancel Ladder");
  const borrowerPage = await as(BORROWER);
  await requestInUi(borrowerPage, tool);
  await act(borrowerPage, "/requests", tool, /^Cancel request/, "Request cancelled.");

  const cancelled = await oneEmail(lender.email, `Request for "${tool.name}" cancelled`);
  expect(cancelled.Text).toContain(`The request from a LendLoop member, "${runUser(BORROWER).firstName}", to borrow your tool "${tool.name}"`);
  await oneEmail(lender.email, `New request for "${tool.name}"`); // the request itself, once
  await mailStays(lender.email, tool.name, 2, 10_000);
});

test("the lender declines: the borrower gets exactly one decline and no approval", async ({ as }) => {
  const borrower = runUser(BORROWER);
  const lenderPage = await as(LENDER);
  const tool = await lenderTool(lenderPage, "Notify Decline Sander");
  const borrowerPage = await as(BORROWER);
  await requestInUi(borrowerPage, tool);
  await act(lenderPage, "/incoming", tool, /^Decline/, "Request declined.");

  const declined = await oneEmail(borrower.email, `Your request for "${tool.name}" was declined`);
  expect(declined.Text).toContain(`A LendLoop member, "${runUser(LENDER).firstName}", declined your request to borrow the tool "${tool.name}"`);
  const [loan] = await myLoans(borrowerPage, tool);
  await delivered(loan.id, "request_declined");
  await mailStays(borrower.email, tool.name, 1, 10_000);
  expect(await mailTo(borrower.email, `Your request for "${tool.name}" was approved`)).toEqual([]);
});

test("n8n stopped when the request is made: the request succeeds at once, and exactly one email arrives after n8n is back", async ({ as }) => {
  test.setTimeout(910_000); // poll bounds 550 s (150 failed attempt + 90 n8nReady + 240 email + 60 delivered + 10 hold) + worst-case `up --wait`: n8n 220 s (start_period 20 + 20 × (5 s interval + 5 s timeout)), then n8n-runners chained behind it 110 s (10 + 10 × 10) + UI 30 s = 910 s
  const lender = runUser(LENDER);
  const tool = await lenderTool(await as(LENDER), "Notify Outage Grinder");
  const borrowerPage = await as(BORROWER);
  compose("stop", "n8n");
  try {
    await requestInUi(borrowerPage, tool);
    const [loan] = await myLoans(borrowerPage, tool);
    // An attempt was made and failed while n8n was down ("network": a stopped container is gone from Docker's DNS), and
    // nothing was sent.
    await until("a failed delivery while n8n is down", 150_000, () => {
      const [r] = outboxFor(loan.id, "request_created");
      return r?.status === "pending" && r.attempts >= 1 && r.lastError === "network" ? r : undefined;
    });
    expect(await mailTo(lender.email, tool.name)).toEqual([]);
  } finally {
    await restore("n8n", "n8n-runners");
  }
  await n8nReady();
  await oneEmail(lender.email, `New request for "${tool.name}"`, 240_000);
  const [loan] = await myLoans(borrowerPage, tool);
  expect((await delivered(loan.id, "request_created")).attempts).toBeGreaterThanOrEqual(2);
  await mailStays(lender.email, tool.name, 1, 10_000);
});

test(`an overdue loan's borrower sees "Reminder sent to borrower" on My requests after the overdue workflow runs`, async ({ as }) => {
  // This test imports a loan and runs n8n: never on the dev stack (playwright.config.ts already refused it; checked again).
  expect(testStackProblem(process.env, true)).toBeNull();
  // Poll bounds: runOverdue 240 s (its CLI timeout) + rowShows 47 s = 287 s; plus 50 s for the CLI import and reads, the
  // UI and the hooks = 337 s.
  test.setTimeout(340_000);
  const [lenderId, borrowerId] = [runUser(LENDER).convexId, runUser(BORROWER).convexId];
  if (lenderId === undefined || borrowerId === undefined) throw new Error("global-setup recorded no Convex id for the notify users");
  const tool = await lenderTool(await as(LENDER), "Notify Overdue Jack");
  const borrowerPage = await as(BORROWER);
  // Everything from the import on is inside the try, so the loan is closed on any failure (intermittent failure: a failure
  // between the import and the try left an open overdue loan, reminded daily). The finally finds it by tool, as the
  // failure may be the read that would have named it.
  let failure: unknown;
  try {
    // Overdue the way tests/integration/automation.int.test.ts makes it (seedOverdueLoan): an approved loan that ended two
    // days ago (Convex's today), imported with the test stack's admin key; here between this run's real users, so the
    // borrower can see it.
    convexImport("loans", [
      { toolId: tool.id, lenderId, borrowerId, startDate: addDays(tool.today, -4), endDate: addDays(tool.today, -2), status: "approved", decidedAt: Date.now(), version: 2 },
    ]);
    const [loan] = await myLoans(borrowerPage, tool);
    if (loan === undefined) throw new Error("the imported loan is not in the borrower's requests");
    // Control: the row is there and has no reminder line until the run below.
    await borrowerPage.goto("/requests");
    const row = borrowerPage.getByRole("main").getByRole("listitem").filter({ hasText: tool.name });
    await expect(row).toHaveCount(1);
    await expect(row).not.toContainText("Reminder sent to borrower");
    const run = runOverdue(); // the real lendloopOverdue1, through its Manual Trigger
    expect([run.exitCode, run.status, run.execution, run.errorRuns]).toEqual([0, "success", undefined, []]);
    expect(run.list?.loans.map((l) => l.loanId)).toContain(loan.id);
    // The send reached Convex as sent before the page is asked (intermittent failure: a failed send only timed out the
    // UI wait below). A failed or stuck one fails here, naming its status.
    const forDate = run.list!.forDate;
    const reminders = convexData<Reminder>("reminders").filter((r) => r.loanId === loan.id && r.forDate === forDate);
    expect(reminders.map((r) => r.status), `the reminders row for the loan on ${forDate}`).toEqual(["sent"]);
    await rowShows(borrowerPage, "/requests", tool, "Reminder sent to borrower");
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    // Left open, this stack would remind it daily. A cleanup failure never replaces the test's own error: it is added to
    // it, naming the tool whose loan is left open, so the leftover is in the report either way.
    try {
      for (const l of convexData<{ _id: string; toolId: string; status: string }>("loans").filter((l) => l.toolId === tool.id && l.status === "approved"))
        convexRun("internal/admin:closeLoan", { loanId: l._id, outcome: "returned" });
    } catch (e) {
      const leftover = `could not close the overdue loan of "${tool.name}" (close it by hand: internal/admin:closeLoan): ${(e as Error).message}`;
      if (failure === undefined) throw new Error(leftover, { cause: e });
      if (!(failure instanceof Error)) throw new AggregateError([failure, e], leftover);
      // Once, in the message, and in the stack's copy of it, which is what the report prints.
      const head = `${failure.name}: ${failure.message}`;
      failure.message += `\nAlso: ${leftover}`;
      if (failure.stack?.startsWith(head)) failure.stack = `${failure.name}: ${failure.message}${failure.stack.slice(head.length)}`;
    }
  }
});
