import type { PaginationOptions } from "convex/server";
import { v } from "convex/values";

export const CATEGORIES = ["power_tools", "hand_tools", "garden", "kitchen", "camping", "cleaning", "other"] as const;
export const CONDITIONS = ["new", "good", "fair", "worn"] as const;
export const TERMINAL_STATUSES = ["declined", "cancelled", "returned", "notReturned"] as const;
export const LOAN_STATUSES = ["requested", "approved", "declined", "cancelled", "returned", "notReturned"] as const;
export type Category = (typeof CATEGORIES)[number];
export type Condition = (typeof CONDITIONS)[number];
export type LoanStatus = (typeof LOAN_STATUSES)[number];

export const vCategory = v.union(
  v.literal("power_tools"), v.literal("hand_tools"), v.literal("garden"), v.literal("kitchen"),
  v.literal("camping"), v.literal("cleaning"), v.literal("other"),
);
export const vCondition = v.union(v.literal("new"), v.literal("good"), v.literal("fair"), v.literal("worn"));
export const vLoanStatus = v.union(
  v.literal("requested"), v.literal("approved"), v.literal("declined"),
  v.literal("cancelled"), v.literal("returned"), v.literal("notReturned"),
);

export const LIMITS = {
  nameMax: 80,
  descriptionMax: 500,
  reasonMax: 200,
  displayNameMax: 60,
  loanMaxDays: 30,
  bookAheadMaxDays: 90,
  pageMax: 50,
} as const;

export const clampPage = (o: PaginationOptions): PaginationOptions => ({
  ...o,
  numItems: Math.min(Math.max(Math.trunc(o.numItems), 1), LIMITS.pageMax),
});
