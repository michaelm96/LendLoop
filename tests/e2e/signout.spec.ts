// Sign-out ends the session at Convex (ASVS 7.4.1) and clears client storage (ASVS 14.3.1). Every sign-out goes through
// the app's Sign out control (components/SignOut.tsx): users.endSession first, so a token captured before sign-out is
// refused at once, then Clerk's signOut, which calls leaveSession (components/SessionEndWatcher.tsx): it clears
// localStorage, sessionStorage and Cache Storage in the app's own code, then loads /signed-out, whose Clear-Site-Data
// and full page load are the second layer. The user menu's own sign-out item is hidden, so it can't skip endSession.
// The watcher calls leaveSession whenever a tab's session ends some other way, or a load finds the marker of a session
// that ended while no tab was open. Tests run in file order.
// This file runs in Chromium, Firefox and WebKit (playwright.config.ts), each project with its own signout role.
import { execFileSync } from "node:child_process";
import { clerk } from "@clerk/testing/playwright";
import { test, expect, type BrowserContext, type Page, type Response } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import {
  PROBE_PREFIX,
  clerkApi,
  convexAs,
  deleteProbeUsers,
  deniedCode,
  flushedCspViolations,
  freshProbeCode,
  jwtClaims,
  newPassword,
  openApp,
  probeUser,
  runUser,
  signIn,
  statePath,
  ticketSignIn,
  trackProbeUser,
  type Role,
} from "./harness";

type Marked = { __heapMarker?: number };

// This project's own signout user: the three browser projects run at once, and one test suspends its user.
const role = (): Role => (test.info().project.name === "chromium" ? "signout" : (`signout-${test.info().project.name}` as Role));

test.afterAll(deleteProbeUsers); // the ban and MFA-setup tests' users

// Every navigation response for /signed-out. Next's router first fetches it as RSC, which is not a navigation request.
// A redirect hop is a response too: expectSignedOutThrough counts only the final ones (intermittent failure: a hop
// through /signed-out was counted as a second load).
function signedOutLoads(page: Page): Response[] {
  const loads: Response[] = [];
  page.on("response", (r) => {
    if (r.request().isNavigationRequest() && new URL(r.url()).pathname === "/signed-out") loads.push(r);
  });
  return loads;
}

// The page ended on / with Clerk signed out, after exactly one full load of /signed-out with its headers.
// signedIn "active": the session was another one's, so Clerk is still signed in on /.
async function expectSignedOutThrough(page: Page, loads: Response[], timeout?: number, signedIn?: "active"): Promise<void> {
  await page.waitForURL((u) => u.pathname === "/", { timeout });
  await clerk.loaded({ page });
  // Filtered now, not in the listener: a redirect's redirectedTo() is set only once the next request starts.
  const finals = loads.filter((r) => r.request().redirectedTo() === null);
  expect(finals, `/signed-out navigation responses: ${loads.map((r) => `${r.status()} ${r.url()}`).join(", ")}`).toHaveLength(1);
  const [res] = finals;
  expect(res.status()).toBe(200);
  expect(await res.headerValue("clear-site-data")).toBe('"cache", "storage"');
  expect(await res.headerValue("cache-control")).toBe("no-store");
  if (signedIn) await expect.poll(() => page.evaluate(() => window.Clerk.session?.status)).toBe("active");
  else expect(await page.evaluate(() => window.Clerk.user)).toBeNull();
}

// The operator CLI, as global-setup.ts runs it: an args array, so no shell.
const operator = (fn: string, args: object) =>
  execFileSync("bash", ["scripts/convex.sh", "run", fn, JSON.stringify(args)], { stdio: ["ignore", "ignore", "inherit"] });

// The top bar's Sign out (the suspended panel has another, inside its alert).
const signOutButton = (page: Page) => page.getByRole("banner").getByRole("button", { name: "Sign out" });

// A fresh session token from the page, with at least 20 s left before exp: a refusal within the next few seconds is then
// Convex's ended-session list, never the token's own expiry.
async function freshToken(page: Page): Promise<{ jwt: string; exp: number }> {
  const jwt = await page.evaluate(() => window.Clerk.session!.getToken({ template: undefined, skipCache: true }));
  if (!jwt) throw new Error("Clerk returned no session token");
  const exp = Number(jwtClaims(jwt).exp) * 1000;
  expect(exp - Date.now()).toBeGreaterThan(20_000);
  return { jwt, exp };
}

test("signing out from the Sign out control clears site data and the page can't come back", async ({ browser }) => {
  test.setTimeout(90_000); // may wait for a fresh TOTP window
  const context = await browser.newContext();
  const storage = await signedOutStorage(context);
  const page = await context.newPage();
  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  await markStorage(page);
  await page.evaluate(async () => void (await (await caches.open("e2e")).put("/e2e-marker", new Response("1"))));
  expect(await page.evaluate(() => caches.keys())).toEqual(["e2e"]);
  const sessionId = await page.evaluate(() => window.Clerk.session!.id);
  expect((await clerkApi().sessions.getToken(sessionId)).jwt).toBeTruthy(); // control: it mints before sign-out

  // The user menu offers no sign-out of its own (it would skip users.endSession), but still opens and manages the account.
  await page.locator(".cl-userButtonTrigger").click();
  await expect(page.locator(".cl-userButtonPopoverActionButton__manageAccount")).toBeVisible();
  await expect(page.locator(".cl-userButtonPopoverActionButton__signOut")).toBeHidden();
  await expect(page.locator(".cl-userButtonPopoverCard").getByRole("menuitem", { name: /sign out/i })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".cl-userButtonPopoverCard")).toHaveCount(0);

  const loads = signedOutLoads(page);
  await signOutButton(page).click();
  // A full page load, so the Convex client's cached query results went with the old JS heap.
  await expectSignedOutThrough(page, loads);
  await expectStorageCleared(page, storage);
  expect(await page.evaluate(() => localStorage.getItem("e2e-marker"))).toBeNull(); // and still gone on /, after Clerk loaded
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
  // Observed: single-session sign-out removes the session from the client, so Clerk reports "removed", not "ended", or
  // answers 404 resource_not_found once it has purged it (Clerk-side timing: 1 run in 4 on 2026-12-07, and before in
  // task 2). Either way the session is gone; any other status or error fails.
  const refused = { status: 404, errors: [{ code: "resource_not_found" }] };
  const after = await clerkApi()
    .sessions.getSession(sessionId)
    .then(
      (s) => s.status,
      (e: unknown) => {
        expect(e).toMatchObject(refused);
        return "purged";
      },
    );
  expect(["removed", "purged"]).toContain(after);
  // Revoked (7.4.1): Clerk mints no new token for the session. Observed: 404 resource_not_found, "Session not found".
  // Residual: a token captured before sign-out stays valid until its exp, up to 60 s (spike P17).
  await expect(clerkApi().sessions.getToken(sessionId)).rejects.toMatchObject(refused);

  // Back: no signed-in page comes back. leaveSession replaced /listings' history entry with /signed-out, so Back goes to
  // the entry before it, / signed out (observed in all three browsers, 2026-12-07). Before, Clerk's own push to
  // /signed-out raced the watcher's replace, so Back landed on Clerk's sign-in or on / (the image run's Chromium timeout).
  // Playwright runs Chromium without bfcache, and with no HTTP cache while routes are registered, so this says nothing
  // about bfcache or the "cache" directive.
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe("/");
  await clerk.loaded({ page });
  expect(await page.evaluate(() => window.Clerk.user)).toBeNull();
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("a token captured before sign-out is refused by Convex at once", async ({ browser }) => {
  test.setTimeout(90_000); // may wait for a fresh TOTP window
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible(); // EnsureUser ran users.ensure on this sid

  const { jwt, exp } = await freshToken(page);
  expect((await convexAs(jwt).query(api.users.me, {})).role).toBe("user"); // control: accepted before

  await signOutButton(page).click();
  await page.waitForURL((u) => u.pathname === "/");
  const signedOutAt = Date.now();
  expect(await deniedCode(convexAs(jwt).query(api.users.me, {}))).toBe("UNAUTHENTICATED");
  expect(await convexAs(jwt).mutation(api.users.ensure, {})).toEqual({ ok: false, code: "UNAUTHENTICATED" }); // can't reopen it
  // Both refusals came within 5 s of sign-out, and while the token itself was still unexpired.
  expect(Date.now() - signedOutAt).toBeLessThan(5_000);
  expect(Date.now()).toBeLessThan(exp);
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("signing back in after sign-out gives a working session", async ({ browser }) => {
  test.setTimeout(150_000); // two sign-ins, each may wait for a fresh TOTP window
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const old = await freshToken(page);
  await markStorage(page);
  // control: the watcher keeps this session's id as the signed-in marker
  expect(await page.evaluate(() => localStorage.getItem("lendloop-session"))).toBe(jwtClaims(old.jwt).sid);
  await page.evaluate(async () => void (await (await caches.open("e2e")).put("/e2e-marker", new Response("1"))));

  // The server unreachable at sign-out (14.3.1): leaveSession clears storage in the browser before it navigates, so it
  // doesn't need /signed-out's response.
  await page.route("**/signed-out", (r) => r.abort());
  const failed = page.waitForEvent("requestfailed", (r) => new URL(r.url()).pathname === "/signed-out");
  await signOutButton(page).click();
  await failed;
  await page.unroute("**/signed-out");
  // Read from a same-origin page that runs none of the app's code (served by the test), so nothing else could have
  // cleared it since.
  const probe = await context.newPage();
  await probe.route("**/e2e-probe", (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><title>probe</title>" }));
  await probe.goto("/e2e-probe");
  expect(await probe.evaluate(() => [localStorage.getItem("e2e-marker"), localStorage.getItem("lendloop-session")])).toEqual([null, null]);
  expect(await probe.evaluate(() => caches.keys())).toEqual([]);
  await probe.close();

  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const { jwt } = await freshToken(page);
  expect(jwtClaims(jwt).sid).not.toBe(jwtClaims(old.jwt).sid); // a new Clerk session, so a new sid
  expect((await convexAs(jwt).query(api.users.me, {})).role).toBe("user");
  expect(await deniedCode(convexAs(old.jwt).query(api.users.me, {}))).toBe("UNAUTHENTICATED"); // the old one stays ended
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

// What localStorage and sessionStorage held as each /signed-out document started: an init script reports both lengths
// before the page's own markup runs (its meta refresh leaves for / at once, where Clerk may write again). Per page.
async function signedOutStorage(context: BrowserContext): Promise<Map<Page, { local: number; session: number }[]>> {
  const seen = new Map<Page, { local: number; session: number }[]>();
  await context.addInitScript(() => {
    if (location.pathname === "/signed-out") console.log(`signed-out-storage ${localStorage.length} ${sessionStorage.length}`);
  });
  context.on("console", (m) => {
    const hit = /^signed-out-storage (\d+) (\d+)$/.exec(m.text());
    const page = m.page();
    if (hit && page) seen.set(page, [...(seen.get(page) ?? []), { local: Number(hit[1]), session: Number(hit[2]) }]);
  });
  return seen;
}

// Something in every kind of storage the test can see: local, session (this tab's own) and the heap.
async function markStorage(page: Page): Promise<void> {
  await page.evaluate(() => {
    localStorage.setItem("e2e-marker", "1");
    sessionStorage.setItem("e2e-marker", "1");
    (window as Marked).__heapMarker = 1;
  });
  expect(await page.evaluate(() => [localStorage.length > 0, sessionStorage.length > 0])).toEqual([true, true]); // control
}

// The page's /signed-out document started with both storages empty, and the heap marker went with the full load.
async function expectStorageCleared(page: Page, storage: Map<Page, { local: number; session: number }[]>): Promise<void> {
  await expect.poll(() => storage.get(page)).toEqual([{ local: 0, session: 0 }]);
  expect(await page.evaluate(() => (window as Marked).__heapMarker)).toBeUndefined();
}

test("signing out in one tab sends the other tab to /signed-out with storage cleared", async ({ browser }) => {
  test.setTimeout(90_000); // may wait for a fresh TOTP window
  const context = await browser.newContext();
  const storage = await signedOutStorage(context);
  const a = await context.newPage();
  expect(await signIn(a, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await a.goto("/listings");
  await expect(a.getByRole("navigation", { name: "Main" })).toBeVisible();
  const b = await context.newPage();
  await b.goto("/tools");
  await expect(b.getByRole("navigation", { name: "Main" })).toBeVisible();
  await markStorage(b);

  // Tab A's own /signed-out clears the origin's localStorage too, so tab B's evidence is its own: its own load of
  // /signed-out with the headers, its sessionStorage (per tab) and its heap.
  const loads = signedOutLoads(b);
  await signOutButton(a).click();
  await expectSignedOutThrough(b, loads);
  await expectStorageCleared(b, storage);
  expect(await flushedCspViolations(b)).toEqual([]);
  await context.close();
});

test("a ban sends the signed-in tab to /signed-out within one token refresh", async ({ browser }) => {
  test.setTimeout(180_000); // a TOTP window, then up to 90 s for the refresh
  const u = await probeUser("ban"); // a dedicated +clerk_test user: the ban is a user-level Backend API action
  const context = await browser.newContext();
  const storage = await signedOutStorage(context);
  const page = await context.newPage();
  expect(await ticketSignIn(page, u.id, () => freshProbeCode(u))).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await markStorage(page);

  const loads = signedOutLoads(page);
  await clerkApi().users.banUser(u.id);
  const bannedAt = Date.now();
  // Clerk refreshes the session token before its 60 s lifetime ends; the refresh after the ban is refused.
  await expectSignedOutThrough(page, loads, 90_000);
  expect(Date.now() - bannedAt).toBeLessThan(90_000);
  await expectStorageCleared(page, storage);
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("the MFA-setup page's sign-out link lands on /signed-out with storage cleared", async ({ browser }) => {
  // A dedicated +clerk_test user with no second factor, so its session waits on the setup-mfa task.
  const email = `${PROBE_PREFIX}nomfa-${Date.now().toString(36)}+clerk_test@example.com`;
  const { id } = await clerkApi().users.createUser({ emailAddress: [email], password: newPassword(), firstName: "Probe" });
  trackProbeUser(id);
  const context = await browser.newContext();
  const storage = await signedOutStorage(context);
  const page = await context.newPage();
  expect(await ticketSignIn(page, id, null)).toEqual({ ok: true, sessionStatus: "pending", task: "setup-mfa" });
  await page.goto("/session-tasks/setup-mfa");
  await expect(page.getByText("Two-step verification setup")).toBeVisible();
  await markStorage(page);

  const loads = signedOutLoads(page);
  await page.getByText("Sign out", { exact: true }).click();
  await expectSignedOutThrough(page, loads);
  await expectStorageCleared(page, storage);
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("a session that ended while no tab was open is cleared on the next load", async ({ browser }) => {
  test.setTimeout(90_000); // may wait for a fresh TOTP window
  const context = await browser.newContext();
  const storage = await signedOutStorage(context);
  const page = await context.newPage();
  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await page.evaluate(async () => {
    localStorage.setItem("e2e-marker", "1");
    await (await caches.open("e2e")).put("/e2e-marker", new Response("1"));
  });
  const sessionId = await page.evaluate(() => window.Clerk.session!.id);
  await page.close(); // no tab open from here on

  await clerkApi().sessions.revokeSession(sessionId);
  // Its last session token stays valid for up to 60 s; drop it, as its expiry would, so the next load starts signed out
  // and only the marker can send it to /signed-out (a load that starts signed in would be the watcher's other path).
  await context.clearCookies({ name: /^__session/ });

  const next = await context.newPage();
  const loads = signedOutLoads(next);
  await next.goto("/");
  // The /signed-out document started (its init-script report), so the URL check below can't match the first /.
  await expect.poll(() => storage.get(next)?.length ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
  await expectSignedOutThrough(next, loads);
  await expectStorageCleared(next, storage);
  expect(await next.evaluate(() => [localStorage.getItem("e2e-marker"), localStorage.getItem("lendloop-session")])).toEqual([null, null]);
  expect(await next.evaluate(() => caches.keys())).toEqual([]);
  // Settled: no second trip to /signed-out once the marker is gone.
  await next.waitForTimeout(2_000);
  expect(loads.filter((r) => r.request().redirectedTo() === null)).toHaveLength(1);
  expect(await flushedCspViolations(next)).toEqual([]);
  await context.close();
});

test("a load signed in as a session other than the marker's clears storage once, and stays signed in", async ({ browser }) => {
  const context = await browser.newContext({ storageState: statePath(role()) });
  const storage = await signedOutStorage(context);
  const page = await context.newPage();
  await openApp(page, "/");
  await expect.poll(() => page.evaluate(() => window.Clerk.session?.status)).toBe("active");
  const sessionId = await page.evaluate(() => window.Clerk.session!.id);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lendloop-session"))).toBe(sessionId); // control
  // What a browser holds after an earlier session ended with no tab open, and another sign-in happened on Clerk's page.
  await page.evaluate(() => {
    localStorage.setItem("lendloop-session", "sess_ended_earlier");
    localStorage.setItem("e2e-marker", "1");
  });

  const loads = signedOutLoads(page);
  await page.reload();
  await expect.poll(() => storage.get(page)?.length ?? 0, { timeout: 15_000 }).toBeGreaterThan(0); // /signed-out started
  await expectSignedOutThrough(page, loads, undefined, "active");
  expect(await page.evaluate(() => localStorage.getItem("e2e-marker"))).toBeNull();
  await expect.poll(() => storage.get(page)).toEqual([{ local: 0, session: 0 }]);
  // The marker now names this session, so the next load stays put.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lendloop-session"))).toBe(sessionId);
  await page.reload();
  await clerk.loaded({ page });
  await page.waitForTimeout(2_000);
  expect(loads.filter((r) => r.request().redirectedTo() === null)).toHaveLength(1);
  expect(new URL(page.url()).pathname).toBe("/");
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("a visit to /signed-out while signed in does not sign the user out", async ({ browser }) => {
  const context = await browser.newContext({ storageState: statePath(role()) });
  const page = await context.newPage();
  await openApp(page, "/tools");
  await expect.poll(() => page.evaluate(() => window.Clerk.session?.status)).toBe("active");
  await page.goto("/signed-out");
  await page.waitForURL((u) => u.pathname === "/");
  await clerk.loaded({ page });
  // Clear-Site-Data leaves cookies alone, and Clerk's session lives in them.
  await expect.poll(() => page.evaluate(() => window.Clerk.session?.status)).toBe("active");
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("the suspended panel's Sign out also clears site data", async ({ browser }) => {
  test.setTimeout(180_000); // two sign-ins may each wait for a fresh TOTP window, then the operator CLI runs twice
  const { email } = runUser(role());
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/tools");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  operator("internal/admin:suspendUser", { email, reason: "E2E sign-out" });
  try {
    // The suspension ended this session in Convex (7.4.2): the open page is refused at once and asks to sign in again.
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Please sign in again.");
    // Signing in again (the operator's suspension leaves Clerk alone) meets the suspension: the suspended panel.
    const againContext = await browser.newContext();
    const storage = await signedOutStorage(againContext);
    const again = await againContext.newPage();
    expect(await signIn(again, role())).toEqual({ ok: true, sessionStatus: "active", task: null });
    await again.goto("/tools");
    const loads = signedOutLoads(again);
    const alert = again.getByRole("main").getByRole("alert"); // not Next's route announcer, also an alert
    await expect(alert).toContainText("Your account is suspended.");
    await markStorage(again);
    await alert.getByRole("button", { name: "Sign out" }).click();
    await expectSignedOutThrough(again, loads);
    await expectStorageCleared(again, storage);
    expect(await flushedCspViolations(again)).toEqual([]);
    await again.context().close();
  } finally {
    operator("internal/admin:unsuspendUser", { email });
  }
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});
