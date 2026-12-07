// End-to-end flows against the real stack: `next start` (production build), self-hosted Convex, and the Clerk dev
// instance with MFA required. Tests in this file run in order (fullyParallel off): the concurrency test uses
// borrower-1 before the suspension test bans it. Users come from global-setup.ts; tools are created per test with the
// run id in their names, so leftovers from earlier runs never collide.
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { clerk } from "@clerk/testing/playwright";
import { test as base, expect, type Page } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays } from "../../convex/lib/dates";
import { convexImport } from "../integration/helpers";
import { TEST_STACK } from "../test-stack";
import { appOrigin, clerkApi, convexAs, cspViolations, deniedCode, openApp, readRun, runUser, signIn, statePath, tokenOf, totp, type Role } from "./harness";

// `as(role, path)` opens the app in that user's saved session (`null`: signed out); every context closes after the test.
const test = base.extend<{ as: (role: Role | null, path?: string) => Promise<Page> }>({
  // `provide`, not the usual `use`: the react-hooks lint rule mistakes a fixture's `use` for React's.
  as: async ({ browser }, provide) => {
    const opened: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await provide(async (role, path = "/") => {
      const context = await browser.newContext(role ? { storageState: statePath(role) } : {});
      opened.push(context);
      const page = await context.newPage();
      await openApp(page, path);
      return page;
    });
    for (const c of opened) await c.close();
    expect(opened.flatMap(cspViolations)).toEqual([]); // the CSP guard in openApp
  },
});

const runId = () => readRun().runId;
const toolFields = { category: "power_tools", condition: "good", description: "E2E fixture" } as const;

// A lender-owned tool created through the API (setup for tests whose subject is something else).
async function lenderTool(page: Page, label: string): Promise<{ id: Id<"tools">; name: string; today: string }> {
  const lender = convexAs(await tokenOf(page));
  const name = `${label} ${runId()}`;
  const r = await lender.mutation(api.tools.create, { name, ...toolFields });
  if (!r.ok) throw new Error(`tools.create failed: ${r.code}`);
  return { id: r.data.id, name, today: (await lender.query(api.users.me, {})).todayUtc };
}

test("public page shows tool name and category but not the owner", async ({ as, request }) => {
  const lender = runUser("lender");
  const name = `Cordless Drill ${runId()}`;
  const page = await as(null);
  expect(await signIn(page, "lender")).toEqual({ ok: true, sessionStatus: "active", task: null });

  await page.goto("/listings");
  const form = page.getByRole("form", { name: "Add a listing" });
  await form.getByLabel("Name").fill(name);
  await form.getByLabel("Category").selectOption({ label: "Power tools" });
  await form.getByLabel("Description").fill("18 V, two batteries.");
  await form.getByRole("button", { name: "Add listing" }).click();
  await expect(form.getByRole("status")).toHaveText("Listing added.");

  // Through the app's Sign out control (the user menu's own sign-out item is hidden: it would skip users.endSession).
  // Sign-out ends on a full page load (/signed-out, then /), which would destroy a page.evaluate running clerk.signOut.
  await page.getByRole("banner").getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((u) => u.pathname === "/");
  await clerk.loaded({ page });
  expect(await page.evaluate(() => window.Clerk.user)).toBeNull();

  // `/` renders per request (its CSP nonce is per response), so the new tool shows at once.
  expect(await (await request.get("/")).text()).toContain(name);
  await page.goto("/");
  const item = page.getByRole("main").getByRole("listitem").filter({ hasText: name });
  // Exactly the name and the category, nothing else; no space between them, because they are two block elements.
  await expect(item).toHaveText(`${name}Power tools`);
  // Neither the rendered page nor the raw HTML (with its RSC payload) carries the owner.
  await expect(page.locator("body")).not.toContainText(lender.firstName);
  const html = await (await request.get("/")).text();
  expect(html).not.toContain(lender.firstName);
  expect(html).not.toContain(lender.email);
});

test("borrow flow", async ({ as }) => {
  const lender = await as("lender");
  const tool = await lenderTool(lender, "Borrow Flow Saw");
  const borrower = await as("borrower", "/tools");

  const card = borrower.getByRole("article", { name: tool.name });
  const start = card.getByLabel("Start date");
  const today = await start.getAttribute("min"); // the server's UTC date (users.me), not the browser's
  expect(today).toBe(tool.today);
  await start.fill(tool.today);
  await card.getByLabel("End date").fill(addDays(tool.today, 2));
  await card.getByRole("button", { name: /^Request/ }).click();
  await expect(card.getByRole("status")).toHaveText("Request sent.");

  await lender.goto("/incoming");
  const incoming = lender.getByRole("main").getByRole("listitem").filter({ hasText: tool.name });
  await incoming.getByRole("button", { name: /^Approve/ }).click();
  await expect(incoming.getByRole("status")).toHaveText("Request approved.");

  await borrower.goto("/requests");
  const mine = borrower.getByRole("main").getByRole("listitem").filter({ hasText: tool.name });
  await expect(mine).toContainText("Status: Approved");

  await incoming.getByRole("button", { name: /^Mark returned/ }).click();
  await expect(incoming.getByRole("status")).toHaveText("Marked as returned.");
  await expect(incoming).toContainText("Status: Returned");
  await borrower.reload();
  await expect(mine).toContainText("Status: Returned");
});

test("non-owner cannot edit through the API", async ({ as }) => {
  const lenderPage = await as("lender");
  const tool = await lenderTool(lenderPage, "API Target");
  const borrower = convexAs(await tokenOf(await as("borrower")));
  const edit = { toolId: tool.id, name: "Hijacked", category: "garden", condition: "worn", description: "mine now" } as const;

  expect(await borrower.mutation(api.tools.update, edit)).toEqual({ ok: false, code: "NOT_FOUND" });

  const lender = convexAs(await tokenOf(lenderPage));
  expect((await lender.query(api.tools.mine, {})).find((t) => t.id === tool.id)?.name).toBe(tool.name);
  // Control: the same call from the owner goes through, so the denial above was authorization, not bad arguments.
  expect(await lender.mutation(api.tools.update, { ...edit, name: tool.name })).toEqual({ ok: true, data: null });
});

test("non-admin cannot open admin data", async ({ as }) => {
  const borrower = convexAs(await tokenOf(await as("borrower")));
  const page1 = { paginationOpts: { numItems: 10, cursor: null } };
  expect(await deniedCode(borrower.query(api.admin.listLoans, page1))).toBe("FORBIDDEN");
  expect(await deniedCode(borrower.query(api.admin.listUsers, page1))).toBe("FORBIDDEN");
  expect(await deniedCode(borrower.query(api.admin.automationHealth, {}))).toBe("FORBIDDEN");
  // Control: the same query as the admin returns data.
  const admin = convexAs(await tokenOf(await as("admin")));
  expect(Array.isArray((await admin.query(api.admin.listLoans, page1)).page)).toBe(true);
  expect(await admin.query(api.admin.automationHealth, {})).toEqual({ pending: expect.any(Number), dead: expect.any(Number), recent: expect.any(Array) });
});

test("concurrent approvals: exactly one wins", async ({ as }) => {
  const lenderPage = await as("lender");
  const tool = await lenderTool(lenderPage, "Concurrency Ladder");
  const dates = { startDate: addDays(tool.today, 5), endDate: addDays(tool.today, 7) };

  const loanIds: Id<"loans">[] = [];
  for (const role of ["borrower-1", "borrower-2", "borrower-3", "borrower-4", "borrower-5"] as const) {
    const r = await convexAs(await tokenOf(await as(role))).mutation(api.loans.request, { toolId: tool.id, ...dates });
    if (!r.ok) throw new Error(`${role} request failed: ${r.code}`);
    loanIds.push(r.data.id);
  }

  // Five clients, because one ConvexHttpClient queues its own mutations; these are five simultaneous HTTP requests.
  const token = await tokenOf(lenderPage);
  const results = await Promise.all(loanIds.map((loanId) => convexAs(token).mutation(api.loans.approve, { loanId })));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(results.filter((r) => !r.ok)).toEqual(Array(4).fill({ ok: false, code: "CONFLICT" }));

  // The end state agrees: one approved loan, the other four declined.
  const { page } = await convexAs(token).query(api.loans.incoming, { paginationOpts: { numItems: 50, cursor: null } });
  const statuses = page.filter((l) => loanIds.includes(l.id)).map((l) => l.status).sort();
  expect(statuses).toEqual(["approved", "declined", "declined", "declined", "declined"]);
});

test("suspension locks the user out", async ({ as }) => {
  test.setTimeout(180_000); // two fresh TOTP sign-ins may each wait for a new 30 s window
  const target = runUser("borrower-1");
  const admin = await as("admin", "/admin");
  const users = admin.getByRole("table", { name: "All users" });
  const row = users.getByRole("row").filter({ hasText: target.firstName });

  // The Clerk ban stops this session's token refresh, so take a token first: Clerk-wise it stays valid until exp (P17),
  // which is why Convex must lock the user out itself. The suspension ends the user's sessions in Convex (7.4.2), so
  // this token is refused at once.
  const preBan = await tokenOf(await as("borrower-1"));
  const exp = (JSON.parse(Buffer.from(preBan.split(".")[1], "base64url").toString()) as { exp: number }).exp * 1000;

  await row.getByRole("textbox", { name: /^Reason/ }).fill("E2E suspension test");
  await row.getByRole("button", { name: `Suspend ${target.firstName}` }).click();
  await expect(row.getByRole("status")).toHaveText("User suspended.");
  await expect(row.getByRole("status")).not.toContainText("sign-in ban failed");
  await expect(row).toContainText("Suspended");
  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(true);

  expect(Date.now()).toBeLessThan(exp - 2_000); // so a denial below is the suspension, not an expired token
  const suspended = convexAs(preBan);
  expect(await deniedCode(suspended.query(api.users.me, {}))).toBe("UNAUTHENTICATED"); // its session was ended
  expect(await suspended.mutation(api.tools.create, { name: `Suspended ${runId()}`, ...toolFields })).toEqual({ ok: false, code: "UNAUTHENTICATED" });

  // A fresh sign-in is refused by the ban, at the TOTP step (observed; the ticket itself is accepted).
  const banned = await as(null);
  expect(await signIn(banned, "borrower-1")).toEqual({ ok: false, step: "totp", codes: ["user_banned"] });
  expect(await banned.evaluate(() => window.Clerk.session)).toBeFalsy();

  await row.getByRole("button", { name: `Unsuspend ${target.firstName}` }).click();
  await expect(row.getByRole("status")).toHaveText("User unsuspended.");
  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(false);

  const back = await as(null);
  expect(await signIn(back, "borrower-1")).toEqual({ ok: true, sessionStatus: "active", task: null });
  expect((await convexAs(await tokenOf(back)).query(api.users.me, {})).displayName).toBe(target.firstName);
});

// A server action's id changes per build: read it from the build's own manifest.
function actionIdOf(name: string): string {
  const manifest = JSON.parse(readFileSync(`${TEST_STACK.distDir}/server/server-reference-manifest.json`, "utf8")) as {
    node: Record<string, { exportedName: string; filename: string }>;
  };
  return Object.entries(manifest.node).find(([, a]) => a.exportedName === name && a.filename.endsWith("admin/actions.ts"))![0];
}

// Calls a server action from the page, as the browser's own React would, and returns its result (React Flight row 1).
async function callAction(page: Page, actionId: string, args: unknown[]): Promise<{ status: number; result: unknown }> {
  const { status, body } = await page.evaluate(
    async ({ actionId, args }) => {
      const res = await fetch("/admin", {
        method: "POST",
        headers: { "Next-Action": actionId, Accept: "text/x-component", "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(args),
      });
      return { status: res.status, body: await res.text() };
    },
    { actionId, args },
  );
  const row1 = body.split("\n").find((l) => l.startsWith("1:"));
  return { status, result: row1 === undefined ? body : JSON.parse(row1.slice(2)) };
}

test("non-admin cannot use the suspend server action", async ({ as }) => {
  const actionId = actionIdOf("suspendUserAction");
  const target = runUser("borrower-2");

  // The borrower's own session, on the page that hosts the action; the UI hides admin controls from a non-admin.
  const page = await as("borrower", "/admin");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("You can't do that.");
  const body = await page.evaluate(
    async ({ actionId, userId }) => {
      const res = await fetch("/admin", {
        method: "POST",
        headers: { "Next-Action": actionId, Accept: "text/x-component", "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify([userId, "E2E non-admin attempt"]),
      });
      return res.text();
    },
    { actionId, userId: target.convexId! },
  );
  // React Flight: row 1 is the action's return value.
  const row1 = body.split("\n").find((l) => l.startsWith("1:"));
  expect(JSON.parse(row1!.slice(2))).toEqual({ ok: false, code: "FORBIDDEN", clerk: "skipped" });

  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(false);
  const admin = convexAs(await tokenOf(await as("admin")));
  const { page: rows } = await admin.query(api.admin.listUsers, { paginationOpts: { numItems: 50, cursor: null } });
  expect(rows.find((u) => u.id === target.convexId)?.suspended).toBe(false);
});

// 7.4.2: admin mutations take an assertion only the Next server can mint, so the admin's own token is not enough.
test("an admin calling admin.suspendUser straight from the browser is refused", async ({ as }) => {
  const target = runUser("borrower-2");
  const page = await as("admin", "/admin");
  // The admin's own session token, from the browser, and Convex's HTTP API: no server action, so no assertion.
  const admin = convexAs(await page.evaluate(() => window.Clerk.session!.getToken({ skipCache: true }).then((t) => t!)));
  const args = { userId: target.convexId! as Id<"users">, reason: "E2E direct browser call" };
  expect(await admin.mutation(api.admin.suspendUser, args)).toEqual({ ok: false, code: "FORBIDDEN" });
  // A made-up assertion fares no better.
  expect(await admin.mutation(api.admin.suspendUser, { ...args, assertion: `${btoa("{}")}.${"0".repeat(64)}` })).toEqual({ ok: false, code: "FORBIDDEN" });
  const { page: rows } = await admin.query(api.admin.listUsers, { paginationOpts: { numItems: 50, cursor: null } }); // control: the token works
  expect(rows.find((u) => u.id === target.convexId)?.suspended).toBe(false);
  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(false);
});

test("a double-clicked Suspend suspends once", async ({ as }) => {
  test.setTimeout(120_000);
  const target = runUser("borrower-4"); // after the concurrency test, its only other user
  const page = await as("admin", "/admin");
  const row = page.getByRole("table", { name: "All users" }).getByRole("row").filter({ hasText: target.firstName });
  await expect(row).toContainText("Active");
  // Two submissions at once, as a double click past the button's own guard would send them: two server actions, each
  // with its own fresh assertion, racing in Convex.
  const actionId = actionIdOf("suspendUserAction");
  const both = await Promise.all([0, 1].map(() => callAction(page, actionId, [target.convexId, "E2E double click"])));
  expect(both.map((b) => b.status)).toEqual([200, 200]); // no 500
  const results = both.map((b) => b.result);
  expect(results).toContainEqual({ ok: true, clerk: "done" });
  expect(results).toContainEqual({ ok: false, code: "CONFLICT", clerk: "skipped" });
  // Once: the user is suspended and banned, and the page shows no error.
  await expect(row).toContainText("Suspended");
  await expect(page.getByRole("heading", { level: 1, name: "Admin" })).toBeVisible();
  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(true);
  // The real button, clicked twice fast: the second click is swallowed, so the page answers once, with no error.
  await row.getByRole("button", { name: `Unsuspend ${target.firstName}` }).dblclick();
  await expect(row.getByRole("status")).toHaveText("User unsuspended.");
  await expect(row).toContainText("Active");
  expect((await clerkApi().users.getUser(target.clerkId)).banned).toBe(false);
});

test("Trusted Lender goes through its server action", async ({ as }) => {
  const target = runUser("borrower-5");
  const page = await as("admin", "/admin");
  const box = page.getByRole("checkbox", { name: `Trusted Lender: ${target.firstName}` });
  const row = page.getByRole("table", { name: "All users" }).getByRole("row").filter({ hasText: target.firstName });
  const admin = convexAs(await tokenOf(page));
  const trusted = async () => (await admin.query(api.admin.listUsers, { paginationOpts: { numItems: 50, cursor: null } })).page.find((u) => u.id === target.convexId)?.trustedLender;
  expect(await trusted()).toBe(false);
  await box.check();
  await expect(row.getByRole("status")).toHaveText("Marked as Trusted Lender.");
  expect(await trusted()).toBe(true);
  await box.uncheck();
  await expect(row.getByRole("status")).toHaveText("Trusted Lender removed.");
  expect(await trusted()).toBe(false);
});

test("an admin removes a listing through its server action", async ({ as }) => {
  const tool = await lenderTool(await as("lender"), "Admin Removal");
  const page = await as("admin", "/admin");
  const row = page.getByRole("table", { name: "All listings" }).getByRole("row").filter({ hasText: tool.name });
  await row.getByRole("textbox", { name: /^Reason/ }).fill("E2E removal");
  await row.getByRole("button", { name: `Remove listing ${tool.name}` }).click();
  await expect(page.getByRole("region", { name: "Listings" }).getByRole("status")).toHaveText(`Removed ${tool.name}.`);
  await expect(row).toHaveCount(0);
  const admin = convexAs(await tokenOf(page));
  const { page: live } = await admin.query(api.tools.browse, { paginationOpts: { numItems: 50, cursor: null } });
  expect(live.find((t) => t.id === tool.id)).toBeUndefined();
});

test("a borrower cannot approve their own request, and a non-party cannot see it", async ({ as }) => {
  const lenderPage = await as("lender");
  const tool = await lenderTool(lenderPage, "Self Approve Sander");
  const borrower = convexAs(await tokenOf(await as("borrower")));
  const r = await borrower.mutation(api.loans.request, { toolId: tool.id, startDate: addDays(tool.today, 3), endDate: addDays(tool.today, 4) });
  if (!r.ok) throw new Error(`request failed: ${r.code}`);
  const loanId = r.data.id;

  expect(await borrower.mutation(api.loans.approve, { loanId })).toEqual({ ok: false, code: "FORBIDDEN" }); // a party, wrong role
  const stranger = convexAs(await tokenOf(await as("borrower-3")));
  expect(await stranger.mutation(api.loans.approve, { loanId })).toEqual({ ok: false, code: "NOT_FOUND" }); // not a party

  const { page } = await convexAs(await tokenOf(lenderPage)).query(api.loans.incoming, { paginationOpts: { numItems: 50, cursor: null } });
  expect(page.find((l) => l.id === loanId)?.status).toBe("requested");
});

test("request dates outside the limits are rejected", async ({ as }) => {
  const tool = await lenderTool(await as("lender"), "Date Limits Drill");
  const borrower = convexAs(await tokenOf(await as("borrower")));
  const t = tool.today;
  const request = (startDate: string, endDate: string) => borrower.mutation(api.loans.request, { toolId: tool.id, startDate, endDate });
  const invalid = { ok: false, code: "INVALID_INPUT" };

  expect(await request(addDays(t, -1), t)).toEqual(invalid); // starts in the past
  expect(await request(addDays(t, 91), addDays(t, 91))).toEqual(invalid); // more than 90 days ahead
  expect(await request(t, addDays(t, 30))).toEqual(invalid); // 31 days long
  expect(await request(addDays(t, 2), addDays(t, 1))).toEqual(invalid); // ends before it starts
  expect(await request("2026-02-30", "2026-03-01")).toEqual(invalid); // not a real date
  // Controls at the limits: a 30-day loan from today, and a start exactly 90 days ahead.
  expect((await request(t, addDays(t, 29))).ok).toBe(true);
  expect((await request(addDays(t, 90), addDays(t, 90))).ok).toBe(true);
});

test("unknown extra fields are rejected by the validator", async ({ as }) => {
  const lenderPage = await as("lender");
  const lender = convexAs(await tokenOf(lenderPage));
  const borrower = convexAs(await tokenOf(await as("borrower")));
  const name = `Mass Assignment Axe ${runId()}`;
  const owner = runUser("borrower").convexId!;

  // Mass assignment: the owner's own create call, with an ownerId pointing at someone else.
  const injected = { name, ...toolFields, ownerId: owner };
  // With REDACT_LOGS_TO_CLIENT the client sees only a generic error; what matters is that nothing was written.
  const create = lender.mutation(api.tools.create, injected as never);
  expect(await deniedCode(create)).toBe("non-ConvexError:Error");
  // The redaction itself: the message names neither the field, the validator nor any server detail.
  const message = await create.then(() => "no-throw", (e: unknown) => (e instanceof Error ? e.message : String(e)));
  expect(message).not.toBe("no-throw");
  expect(message).not.toMatch(/ownerId|validator|secret/i);
  expect((await lender.query(api.tools.mine, {})).some((t) => t.name === name)).toBe(false);
  expect((await borrower.query(api.tools.mine, {})).some((t) => t.name === name)).toBe(false);

  // Self-promotion: users.ensure takes no arguments, so a role field is refused and the role stays "user".
  expect(await deniedCode(borrower.mutation(api.users.ensure, { role: "admin" } as never))).toBe("non-ConvexError:Error");
  expect((await borrower.query(api.users.me, {})).role).toBe("user");

  // Control: without the extra field the same create succeeds, so the field alone caused the rejection.
  expect((await lender.mutation(api.tools.create, { name, ...toolFields })).ok).toBe(true);
});

test("MFA session task: a new user without TOTP lands on MFA setup and reaches no app until enrolled", async ({ as }) => {
  const page = await as(null);
  expect(await signIn(page, "nomfa")).toEqual({ ok: true, sessionStatus: "pending", task: "setup-mfa" });

  // ClerkProvider's taskUrls sends the pending session to the setup screen; it is not shown as signed out.
  await expect(page).toHaveURL(/\/session-tasks\/setup-mfa$/);
  await expect(page.getByText("Two-step verification setup")).toBeVisible();
  await expect(page.getByText(runUser("nomfa").email)).toBeVisible(); // "Signed in as …"
  await expect(page.getByText("Please sign in again.")).toHaveCount(0);

  // The app itself stays shut: the proxy treats a pending session as signed out, and Clerk routes it to the task.
  await page.goto("/tools");
  await expect(page.getByText("Two-step verification setup")).toBeVisible();
  await expect(page).not.toHaveURL((url) => url.origin === appOrigin() && url.pathname === "/tools");
  await expect(page.getByRole("heading", { name: "Browse tools" })).toHaveCount(0);

  // Enrol TOTP in this same session (what the setup screen does), and the app opens without signing in again.
  await openApp(page);
  const secret = await page.evaluate(async () => (await window.Clerk.user!.createTOTP()).secret);
  const status = await page.evaluate(async (code) => {
    await window.Clerk.user!.verifyTOTP({ code });
    await window.Clerk.session!.reload();
    return window.Clerk.session!.status;
  }, totp(secret!));
  expect(status).toBe("active");
  await page.goto("/tools");
  await expect(page.getByRole("heading", { name: "Browse tools" })).toBeVisible();
});

test("Convex rejects a pending (MFA not enrolled) session token", async ({ as }) => {
  // Clerk still issues a session token to a pending setup-mfa session (claim sts:"pending"). The UI never sends it
  // (ConvexProviderWithClerk treats pending as signed out), so this calls the API directly: MFA must hold there too.
  const page = await as(null);
  expect(await signIn(page, "nomfa-api")).toEqual({ ok: true, sessionStatus: "pending", task: "setup-mfa" });
  const pending = convexAs(await tokenOf(page));
  expect(await pending.mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" });
  expect(await deniedCode(pending.query(api.users.me, {}))).toBe("UNAUTHENTICATED");
  expect(await deniedCode(pending.query(api.tools.browse, { paginationOpts: { numItems: 10, cursor: null } }))).toBe("UNAUTHENTICATED");
});

test("no serious accessibility violations", async ({ as }) => {
  test.setTimeout(120_000); // six page loads and scans, plus one `npx convex import` (a CLI start-up)
  // F-13: one failure event, so the scan always covers the failures table, whatever other spec files ran first. Seeded
  // with the operator CLI's import, as the integration seeds are; n8n_error carries no loan in production either.
  const marker = `e2e-a11y-${runId()}`;
  convexImport("automationEvents", [{ kind: "n8n_error", source: "n8n", detail: `workflow=E2E seed node=a11y error=E2ESeed execution=${marker}`, at: Date.now() }]);
  const pages: [Role | null, string][] = [
    [null, "/"],
    ["lender", "/tools"],
    ["lender", "/listings"],
    ["borrower", "/requests"],
    ["lender", "/incoming"],
    ["admin", "/admin"],
  ];
  for (const [role, path] of pages) {
    const page = await as(role, path);
    // Scan real content, not the loading state.
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // F-13: the admin page's Automation health section, with the seeded failure's row, is on the page when axe scans it.
    if (path === "/admin") {
      await expect(page.getByRole("heading", { level: 2, name: "Automation health" })).toBeVisible();
      const failures = page.getByRole("table", { name: "Recent automation failures, newest first" });
      await expect(failures.getByRole("row").filter({ hasText: marker })).toHaveCount(1);
    }
    await expect(page.getByText("Loading…")).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page }).analyze();
    const serious = violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
    expect(serious, `${path} as ${role ?? "signed out"}`).toEqual([]);
  }
});
