// Per-user rate limits (ASVS 2.4.1 anti-automation, 2.4.2 human timing). Applied only by the user-facing wrappers in
// lib/functions.ts; operator, service and system functions have no limit. Keys are users._id, except `ensure`, which
// runs before a users row may exist and is keyed by identity.subject.
import { HOUR, MINUTE, RateLimiter, type RateLimitConfig } from "@convex-dev/rate-limiter";
import { components } from "../_generated/api";

export const RATE_LIMITS = {
  humanTiming: { kind: "token bucket", rate: 60, period: MINUTE, capacity: 10 }, // every user and admin mutation
  toolCreate: { kind: "fixed window", rate: 10, period: HOUR },
  toolWrite: { kind: "fixed window", rate: 60, period: HOUR },
  loanRequest: { kind: "fixed window", rate: 20, period: HOUR },
  loanAction: { kind: "fixed window", rate: 60, period: HOUR },
  adminAction: { kind: "fixed window", rate: 120, period: HOUR }, // every admin mutation
  ensure: { kind: "fixed window", rate: 60, period: HOUR },
} as const satisfies Record<string, RateLimitConfig>;

export type LimitName = keyof typeof RATE_LIMITS;

export const rateLimiter = new RateLimiter(components.rateLimiter, RATE_LIMITS);
