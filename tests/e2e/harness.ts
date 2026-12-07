// Shared E2E plumbing: the Clerk Backend API, the per-run user file, the verified P9 sign-in recipe (Backend-created
// user with totpSecret, sign-in token as a ticket, then TOTP; docs/spike/layer0-results.md) and Convex clients.
// Secrets live only in memory and in playwright/.auth/ (gitignored). Nothing here logs a secret, code or token.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createClerkClient } from "@clerk/nextjs/server";
import { clerk, setupClerkTestingToken } from "@clerk/testing/playwright";
import { test, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "@playwright/test";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";

export const AUTH_DIR = "playwright/.auth";
const RUN_FILE = `${AUTH_DIR}/run.json`;

// The nomfa roles have no TOTP factor and are never signed in by setup: they are the session-task tests' fresh accounts
// (one enrols during its test, so the API-level test needs its own). notify-lender and notify-borrower belong to
// automation.spec.ts alone, so its emails and loans never mix with flows.spec.ts. The signout roles belong to
// signout.spec.ts alone, one per browser project (the projects run at once): each signs out and is suspended there.
export const ROLES = [
  "lender",
  "borrower",
  "admin",
  "borrower-1",
  "borrower-2",
  "borrower-3",
  "borrower-4",
  "borrower-5",
  "nomfa",
  "nomfa-api",
  "notify-lender",
  "notify-borrower",
  "signout",
  "signout-firefox",
  "signout-webkit",
] as const;
export type Role = (typeof ROLES)[number];
export type RunUser = { email: string; firstName: string; clerkId: string; secret?: string; convexId?: string };
export type Run = { runId: string; users: Partial<Record<Role, RunUser>> };

export const clerkApi = () => createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY! });
export const statePath = (role: Role) => `${AUTH_DIR}/${role}.json`;
export const readRun = (): Run => JSON.parse(readFileSync(RUN_FILE, "utf8")) as Run;
export const writeRun = (run: Run) => writeFileSync(RUN_FILE, JSON.stringify(run, null, 2), { mode: 0o600 });

export function runUser(role: Role): RunUser {
  const u = readRun().users[role];
  if (!u) throw new Error(`global-setup did not create ${role}`);
  return u;
}

// ---- RFC 6238 TOTP (SHA1, 30 s, 6 digits: the only parameters Clerk's totpSecret supports) ----
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf: Buffer): string {
  let bits = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function unbase32(s: string): Buffer {
  let bits = "";
  for (const c of s.toUpperCase()) bits += B32.indexOf(c).toString(2).padStart(5, "0");
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
const step = (ms = Date.now()) => Math.floor(ms / 30_000);
function hotp(key: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", key).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, "0");
}
export const totp = (secret: string, ms = Date.now()) => hotp(unbase32(secret), step(ms));
export const newSecret = () => base32(randomBytes(20)); // 160-bit
export const newPassword = () => randomBytes(24).toString("base64url");

// Self-check on import: RFC 6238 Appendix B vectors and the base32 round trip.
assert.equal(hotp(Buffer.from("12345678901234567890"), step(59_000), 8), "94287082");
assert.equal(hotp(Buffer.from("12345678901234567890"), step(1111111109_000), 8), "07081804");
assert.equal(totp(base32(Buffer.from("12345678901234567890")), 59_000), "287082");

// A code is never reused for a user: setup and the test workers are separate processes, so the last-used 30 s window
// is persisted and the caller waits for a later one. In a file per role, written whole by rename (intermittent failure:
// workers signing in different roles read-modify-wrote the shared run.json, and one wrote back another role's stale
// window, so a code was reused). No role signs in from two processes at once: each belongs to one spec file, whose tests
// run in order, or to setup.
const stepFile = (role: Role) => `${AUTH_DIR}/${role}.totp-step`;
async function freshCode(role: Role): Promise<string> {
  const u = runUser(role);
  const last = existsSync(stepFile(role)) ? Number(readFileSync(stepFile(role), "utf8")) : undefined;
  while (last !== undefined && step() <= last) await new Promise((r) => setTimeout(r, 1000));
  const now = step();
  writeFileSync(`${stepFile(role)}.tmp`, String(now), { mode: 0o600 });
  renameSync(`${stepFile(role)}.tmp`, stepFile(role));
  return totp(u.secret!, now * 30_000);
}

// ---- Browser sign-in (P9). Never clerk.signIn({ emailAddress }) (throws under MFA) or its password path. ----
export type SignInResult = { ok: true; sessionStatus: string | null; task: string | null } | { ok: false; step: string; codes: string[] };

const clerkCodes = (e: unknown): string[] => {
  const errors = (e as { errors?: { code?: string }[] } | null)?.errors;
  return Array.isArray(errors) ? errors.map((x) => String(x.code)) : [e instanceof Error ? e.name : typeof e];
};

// CSP guard: every page in a context reports its CSP violations to the console, and openApp collects them per context
// (raw, with the page's URL). A plain Map, not a WeakMap: the fixtures read it after closing the context.
const violations = new Map<BrowserContext, string[]>();

// The app's origin, from the config's baseURL (localhost:3000, or the app image's: PLAYWRIGHT_BASE_URL). test.info()
// throws outside a test (global setup).
export const appOrigin = () => new URL(test.info().project.use.baseURL!).origin;

// The context's violations on the app's own pages, as `csp-violation <directive> <blockedURI>`. Pages on other origins
// (Clerk's hosted sign-in has its own CSP) aren't ours to test.
export function cspViolations(context: BrowserContext): string[] {
  const app = appOrigin();
  return (violations.get(context) ?? []).flatMap((line) => {
    const at = line.lastIndexOf(" on ");
    return new URL(line.slice(at + 4)).origin === app ? [line.slice(0, at)] : [];
  });
}

// cspViolations once every violation the page has already raised is in. Console events arrive in order, so a marker
// logged now lands after them. The guard ignores the marker: it records only `csp-violation ` lines.
export async function flushedCspViolations(page: Page): Promise<string[]> {
  const flushed = page.waitForEvent("console", (m) => m.text() === "csp-flush");
  await page.evaluate(() => console.error("csp-flush"));
  await flushed;
  return cspViolations(page.context());
}

let clients = 0;
const withTestingToken = new WeakSet<BrowserContext>();
export async function openApp(page: Page, path = "/"): Promise<void> {
  const context = page.context();
  if (!withTestingToken.has(context)) {
    await setupClerkTestingToken({ page }); // bot-protection bypass for this context's Clerk requests
    withTestingToken.add(context);
    const seen: string[] = [];
    violations.set(context, seen);
    await context.addInitScript(() => {
      addEventListener("securitypolicyviolation", (e) =>
        console.error("csp-violation " + e.violatedDirective + " " + e.blockedURI + " on " + location.href),
      );
    });
    context.on("console", (msg) => {
      if (msg.text().startsWith("csp-violation ")) seen.push(msg.text());
    });
    // Each browser context is a separate client for the per-IP limit on `/`: the limiter trusts x-forwarded-for by
    // design (lib/publicLimit.ts), and production overwrites it at the edge. Global setup runs alone, before any test,
    // and has no test info, so it keeps the shared bucket. The address is unique across worker processes (pid).
    let origin: string | null = null;
    try {
      origin = appOrigin();
    } catch {}
    if (origin) {
      const ip = `2001:db8::${(process.pid >>> 16).toString(16)}:${(process.pid & 0xffff).toString(16)}:${(++clients).toString(16)}`;
      await context.route(
        (url) => url.origin === origin && url.pathname === "/",
        (route) => route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": ip } }),
      );
    }
  }
  await page.goto(path);
  await clerk.loaded({ page });
}

// Signs `role` in on a fresh page. Returns which step failed (and Clerk's error codes) instead of throwing, so
// callers can assert a ban.
export async function signIn(page: Page, role: Role): Promise<SignInResult> {
  const u = runUser(role);
  return ticketSignIn(page, u.clerkId, u.secret ? () => freshCode(role) : null);
}

// The P9 recipe for any Clerk user: a sign-in token as a ticket, then the TOTP code `code()` returns, if any.
export async function ticketSignIn(page: Page, clerkId: string, code: (() => Promise<string>) | null): Promise<SignInResult> {
  await openApp(page);
  let ticket: string;
  try {
    ticket = (await clerkApi().signInTokens.createSignInToken({ userId: clerkId, expiresInSeconds: 300 })).token;
  } catch (e) {
    return { ok: false, step: "createSignInToken", codes: clerkCodes(e) };
  }
  const totpCode = code ? await code() : null;
  return page.evaluate(
    async ({ ticket, code }) => {
      const C = window.Clerk;
      const fail = (step: string, e: unknown) => {
        const x = e as { status?: number; errors?: { code?: string }[] } | null;
        const codes = Array.isArray(x?.errors) ? x.errors.map((c) => String(c.code)) : [String(e)];
        if (x?.status === 429 && !codes.includes("too_many_requests")) codes.push("too_many_requests");
        return { ok: false as const, step, codes };
      };
      let r;
      try {
        r = await C.client!.signIn.create({ strategy: "ticket", ticket });
      } catch (e) {
        return fail("ticket", e);
      }
      if (r.status === "needs_second_factor" && code) {
        try {
          r = await r.attemptSecondFactor({ strategy: "totp", code });
        } catch (e) {
          return fail("totp", e);
        }
      }
      // The id must come from the resource the last attempt returned: C.client.signIn resets once complete.
      if (r.status !== "complete" || !r.createdSessionId) return { ok: false as const, step: `status:${r.status}`, codes: [] };
      try {
        await C.setActive({ session: r.createdSessionId });
      } catch (e) {
        return fail("setActive", e);
      }
      return { ok: true as const, sessionStatus: C.session?.status ?? null, task: C.session?.currentTask?.key ?? null };
    },
    { ticket, code: totpCode },
  );
}

// A fresh Clerk session token (60 s lifetime) from the page's session, for ConvexHttpClient.
export async function tokenOf(page: Page): Promise<string> {
  const t = await page.evaluate(() => window.Clerk.session?.getToken({ skipCache: true }) ?? null);
  if (!t) throw new Error("no Clerk session token on this page");
  return t;
}

// One client per caller: a ConvexHttpClient queues its own mutations, so concurrency needs separate clients.
export function convexAs(token: string): ConvexHttpClient {
  const c = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  c.setAuth(token);
  return c;
}

// The code a query denied with (ConvexError({ code })), or a marker for any other throw.
export async function deniedCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof ConvexError ? String((e.data as { code?: unknown })?.code) : `non-ConvexError:${e instanceof Error ? e.name : typeof e}`;
  }
  return "no-throw";
}

// ---- Probes of Clerk's behaviour (tests/e2e/clerk-probes.spec.ts, tests/e2e/account-page.spec.ts) ----
// Probe users are +clerk_test addresses a spec creates and deletes itself, never a run role: probes lock accounts,
// reuse codes, change passwords and end sessions. Passwords and TOTP secrets stay in this process's memory.
export const PROBE_PREFIX = "e2e-probe-";
export type ProbeUser = { id: string; email: string; password: string; secret: string; lastStep?: number };
const probeIds: string[] = [];
export const trackProbeUser = (id: string) => void probeIds.push(id);

export async function probeUser(tag: string, opts: { firstName?: string; email?: string } = {}): Promise<ProbeUser> {
  const email = opts.email ?? `${PROBE_PREFIX}${tag}-${Date.now().toString(36)}+clerk_test@example.com`;
  const password = newPassword();
  const secret = newSecret();
  const u = await clerkApi().users.createUser({ emailAddress: [email], password, firstName: opts.firstName ?? "Probe", totpSecret: secret });
  trackProbeUser(u.id);
  return { id: u.id, email, password, secret };
}

// For afterAll: deletes every probe user this worker made, each in its own try, so one failure strands no other.
export async function deleteProbeUsers(): Promise<void> {
  const failed: string[] = [];
  for (const id of probeIds.splice(0)) {
    try {
      await clerkApi().users.deleteUser(id);
    } catch (e) {
      if ((e as { status?: number }).status !== 404) failed.push(id);
    }
  }
  if (failed.length > 0) throw new Error(`could not delete ${failed.length} probe users`);
}

export const stepNow = () => step();
export const totpAtStep = (secret: string, s: number) => hotp(unbase32(secret), s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Waits until now is at least `minIn` ms into a 30 s step and at least `minLeft` ms before its end, and returns that
// step. Both margins cover clock skew with Clerk, so the step Clerk sees is this one.
export async function stepInWindow(minIn: number, minLeft: number): Promise<number> {
  for (;;) {
    const into = Date.now() % 30_000;
    if (into >= minIn && 30_000 - into >= minLeft) return step();
    await sleep(250);
  }
}

// Waits for a 30 s step with at least `need` ms left in it, and returns that step.
export async function stepWithRoom(need: number): Promise<number> {
  const left = () => 30_000 - (Date.now() % 30_000);
  if (left() < need) await sleep(left() + 200);
  return step();
}

// A TOTP code from a step this probe user hasn't used yet: a reused code is a probe of its own.
export async function freshProbeCode(u: ProbeUser): Promise<string> {
  while (u.lastStep !== undefined && step() <= u.lastStep) await sleep(1000);
  u.lastStep = step();
  return totp(u.secret);
}

// Clerk's Frontend API allows 5 sign-in creations and 3 sign-in attempts per 10 s per IP
// (https://clerk.com/docs/guides/how-clerk-works/system-limits), and every context here shares this machine's IP. So
// each worker makes one call every 4 s. A 429 is no data: wait Clerk's window out and ask again.
const FAPI_GAP_MS = 4_000;
let lastFapi = 0;
async function paceFapi(): Promise<void> {
  const wait = lastFapi + FAPI_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastFapi = Date.now();
}

export type Tried<V> = { ok: true; v: V } | { ok: false; status: number | null; codes: string[] };
// The client's resources, typed from window.Clerk (@clerk/testing's declaration), so no transitive package is imported.
type ClerkClient = NonNullable<Window["Clerk"]["client"]>;
declare global {
  interface Window {
    __try: <V>(f: () => Promise<V>) => Promise<Tried<V>>;
    __si: ClerkClient["signIn"];
    __su: ClerkClient["signUp"];
  }
}

// One Frontend API request from the page: `fn` wraps it in window.__try, which returns Clerk's error codes and HTTP
// status instead of throwing.
export const fapi = <A, V>(page: Page, fn: (a: A) => Promise<Tried<V>>, arg: A): Promise<Tried<V>> => fapiAt(page, fn, async () => arg);

// fapi, with the argument made after the pacing wait, so a time-dependent one (a TOTP code) is current when sent.
export async function fapiAt<A, V>(page: Page, fn: (a: A) => Promise<Tried<V>>, makeArg: () => Promise<A>): Promise<Tried<V>> {
  for (let i = 0; ; i++) {
    await paceFapi();
    const r = await page.evaluate(fn as (a: unknown) => Promise<Tried<V>>, await makeArg());
    if (r.ok || r.status !== 429 || i === 3) return r;
    console.log("clerk-probe: 429 from Clerk's Frontend API, waiting 11 s to ask again");
    await sleep(11_000);
  }
}

// A fresh context on the app for Frontend API calls. Init scripts run outside the page's CSP.
export async function probePage(browser: Browser, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext(options);
  await context.addInitScript(() => {
    window.__try = async <V,>(f: () => Promise<V>): Promise<Tried<V>> => {
      try {
        return { ok: true, v: await f() };
      } catch (e) {
        const x = e as { status?: number; errors?: { code?: string }[] } | null;
        return { ok: false, status: x?.status ?? null, codes: Array.isArray(x?.errors) ? x.errors.map((c) => String(c.code)) : [String((e as Error)?.name ?? e)] };
      }
    };
  });
  const page = await context.newPage();
  await openApp(page);
  return page;
}

// Ticket then TOTP (P9) for a probe user, paced like fapi: it makes one creation and one attempt. A 429 is no data, as
// in fapi: wait Clerk's window out and sign in again with a new ticket and code.
export async function probeSignIn(page: Page, u: ProbeUser): Promise<SignInResult> {
  for (let i = 0; ; i++) {
    await paceFapi();
    const r = await ticketSignIn(page, u.id, () => freshProbeCode(u));
    if (r.ok || !r.codes.includes("too_many_requests") || i === 3) return r;
    console.log("clerk-probe: 429 from Clerk's Frontend API at sign-in, waiting 11 s to sign in again");
    await sleep(11_000);
  }
}

// A JWT's payload, for claim checks. Callers compare claims; they never print the token.
export const jwtClaims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
