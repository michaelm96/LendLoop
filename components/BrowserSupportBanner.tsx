"use client";
import { useSyncExternalStore } from "react";

const never = () => () => {};

// ASVS 3.7.5, as docs/security/browser-features.md states: a browser that may not enforce the nonce CSP's
// 'strict-dynamic' gets a warning. structuredClone stands in for 'strict-dynamic', which no page can test for: in each
// engine it arrived with or after it (MDN). The server and hydration render nothing; the check runs in the browser.
const unsupported = () => !("SecurityPolicyViolationEvent" in window) || !("structuredClone" in window);

export function BrowserSupportBanner() {
  if (!useSyncExternalStore(never, unsupported, () => false)) return null;
  return (
    <p role="status" className="border-b-2 border-current p-2 text-center font-medium">
      This browser is missing security features LendLoop relies on. Please use a current version of Chrome, Edge, Firefox
      or Safari.
    </p>
  );
}
