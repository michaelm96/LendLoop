import { ConvexError } from "convex/values";
import type { ErrorCode } from "../convex/lib/errors";

export const GENERIC_ERROR = "Something went wrong. Please try again.";

const MESSAGES: Record<ErrorCode, string> = {
  UNAUTHENTICATED: "Please sign in again.",
  NOT_PROVISIONED: "Setting up your account — try again in a moment.",
  ACCOUNT_SUSPENDED: "Your account is suspended. Contact the LendLoop admin.",
  FORBIDDEN: "You can't do that.",
  NOT_FOUND: "That item isn't available.",
  INVALID_INPUT: "Please check the highlighted fields.",
  CONFLICT: "That changed since you loaded it — refresh and try again.",
  RATE_LIMITED: "Slow down a moment and try again.",
};

// Only a fixed string ever reaches the screen, never an error's own text (ASVS 16.5.1).
// hasOwn, so "toString" or "__proto__" can't pick up an Object.prototype member.
export function errorMessage(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(MESSAGES, code) ? MESSAGES[code as ErrorCode] : GENERIC_ERROR;
}

// Convex queries deny with ConvexError({ code }) (convex/lib/functions.ts); anything else has no code.
export function codeOf(e: unknown): string | undefined {
  if (!(e instanceof ConvexError)) return undefined;
  const code: unknown = (e.data as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}
