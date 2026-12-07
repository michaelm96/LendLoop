// Rate limits (ASVS 2.4.1 anti-automation, 2.4.2 human timing). The per-user buckets are applied only by the user-facing
// wrappers in lib/functions.ts, keyed by users._id, except `ensure` (keyed by identity.subject: it runs before a users
// row may exist) and `endSession` (keyed by the Clerk session id, so one session can't spend another's sign-out). Operator, service and system functions have no limit. n8nAuthProbe is no limit: it only drives
// the n8n_auth_failures alarm (n8n.authProbe) and never blocks n8n.
import { HOUR, MINUTE, RateLimiter, type RateLimitConfig } from "@convex-dev/rate-limiter";
import { components } from "../_generated/api";

// A fixed window starts at a random offset per key and refills fully at each boundary, so up to 2x `rate` can pass in
// a short burst across a boundary; the guarantee is at most `rate` per window. The random start is kept on purpose:
// a shared start would line every user's boundary up at the same instant.
export const RATE_LIMITS = {
  humanTiming: { kind: "token bucket", rate: 60, period: MINUTE, capacity: 10 }, // every user and admin mutation
  toolCreate: { kind: "fixed window", rate: 10, period: HOUR },
  toolWrite: { kind: "fixed window", rate: 60, period: HOUR },
  loanRequest: { kind: "fixed window", rate: 20, period: HOUR },
  loanAction: { kind: "fixed window", rate: 60, period: HOUR },
  adminAction: { kind: "fixed window", rate: 120, period: HOUR }, // every admin mutation
  ensure: { kind: "fixed window", rate: 60, period: HOUR },
  endSession: { kind: "fixed window", rate: 60, period: HOUR }, // its own bucket, per sid: a spent ensure must not stop a sign-out ending its sid
  // Not a limit (R47): one global key, consulted only for /n8n/* requests refused before the signature verifies; the
  // first probe past 10 in a window raises the alarm. Its windows start at 0 so n8n.authProbe can find the current one
  // from the clock; with a single key, aligned boundaries line up nothing.
  n8nAuthProbe: { kind: "fixed window", rate: 10, period: MINUTE, start: 0 },
} as const satisfies Record<string, RateLimitConfig>;

export type LimitName = keyof typeof RATE_LIMITS;

export const rateLimiter = new RateLimiter(components.rateLimiter, RATE_LIMITS);
