// Shared E2E plumbing: the Clerk Backend API, the per-run user file, the verified P9 sign-in recipe (Backend-created
// user with totpSecret, sign-in token as a ticket, then TOTP; docs/spike/layer0-results.md) and Convex clients.
// Secrets live only in memory and in playwright/.auth/ (gitignored). Nothing here logs a secret, code or token.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createClerkClient } from "@clerk/nextjs/server";
import { clerk, setupClerkTestingToken } from "@clerk/testing/playwright";
import { test, type BrowserContext, type Page } from "@playwright/test";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";

export const AUTH_DIR = "playwright/.auth";
const RUN_FILE = `${AUTH_DIR}/run.json`;

// The nomfa roles have no TOTP factor and are never signed in by setup: they are the session-task tests' fresh accounts
// (one enrols during its test, so the API-level test needs its own). notify-lender and notify-borrower belong to
// automation.spec.ts alone, so its emails and loans never mix with flows.spec.ts. signout belongs to signout.spec.ts
// alone: it signs out and is suspended there.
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
] as const;
export type Role = (typeof ROLES)[number];
export type RunUser = { email: string; firstName: string; clerkId: string; secret?: string; lastStep?: number; convexId?: string };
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
// is persisted in the run file and the caller waits for a later one.
async function freshCode(role: Role): Promise<string> {
  const run = readRun();
  const u = run.users[role]!;
  while (u.lastStep !== undefined && step() <= u.lastStep) await new Promise((r) => setTimeout(r, 1000));
  u.lastStep = step();
  writeRun(run);
  return totp(u.secret!);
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

// The app's origin, from the config's baseURL. test.info() throws outside a test (global setup).
const appOrigin = () => new URL(test.info().project.use.baseURL!).origin;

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
  await openApp(page);
  let ticket: string;
  try {
    ticket = (await clerkApi().signInTokens.createSignInToken({ userId: u.clerkId, expiresInSeconds: 300 })).token;
  } catch (e) {
    return { ok: false, step: "createSignInToken", codes: clerkCodes(e) };
  }
  const code = u.secret ? await freshCode(role) : null;
  return page.evaluate(
    async ({ ticket, code }) => {
      const C = window.Clerk;
      const fail = (step: string, e: unknown) => {
        const errors = (e as { errors?: { code?: string }[] } | null)?.errors;
        return { ok: false as const, step, codes: Array.isArray(errors) ? errors.map((x) => String(x.code)) : [String(e)] };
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
    { ticket, code },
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
