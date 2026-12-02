import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { allow, clientIp } from "./lib/publicLimit";

const isProtected = createRouteMatcher([
  "/tools(.*)",
  "/listings(.*)",
  "/requests(.*)",
  "/incoming(.*)",
  "/admin(.*)",
]);

export default clerkMiddleware(async (auth, req) => {
  // The public page renders for anyone, so it is limited per client IP (lib/publicLimit.ts). HEAD renders like GET.
  if ((req.method === "GET" || req.method === "HEAD") && req.nextUrl.pathname === "/") {
    const { ok, retryAfterSec } = allow(clientIp(req.headers.get("x-forwarded-for")), Date.now());
    if (!ok) {
      return new NextResponse("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": String(retryAfterSec), "Cache-Control": "no-store" },
      });
    }
  }
  if (!isProtected(req)) return;
  await auth.protect();
  const res = NextResponse.next();
  res.headers.set("Cache-Control", "no-store");
  return res;
});

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
