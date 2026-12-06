// Sign-out clears client storage (ASVS 14.3.1). The user menu's sign-out reaches /signed-out through Clerk's
// afterSignOutUrl (app/layout.tsx); the suspended panel's SignOutButton only through its own redirectUrl prop
// (components/EnsureUser.tsx), as it defaults to "/". /signed-out's Clear-Site-Data and full page load drop what the
// signed-in pages left in the browser. Tests run in file order; the signout role belongs to this file alone.
import { execFileSync } from "node:child_process";
import { clerk } from "@clerk/testing/playwright";
import { test, expect, type Page, type Response } from "@playwright/test";
import { clerkApi, flushedCspViolations, openApp, runUser, signIn, statePath } from "./harness";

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

test("signing out from the user menu clears site data and the page can't come back", async ({ browser }) => {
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

  const loads = signedOutLoads(page);
  await page.locator(".cl-userButtonTrigger").click();
  await page.locator(".cl-userButtonPopoverActionButton__signOut").click();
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
  test.setTimeout(120_000); // may wait for a fresh TOTP window, then runs the operator CLI twice
  const { email } = runUser("signout");
  const context = await browser.newContext();
  const page = await context.newPage();
  expect(await signIn(page, "signout")).toEqual({ ok: true, sessionStatus: "active", task: null });
  await page.goto("/tools");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  const loads = signedOutLoads(page);
  operator("internal/admin:suspendUser", { email, reason: "E2E sign-out" });
  try {
    const alert = page.getByRole("main").getByRole("alert"); // not Next's route announcer, also an alert
    await expect(alert).toContainText("Your account is suspended.");
    await alert.getByRole("button", { name: "Sign out" }).click();
    await expectSignedOutThrough(page, loads);
    expect(await flushedCspViolations(page)).toEqual([]);
  } finally {
    operator("internal/admin:unsuspendUser", { email });
  }
  await context.close();
});
