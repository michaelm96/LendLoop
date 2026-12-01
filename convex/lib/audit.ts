import type { DatabaseWriter } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";

// Append-only audit trail (spec §6.2). `at` is always server time.
export async function writeAudit(
  db: DatabaseWriter,
  e: Omit<Doc<"auditEvents">, "_id" | "_creationTime" | "at">,
): Promise<void> {
  await db.insert("auditEvents", { ...e, at: Date.now() });
}
