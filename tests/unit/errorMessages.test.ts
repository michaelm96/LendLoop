import { ConvexError } from "convex/values";
import { describe, expect, it } from "vitest";
import type { ErrorCode } from "../../convex/lib/errors";
import { codeOf, errorMessage } from "../../lib/errorMessages";

const GENERIC = "Something went wrong. Please try again.";

// The brief's exact strings (Task 9). Typed as a full Record so a new ErrorCode fails typecheck here.
const EXPECTED: Record<ErrorCode, string> = {
  UNAUTHENTICATED: "Please sign in again.",
  NOT_PROVISIONED: "Setting up your account — try again in a moment.",
  ACCOUNT_SUSPENDED: "Your account is suspended. Contact the LendLoop admin.",
  FORBIDDEN: "You can't do that.",
  NOT_FOUND: "That item isn't available.",
  INVALID_INPUT: "Please check the highlighted fields.",
  CONFLICT: "That changed since you loaded it — refresh and try again.",
  RATE_LIMITED: "Slow down a moment and try again.",
};

describe("errorMessage", () => {
  it.each(Object.entries(EXPECTED))("%s maps to its exact message", (code, message) => {
    expect(errorMessage(code)).toBe(message);
  });

  it("every message is distinct and none is the generic one", () => {
    const all = Object.keys(EXPECTED).map(errorMessage);
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain(GENERIC);
  });

  // Unknown codes, near-misses, non-strings, and Object.prototype keys a plain-object lookup would return.
  it.each([
    "NOPE",
    "",
    "conflict",
    " CONFLICT",
    "CONFLICT ",
    "toString",
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "valueOf",
    undefined,
    null,
    42,
    {},
    ["CONFLICT"],
  ])("unknown code %j gets the generic message", (code) => {
    expect(errorMessage(code)).toBe(GENERIC);
  });
});

describe("codeOf", () => {
  it("reads the code from a wrapper-shaped ConvexError", () => {
    expect(codeOf(new ConvexError({ code: "ACCOUNT_SUSPENDED" }))).toBe("ACCOUNT_SUSPENDED");
    expect(codeOf(new ConvexError({ code: "FORBIDDEN" }))).toBe("FORBIDDEN");
  });

  it.each([
    ["a plain Error whose message looks like a code", new Error("FORBIDDEN")],
    ["a non-ConvexError object with the same shape", { data: { code: "FORBIDDEN" } }],
    ["a ConvexError with string data", new ConvexError("FORBIDDEN")],
    ["a ConvexError with no code", new ConvexError({ reason: "x" })],
    ["a ConvexError with a non-string code", new ConvexError({ code: 403 })],
    ["undefined", undefined],
    ["null", null],
    ["a string", "FORBIDDEN"],
  ])("returns undefined for %s", (_label, e) => {
    expect(codeOf(e)).toBeUndefined();
  });

  it("composes with errorMessage: an unrecognised error gets the generic message, never its own text", () => {
    const e = new Error("secret internal detail");
    expect(errorMessage(codeOf(e))).toBe(GENERIC);
  });
});
