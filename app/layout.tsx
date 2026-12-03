import type { Metadata } from "next";
import { ClerkProvider } from "@clerk/nextjs";
import type { ReactNode } from "react";
import { BrowserSupportBanner } from "../components/BrowserSupportBanner";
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
      // Sign-outs land on /signed-out, a full page load that clears client storage (ASVS 14.3.1). SignOutButton doesn't
      // read this default (components/EnsureUser.tsx).
      afterSignOutUrl="/signed-out"
    >
      <html lang="en">
        <body>
          <BrowserSupportBanner />
          <ConvexClientProvider>{children}</ConvexClientProvider>
        </body>
      </html>
    </ClerkProvider>
  );
}
