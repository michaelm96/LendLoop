"use client";
// Clears client storage whenever this tab's session ends, however it ended (ASVS 14.3.1): a sign-out here or in another
// tab, a ban or a revocation that the next token refresh finds, an expiry. Clerk's state then goes from signed in to
// signed out, and this sends the tab to /signed-out, whose Clear-Site-Data and full page load drop what the signed-in
// pages left. A pending session (MFA setup) counts as signed in, so its sign-out link is covered too. Never on a first
// load while signed out: only a change from signed in.
import { useAuth } from "@clerk/nextjs";
import { useEffect, useRef } from "react";

export default function SessionEndWatcher() {
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const wasSignedIn = useRef(false);
  useEffect(() => {
    if (isSignedIn === undefined) return; // Clerk still loading
    if (wasSignedIn.current && !isSignedIn && window.location.pathname !== "/signed-out") window.location.replace("/signed-out");
    wasSignedIn.current = isSignedIn;
  }, [isSignedIn]);
  return null;
}
