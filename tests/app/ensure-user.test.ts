// @vitest-environment node
// EnsureUser's gate (R52): which users.ensure results let the signed-in app render. "ok" renders the children; any
// other outcome shows the Problem panel (EnsureUser.tsx). RATE_LIMITED counts as ok: the first ensure of any window
// passes, so a subject over the limit already has its users row.
import { describe, expect, it, vi } from "vitest";
import type { ErrorCode } from "../../convex/lib/errors";

// The component's other imports reach Clerk and Convex; ensureOutcome uses neither.
vi.mock("@clerk/nextjs", () => ({ SignInButton: () => null, SignOutButton: () => null, useAuth: () => ({}) }));
vi.mock("convex/react", () => ({ useConvexAuth: () => ({}), useMutation: () => async () => ({ ok: true, data: null }) }));

import { ensureOutcome } from "../../components/EnsureUser";

describe("ensureOutcome", () => {
  it("ok renders the app", () => {
    expect(ensureOutcome({ ok: true, data: null })).toBe("ok");
  });

  it("RATE_LIMITED renders the app too: no panel, no lockout", () => {
    expect(ensureOutcome({ ok: false, code: "RATE_LIMITED" })).toBe("ok");
  });

  const OTHERS: ErrorCode[] = ["UNAUTHENTICATED", "NOT_PROVISIONED", "ACCOUNT_SUSPENDED", "FORBIDDEN", "NOT_FOUND", "INVALID_INPUT", "CONFLICT"];
  it.each(OTHERS)("%s still shows its panel", (code) => {
    expect(ensureOutcome({ ok: false, code })).toBe(code);
  });
});
