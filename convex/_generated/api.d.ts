/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as internal_admin from "../internal/admin.js";
import type * as jobs from "../jobs.js";
import type * as lib_assertion from "../lib/assertion.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_authz from "../lib/authz.js";
import type * as lib_availability from "../lib/availability.js";
import type * as lib_cascade from "../lib/cascade.js";
import type * as lib_dates from "../lib/dates.js";
import type * as lib_domain from "../lib/domain.js";
import type * as lib_dto from "../lib/dto.js";
import type * as lib_email from "../lib/email.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_functions from "../lib/functions.js";
import type * as lib_limits from "../lib/limits.js";
import type * as lib_log from "../lib/log.js";
import type * as lib_notify from "../lib/notify.js";
import type * as lib_outbox from "../lib/outbox.js";
import type * as lib_retention from "../lib/retention.js";
import type * as lib_routeFields from "../lib/routeFields.js";
import type * as lib_signing from "../lib/signing.js";
import type * as lib_validation from "../lib/validation.js";
import type * as loans from "../loans.js";
import type * as n8n from "../n8n.js";
import type * as outbox from "../outbox.js";
import type * as retention from "../retention.js";
import type * as tools from "../tools.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  crons: typeof crons;
  http: typeof http;
  "internal/admin": typeof internal_admin;
  jobs: typeof jobs;
  "lib/assertion": typeof lib_assertion;
  "lib/audit": typeof lib_audit;
  "lib/authz": typeof lib_authz;
  "lib/availability": typeof lib_availability;
  "lib/cascade": typeof lib_cascade;
  "lib/dates": typeof lib_dates;
  "lib/domain": typeof lib_domain;
  "lib/dto": typeof lib_dto;
  "lib/email": typeof lib_email;
  "lib/errors": typeof lib_errors;
  "lib/functions": typeof lib_functions;
  "lib/limits": typeof lib_limits;
  "lib/log": typeof lib_log;
  "lib/notify": typeof lib_notify;
  "lib/outbox": typeof lib_outbox;
  "lib/retention": typeof lib_retention;
  "lib/routeFields": typeof lib_routeFields;
  "lib/signing": typeof lib_signing;
  "lib/validation": typeof lib_validation;
  loans: typeof loans;
  n8n: typeof n8n;
  outbox: typeof outbox;
  retention: typeof retention;
  tools: typeof tools;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
