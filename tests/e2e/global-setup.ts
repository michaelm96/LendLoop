// Creates this run's Clerk test users (TOTP enrolled through the Backend API's totpSecret), signs each in with the
// P9 recipe, provisions its Convex row with users.ensure, saves its session, and makes e2e-admin an admin with the
// operator CLI. Every Clerk id is written to the run file as soon as it exists, so a failure still cleans up.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { clerkSetup } from "@clerk/testing/playwright";
import { chromium, type FullConfig } from "@playwright/test";
import { api } from "../../convex/_generated/api";
import { assertTestStackUp, privateOutputDirs } from "../test-stack";
import { deleteRunUsers } from "./global-teardown";
import { AUTH_DIR, PROBE_PREFIX, ROLES, clerkApi, convexAs, newPassword, newSecret, openApp, readRun, signIn, statePath, tokenOf, writeRun, type Run } from "./harness";

export default async function globalSetup(config: FullConfig): Promise<void> {
  privateOutputDirs(config.projects.map((p) => p.outputDir)); // before any test writes a trace (test-results/, 0700)
  await assertTestStackUp("e2e"); // playwright.config.ts already refused anything but the test stack
  await clerkSetup({ publishableKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, secretKey: process.env.CLERK_SECRET_KEY, dotenv: false });
  mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  // Unique per run, so leftover Convex rows and tools from earlier runs can't collide with this one.
  const runId = Date.now().toString(36);
  const run: Run = { runId, users: {} };
  writeRun(run);
  try {
    const clerk = clerkApi();
    await sweepProbeUsers().catch((e) => console.warn(`probe-user sweep skipped: ${(e as Error).name}`)); // housekeeping only
    for (const role of ROLES) {
      const email = `e2e-${role}-${runId}+clerk_test@example.com`;
      // The display name is the token's first_name; the admin table is matched by it, so it must be unique too.
      const firstName = `${role.replace("-", "")}${runId}`.replace(/^./, (c) => c.toUpperCase());
      const secret = role.startsWith("nomfa") ? undefined : newSecret();
      const u = await clerk.users.createUser({ emailAddress: [email], password: newPassword(), firstName, ...(secret ? { totpSecret: secret } : {}) });
      run.users[role] = { email, firstName, clerkId: u.id, secret };
      writeRun(run);
    }

    const browser = await chromium.launch();
    try {
      for (const role of ROLES) {
        if (role.startsWith("nomfa")) continue;
        const context = await browser.newContext({ baseURL: config.projects[0].use.baseURL });
        const page = await context.newPage();
        const r = await signIn(page, role);
        if (!r.ok || r.sessionStatus !== "active") throw new Error(`sign-in failed for ${role}: ${JSON.stringify(r)}`);
        const ensured = await convexAs(await tokenOf(page)).mutation(api.users.ensure, {});
        if (!ensured.ok) throw new Error(`users.ensure failed for ${role}: ${ensured.code}`);
        await context.storageState({ path: statePath(role) });
        await context.close();
      }
    } finally {
      await browser.close();
    }

    // Operator CLI (scripts/convex.sh: the test Convex's admin key), with the exact stored email; an args array, so no
    // shell. Admins exist only after users.ensure.
    const final = readRun();
    execFileSync("bash", ["scripts/convex.sh", "run", "internal/admin:setRole", JSON.stringify({ email: final.users.admin!.email, role: "admin" })], {
      stdio: ["ignore", "ignore", "inherit"],
    });

    // Convex user ids, read through the admin's own view (this run's rows are the newest).
    const adminBrowser = await chromium.launch();
    try {
      const context = await adminBrowser.newContext({ baseURL: config.projects[0].use.baseURL, storageState: statePath("admin") });
      const page = await context.newPage();
      await openApp(page);
      await page.waitForFunction(() => window.Clerk.session?.status === "active");
      const admin = convexAs(await tokenOf(page));
      const me = await admin.query(api.users.me, {});
      if (me.role !== "admin") throw new Error("setRole did not make e2e-admin an admin");
      const { page: rows } = await admin.query(api.admin.listUsers, { paginationOpts: { numItems: 50, cursor: null } });
      for (const u of Object.values(final.users)) u.convexId = rows.find((r) => r.displayName === u.firstName)?.id;
      writeRun(final);
    } finally {
      await adminBrowser.close();
    }
  } catch (e) {
    await deleteRunUsers();
    throw e;
  }
}

// Probe users (tests/e2e/clerk-probes.spec.ts, account-page.spec.ts) that a killed run left behind: those over an hour
// old, so no running probe owns them and a lockout probe's lock has lapsed. Housekeeping: a failure must not stop the run.
async function sweepProbeUsers(): Promise<void> {
  const clerk = clerkApi();
  const { data } = await clerk.users.getUserList({ query: PROBE_PREFIX, limit: 100 });
  const stale = data.filter((u) => u.emailAddresses.some((e) => e.emailAddress.startsWith(PROBE_PREFIX)) && u.createdAt < Date.now() - 3_600_000);
  for (const u of stale) await clerk.users.deleteUser(u.id).catch(() => undefined);
}
