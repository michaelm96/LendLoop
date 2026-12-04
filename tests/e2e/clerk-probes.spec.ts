// Probes of Clerk's own behaviour on the dev instance (closure task C9). Each probe uses +clerk_test users it creates
// and deletes itself (harness probeUser), and every refusal it asserts has a positive control in the same test: the
// right password or code is accepted. A probe may show Clerk falling short of a requirement; such a test asserts the
// observed behaviour and says so. Nothing here prints a password, code, secret, token or session id: assertions compare
// statuses, Clerk error codes, lengths and booleans. Results are recorded in docs/security/sessions.md (Clerk probes).
import { createHash, randomBytes } from "node:crypto";
import { clerk } from "@clerk/testing/playwright";
import { test, expect, type Page, type Response } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import {
  PROBE_PREFIX,
  clerkApi,
  convexAs,
  deleteProbeUsers,
  deniedCode,
  fapi,
  fapiAt,
  jwtClaims,
  openApp,
  probePage,
  probeSignIn,
  probeUser,
  stepInWindow,
  stepWithRoom,
  tokenOf,
  totpAtStep,
  trackProbeUser,
  type Tried,
} from "./harness";

test.afterAll(deleteProbeUsers);

const ACTIVE = { ok: true, sessionStatus: "active", task: null };
// Clerk's fixed verification code for +clerk_test addresses (Clerk test mode; spike P8). Real codes can't be seen here.
const TEST_CODE = "424242";
// What Clerk answers to a reverification email code sent without the new password it requires.
const NO_PASSWORD = "refused:form_conditional_param_missing";
const WRONG_CODES = ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777", "888888", "999999"];

// Passwords no breach corpus holds. ASCII: base64url characters, one byte each. Two-byte: Latin-1 letters (U+00C0 to
// U+00FF), two UTF-8 bytes each.
const ascii = (n: number) => randomBytes(n).toString("base64url").slice(0, n);
const twoByte = (n: number) => Array.from(randomBytes(n), (b) => String.fromCharCode(0xc0 + (b % 64))).join("");
const swapCase = (s: string) => [...s].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// What a call came to: its value, or Clerk's error codes.
const outcome = <V>(r: Tried<V>) => (r.ok ? r.v : `refused:${r.codes.join(",")}`);
const record = (probe: string, seen: unknown) => console.log(`clerk-probe ${probe} ${JSON.stringify(seen)}`);

// ---- Frontend API calls, one request each (harness fapi paces them). The current sign-in lives on window.__si. ----
const changePassword = (page: Page, newPassword: string) =>
  fapi(
    page,
    (a) =>
      window.__try(async () => {
        await window.Clerk.user!.updatePassword({ newPassword: a.newPassword, signOutOfOtherSessions: false });
        return "changed";
      }),
    { newPassword },
  );
const passwordSignIn = (page: Page, identifier: string, password: string) =>
  fapi(page, (a) => window.__try(async () => (window.__si = await window.Clerk.client!.signIn.create(a)).status), { identifier, password });
const identify = (page: Page, identifier: string) =>
  fapi(page, (a) => window.__try(async () => (window.__si = await window.Clerk.client!.signIn.create(a)).status), { identifier });
const secondFactor = (page: Page, strategy: "totp" | "backup_code", code: string) =>
  fapi(
    page,
    (a) => window.__try(async () => (window.__si = await window.__si.attemptSecondFactor(a as { strategy: "totp"; code: string })).status),
    { strategy, code },
  );
// secondFactor with the code made just before sending (after the pacing wait), for codes tied to a 30 s step.
const secondFactorAt = (page: Page, code: () => Promise<string>) =>
  fapiAt(
    page,
    (a) => window.__try(async () => (window.__si = await window.__si.attemptSecondFactor(a as { strategy: "totp"; code: string })).status),
    async () => ({ strategy: "totp", code: await code() }),
  );
// The verification's own expiry, in seconds from now, as Clerk returned it.
const prepareReset = (page: Page) =>
  fapi(
    page,
    () =>
      window.__try(async () => {
        const f = window.__si.supportedFirstFactors?.find((x) => x.strategy === "reset_password_email_code") as { emailAddressId: string };
        window.__si = await window.__si.prepareFirstFactor({ strategy: "reset_password_email_code", emailAddressId: f.emailAddressId });
        const v = window.__si.firstFactorVerification;
        return { status: v.status, expiresInS: v.expireAt ? Math.round((v.expireAt.getTime() - Date.now()) / 1000) : null };
      }),
    null,
  );
const attemptReset = (page: Page, code: string) =>
  fapi(page, (a) => window.__try(async () => (window.__si = await window.__si.attemptFirstFactor({ strategy: "reset_password_email_code", code: a.code })).status), { code });

test("6.2.9: passwords of 64 ASCII characters are permitted; Clerk's 72-byte cap refuses longer ones rather than cutting them", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("pwcap");
  const session = await probePage(browser);
  expect(await probeSignIn(session, u)).toEqual(ACTIVE);
  const fresh = await probePage(browser);

  // Set through the user's own password change (the account page's call), so the cap is the one users meet.
  const seen: Record<string, unknown> = {
    ascii72: outcome(await changePassword(session, ascii(72))),
    ascii73: outcome(await changePassword(session, ascii(73))),
    // 64 characters, 8 of them two-byte: 72 bytes. Then 9 of them: 73 bytes.
    mixed64of72bytes: outcome(await changePassword(session, twoByte(8) + ascii(56))),
    mixed64of73bytes: outcome(await changePassword(session, twoByte(9) + ascii(55))),
  };
  const ascii64 = ascii(64);
  seen.ascii64 = outcome(await changePassword(session, ascii64));
  seen.ascii64SignIn = outcome(await passwordSignIn(fresh, u.email, ascii64));
  record("6.2.9", seen);
  expect(seen).toEqual({
    ascii72: "changed",
    ascii73: "refused:form_password_size_in_bytes_exceeded",
    mixed64of72bytes: "changed",
    // Observed shortfall (6.2.9): a 64-character password is refused once it passes 72 UTF-8 bytes.
    mixed64of73bytes: "refused:form_password_size_in_bytes_exceeded",
    ascii64: "changed",
    ascii64SignIn: "needs_second_factor", // positive control: the 64-character password signs in
  });
  await session.context().close();
  await fresh.context().close();
});

test("6.2.8: changed case or spacing is refused, but sign-in ignores whatever follows a 72-byte password", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("pwexact");
  const session = await probePage(browser);
  expect(await probeSignIn(session, u)).toEqual(ACTIVE);
  const fresh = await probePage(browser);

  // 72 bytes, the cap. bcrypt compares only the first 72 bytes, so the question is whether sign-in cuts longer input.
  const full = ascii(72);
  expect(outcome(await changePassword(session, full))).toBe("changed");
  const atCap = {
    plusOneByte: outcome(await passwordSignIn(fresh, u.email, full + "x")),
    plusTail: outcome(await passwordSignIn(fresh, u.email, full + ascii(28))),
    lastByteChanged: outcome(await passwordSignIn(fresh, u.email, full.slice(0, 71) + (full[71] === "x" ? "y" : "x"))),
    exact: outcome(await passwordSignIn(fresh, u.email, full)),
  };
  // Mixed case with an inner double space, short enough that a leading or trailing space stays under the cap.
  const spaced = `${ascii(30)}A  b${ascii(30)}`;
  expect(outcome(await changePassword(session, spaced))).toBe("changed");
  const variants = {
    swappedCase: outcome(await passwordSignIn(fresh, u.email, swapCase(spaced))),
    collapsedSpace: outcome(await passwordSignIn(fresh, u.email, spaced.replace("  ", " "))),
    leadingSpace: outcome(await passwordSignIn(fresh, u.email, ` ${spaced}`)),
    trailingSpace: outcome(await passwordSignIn(fresh, u.email, `${spaced} `)),
    exact: outcome(await passwordSignIn(fresh, u.email, spaced)),
  };
  record("6.2.8", { atCap, variants });
  const wrong = "refused:form_password_incorrect";
  // Observed shortfall (6.2.8): input past the 72-byte cap is cut off at sign-in, so the set password plus anything
  // signs in. Every byte within the cap counts (lastByteChanged), and the exact password is the positive control.
  expect(atCap).toEqual({ plusOneByte: "needs_second_factor", plusTail: "needs_second_factor", lastByteChanged: wrong, exact: "needs_second_factor" });
  expect(variants).toEqual({ swappedCase: wrong, collapsedSpace: wrong, leadingSpace: wrong, trailingSpace: wrong, exact: "needs_second_factor" });
  await session.context().close();
  await fresh.context().close();
});

// Clerk's clock against ours, from its Date header (1 s resolution): the TOTP probes pick steps by our clock.
async function clerkClockSkewMs(): Promise<number> {
  const host = Buffer.from(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY!.split("_")[2], "base64").toString("utf8").replace(/\$$/, "");
  const before = Date.now();
  const res = await fetch(`https://${host}/v1/environment`);
  return Date.parse(res.headers.get("date")!) - (before + Date.now()) / 2;
}

test("6.5.5: Clerk accepts TOTP codes from neighbouring 30 s steps", async ({ browser }) => {
  test.setTimeout(240_000);
  const skewMs = await clerkClockSkewMs();
  expect(Math.abs(skewMs)).toBeLessThan(3_000);
  const seen: Record<string, unknown> = { skewS: Math.round(skewMs / 1000) };
  // A user and a context per offset: an accepted code is then never a reused one, and its session stays apart.
  for (const offset of [-2, 2, 1, -1, 0]) {
    const u = await probeUser("totpwindow");
    const page = await probePage(browser);
    expect(outcome(await passwordSignIn(page, u.email, u.password))).toBe("needs_second_factor");
    // Sent at least 4 s into a step and 6 s before its end: with Clerk's clock within 3 s of ours, Clerk is in the
    // same step when the code arrives.
    seen[`step ${offset}`] = outcome(await secondFactorAt(page, async () => totpAtStep(u.secret, (await stepInWindow(4_000, 6_000)) + offset)));
    await page.context().close();
  }
  record("6.5.5", seen);
  expect(seen).toEqual({
    skewS: expect.any(Number),
    "step -2": "refused:form_code_incorrect",
    "step 2": "refused:form_code_incorrect",
    "step 1": "complete",
    // Observed shortfall (6.5.5): the previous and the next step's codes are accepted, so a code is accepted for up to
    // 90 s (from the step before its own to the step after), not 30 s.
    "step -1": "complete",
    "step 0": "complete", // positive control
  });
});

test("6.5.1: a TOTP code is accepted once, in its own step and in the next, where Clerk still takes it", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("totpreuse");
  const [first, second, later, next] = [await probePage(browser), await probePage(browser), await probePage(browser), await probePage(browser)];
  const stepOf = () => Math.floor(Date.now() / 30_000);
  // Both uses must land in one step: four paced calls take about 16 s.
  const s = await stepWithRoom(26_000);
  const code = totpAtStep(u.secret, s);
  expect(outcome(await passwordSignIn(first, u.email, u.password))).toBe("needs_second_factor");
  const firstUse = outcome(await secondFactor(first, "totp", code));
  expect(outcome(await passwordSignIn(second, u.email, u.password))).toBe("needs_second_factor");
  const sameStep = outcome(await secondFactor(second, "totp", code));
  expect(stepOf()).toBe(s); // both uses landed in step s
  // In step s + 1 Clerk still accepts step s's codes (the 6.5.5 probe), so try the used code there too.
  while (stepOf() <= s) await new Promise((r) => setTimeout(r, 1000));
  expect(outcome(await passwordSignIn(later, u.email, u.password))).toBe("needs_second_factor");
  const nextStep = outcome(await secondFactor(later, "totp", code));
  // Control: the new step's code works, so the refusals are the reuse check, not a lock.
  expect(outcome(await passwordSignIn(next, u.email, u.password))).toBe("needs_second_factor");
  const newCode = outcome(await secondFactor(next, "totp", totpAtStep(u.secret, s + 1)));
  expect(stepOf()).toBe(s + 1);
  const seen = { firstUse, sameStep, nextStep, newCode };
  record("6.5.1 totp", seen);
  expect(seen).toEqual({ firstUse: "complete", sameStep: "refused:form_code_incorrect", nextStep: "refused:form_code_incorrect", newCode: "complete" });
  for (const p of [first, second, later, next]) await p.context().close();
});

test("6.5.1 and 6.5.4: backup codes are single-use; their count, length and alphabet", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("backup");
  const session = await probePage(browser);
  expect(await probeSignIn(session, u)).toEqual(ACTIVE);
  // Generated by Clerk, as on the account page. The codes stay in memory; only their shape is recorded.
  const made = await fapi(session, () => window.__try(async () => (await window.Clerk.user!.createBackupCode()).codes), null);
  if (!made.ok) throw new Error(`createBackupCode refused: ${made.codes.join(",")}`);
  const codes = made.v;
  const shape = {
    count: codes.length,
    distinct: new Set(codes).size,
    lengths: [...new Set(codes.map((c) => c.length))],
    alphabet: [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].map((re) => codes.some((c) => re.test(c))),
  };
  const use = async (code: string) => {
    const page = await probePage(browser);
    expect(outcome(await passwordSignIn(page, u.email, u.password))).toBe("needs_second_factor");
    const r = outcome(await secondFactor(page, "backup_code", code));
    await page.context().close();
    return r;
  };
  const uses = { first: await use(codes[0]), again: await use(codes[0]), another: await use(codes[1]) };
  record("6.5.1 backup", { shape, uses });
  // 10 codes of 8 lower-case letters and digits: about 41 bits each if drawn uniformly (inferred, not observable).
  expect(shape).toEqual({ count: 10, distinct: 10, lengths: [8], alphabet: [true, false, true, false] });
  expect(uses).toEqual({ first: "complete", again: "refused:form_code_incorrect", another: "complete" });
  await session.context().close();
});

test("6.4.1, 6.5.1, 6.5.5, 6.6.2: email codes are issued for 10 minutes, and a used code is not accepted again", async ({ browser }) => {
  test.setTimeout(180_000);
  // Sign-up: the activation code. +clerk_test addresses get the fixed test code, so only lifetime and single use show.
  const signUpPage = await probePage(browser);
  const email = `${PROBE_PREFIX}signup-${Date.now().toString(36)}+clerk_test@example.com`;
  const signUp: Record<string, unknown> = {
    create: outcome(
      await fapi(
        signUpPage,
        (a) => window.__try(async () => (window.__su = await window.Clerk.client!.signUp.create({ emailAddress: a.email, password: a.password })).status),
        { email, password: ascii(32) },
      ),
    ),
    prepare: outcome(
      await fapi(
        signUpPage,
        () =>
          window.__try(async () => {
            window.__su = await window.__su.prepareEmailAddressVerification({ strategy: "email_code" });
            const v = window.__su.verifications.emailAddress;
            return { status: v.status, expiresInS: v.expireAt ? Math.round((v.expireAt.getTime() - Date.now()) / 1000) : null };
          }),
        null,
      ),
    ),
  };
  const attemptSignUp = (code: string) =>
    fapi(
      signUpPage,
      (a) =>
        window.__try(async () => {
          window.__su = await window.__su.attemptEmailAddressVerification({ code: a.code });
          return window.__su.status;
        }),
      { code },
    );
  signUp.wrong = outcome(await attemptSignUp(WRONG_CODES[0]));
  signUp.right = outcome(await attemptSignUp(TEST_CODE));
  const created = await signUpPage.evaluate(() => window.__su.createdUserId);
  if (created) trackProbeUser(created);
  signUp.again = outcome(await attemptSignUp(TEST_CODE));

  // Password reset: the sign-in email code, on a user with TOTP.
  const u = await probeUser("emailcode");
  const page = await probePage(browser);
  const reset = {
    identify: outcome(await identify(page, u.email)),
    // 6.6.2, what can be seen: a code is taken only by a verification prepared on this sign-in.
    unprepared: outcome(await attemptReset(page, TEST_CODE)),
    prepare: outcome(await prepareReset(page)),
    wrong: outcome(await attemptReset(page, WRONG_CODES[0])),
    right: outcome(await attemptReset(page, TEST_CODE)),
    again: outcome(await attemptReset(page, TEST_CODE)),
  };
  record("email codes", { signUp, reset });
  const tenMinutes = { status: "unverified", expiresInS: expect.any(Number) };
  expect(signUp).toEqual({
    create: "missing_requirements",
    prepare: tenMinutes,
    wrong: "refused:form_code_incorrect", // the test code is not "any code"
    right: "complete",
    again: "refused:client_state_invalid", // the completed sign-up takes no more codes
  });
  expect(reset).toEqual({
    identify: "needs_first_factor",
    unprepared: "refused:verification_not_sent",
    prepare: tenMinutes,
    wrong: "refused:form_code_incorrect",
    right: "needs_new_password",
    again: "refused:verification_not_sent", // the used code is not taken again
  });
  for (const p of [signUp.prepare, reset.prepare] as { expiresInS: number }[]) {
    expect(p.expiresInS).toBeGreaterThan(590);
    expect(p.expiresInS).toBeLessThanOrEqual(600);
  }
  await signUpPage.context().close();
  await page.context().close();
});

// Sends wrong codes until `checks` of them were actually checked (form_code_incorrect), sending a new code whenever one
// stops taking attempts. Stops early once Clerk answers that the account is locked.
async function wrongCodes(tryCode: (code: string) => Promise<string>, resend: () => Promise<void>, checks: number): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; seen.filter((r) => r === "refused:form_code_incorrect").length < checks && seen.length < 3 * checks; i++) {
    const r = await tryCode(WRONG_CODES[i % WRONG_CODES.length]);
    seen.push(r);
    if (r === "refused:user_locked") break;
    if (r !== "refused:form_code_incorrect") await resend();
  }
  return seen;
}
// Wrong tries per code: the answers between two verification_failed.
const runs = (seen: string[]) => seen.join(" ").split("refused:verification_failed").map((run) => run.trim().split(/\s+/).filter(Boolean).length);

// Clerk's reverification (the account page's step-up) by email code, one request per call. `send` is fapi (paced, a 429
// retried) or unpaced (each call sent at once, a 429 returned as is).
type Send = <A, V>(page: Page, fn: (a: A) => Promise<Tried<V>>, arg: A) => Promise<Tried<V>>;
const unpaced: Send = (page, fn, arg) => page.evaluate(fn as (a: unknown) => Promise<Tried<never>>, arg);
const reverification = (send: Send, page: Page) => ({
  start: () => send(page, () => window.__try(async () => (await window.Clerk.session!.startVerification({ level: "first_factor" })).status), null),
  prepare: () =>
    send(
      page,
      () =>
        window.__try(async () => {
          const v = await window.Clerk.session!.prepareFirstFactorVerification({
            strategy: "reset_password_email_code",
            emailAddressId: window.Clerk.user!.primaryEmailAddressId!,
          });
          return v.status;
        }),
      null,
    ),
  // Clerk's type requires a new password with the code; `password: null` leaves it out, to see what Clerk does then.
  attempt: (code: string, password: string | null) =>
    send(
      page,
      (a) =>
        window.__try(
          async () =>
            (
              await window.Clerk.session!.attemptFirstFactorVerification(
                (a.password === null ? { strategy: "reset_password_email_code", code: a.code } : { strategy: "reset_password_email_code", ...a }) as {
                  strategy: "reset_password_email_code";
                  code: string;
                  password: string;
                },
              )
            ).status,
        ),
      { code, password },
    ),
});

test("6.6.3: a code takes three wrong tries; wrong sign-in codes lock the account, wrong reverification codes don't", async ({ browser }) => {
  test.setTimeout(480_000);
  const u = await probeUser("lockout"); // locked for an hour by this test, then deleted
  const page = await probePage(browser);
  expect(await probeSignIn(page, u)).toEqual(ACTIVE);
  const { start, prepare, attempt } = reverification(fapi, page);

  // Reverification. Positive control: the right code with a new password is accepted. Before it, the right code
  // without a password shows that the code only counts together with one.
  u.password = ascii(32);
  const reverifyControl = {
    start: outcome(await start()),
    prepare: outcome(await prepare()),
    noPassword: outcome(await attempt(TEST_CODE, null)),
    right: outcome(await attempt(TEST_CODE, u.password)),
  };
  await start();
  await prepare();
  // Eleven checked wrong codes: one more than the lockout's ten.
  const reverifyWrong = await wrongCodes(async (c) => String(outcome(await attempt(c, ascii(32)))), async () => {
    await start();
    await prepare();
  }, 11);
  const other = await probePage(browser);
  const afterReverify = { locked: (await clerkApi().users.getUser(u.id)).locked, signIn: outcome(await passwordSignIn(other, u.email, u.password)) };

  // The sign-in reset code. Positive control: the right code is accepted (the reset is then abandoned).
  const signInPage = await probePage(browser);
  const signInControl = { identify: outcome(await identify(signInPage, u.email)), prepare: outcome(await prepareReset(signInPage)), right: outcome(await attemptReset(signInPage, TEST_CODE)) };
  await identify(signInPage, u.email);
  await prepareReset(signInPage);
  const signInWrong = await wrongCodes(async (c) => String(outcome(await attemptReset(signInPage, c))), async () => void (await prepareReset(signInPage)), 11);
  const last = await probePage(browser);
  const afterSignIn = { locked: (await clerkApi().users.getUser(u.id)).locked, signIn: outcome(await passwordSignIn(last, u.email, u.password)) };
  record("6.6.3", { reverifyControl, reverifyWrong, afterReverify, signInControl, signInWrong, afterSignIn });

  expect(reverifyControl).toEqual({ start: "needs_first_factor", prepare: "needs_first_factor", noPassword: NO_PASSWORD, right: "complete" });
  expect(signInControl).toEqual({ identify: "needs_first_factor", prepare: { status: "unverified", expiresInS: expect.any(Number) }, right: "needs_new_password" });
  const checked = (seen: string[]) => seen.filter((r) => r.startsWith("refused:form_code_incorrect")).length;
  // Reverification: each code takes three wrong tries, then answers verification_failed and a new code must be sent.
  expect(Math.max(...runs(reverifyWrong))).toBeLessThanOrEqual(3);
  // Observed (6.6.3): eleven checked wrong reverification codes neither warn nor lock; the password still works.
  expect(checked(reverifyWrong)).toBe(11);
  expect(reverifyWrong.filter((r) => r.includes("account_lockout_warning"))).toEqual([]);
  expect(afterReverify).toEqual({ locked: false, signIn: "needs_second_factor" });
  // Sign-in: the first two codes take three wrong tries each; ten checked wrong codes in all, the last ones with a
  // lockout warning, then the account is locked and even the right password is refused.
  expect(runs(signInWrong).slice(0, 2)).toEqual([3, 3]);
  expect(checked(signInWrong)).toBe(10);
  expect(signInWrong.filter((r) => r.includes("account_lockout_warning")).length).toBeGreaterThan(0);
  expect(signInWrong.at(-1)).toBe("refused:user_locked");
  expect(afterSignIn).toEqual({ locked: true, signIn: "refused:user_locked" });
  for (const p of [page, other, signInPage, last]) await p.context().close();
});

// Opt-in: every run shares this machine's IP with Clerk, so this one runs alone (no other Playwright or integration run
// active), with LENDLOOP_PROBE_BURST=1. It looks for a time-based limit on reverification codes, which the paced test
// above can't see: wrong codes and the new codes they need, sent back to back, until the first 429 or 30 requests.
// Run once, alone, on 2026-12-04: start, prepare and three wrong codes went through, and the fourth attempt drew a 429,
// 6 s in (sessions.md, Clerk probes (C9)). The 429 assertion and the 45 s wait were added afterwards to match that run;
// they have not been run since.
test("6.6.3 burst (opt-in, run alone): unpaced wrong reverification codes and resends, to the first 429 or 30 requests", async ({ browser }) => {
  test.skip(process.env.LENDLOOP_PROBE_BURST !== "1", "opt-in: set LENDLOOP_PROBE_BURST=1 and run it alone");
  test.setTimeout(240_000);
  const u = await probeUser("burst"); // its own user, deleted afterwards
  const page = await probePage(browser);
  expect(await probeSignIn(page, u)).toEqual(ACTIVE);
  const fast = reverification(unpaced, page);
  const requests: string[] = [];
  const send = async (label: string, call: () => Promise<Tried<unknown>>) => {
    const r = await call();
    requests.push(`${label} ${r.ok ? "ok" : r.status === 429 ? "429" : `refused:${r.codes.join(",")}`}`);
    return r;
  };
  const limited = (r: Tried<unknown>) => !r.ok && r.status === 429;
  const started = Date.now();
  let needCode = true;
  let i = 0;
  while (requests.length < 30) {
    if (needCode) {
      const begun = await send("start", fast.start);
      if (limited(begun) || !begun.ok) break; // a 429, or a refusal for another reason: either is in the record
      const sent = await send("prepare", fast.prepare);
      if (limited(sent) || !sent.ok) break;
      needCode = false;
    } else {
      const r = await send("attempt", () => fast.attempt(WRONG_CODES[i++ % WRONG_CODES.length], ascii(32)));
      if (limited(r) || r.ok) break;
      if (r.codes.includes("verification_failed")) needCode = true;
      else if (!r.codes.includes("form_code_incorrect")) break;
    }
  }
  const at429 = requests.findIndex((x) => x.endsWith(" 429"));
  const first429 = at429 === -1 ? null : at429 + 1;
  const burst = {
    requests: requests.length,
    checkedWrongCodes: requests.filter((x) => x === "attempt refused:form_code_incorrect").length,
    elapsedMs: Date.now() - started,
    first429,
  };
  // Positive control, paced and after Clerk's window: the right code with a new password still completes. The 11 s wait
  // of the 2026-12-04 run drew three more 429s first, so wait 45 s.
  await new Promise((r) => setTimeout(r, 45_000));
  const ctl = reverification(fapi, page);
  u.password = ascii(32);
  const control = { start: outcome(await ctl.start()), prepare: outcome(await ctl.prepare()), right: outcome(await ctl.attempt(TEST_CODE, u.password)) };
  const locked = (await clerkApi().users.getUser(u.id)).locked;
  record("6.6.3 burst", { burst, requests, control, locked });
  // Every answer is a refused wrong code, a used-up code, a new code sent, or the 429 that ends the burst.
  const known = /^(attempt refused:form_code_incorrect|attempt refused:verification_failed|start ok|prepare ok|(start|prepare|attempt) 429)$/;
  expect(requests.filter((x) => !known.test(x))).toEqual([]);
  // The limit under test: a 429 came within the burst.
  expect(first429).not.toBeNull();
  expect(control).toEqual({ start: "needs_first_factor", prepare: "needs_first_factor", right: "complete" });
  expect(locked).toBe(false);
  await page.context().close();
});

test("6.3.8: what Bulk enumeration protection reveals about an address", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("enum");
  const unknown = `${PROBE_PREFIX}nobody-${Date.now().toString(36)}+clerk_test@example.com`;
  const page = await probePage(browser);
  const signUp = (email: string) =>
    fapi(page, (a) => window.__try(async () => (window.__su = await window.Clerk.client!.signUp.create({ emailAddress: a.email, password: a.password })).status), {
      email,
      password: ascii(32),
    });
  const seen = {
    identifyKnown: outcome(await identify(page, u.email)),
    identifyUnknown: outcome(await identify(page, unknown)),
    wrongPasswordKnown: outcome(await passwordSignIn(page, u.email, ascii(32))),
    wrongPasswordUnknown: outcome(await passwordSignIn(page, unknown, ascii(32))),
    signUpKnown: outcome(await signUp(u.email)),
    signUpUnknown: outcome(await signUp(unknown)), // abandoned before verification: no user is created
    rightPassword: outcome(await passwordSignIn(page, u.email, u.password)), // positive control
  };
  record("6.3.8", seen);
  // Observed: every one of these answers tells a known address from an unknown one.
  expect(seen).toEqual({
    identifyKnown: "needs_first_factor",
    identifyUnknown: "refused:form_identifier_not_found",
    wrongPasswordKnown: "refused:form_password_incorrect",
    wrongPasswordUnknown: "refused:form_identifier_not_found",
    signUpKnown: "refused:form_identifier_exists",
    signUpUnknown: "missing_requirements",
    rightPassword: "needs_second_factor",
  });
  await page.context().close();
});

test("7.2.4: each sign-in makes a new session, but reverification keeps the same one", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("fixation");
  const page = await probePage(browser);
  const devBrowser = async () => sha256((await page.context().cookies()).find((c) => c.name === "__clerk_db_jwt")?.value ?? "");
  const devBefore = await devBrowser();
  expect(await probeSignIn(page, u)).toEqual(ACTIVE);
  const devAfter = await devBrowser();
  const sid1 = await page.evaluate(() => window.Clerk.session!.id);

  // Re-authentication: Clerk's reverification with the password (positive control: it completes).
  const started = outcome(await fapi(page, () => window.__try(async () => (await window.Clerk.session!.startVerification({ level: "first_factor" })).status), null));
  const reverified = outcome(
    await fapi(
      page,
      (a) => window.__try(async () => (await window.Clerk.session!.attemptFirstFactorVerification({ strategy: "password", password: a.password })).status),
      { password: u.password },
    ),
  );
  const after = await tokenOf(page);
  // The session id, from the client and from a token minted after the reverification. Read as "the session token" of
  // ASVS 7.2.4: the JWTs themselves are re-minted about every 50 s anyway, and Convex checks each one statelessly until
  // its exp (the 60 s residual of 7.4.1), so a JWT minted before tells nothing about re-authentication.
  const sameSessionAfterReverification = (await page.evaluate(() => window.Clerk.session!.id)) === sid1 && jwtClaims(after).sid === sid1;

  // Sign out and in again in the same browser: a new session, and the old one is gone.
  const signedOut = page.waitForResponse((r) => r.request().isNavigationRequest() && new URL(r.url()).pathname === "/signed-out");
  await page.evaluate(() => void window.Clerk.signOut());
  await signedOut;
  await page.waitForURL((url) => url.pathname === "/");
  await clerk.loaded({ page });
  expect(await probeSignIn(page, u)).toEqual(ACTIVE);
  const sid2 = await page.evaluate(() => window.Clerk.session!.id);
  const seen = {
    started,
    reverified,
    sameSessionAfterReverification,
    devBrowserChangedAtSignIn: devBefore !== devAfter,
    newSessionAtSignIn: sid2 !== sid1,
    oldSessionStatus: (await clerkApi().sessions.getSession(sid1)).status,
  };
  record("7.2.4", seen);
  expect(seen).toEqual({
    started: "needs_first_factor",
    reverified: "complete",
    // Observed shortfall (7.2.4): re-authentication keeps the same session.
    sameSessionAfterReverification: true,
    devBrowserChangedAtSignIn: false,
    newSessionAtSignIn: true,
    oldSessionStatus: "removed",
  });
  await page.context().close();
});

test("3.3.5: Clerk's cookies stay under 4096 bytes with the name and email claims at their longest", async ({ browser }) => {
  test.setTimeout(180_000);
  const tag = Date.now().toString(36);
  // A +clerk_test address of exactly `length` characters: a 64-character local part padded with '&', then 63-character
  // labels under example.com.
  const address = (label: string, length: number) => {
    const local = `${PROBE_PREFIX}${label}-${tag}`.padEnd(64 - "+clerk_test".length, "&") + "+clerk_test";
    const labels: string[] = [];
    for (let left = length - local.length - "@".length - ".example.com".length; left > 0; left -= 64) labels.push("d".repeat(Math.min(63, left)));
    const email = `${local}@${labels.join(".")}.example.com`;
    expect(email.length).toBe(length);
    return email;
  };
  // Clerk's caps, read from its Backend API. A request it ever accepts is tracked, so its user is deleted too.
  const create = async (params: { emailAddress: string[]; firstName: string }) => {
    try {
      trackProbeUser((await clerkApi().users.createUser({ password: ascii(32), ...params })).id);
      return "created";
    } catch (e) {
      return `refused:${((e as { errors?: { code?: string }[] }).errors ?? []).map((x) => x.code).join(",")}`;
    }
  };
  const caps = {
    name257Ascii: await create({ emailAddress: [`${PROBE_PREFIX}cap1-${tag}+clerk_test@example.com`], firstName: "<".repeat(257) }),
    // 65 four-byte characters: 260 bytes, though only 65 code points or 130 UTF-16 units. 64 of them are used below.
    name65FourByte: await create({ emailAddress: [`${PROBE_PREFIX}cap2-${tag}+clerk_test@example.com`], firstName: "\u{1D538}".repeat(65) }),
    email255: await create({ emailAddress: [address("cap3", 255)], firstName: "x" }),
  };
  expect(caps).toEqual({
    name257Ascii: "refused:form_param_max_length_exceeded",
    name65FourByte: "refused:form_param_max_length_exceeded", // so the name cap counts UTF-8 bytes: 256
    email255: "refused:form_param_format_invalid", // the address cap: 254 characters
  });

  // Two users at both caps, in the characters a JSON encoder writes longest: '<' and '&' if it escapes HTML characters
  // (six bytes each), four-byte characters if it escapes non-ASCII (twelve bytes each, a surrogate pair).
  const largest: Record<string, { name: string; bytes: number }> = {};
  for (const [label, firstName] of [
    ["lt", "<".repeat(256)],
    ["astral", "\u{1D538}".repeat(64)],
  ]) {
    const email = address(label, 254);
    const u = await probeUser(label, { firstName, email });
    const page = await probePage(browser);
    expect(await probeSignIn(page, u)).toEqual(ACTIVE);
    // Positive control: the cookie the app reads carries both claims in full.
    await expect
      .poll(async () => {
        const s = (await page.context().cookies()).find((c) => c.name === "__session")?.value;
        return s ? jwtClaims(s).name === firstName && jwtClaims(s).email === email : false;
      })
      .toBe(true);
    const sizes = (await page.context().cookies("http://localhost:3000")).map((c) => ({ name: c.name, bytes: Buffer.byteLength(c.name) + Buffer.byteLength(c.value) }));
    largest[label] = sizes.reduce((x, y) => (y.bytes > x.bytes ? y : x));
    await page.context().close();
  }
  record("3.3.5", { caps, largest });
  for (const l of Object.values(largest)) expect(l.bytes).toBeLessThanOrEqual(4096);
});

test("6.4.4: the operator's MFA reset removes the factors, ends the sessions and makes the user enrol again", async ({ browser }) => {
  test.setTimeout(180_000);
  const u = await probeUser("mfareset");
  const lost = await probePage(browser); // the session on the lost device
  expect(await probeSignIn(lost, u)).toEqual(ACTIVE);
  const lostSid = await lost.evaluate(() => window.Clerk.session!.id);
  const before = await probePage(browser);
  expect(outcome(await passwordSignIn(before, u.email, u.password))).toBe("needs_second_factor"); // control: TOTP asked

  // sessions.md, MFA reset by the operator, steps 3 and 4. Step 2 (the hand-sent code) is the operator's, by hand.
  await clerkApi().users.disableUserMFA(u.id);
  const { data } = await clerkApi().sessions.getSessionList({ userId: u.id, status: "active" });
  for (const s of data) await clerkApi().sessions.revokeSession(s.id);
  const user = await clerkApi().users.getUser(u.id);
  const reset = {
    factors: { totp: user.totpEnabled, backupCodes: user.backupCodeEnabled, twoFactor: user.twoFactorEnabled },
    revoked: data.length,
    lostSession: (await clerkApi().sessions.getSession(lostSid)).status,
  };

  // Step 5: the password still signs in, Device Trust asks for an email code on this new device, and the session
  // that results is pending until the user enrols a new authenticator. Convex refuses it.
  const again = await probePage(browser);
  const step5 = {
    password: outcome(await passwordSignIn(again, u.email, u.password)),
    prepare: outcome(
      await fapi(
        again,
        () =>
          window.__try(async () => {
            const f = window.__si.supportedSecondFactors?.find((x) => x.strategy === "email_code") as { emailAddressId: string };
            return (window.__si = await window.__si.prepareSecondFactor({ strategy: "email_code", emailAddressId: f.emailAddressId })).status;
          }),
        null,
      ),
    ),
    code: outcome(
      await fapi(
        again,
        (a) =>
          window.__try(async () => {
            window.__si = await window.__si.attemptSecondFactor({ strategy: "email_code", code: a.code });
            await window.Clerk.setActive({ session: window.__si.createdSessionId });
            return { session: window.Clerk.session!.status, task: window.Clerk.session!.currentTask?.key ?? null };
          }),
        { code: TEST_CODE },
      ),
    ),
    convex: await deniedCode(convexAs(await tokenOf(again)).query(api.users.me, {})),
  };
  record("6.4.4", { reset, step5 });
  expect(reset).toEqual({ factors: { totp: false, backupCodes: false, twoFactor: false }, revoked: 1, lostSession: "revoked" });
  expect(step5).toEqual({
    password: "needs_client_trust",
    prepare: "needs_client_trust",
    code: { session: "pending", task: "setup-mfa" },
    convex: "UNAUTHENTICATED",
  });
  for (const p of [lost, before, again]) await p.context().close();
});

// Clerk's hosted sign-in, from the app, returning to the public page (so a probe user never gets a Convex row).
async function hostedSignIn(page: Page): Promise<void> {
  await page.evaluate(() => void window.Clerk.redirectToSignIn({ signInForceRedirectUrl: "/" }));
  await page.waitForURL((url) => url.hostname.endsWith(".accounts.dev"));
}

test("6.2.6 and 6.2.7: the hosted password field is masked, can be shown, takes a pasted password and does not turn autofill off", async ({ browser }) => {
  test.setTimeout(120_000);
  const u = await probeUser("pwfield");
  const page = await probePage(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  await hostedSignIn(page);
  await page.locator("input[name=identifier]").fill(u.email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const field = page.locator("input[name=password]");
  await expect(field).toBeVisible();
  const seen: Record<string, unknown> = { type: await field.getAttribute("type"), autocomplete: await field.getAttribute("autocomplete") };
  await page.getByRole("button", { name: /show password/i }).click();
  seen.shown = await field.getAttribute("type");
  await page.getByRole("button", { name: /hide password/i }).click();
  seen.hiddenAgain = await field.getAttribute("type");
  // A real paste: the password goes through the clipboard and the paste shortcut, not fill().
  await page.evaluate((p) => navigator.clipboard.writeText(p), u.password);
  await field.click();
  await page.keyboard.press("ControlOrMeta+V");
  seen.pasted = (await field.inputValue()) === u.password;
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  // Positive control: the pasted password was accepted, and Clerk asks for the authenticator code.
  await expect(page.locator("input[autocomplete=one-time-code]").first()).toBeVisible();
  record("6.2.6 6.2.7", seen);
  // No autocomplete attribute at all: browsers then offer saved passwords by default; "off" would be the refusal.
  expect(seen).toEqual({ type: "password", autocomplete: null, shown: "text", hiddenAgain: "password", pasted: true });
  await page.context().close();
});

test("6.2.6: the hosted sign-up password field is masked too, and can be shown", async ({ browser }) => {
  test.setTimeout(60_000);
  const page = await probePage(browser);
  await page.evaluate(() => void window.Clerk.redirectToSignUp({ signUpForceRedirectUrl: "/" }));
  await page.waitForURL((url) => url.hostname.endsWith(".accounts.dev") && url.pathname.includes("sign-up"));
  const field = page.locator("input[name=password]");
  await expect(field).toBeVisible();
  const seen: Record<string, unknown> = { type: await field.getAttribute("type") };
  await page.getByRole("button", { name: /show password/i }).click();
  seen.shown = await field.getAttribute("type");
  await page.getByRole("button", { name: /hide password/i }).click();
  seen.hiddenAgain = await field.getAttribute("type");
  record("6.2.6 sign-up", seen);
  // Nothing is submitted, so no sign-up is created.
  expect(seen).toEqual({ type: "password", shown: "text", hiddenAgain: "password" });
  await page.context().close();
});

// Starts Google sign-in from the hosted page and returns the authorization request's parameters. The request to Google
// is caught and aborted: it never reaches Google, and nothing signs in there.
async function startGoogle(page: Page): Promise<URLSearchParams> {
  let google: URL | null = null;
  await page.context().route(/^https:\/\/accounts\.google\.com\//, async (route) => {
    google = new URL(route.request().url());
    await route.abort();
  });
  await hostedSignIn(page);
  await page.locator(".cl-socialButtons").getByRole("button", { name: /google/i }).click();
  await expect.poll(() => google !== null).toBe(true);
  return (google as unknown as URL).searchParams;
}

// Presents a state and a junk code at Clerk's callback, as Google's redirect would, from `page`'s browser, on a tab of its
// own. Records each hop's status and Clerk's err_code, and each 303's target into `redirects`. Playwright routes only the
// first URL of a redirect chain, so the callback's 303 still loads Clerk's hosted sso-callback page, whose scripts go on
// navigating. Closing that tab once its navigation returns stops those scripts, but a request to Clerk they already sent
// can still land server-side. If that changes what the test reads, it fails loudly, through `own.signIn.error`,
// `forged.starter` or `presenter`.
async function presentCallback(page: Page, auth: URLSearchParams, state: string, redirects: string[] = []): Promise<string[]> {
  const hops: string[] = [];
  await page.context().route(/^https:\/\/accounts\.google\.com\//, (route) => route.abort());
  // Catches a request whose own URL holds /sso-callback, such as a later navigation of a page in this context to the
  // hosted sso-callback page. The callback's 303 into that page is a redirect hop, which routing never sees (see above).
  await page.context().route(/\/sso-callback/, (route) => route.abort());
  const tab = await page.context().newPage();
  const onResponse = (r: Response) => {
    const u = new URL(r.url());
    if (r.request().isNavigationRequest() && u.pathname.endsWith("/oauth_callback")) hops.push(`${r.status()} ${u.searchParams.get("err_code") ?? ""}`.trim());
  };
  // Where the callback sends the browser: host, path and parameter names only, as the values can hand a session over.
  const onRedirect = (r: Response) => {
    const location = r.headers()["location"];
    if (r.status() === 303 && location && new URL(r.url()).pathname.endsWith("/oauth_callback")) {
      const to = new URL(location, r.url());
      redirects.push(`${to.host}${to.pathname} [${[...to.searchParams.keys()].sort().join(" ")}]${to.hash ? " #fragment" : ""}`);
    }
  };
  tab.on("response", onRedirect);
  tab.on("response", onResponse);
  const callback = new URL(auth.get("redirect_uri")!);
  callback.search = new URLSearchParams({ state, code: "4/junk-code-for-a-probe", scope: auth.get("scope") ?? "" }).toString();
  await tab.goto(callback.toString()).catch(() => null); // never printed: the URL carries a live state
  await tab.close();
  return hops;
}

// The browser's own Clerk sign-in, read from the app: its first-factor strategy and that verification's error code.
async function clientSignIn(page: Page) {
  await openApp(page);
  return page.evaluate(async () => {
    const c = window.Clerk.client!;
    if (!c.signIn.id) return { signIn: "none", session: window.Clerk.session?.status ?? null };
    await c.signIn.reload();
    const v = c.signIn.firstFactorVerification;
    return { strategy: v.strategy, error: v.error?.code ?? null, session: window.Clerk.session?.status ?? null };
  });
}

test("10.1.2 and 10.2.1: Google sign-in's state is fresh, single-use and checked, but not bound to the browser that presents it; no PKCE or nonce", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [starter, control, other] = [await probePage(browser), await probePage(browser), await probePage(browser)];
  const started = await startGoogle(starter);
  const controlStart = await startGoogle(control);

  // The authorization request: names and lengths only, as the state belongs to a live sign-in.
  const shape = [started, controlStart].map((p) => ({
    params: [...p.keys()].sort(),
    stateLength: p.get("state")?.length ?? 0,
    responseType: p.get("response_type"),
    redirectHost: new URL(p.get("redirect_uri") ?? "http://none").host,
  }));
  const freshState = sha256(started.get("state") ?? "") !== sha256(controlStart.get("state") ?? "");

  // Control: a browser presents its own state with a junk code. Clerk exchanges the code for that sign-in, and the
  // exchange error lands there.
  const ownRedirects: string[] = [];
  const own = { hops: await presentCallback(control, controlStart, controlStart.get("state")!, ownRedirects), signIn: await clientSignIn(control) };
  // Baseline: before the forged request, the starter's sign-in carries no error.
  const starterBefore = await clientSignIn(starter);
  // Forged: another browser presents the starter's state. The starter's sign-in gets the exchange error. Observed
  // shortfall (10.1.2): the callback doesn't check which browser presents the state, so a code from another browser is
  // exchanged for that sign-in. The presenter shows no sign-in, but that can't tell whether a real code would have handed
  // it one: it never had one, and its sso-callback page loads in a tab of its own, which is then closed (10.2.1 stays
  // unverified).
  const forgedRedirects: string[] = [];
  const forged = {
    hops: await presentCallback(other, started, started.get("state")!, forgedRedirects),
    presenter: await clientSignIn(other),
    starter: await clientSignIn(starter),
  };
  // A used state and an unknown one are refused at the callback.
  const reused = await presentCallback(starter, started, started.get("state")!);
  const unknown = await presentCallback(other, started, randomBytes(30).toString("base64url").slice(0, 40));
  record("10.1.2 10.2.1", { shape, freshState, own, ownRedirects, starterBefore, forged, forgedRedirects, reused, unknown });

  // Observed on Clerk's shared development credentials: a 40-character state, new each time, in a code flow, with no
  // code_challenge (PKCE) and no nonce. ASVS asks for PKCE only where the state isn't checked.
  for (const s of shape) {
    expect(s).toMatchObject({ stateLength: 40, responseType: "code", redirectHost: "clerk.shared.lcl.dev" });
    expect(s.params).toContain("state");
    expect(s.params).not.toContain("code_challenge");
    expect(s.params).not.toContain("nonce");
  }
  expect(freshState).toBe(true);
  expect(own).toEqual({ hops: ["303"], signIn: { strategy: "oauth_google", error: "oauth_token_exchange_error", session: null } });
  expect(starterBefore).toEqual({ strategy: "oauth_google", error: null, session: null });
  // Recorded, not asserted: one 303 each, whose target names go in the report (a handoff token would show up here).
  expect([ownRedirects.length, forgedRedirects.length]).toEqual([1, 1]);
  expect(forged).toEqual({
    hops: ["303"],
    presenter: { signIn: "none", session: null },
    starter: { strategy: "oauth_google", error: "oauth_token_exchange_error", session: null },
  });
  // Clerk's shared callback first redirects to itself, then refuses.
  expect(reused).toEqual(["301", "403 authorization_invalid"]);
  expect(unknown).toEqual(["301", "403 authorization_invalid"]);
  for (const p of [starter, control, other]) await p.context().close();
});
