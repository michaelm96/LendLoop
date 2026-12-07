"use server";
// Every admin mutation goes through one of these server actions (ASVS 7.4.2): each sends Convex an assertion minted here
// for the signed-in admin, that action and exactly those args (assert.ts), which the browser can't make, so a direct
// browser call to an admin mutation is refused. Only the action functions are exported: every export is an endpoint.
// Suspension (spec §4.8): Convex first, because its flag is authoritative and immediate; then the Clerk ban, which
// revokes sessions and blocks sign-in. Clerk is called only after Convex returns ok, and only with the clerkUserId
// Convex returned, never an id from the client. Convex checks the admin role on every call.
import { auth, clerkClient } from "@clerk/nextjs/server";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { Result } from "../../../convex/lib/errors";
import { log } from "../../../convex/lib/log";
import { convexServerOptions } from "../../../lib/convexServer";
import { codeOf } from "../../../lib/errorMessages";
import { mintFor } from "./assert";

export type AdminActionResult = { ok: boolean; code?: string; clerk: "done" | "failed" | "skipped" };

const skipped = (code?: string): AdminActionResult => (code === undefined ? { ok: false, clerk: "skipped" } : { ok: false, code, clerk: "skipped" });

// data null: Convex says there is nothing for Clerk to do.
type ConvexStep = (token: string, userId: Id<"users">) => Promise<Result<{ clerkUserId: string } | null>>;

// The args plus the assertion minted for exactly them, so what is hashed is what Convex receives. Inside the Convex
// step's try: an unset key fails closed there, with the generic error.
async function signed<A extends Record<string, unknown>>(action: string, args: A): Promise<A & { assertion: string }> {
  return { ...args, assertion: await mintFor(action, args) };
}

// "trust" and "remove" are Convex only: the result is Convex's, with no Clerk step. For "remove" the id is a tool's.
async function convexThenClerk(userId: unknown, op: "ban" | "unban" | "trust" | "remove", convex: ConvexStep): Promise<AdminActionResult> {
  // Server action arguments come straight from the client: check the types before anything else. The id's shape too (as
  // convex/lib/routeFields.ts checks loan ids), so a string not shaped like an id is refused before any log line or
  // Convex call and leaves no trace. An id-shaped but unknown id still goes to Convex, and its failure is logged with the
  // bounded id (any signed-in user can call these actions).
  if (typeof userId !== "string" || !/^[a-z0-9]{1,64}$/.test(userId)) return skipped("INVALID_INPUT");
  const session = await auth();
  const token = await session.getToken();
  if (!token) return skipped("UNAUTHENTICATED");
  // Who acted: the session's Clerk user id, under the key Convex's own lines use (ASVS 16.2.1). It is there even when
  // the Convex call throws, which leaves no Convex result to read the admin's Convex id from.
  const subject = session.userId;
  let r: Awaited<ReturnType<ConvexStep>>;
  try {
    r = await convex(token, userId as Id<"users">);
  } catch (e) {
    const code = codeOf(e); // queries deny by throwing ConvexError({ code })
    if (code === undefined) log("error", "admin.action.failed", { op, userId, subject, error: e instanceof Error ? e.name : typeof e });
    return skipped(code);
  }
  if (!r.ok) return skipped(r.code);
  if (op === "trust" || op === "remove") return { ok: true, clerk: "skipped" };
  if (r.data === null) return skipped("CONFLICT");
  try {
    const { users } = await clerkClient();
    await (op === "ban" ? users.banUser(r.data.clerkUserId) : users.unbanUser(r.data.clerkUserId));
    log("info", op === "ban" ? "clerk.ban.done" : "clerk.unban.done", { op, userId, subject }); // ids only, no PII
    return { ok: true, clerk: "done" };
  } catch (e) {
    // The Convex change stands: the user is already locked out of (or back into) LendLoop. No PII in the line.
    log("error", "clerk.ban.failed", { op, userId, subject, error: e instanceof Error ? e.name : typeof e });
    return { ok: true, clerk: "failed" };
  }
}

export async function suspendUserAction(userId: string, reason: string): Promise<AdminActionResult> {
  if (typeof reason !== "string") return skipped("INVALID_INPUT");
  return convexThenClerk(userId, "ban", async (token, id) => fetchMutation(api.admin.suspendUser, await signed("admin.users.suspend", { userId: id, reason }), convexServerOptions(token)));
}

export async function unsuspendUserAction(userId: string): Promise<AdminActionResult> {
  return convexThenClerk(userId, "unban", async (token, id) => fetchMutation(api.admin.unsuspendUser, await signed("admin.users.unsuspend", { userId: id }), convexServerOptions(token)));
}

export async function setTrustedLenderAction(userId: string, trusted: boolean): Promise<AdminActionResult> {
  if (typeof trusted !== "boolean") return skipped("INVALID_INPUT");
  return convexThenClerk(userId, "trust", async (token, id) => {
    const r = await fetchMutation(api.admin.setTrustedLender, await signed("admin.users.setTrusted", { userId: id, trusted }), convexServerOptions(token));
    return r.ok ? { ok: true, data: null } : r;
  });
}

export async function removeListingAction(toolId: string, reason: string): Promise<AdminActionResult> {
  if (typeof reason !== "string") return skipped("INVALID_INPUT");
  return convexThenClerk(toolId, "remove", async (token, id) => {
    const r = await fetchMutation(api.admin.removeListing, await signed("admin.tools.remove", { toolId: id as string as Id<"tools">, reason }), convexServerOptions(token));
    return r.ok ? { ok: true, data: null } : r;
  });
}

// Re-reads the suspension first, so a retry never bans someone an admin has since unsuspended (CONFLICT instead). A query:
// admin queries take no assertion.
export async function retryClerkBanAction(userId: string): Promise<AdminActionResult> {
  return convexThenClerk(userId, "ban", async (token, id) => {
    const s = await fetchQuery(api.admin.confirmSuspended, { userId: id }, convexServerOptions(token));
    return { ok: true, data: s.suspended ? { clerkUserId: s.clerkUserId } : null };
  });
}
