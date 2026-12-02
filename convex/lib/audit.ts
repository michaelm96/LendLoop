// Naming convention for audit `action` and log `event` values: `<area>.<verb>`, lowercase, snake_case words.
// The area is a table (loans, tools, users, reminders) or a subsystem (outbox, n8n, jobs, retention).
// Operator commands keep their `operator.` prefix. Example: loans.not_returned.
import type { DatabaseWriter } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";

// Append-only audit trail (spec §6.2). `at` is always server time.
export async function writeAudit(
  db: DatabaseWriter,
  e: Omit<Doc<"auditEvents">, "_id" | "_creationTime" | "at">,
): Promise<void> {
  await db.insert("auditEvents", { ...e, at: Date.now() });
}
