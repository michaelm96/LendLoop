// Clerk's account page and hosted reset, as LendLoop's users meet them (closure task C9): the session list (7.5.2) and
// the offer to end other sessions after a password change, a password reset or an MFA change (7.4.3). The account page
// is the UserProfile that the user menu's "Manage account" opens; these tests open it with Clerk.openUserProfile() on
// the public page, so probe users never get a Convex row. Users are +clerk_test probe users this file creates and
// deletes. Nothing here prints a password, code, secret, token or session id.
import { randomBytes } from "node:crypto";
import { test, expect, type Browser, type Page } from "@playwright/test";
import { clerkApi, deleteProbeUsers, fapi, flushedCspViolations, freshProbeCode, openApp, probePage, probeSignIn, probeUser, type ProbeUser, type Tried } from "./harness";

test.afterAll(deleteProbeUsers);

const ACTIVE = { ok: true, sessionStatus: "active", task: null };
const TEST_CODE = "424242"; // Clerk's fixed code for +clerk_test addresses (spike P8)
const newPassword = () => randomBytes(24).toString("base64url");
const outcome = <V>(r: Tried<V>) => (r.ok ? r.v : `refused:${r.codes.join(",")}`);
const record = (probe: string, seen: unknown) => console.log(`clerk-probe ${probe} ${JSON.stringify(seen)}`);
const sessionStatus = async (sid: string) => (await clerkApi().sessions.getSession(sid)).status;
// Whether the Backend API still mints a token for the session: "minted", or the HTTP status of the refusal. The token
// itself is never returned, so no assertion can print it.
const tokenFor = async (sid: string) => {
  try {
    await clerkApi().sessions.getToken(sid);
    return "minted";
  } catch (e) {
    return (e as { status?: number }).status ?? "error";
  }
};
// The offer to end other sessions, by its text. The password-change test shows it matches Clerk's wording.
const OFFER = /sign out of (all )?other (devices|sessions)/i;
const passwordSignIn = (page: Page, identifier: string, password: string) =>
  fapi(page, (a) => window.__try(async () => (window.__si = await window.Clerk.client!.signIn.create(a)).status), { identifier, password });

// The same user signed in in two browsers: `here` acts, `there` is the other device.
async function twoSessions(browser: Browser, u: ProbeUser) {
  const here = await probePage(browser);
  expect(await probeSignIn(here, u)).toEqual(ACTIVE);
  const there = await probePage(browser);
  expect(await probeSignIn(there, u)).toEqual(ACTIVE); // waits for a fresh TOTP step
  const sid = (p: Page) => p.evaluate(() => window.Clerk.session!.id);
  return { here, there, hereSid: await sid(here), thereSid: await sid(there) };
}

async function openSecurity(page: Page) {
  await page.evaluate(() => window.Clerk.openUserProfile());
  await page.locator(".cl-navbarButton__security").click();
  await expect(page.locator(".cl-profileSection__activeDevices")).toBeVisible();
}

test("7.5.2: the account page lists the user's active sessions, and signing one out ends it", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("devices");
  const { here, there, hereSid, thereSid } = await twoSessions(browser, u);
  await openSecurity(here);
  const devices = here.locator(".cl-profileSection__activeDevices .cl-activeDevice");
  await expect(devices).toHaveCount(2);
  await expect(devices.filter({ hasText: "This device" })).toHaveCount(1);
  // Only the other device has a menu: the current one can't be signed out from here.
  const menus = here.locator(".cl-profileSection__activeDevices").getByRole("menuitem", { name: "Open menu" });
  await expect(menus).toHaveCount(1);
  await menus.click();
  await here.getByRole("menuitem", { name: "Sign out of device" }).click();
  await expect.poll(() => sessionStatus(thereSid)).not.toBe("active");
  // Observed: the open list keeps the ended entry; after a reload it lists only this device.
  await openApp(here);
  await openSecurity(here);
  await expect(devices).toHaveCount(1);
  await expect(devices).toContainText("This device");
  const seen = { other: await sessionStatus(thereSid), current: await sessionStatus(hereSid) };
  record("7.5.2", seen);
  expect(seen).toEqual({ other: "revoked", current: "active" });
  // The ended session gets no new token; the current one still does (control).
  expect({ other: await tokenFor(thereSid), current: await tokenFor(hereSid) }).toEqual({ other: 404, current: "minted" });
  expect(await flushedCspViolations(here)).toEqual([]);
  await here.context().close();
  await there.context().close();
});

test("7.4.3: changing the password offers to sign out of other devices, checked by default, and does it", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("pwchange");
  const { here, there, hereSid, thereSid } = await twoSessions(browser, u);
  await openSecurity(here);
  await here.locator(".cl-profileSection__password").getByRole("button", { name: /password/i }).click();
  const form = here.locator(".cl-userProfile-root form").filter({ has: here.locator("input[name=newPassword]") });
  const field = (name: string) => form.locator(`input[name=${name}]`);
  const fields = {
    newPassword: await field("newPassword").getAttribute("type"),
    confirmPassword: await field("confirmPassword").getAttribute("type"),
    // 6.2.3: Clerk shows a current-password field only while reverification is off (PasswordForm source).
    currentPasswordShown: await field("currentPassword").count(),
    signOutOthersChecked: await field("signOutOfOtherSessions").isChecked(),
    offerText: (await form.getByText(OFFER).count()) > 0, // the detector the MFA test relies on, on Clerk's real wording
  };
  const password = newPassword();
  await field("newPassword").fill(password);
  await field("confirmPassword").fill(password);
  await form.getByRole("button", { name: /save|continue/i }).click();
  await expect(field("newPassword")).toHaveCount(0);
  const sessions = { other: await sessionStatus(thereSid), current: await sessionStatus(hereSid) };
  // Positive control: the new password signs in, the old one no longer does.
  const fresh = await probePage(browser);
  const signIns = { newPassword: outcome(await passwordSignIn(fresh, u.email, password)), oldPassword: outcome(await passwordSignIn(fresh, u.email, u.password)) };
  record("7.4.3 password change", { fields, sessions, signIns });
  expect(fields).toEqual({ newPassword: "password", confirmPassword: "password", currentPasswordShown: 0, signOutOthersChecked: true, offerText: true });
  expect(sessions).toEqual({ other: "ended", current: "active" });
  expect(signIns).toEqual({ newPassword: "needs_second_factor", oldPassword: "refused:form_password_incorrect" });
  expect(await flushedCspViolations(here)).toEqual([]);
  for (const p of [here, there, fresh]) await p.context().close();
});

test("7.4.3: the hosted password reset offers to sign out of other devices, checked by default, and does it", async ({ browser }) => {
  test.setTimeout(240_000);
  const u = await probeUser("pwreset");
  const there = await probePage(browser);
  expect(await probeSignIn(there, u)).toEqual(ACTIVE);
  const thereSid = await there.evaluate(() => window.Clerk.session!.id);

  // Clerk's hosted sign-in, returning to the public page (no Convex row for the probe user).
  const page = await probePage(browser);
  await page.evaluate(() => void window.Clerk.redirectToSignIn({ signInForceRedirectUrl: "/" }));
  await page.waitForURL((url) => url.hostname.endsWith(".accounts.dev"));
  await page.locator("input[name=identifier]").fill(u.email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("link", { name: /forgot password/i }).click();
  // The code screen shows before Clerk has sent the code, and a code typed then is refused as not sent yet.
  const sent = page.waitForResponse((r) => r.url().includes("/prepare_first_factor") && r.ok());
  await page.getByRole("button", { name: /reset your password/i }).click();
  await sent;
  await page.getByRole("textbox", { name: "Enter verification code" }).pressSequentially(TEST_CODE);
  const field = (name: string) => page.locator(`input[name=${name}]`);
  await expect(field("password")).toBeVisible();
  const fields = {
    password: await field("password").getAttribute("type"),
    confirmPassword: await field("confirmPassword").getAttribute("type"),
    signOutOthersChecked: await field("signOutOfOtherSessions").isChecked(),
  };
  const password = newPassword();
  await field("password").fill(password);
  await field("confirmPassword").fill(password);
  await page.getByRole("button", { name: /reset password/i }).click();
  // The reset still asks for the authenticator code (spike P8 (c)).
  await expect(page.getByRole("heading", { name: /two-step verification/i })).toBeVisible();
  await page.getByRole("textbox", { name: "Enter verification code" }).pressSequentially(await freshProbeCode(u));
  await page.waitForURL((url) => url.origin === "http://localhost:3000" && url.pathname === "/");
  await expect.poll(() => page.evaluate(() => window.Clerk.session?.status ?? null)).toBe("active");
  const fresh = await probePage(browser);
  const seen = { fields, other: await sessionStatus(thereSid), newPassword: outcome(await passwordSignIn(fresh, u.email, password)) };
  record("7.4.3 reset", seen);
  expect(seen).toEqual({
    fields: { password: "password", confirmPassword: "password", signOutOthersChecked: true },
    other: "ended",
    newPassword: "needs_second_factor", // positive control: the reset password signs in
  });
  for (const p of [there, page, fresh]) await p.context().close();
});

test("7.4.3: adding backup codes (an MFA change) offers no sign-out of other devices, and they stay signed in", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("mfachange");
  const { here, there, thereSid } = await twoSessions(browser, u);
  await openSecurity(here);
  // With MFA required and one authenticator, the page offers no way to remove it (observed): its row has no menu. The
  // MFA change it does offer is adding backup codes.
  const mfa = here.locator(".cl-profileSection__mfa");
  await expect(mfa.getByRole("menuitem", { name: "Open menu" })).toHaveCount(0);
  await mfa.getByRole("menuitem", { name: "Add two-step verification" }).click();
  await here.getByRole("menuitem", { name: /backup code/i }).click();
  const finish = here.locator(".cl-userProfile-root").getByRole("button", { name: /finish/i });
  await expect(finish).toBeVisible();
  // Both detectors: the offer's text, and the checkbox the password forms use.
  const offer = async () => ({ text: await here.getByText(OFFER).count(), checkbox: await here.locator("input[name=signOutOfOtherSessions]").count() });
  const offered = { withCodes: await offer() };
  await finish.click();
  await expect(finish).toHaveCount(0);
  await expect.poll(async () => (await clerkApi().users.getUser(u.id)).backupCodeEnabled).toBe(true); // control: it took effect
  const seen = { offered: { ...offered, afterFinish: await offer() }, other: await sessionStatus(thereSid) };
  record("7.4.3 mfa change", seen);
  // Observed shortfall (7.4.3): no offer to end other sessions after an MFA change; the other device stays signed in.
  const none = { text: 0, checkbox: 0 };
  expect(seen).toEqual({ offered: { withCodes: none, afterFinish: none }, other: "active" });
  expect(await flushedCspViolations(here)).toEqual([]);
  await here.context().close();
  await there.context().close();
});
