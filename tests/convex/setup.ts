import { convexTest } from "convex-test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { expect } from "vitest";
import schema from "../../convex/schema";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { argsHash, mintAssertion } from "../../convex/lib/assertion";

export const modules = import.meta.glob("../../convex/**/*.ts");

// sts "active": a completed Clerk session (MFA done). Convex denies any other session status (getCaller, users.ensure).
// sid: the Clerk session id, which Convex requires (no_sid) and checks against the ended-session list.
export const IDENTITIES = {
  owner: { subject: "user_owner", name: "Olive Owner", email: "owner@example.test", sts: "active", sid: "sess_owner" },
  other: { subject: "user_other", name: "Oscar Other", email: "other@example.test", sts: "active", sid: "sess_other" },
  admin: { subject: "user_admin", name: "Ada Admin", email: "admin@example.test", sts: "active", sid: "sess_admin" },
} as const;
export type Who = keyof typeof IDENTITIES;
export const WHO = Object.keys(IDENTITIES) as Who[];

// `extra` mounts test-only modules (tests/convex/probe.ts) into this test instance; they are never under convex/.
// Every instance mounts the rate limiter component (and its batchWorker), as convex.config.ts does in production.
// The test deployment's ADMIN_ASSERTION_KEY (convex/lib/assertion.ts). A test that needs it unset or different stubs it
// (vi.stubEnv; vi.unstubAllEnvs puts this value back).
export const ASSERTION_KEY = "t".repeat(64);
process.env.ADMIN_ASSERTION_KEY = ASSERTION_KEY;

// An admin mutation's args plus a valid assertion for the Clerk subject `sub`, minted as the Next server does
// (app/(signed-in)/admin/assert.ts): for `action` (the function's audit action) and exactly these args.
export async function minted<A extends Record<string, unknown>>(sub: string, action: string, args: A): Promise<A & { assertion: string }> {
  return { ...args, assertion: await mintAssertion(ASSERTION_KEY, { action, argsHash: await argsHash(args), sub }, Date.now()) };
}
export const mintedAs = <A extends Record<string, unknown>>(who: Who, action: string, args: A) => minted(IDENTITIES[who].subject, action, args);

export function makeT(extra: Record<string, () => Promise<unknown>> = {}) {
  const t = convexTest(schema, { ...modules, ...extra });
  rateLimiterTest.register(t);
  return t;
}
export type T = ReturnType<typeof makeT>;

export function as(t: T, who: Who) {
  return t.withIdentity(IDENTITIES[who]);
}

export function caller(t: T, who: Who | "anonymous") {
  return who === "anonymous" ? t : as(t, who);
}

export type Users = Record<Who, Id<"users">>;

export async function seedUsers(t: T): Promise<Users> {
  for (const who of WHO) expect(await as(t, who).mutation(api.users.ensure, {})).toEqual({ ok: true, data: null });
  const ids = await t.run(async (ctx) => {
    const out = {} as Users;
    for (const who of WHO) {
      const u = await ctx.db
        .query("users")
        .withIndex("by_clerk_id", (q) => q.eq("clerkUserId", IDENTITIES[who].subject))
        .unique();
      out[who] = u!._id;
    }
    return out;
  });
  // The real operator command, so every suite's admin is granted the way production's is (one operator audit row).
  expect(await t.mutation(internal.internal.admin.setRole, { email: IDENTITIES.admin.email, role: "admin" })).toEqual({ userId: ids.admin });
  return ids;
}

export async function auditRows(t: T) {
  return t.run((ctx) => ctx.db.query("auditEvents").collect());
}
