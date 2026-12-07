import type { Metadata } from "next";
import { ClerkProvider } from "@clerk/nextjs";
import type { ReactNode } from "react";
import { BrowserSupportBanner } from "../components/BrowserSupportBanner";
import SessionEndWatcher from "../components/SessionEndWatcher";
import ConvexClientProvider from "./ConvexClientProvider";
import "./globals.css";

export const metadata: Metadata = { title: "LendLoop", description: "Neighbourhood tool lending" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <ClerkProvider
      // Renders Clerk's script tags on the server with this response's CSP nonce (proxy.ts).
      dynamic
      // Session tasks: send a pending `setup-mfa` session to the MFA setup UI. https://clerk.com/docs/guides/configure/session-tasks
      taskUrls={{ "setup-mfa": "/session-tasks/setup-mfa" }}
      // Clerk's own sign-outs (the MFA setup screen's link) land on /signed-out, a full page load that clears client
      // storage (ASVS 14.3.1). The app's Sign out control navigates there itself (components/SignOut.tsx, leaveSession).
      afterSignOutUrl="/signed-out"
      // No router.refresh() after a session change. On a session end, that refresh's RSC fetch fails on the proxy's
      // cross-origin redirect to Clerk's sign-in, and Next's fallback navigation then cancels SessionEndWatcher's
      // /signed-out load: seen 2026-12-07 in Firefox and WebKit (tests/e2e/signout.spec.ts). Every sign-in and sign-out
      // here ends in a navigation of its own, so nothing needs the refresh. Internal to Clerk and left out of the server
      // ClerkProvider's type, but forwarded to the client one (@clerk/nextjs 7.10.11): recheck on every Clerk upgrade.
      // @ts-expect-error see above
      __internal_invokeMiddlewareOnAuthStateChange={false}
    >
      <html lang="en">
        <body>
          {/* Any other session end (another tab, a ban, an expiry) goes to /signed-out too. */}
          <SessionEndWatcher />
          <BrowserSupportBanner />
          <ConvexClientProvider>{children}</ConvexClientProvider>
        </body>
      </html>
    </ClerkProvider>
  );
}
