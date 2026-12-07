import type { NextConfig } from "next";
import clerkScripts from "./security/clerk-scripts.json";

// The exact Clerk browser scripts, not the @6 and @1 tags, for every build: next dev, next build (E2E too) and the app
// image's. Set here, over any value in the environment or .env.local, so the versions CI scans
// (scripts/clerk-script-versions.mjs reads the same file) are the ones every page loads.
process.env.NEXT_PUBLIC_CLERK_JS_VERSION = clerkScripts.NEXT_PUBLIC_CLERK_JS_VERSION;
process.env.NEXT_PUBLIC_CLERK_UI_VERSION = clerkScripts.NEXT_PUBLIC_CLERK_UI_VERSION;

const nextConfig: NextConfig = {
  // Also emits .next/standalone, for the build-output image, the production path (Dockerfile, ASVS 13.4.1). next start
  // still serves the build, with a warning that standalone output wants server.js.
  output: "standalone",
  // E2E builds into .next-e2e (playwright.config.ts), baked with the test stack's Convex URL, so the owner's next build
  // in .next keeps pointing at the dev Convex.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          // The fallback for responses proxy.ts never sees: static files (.js, .css, .ico) and the HTML 404 Next serves
          // for skipped paths that don't exist (/missing.js). On every proxied response, Clerk's
          // nonce CSP replaces this header (not added beside it), so script-src 'none' never reaches an app page (3.4.3).
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'none'" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
          // ASVS 3.4.1; browsers ignore it over plain http, so it's a no-op on localhost.
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
      {
        // Signed-in pages must never be cached (ASVS 14.3.2); proxy.ts sets it too.
        source: "/(tools|listings|requests|incoming|admin)(.*)",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
