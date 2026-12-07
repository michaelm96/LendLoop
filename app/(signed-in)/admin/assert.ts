import "server-only";
// Mints the admin assertion (convex/lib/assertion.ts; ASVS 7.4.2) for one admin mutation, on the Next server only. Never
// a "use server" file: every export of one is an endpoint any browser can call, and this one would sign anything. Only
// actions.ts calls it, and the assertion it returns goes straight to Convex, never back to the browser.
import { auth } from "@clerk/nextjs/server";
import { argsHash, mintAssertion } from "../../../convex/lib/assertion";

// `action` is the Convex function's audit action (convex/admin.ts); `args` exactly what the call sends. An unset key or a
// signed-out caller throws, so the action fails closed.
export async function mintFor(action: string, args: Record<string, unknown>): Promise<string> {
  const { userId } = await auth();
  if (!userId) throw new Error("no signed-in user to assert");
  return mintAssertion(process.env.ADMIN_ASSERTION_KEY ?? "", { action, argsHash: await argsHash(args), sub: userId }, Date.now());
}
