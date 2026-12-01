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
    const all = Object.keys(EXPECTED).map((code) => errorMessage(code));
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

// Per-call-site wording (final review M2): only these three action/code pairs differ from the default.
describe("errorMessage with an action", () => {
  const OVERRIDES: [string, string][] = [
    ["loans.request", "Those dates aren't available — pick different dates."],
    ["tools.remove", "This tool has open requests or loans — resolve them first."],
    ["admin.suspendUser", "That user is already suspended."],
  ];

  it.each(OVERRIDES)("%s CONFLICT has its own message", (action, message) => {
    expect(errorMessage("CONFLICT", action)).toBe(message);
  });

  it.each(OVERRIDES)("%s: every other code keeps the default message", (action) => {
    for (const [code, message] of Object.entries(EXPECTED)) if (code !== "CONFLICT") expect(errorMessage(code, action)).toBe(message);
  });

  it("an override never leaks to another action, or to no action", () => {
    for (const action of [undefined, "loans.approve", "tools.update", "admin.unsuspendUser", "loans.request ", "LOANS.REQUEST"]) {
      expect(errorMessage("CONFLICT", action)).toBe(EXPECTED.CONFLICT);
    }
  });

  it.each(["__proto__", "toString", "constructor", "hasOwnProperty", 42, null, {}, ["loans.request"]])(
    "a non-action key %j falls back to the default (no prototype lookup)",
    (action) => {
      expect(errorMessage("CONFLICT", action as string)).toBe(EXPECTED.CONFLICT);
      expect(errorMessage("toString", action as string)).toBe(GENERIC);
    },
  );

  it("an unknown or prototype code on a known action gets the generic message", () => {
    for (const code of ["NOPE", "toString", "__proto__", "constructor", undefined]) expect(errorMessage(code, "loans.request")).toBe(GENERIC);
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
