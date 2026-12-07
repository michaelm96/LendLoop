// Sign-out ends the session at Convex (ASVS 7.4.1) and clears client storage (ASVS 14.3.1). Every sign-out goes through
// the app's Sign out control (components/SignOut.tsx): users.endSession first, so a token captured before sign-out is
// refused at once, then Clerk's signOut to /signed-out. The user menu's own sign-out item is hidden, so it can't skip
// endSession. /signed-out's Clear-Site-Data and full page load drop what the signed-in pages left in the browser. Tests
// run in file order; the signout role belongs to this file alone.
import { execFileSync } from "node:child_process";
import { clerk } from "@clerk/testing/playwright";
import { test, expect, type Page, type Response } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import { clerkApi, convexAs, deniedCode, flushedCspViolations, jwtClaims, openApp, runUser, signIn, statePath } from "./harness";

type Marked = { __heapMarker?: number };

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
async function expectSignedOutThrough(page: Page, loads: Response[]): Promise<void> {
  await page.waitForURL((u) => u.pathname === "/");
  await clerk.loaded({ page });
  // Filtered now, not in the listener: a redirect's redirectedTo() is set only once the next request starts.
  const finals = loads.filter((r) => r.request().redirectedTo() === null);
  expect(finals, `/signed-out navigation responses: ${loads.map((r) => `${r.status()} ${r.url()}`).join(", ")}`).toHaveLength(1);
  const [res] = finals;
  expect(res.status()).toBe(200);
  expect(await res.headerValue("clear-site-data")).toBe('"cache", "storage"');
  expect(await res.headerValue("cache-control")).toBe("no-store");
  expect(await page.evaluate(() => window.Clerk.user)).toBeNull();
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
  const page = await context.newPage();
  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  await page.evaluate(async () => {
    localStorage.setItem("e2e-marker", "1");
    await (await caches.open("e2e")).put("/e2e-marker", new Response("1"));
    (window as Marked).__heapMarker = 1;
  });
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
  await page.waitForURL((u) => u.pathname === "/");
  expect(await page.evaluate(() => (window as Marked).__heapMarker)).toBeUndefined();
  await expectSignedOutThrough(page, loads);
  expect(await page.evaluate(() => localStorage.getItem("e2e-marker"))).toBeNull();
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
  // Observed: single-session sign-out removes the session from the client, so Clerk reports "removed", not "ended".
  expect((await clerkApi().sessions.getSession(sessionId)).status).toBe("removed");
  // Revoked (7.4.1): Clerk mints no new token for the session. Observed: 404 resource_not_found, "Session not found".
  // Residual: a token captured before sign-out stays valid until its exp, up to 60 s (spike P17).
  const refused = { status: 404, errors: [{ code: "resource_not_found" }] };
  await expect(clerkApi().sessions.getToken(sessionId)).rejects.toMatchObject(refused);

  // Back to /listings (inferred: the meta refresh replaced /signed-out in history): a fresh round trip to the server,
  // which sends the signed-out browser to Clerk's hosted sign-in. Playwright runs Chromium without bfcache, and with no
  // HTTP cache while routes are registered, so this says nothing about bfcache or the "cache" directive.
  await page.goBack();
  await page.waitForURL((u) => u.pathname === "/sign-in");
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("a token captured before sign-out is refused by Convex at once", async ({ browser }) => {
  test.setTimeout(90_000); // may wait for a fresh TOTP window
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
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
  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const old = await freshToken(page);
  await signOutButton(page).click();
  await page.waitForURL((u) => u.pathname === "/");
  await clerk.loaded({ page });

  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/listings");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const { jwt } = await freshToken(page);
  expect(jwtClaims(jwt).sid).not.toBe(jwtClaims(old.jwt).sid); // a new Clerk session, so a new sid
  expect((await convexAs(jwt).query(api.users.me, {})).role).toBe("user");
  expect(await deniedCode(convexAs(old.jwt).query(api.users.me, {}))).toBe("UNAUTHENTICATED"); // the old one stays ended
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});

test("a visit to /signed-out while signed in does not sign the user out", async ({ browser }) => {
  const context = await browser.newContext({ storageState: statePath("signout") });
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
  const { email } = runUser("signout");
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/tools");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  operator("internal/admin:suspendUser", { email, reason: "E2E sign-out" });
  try {
    // The suspension ended this session in Convex (7.4.2): the open page is refused at once and asks to sign in again.
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Please sign in again.");
    // Signing in again (the operator's suspension leaves Clerk alone) meets the suspension: the suspended panel.
    const again = await (await browser.newContext()).newPage();
    expect(await signIn(again, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
    await again.goto("/tools");
    const loads = signedOutLoads(again);
    const alert = again.getByRole("main").getByRole("alert"); // not Next's route announcer, also an alert
    await expect(alert).toContainText("Your account is suspended.");
    await alert.getByRole("button", { name: "Sign out" }).click();
    await expectSignedOutThrough(again, loads);
    expect(await flushedCspViolations(again)).toEqual([]);
    await again.context().close();
  } finally {
    operator("internal/admin:unsuspendUser", { email });
  }
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});
