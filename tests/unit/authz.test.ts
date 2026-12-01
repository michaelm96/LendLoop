import { describe, expect, it } from "vitest";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { assertAdmin, assertLoanParty, assertToolOwner } from "../../convex/lib/authz";
import { AppError } from "../../convex/lib/errors";

const uid = (s: string) => s as Id<"users">;
const user = (id: string, role: "user" | "admin" = "user") => ({ _id: uid(id), role }) as Doc<"users">;
const tool = (ownerId: string, removedAt?: number) => ({ _id: "t1" as Id<"tools">, ownerId: uid(ownerId), removedAt }) as Doc<"tools">;
const loan = (lenderId: string, borrowerId: string) =>
  ({ _id: "l1" as Id<"loans">, lenderId: uid(lenderId), borrowerId: uid(borrowerId) }) as Doc<"loans">;

function codeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return (e as AppError).code;
  }
  return undefined;
}

describe("assertAdmin", () => {
  it("passes for admin, FORBIDDEN for user", () => {
    expect(codeOf(() => assertAdmin(user("a", "admin")))).toBeUndefined();
    expect(codeOf(() => assertAdmin(user("u")))).toBe("FORBIDDEN");
  });
});

describe("assertToolOwner", () => {
  it("passes for the owner of a live tool", () => {
    expect(codeOf(() => assertToolOwner(user("u"), tool("u")))).toBeUndefined();
  });
  it("NOT_FOUND for null, another owner's tool, and a removed tool (even your own)", () => {
    expect(codeOf(() => assertToolOwner(user("u"), null))).toBe("NOT_FOUND");
    expect(codeOf(() => assertToolOwner(user("u"), tool("x")))).toBe("NOT_FOUND");
    expect(codeOf(() => assertToolOwner(user("u"), tool("u", 1)))).toBe("NOT_FOUND");
    expect(codeOf(() => assertToolOwner(user("u", "admin"), tool("x")))).toBe("NOT_FOUND");
  });
});

describe("assertLoanParty", () => {
  it("passes for lender and borrower", () => {
    expect(codeOf(() => assertLoanParty(user("l"), loan("l", "b")))).toBeUndefined();
    expect(codeOf(() => assertLoanParty(user("b"), loan("l", "b")))).toBeUndefined();
  });
  it("NOT_FOUND for null and for a non-party (admins included)", () => {
    expect(codeOf(() => assertLoanParty(user("x"), null))).toBe("NOT_FOUND");
    expect(codeOf(() => assertLoanParty(user("x"), loan("l", "b")))).toBe("NOT_FOUND");
    expect(codeOf(() => assertLoanParty(user("x", "admin"), loan("l", "b")))).toBe("NOT_FOUND");
  });
});
