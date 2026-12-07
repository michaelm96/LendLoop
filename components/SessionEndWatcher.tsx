"use client";
// Clears client storage when this tab's session ends at Clerk (ASVS 14.3.1): a sign-out here or in another tab, a ban or
// a revocation that the next token refresh finds, an expiry, or an end while no tab was open (cleared on the next load).
// Not a session ended at Convex only (an operator suspension, the open-session cap, an admin suspension whose Clerk ban
// failed): Clerk stays signed in, so nothing here fires and the tab keeps its storage (Layer 4 PR 2). leaveSession does
// the clearing in our own code, then loads /signed-out, whose Clear-Site-Data and full page load are the second layer:
// on 2026-12-07 WebKit kept localStorage through a /signed-out load more than once (1 of 4 diagnostic runs against the
// image, and once in the image E2E).
// It fires on a change from signed in to signed out, and on a load that finds the marker of a session this tab never
// saw: signed out (that session ended with no tab open), or signed in as another session. Never on a first load in a
// browser that was never signed in. A pending session (MFA setup) counts as signed in, but gets no marker.
import { useAuth } from "@clerk/nextjs";
import { useEffect, useRef } from "react";

// The signed-in session's id, kept in localStorage while signed in.
export const SIGNED_IN_MARKER = "lendloop-session";

const clearStorage = () => {
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    // storage blocked: nothing of ours is in it
  }
};

let leaving = false;

// Every session end this tab sees comes here (this watcher and components/SignOut.tsx), once per page: a second /signed-out
// navigation would cancel the first. Clerk's sign-out has finished by now, so it needs nothing that is cleared.
export async function leaveSession(): Promise<void> {
  if (leaving) return;
  leaving = true;
  clearStorage(); // at once, in case another navigation unloads this page first
  try {
    await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
  } catch {
    // no Cache Storage here (insecure context): Clear-Site-Data's "cache" is the only layer
  }
  clearStorage(); // again, after anything Clerk wrote back while the caches went
  window.location.replace("/signed-out");
}

function marker(set?: string): string | null {
  try {
    if (set !== undefined) localStorage.setItem(SIGNED_IN_MARKER, set);
    return localStorage.getItem(SIGNED_IN_MARKER);
  } catch {
    return null; // storage blocked: nothing of ours is in it
  }
}

export default function SessionEndWatcher() {
  // A pending session counts as signed in here, so its end is caught too, but only if Clerk's own navigation (its
  // afterSignOutUrl, from the MFA setup screen's link) hasn't unloaded the page first. Untested.
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  // The marker follows active sessions only: with a pending session's marker, the MFA setup page sent itself to
  // /signed-out on load (seen 2026-12-07).
  const { isSignedIn: isActive, sessionId } = useAuth();
  const wasSignedIn = useRef(false);
  useEffect(() => {
    if (isSignedIn === undefined) return; // Clerk still loading
    const seen = marker();
    if (isActive) {
      if (seen !== null && seen !== sessionId) void leaveSession(); // another session's data is here
      else if (sessionId) marker(sessionId);
    } else if (!isSignedIn && (wasSignedIn.current || seen !== null) && window.location.pathname !== "/signed-out") void leaveSession();
    wasSignedIn.current = isSignedIn;
  }, [isSignedIn, isActive, sessionId]);
  return null;
}
