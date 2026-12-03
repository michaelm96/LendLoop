// The nonce CSP in a real browser (ASVS 3.4.3), and the positive control for openApp's violation guard.
import { test, expect } from "@playwright/test";
import { cspViolations, flushedCspViolations, openApp, statePath } from "./harness";

test("an injected inline script is refused and seen by the guard", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await openApp(page);
  // Inject the markup into /'s HTML in flight, as an XSS would, with the real CSP header. page.evaluate can't stand
  // in: Chromium exempts code run over DevTools from CSP, so a script it inserts runs whatever the policy says.
  await page.route("/", async (route) => {
    const res = await route.fetch({ maxRedirects: 0 });
    if (res.status() !== 200 || !res.headers()["content-type"]?.includes("text/html")) return route.fulfill({ response: res });
    await route.fulfill({ response: res, body: (await res.text()).replace("<body", "<script>window.__injected = 1</script><body") });
  });
  await page.goto("/");
  // Refused although script-src lists 'unsafe-inline': a nonce in the policy makes the browser ignore it.
  expect(await page.evaluate(() => (window as { __injected?: number }).__injected)).toBeUndefined();
  // Chrome reports script-src-elem.
  await expect.poll(() => cspViolations(context)).toEqual([expect.stringContaining("script-src")]);
  await context.close();
});

test("Clerk's account modal opens without violations", async ({ browser }) => {
  const context = await browser.newContext({ storageState: statePath("lender") });
  const page = await context.newPage();
  await openApp(page, "/tools");
  await page.locator(".cl-userButtonTrigger").click();
  await page.locator(".cl-userButtonPopoverActionButton__manageAccount").click();
  await expect(page.getByRole("dialog").locator(".cl-userPreviewAvatarImage")).toBeVisible(); // the modal's content, with its image
  expect(await flushedCspViolations(page)).toEqual([]);
  await context.close();
});
