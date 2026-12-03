"use client";
import { useSyncExternalStore } from "react";

const never = () => () => {};

// ASVS 3.7.5, as docs/security/browser-features.md states: a browser without CSP violation events predates the nonce
// CSP LendLoop relies on, so it gets a warning. The server and hydration render nothing; the check runs in the browser.
export function BrowserSupportBanner() {
  const unsupported = useSyncExternalStore(never, () => !("SecurityPolicyViolationEvent" in window), () => false);
  if (!unsupported) return null;
  return (
    <p role="status" className="border-b-2 border-current p-2 text-center font-medium">
      This browser is missing security features LendLoop relies on. Please use a current version of Chrome, Edge, Firefox
      or Safari.
    </p>
  );
}
