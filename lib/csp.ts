// The app's additions to Clerk's strict CSP (proxy.ts). Clerk merges these into its defaults and quotes keywords, so
// values are unquoted ("none"). Clerk adds the per-response nonce and 'strict-dynamic' itself (ASVS 3.4.3).
export function cspDirectives(convexUrl: string): Record<string, string[]> {
  const { protocol, origin } = new URL(convexUrl); // throws on a malformed URL
  if (protocol !== "http:" && protocol !== "https:") throw new Error(`NEXT_PUBLIC_CONVEX_URL must be http(s), got ${protocol}`);
  return {
    // The Convex client syncs over a WebSocket to the same origin.
    "connect-src": [origin, origin.replace(/^http/, "ws")],
    // Clerk's UI (@clerk/ui) draws decorative SVG masks from data: URIs; an image can't run script.
    "img-src": ["data:"],
    "object-src": ["none"],
    "base-uri": ["none"],
    "frame-ancestors": ["none"], // 3.4.6
  };
}
