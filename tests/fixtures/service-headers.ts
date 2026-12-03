// The headers every /n8n/* reply carries (ASVS 3.2.1, 3.4.1, 3.4.4, 3.4.6), spelled out here instead of imported from
// convex/lib/functions.ts, so a changed value fails the tests that use it.
export const SERVICE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
} as const;

// The response's values for exactly those headers (null where one is missing), for toEqual(SERVICE_HEADERS).
export const serviceHeadersOf = (h: Headers) => Object.fromEntries(Object.keys(SERVICE_HEADERS).map((k) => [k, h.get(k)]));
