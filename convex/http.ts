import { httpRouter, type FunctionArgs, type FunctionReference } from "convex/server";
import { internal } from "./_generated/api";
import { n8nRoute } from "./lib/functions";
import { ROUTE_FIELDS } from "./lib/routeFields";

// n8n -> Convex routes: POST only, each built by n8nRoute and registered inline here (never exported). Any other method
// or path gets Convex's platform 404 (ASVS 4.1.4).
// tests/convex/authz-matrix.test.ts pins the routes to HTTP_ROUTES and every handler to the n8nRoute tag.
const http = httpRouter();

// The field checks live in lib/routeFields.ts (ASVS 2.2.1), shared with the workflow tests. n8nRoute's types require a
// check for every payload key; a shared map isn't a fresh object literal, so `exact` refuses an extra one.
const exact = <M extends FunctionReference<"mutation", "internal">, F>(_mutation: M, fields: F & Record<Exclude<keyof F, keyof FunctionArgs<M>["payload"]>, never>) =>
  fields;

http.route({
  path: "/n8n/notifications",
  method: "POST",
  handler: n8nRoute({ action: "n8n.notifications", mutation: internal.n8n.notificationStep, fields: exact(internal.n8n.notificationStep, ROUTE_FIELDS.notifications) }),
});
http.route({
  path: "/n8n/overdue",
  method: "POST",
  handler: n8nRoute({ action: "n8n.overdue", mutation: internal.n8n.overdue, fields: exact(internal.n8n.overdue, ROUTE_FIELDS.overdue) }),
});
http.route({
  path: "/n8n/reminders",
  method: "POST",
  handler: n8nRoute({ action: "n8n.reminders", mutation: internal.n8n.reminderStep, fields: exact(internal.n8n.reminderStep, ROUTE_FIELDS.reminders) }),
});
http.route({
  path: "/n8n/automation-errors",
  method: "POST",
  handler: n8nRoute({
    action: "n8n.automation_errors",
    mutation: internal.n8n.recordError,
    fields: exact(internal.n8n.recordError, ROUTE_FIELDS["automation-errors"]),
  }),
});

export default http;
