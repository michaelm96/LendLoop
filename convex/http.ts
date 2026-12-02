import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { n8nRoute } from "./lib/functions";
import { MAX_ATTEMPTS } from "./lib/outbox";
import { isoDate, oneOf, text, type FieldCheck } from "./lib/signing";

// n8n -> Convex routes: POST only, each built by n8nRoute and registered inline here (never exported). Any other method
// or path gets Convex's platform 404 (ASVS 4.1.4).
// tests/convex/authz-matrix.test.ts pins the routes to HTTP_ROUTES and every handler to the n8nRoute tag.
const http = httpRouter();

// Strict positive checks (ASVS 2.2.1); n8nRoute's types hold each `fields` to exactly its mutation's payload keys.
const step = oneOf("claim", "sent", "failed");
const attempt: FieldCheck = (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_ATTEMPTS;
const loanId: FieldCheck = (v) => typeof v === "string" && /^[a-z0-9]{1,64}$/.test(v); // Convex ids; normalizeId decides
const executionId: FieldCheck = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v);
const label = text(1, 100);

http.route({
  path: "/n8n/notifications",
  method: "POST",
  handler: n8nRoute({ action: "n8n.notifications", mutation: internal.n8n.notificationStep, fields: { step, attempt } }),
});
http.route({
  path: "/n8n/overdue",
  method: "POST",
  handler: n8nRoute({ action: "n8n.overdue", mutation: internal.n8n.overdue, fields: {} }),
});
http.route({
  path: "/n8n/reminders",
  method: "POST",
  handler: n8nRoute({ action: "n8n.reminders", mutation: internal.n8n.reminderStep, fields: { loanId, forDate: isoDate, step, executionId } }),
});
http.route({
  path: "/n8n/automation-errors",
  method: "POST",
  handler: n8nRoute({
    action: "n8n.automation_errors",
    mutation: internal.n8n.recordError,
    fields: { workflow: label, executionId: label, node: label, errorClass: label },
  }),
});

export default http;
