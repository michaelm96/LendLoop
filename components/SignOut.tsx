"use client";
// The app's one sign-out control (ASVS 7.4.1). It ends this Clerk session at Convex first (users.endSession), so a
// token captured before sign-out is refused at once rather than until its exp, then signs out of Clerk and lands on
// /signed-out, which clears client storage (ASVS 14.3.1). If endSession fails it still signs out, and logs nothing
// client-side. UserButton's own sign-out items are hidden (app/(signed-in)/layout.tsx), so every sign-out comes here.
import { useClerk } from "@clerk/nextjs";
import { useMutation } from "convex/react";
import { useState } from "react";
import { api } from "../convex/_generated/api";
import { btn } from "../lib/ui";

export default function SignOut() {
  const endSession = useMutation(api.users.endSession);
  const { signOut } = useClerk();
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      await endSession();
    } catch {
      // Sign out regardless: Clerk still revokes the session, and its tokens expire within 60 s.
    }
    try {
      await signOut({ redirectUrl: "/signed-out" });
    } catch {
      setBusy(false); // let the user try again
    }
  }

  return (
    <button type="button" className={btn} disabled={busy} onClick={() => void run()}>
      Sign out
    </button>
  );
}
