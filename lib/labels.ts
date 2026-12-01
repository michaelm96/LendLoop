import type { Category, Condition, LoanStatus } from "../convex/lib/domain";
import type { Availability } from "../convex/lib/availability";
import type { LoanDto } from "../convex/lib/dto";

export const CATEGORY_LABEL: Record<Category, string> = {
  power_tools: "Power tools",
  hand_tools: "Hand tools",
  garden: "Garden",
  kitchen: "Kitchen",
  camping: "Camping",
  cleaning: "Cleaning",
  other: "Other",
};

export const CONDITION_LABEL: Record<Condition, string> = { new: "New", good: "Good", fair: "Fair", worn: "Worn" };

export const STATUS_LABEL: Record<LoanStatus, string> = {
  requested: "Requested",
  approved: "Approved",
  declined: "Declined",
  cancelled: "Cancelled",
  returned: "Returned",
  notReturned: "Not returned",
};

export const PHASE_LABEL: Record<NonNullable<LoanDto["phase"]>, string> = { upcoming: "Upcoming", on_loan: "On loan", overdue: "Overdue" };

// Spec §4 item 2: the browse view's three states.
export function availabilityLabel(a: Availability): string {
  if (a.state === "on_loan") return `On loan until ${a.until}`;
  return a.state === "overdue" ? "Overdue" : "Available";
}
