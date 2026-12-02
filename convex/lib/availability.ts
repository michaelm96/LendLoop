import type { DatabaseReader } from "../_generated/server";
import type { Id } from "../_generated/dataModel";

export type Availability = { state: "available" } | { state: "on_loan"; until: string } | { state: "overdue" };

// overdue if any approved loan has endDate < today; else on_loan if one covers today; else available.
// Approved loans per tool are few (no overlaps, 30-day cap), so collecting them is bounded.
export async function getAvailability(db: DatabaseReader, toolId: Id<"tools">, today: string): Promise<Availability> {
  const approved = await db
    .query("loans")
    .withIndex("by_tool_status_end", (q) => q.eq("toolId", toolId).eq("status", "approved"))
    .collect();
  if (approved.some((l) => l.endDate < today)) return { state: "overdue" };
  const covering = approved.filter((l) => l.startDate <= today && today <= l.endDate);
  if (covering.length === 0) return { state: "available" };
  return { state: "on_loan", until: covering.map((l) => l.endDate).sort().at(-1)! };
}
