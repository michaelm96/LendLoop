// Sign-out clears client storage (ASVS 14.3.1): Clerk's afterSignOutUrl (app/layout.tsx) sends both sign-out buttons
// to /signed-out, whose Clear-Site-Data and full page load drop what the signed-in pages left in the browser. Tests run
// in file order; the signout role belongs to this file alone.
import { execFileSync } from "node:child_process";
import { clerk } from "@clerk/testing/playwright";
import { test, expect, type Page, type Response } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import { clerkApi, convexAs, flushedCspViolations, openApp, runUser, signIn, statePath, tokenOf } from "./harness";

type Marked = { __heapMarker?: number };

// The full page loads of /signed-out. Next's router first fetches it as RSC, which is not a navigation request.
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
  expect(loads).toHaveLength(1);
  const [res] = loads;
  expect(res.status()).toBe(200);
  expect(await res.headerValue("clear-site-data")).toBe('"cache", "storage"');
  expect(await res.headerValue("cache-control")).toBe("no-store");
  expect(await page.evaluate(() => window.Clerk.user)).toBeNull();
}

// The operator CLI, as global-setup.ts runs it: an args array, so no shell.
const operator = (fn: string, args: object) =>
  execFileSync("npx", ["convex", "run", fn, JSON.stringify(args)], { stdio: ["ignore", "ignore", "inherit"] });

test("signing out from the user menu clears site data and the page can't come back", async ({ browser }) => {
  test.setTimeout(180_000); // waits out the session token (60 s) and may wait for a fresh TOTP window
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
  const token = await tokenOf(page);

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

  // Back to /listings (the meta refresh replaced /signed-out in history): no cached copy comes back; it loads again and
  // the proxy sends the signed-out browser to Clerk's hosted sign-in.
  await page.goBack();
  await page.waitForURL((u) => u.pathname === "/sign-in");
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  expect(await flushedCspViolations(page)).toEqual([]);

  // The token taken before sign-out stops working at its exp (60 s lifetime), and Clerk mints no new one (7.4.1).
  const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { exp: number };
  await new Promise((r) => setTimeout(r, Math.max(0, exp * 1000 + 2000 - Date.now())));
  // Observed: Convex refuses it at the platform, before our wrappers run, as a plain Error whose message is the
  // platform's JSON (spike P17), not our ConvexError({ code: "UNAUTHENTICATED" }).
  const refused = '{"code":"Unauthenticated","message":"Could not verify OIDC token claim.';
  await expect(convexAs(token).query(api.users.me, {})).rejects.toThrow(refused);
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
