import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";
import { log } from "./convex/lib/log";
import { cspDirectives } from "./lib/csp";
import { allow, clientIp } from "./lib/publicLimit";

const isProtected = createRouteMatcher([
  "/tools(.*)",
  "/listings(.*)",
  "/requests(.*)",
  "/incoming(.*)",
  "/admin(.*)",
]);

// ASVS 4.1.4: pages take GET, HEAD and OPTIONS, and POST only as a server action (Next-Action). TRACE never gets here:
// Next can't build a WHATWG Request for it and answers 500 itself.
// Allow leaves POST out: a page takes it only with Next-Action, so it isn't a method a client can use on its own.
const ALLOW = "GET, HEAD, OPTIONS";
// ASVS 13.4.7: the only file types the web tier serves: build output and the favicon. The matcher below skips exactly
// these, so any other extension that reaches the proxy is refused before Next looks for a file. next dev also serves
// source maps for its chunks, which DevTools fetch; production builds emit none, so .map stays refused there.
const SERVED = process.env.NODE_ENV === "development" ? /\.(?:js|css|ico|map)$/i : /\.(?:js|css|ico)$/i;

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new NextResponse(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers } });

// Names the client in log lines, never its address (Personal data): an HMAC of the limiter's key (the first
// x-forwarded-for hop, which Next fills from the socket when absent) under a key made per process and never stored. One
// client's lines link up while the process runs; an unkeyed hash of an IPv4 address could be reversed by trying them all.
const CLIENT_KEY = crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
async function clientTag(req: NextRequest): Promise<string> {
  try {
    const ip = new TextEncoder().encode(clientIp(req.headers.get("x-forwarded-for")));
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await CLIENT_KEY, ip), 0, 8);
    return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "unknown"; // a logging failure must not turn a refusal into a 500
  }
}

// One line per refusal (ASVS 16.3.3). The requestId is minted here, never read from the client.
const logRefusal = async (event: string, req: NextRequest) =>
  log("warn", event, { requestId: crypto.randomUUID(), path: req.nextUrl.pathname, method: req.method, client: await clientTag(req) });

export default clerkMiddleware(async (auth, req) => {
  const { method } = req;
  const { pathname } = req.nextUrl;
  // Route handlers under /api/ answer 405 themselves, for the methods they don't export.
  if (!pathname.startsWith("/api/")) {
    if (method === "OPTIONS") return new NextResponse(null, { status: 204, headers: { Allow: ALLOW } });
    if (method !== "GET" && method !== "HEAD" && !(method === "POST" && req.headers.has("next-action"))) {
      await logRefusal("proxy.method_refused", req);
      return text(405, "Method Not Allowed", { Allow: ALLOW });
    }
  }
  // Judged decoded: Next also serves a file by its decoded path, so /x%2Ebak would find x.bak.
  let file = pathname;
  try {
    file = decodeURIComponent(pathname);
  } catch {} // malformed: Next answers 400 itself
  if (/\.[^/.]*$/.test(file) && !SERVED.test(file)) return text(404, "Not Found");
  // The public page renders for anyone, so it is limited per client IP (lib/publicLimit.ts). HEAD renders like GET.
  if ((method === "GET" || method === "HEAD") && pathname === "/") {
    const { ok, retryAfterSec } = allow(clientIp(req.headers.get("x-forwarded-for")), Date.now());
    if (!ok) {
      await logRefusal("proxy.rate_limited", req);
      return text(429, "Too Many Requests", { "Retry-After": String(retryAfterSec) });
    }
  }
  if (!isProtected(req)) return;
  // A server action from a signed-out browser gets 401, as Clerk's protect means to (protect.js: unauthorized() for a
  // server action), not the redirect to Clerk's sign-in it sends because it also counts the action as a page request. A
  // fetch can't follow that cross-origin redirect (connect-src): at sign-out, Clerk's own invalidateCacheAction POST
  // reached the proxy after the session cookie had gone and raised a CSP violation (WebKit E2E, 2026-12-07).
  if (req.headers.has("next-action") && (await auth()).userId === null) {
    await logRefusal("proxy.action_unauthenticated", req);
    return text(401, "Unauthorized");
  }
  await auth.protect();
  const res = NextResponse.next();
  res.headers.set("Cache-Control", "no-store");
  return res;
}, {
  // A fresh nonce per response, with 'strict-dynamic' and no host or scheme allowlist for scripts (ASVS 3.4.3).
  // Clerk passes it to Next on the request, so Next and <ClerkProvider dynamic> put it on every script tag.
  contentSecurityPolicy: { strict: true, directives: cspDirectives(process.env.NEXT_PUBLIC_CONVEX_URL!) },
});

export const config = {
  // The extension allow-list (SERVED above), anchored at the end so /x.css.map still reaches the proxy.
  matcher: ["/((?![^?]*\\.(?:js|css|ico)$).*)", "/(api|trpc)(.*)"],
};
