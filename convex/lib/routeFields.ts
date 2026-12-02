// The field allow-list of each n8n -> Convex route (strict positive checks, ASVS 2.2.1). convex/http.ts applies them, and
// tests/unit/workflow-exports.test.ts checks every body the n8n workflows build against these same objects.
import { MAX_ATTEMPTS } from "./outbox";
import { isoDate, oneOf, text, type FieldCheck } from "./signing";

const step = oneOf("claim", "sent", "failed");
const attempt: FieldCheck = (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_ATTEMPTS;
const loanId: FieldCheck = (v) => typeof v === "string" && /^[a-z0-9]{1,64}$/.test(v); // Convex ids; normalizeId decides
const executionId: FieldCheck = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v);
const label = text(1, 100);

export const ROUTE_FIELDS = {
  notifications: { step, attempt },
  overdue: {},
  reminders: { loanId, forDate: isoDate, step, executionId },
  "automation-errors": { workflow: label, executionId: label, node: label, errorClass: label },
};
