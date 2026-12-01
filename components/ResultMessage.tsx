"use client";
import { useRef, useState, type ReactNode } from "react";
import { errorMessage } from "../lib/errorMessages";
import { useMarkSuspended } from "./EnsureUser";

// action: the Convex function called, for its own wording of a code (lib/errorMessages.ts).
export type Outcome = { ok: true; text: string } | { ok: false; code?: string; action?: string } | null;

// Always mounted, so screen readers announce each change of its text (aria-live="polite").
export function ResultMessage({ outcome, children }: { outcome: Outcome; children?: ReactNode }) {
  return (
    <p role="status" aria-live="polite" className={outcome?.ok === false ? "text-red-700 dark:text-red-400" : "text-green-800 dark:text-green-400"}>
      {outcome ? (outcome.ok ? outcome.text : errorMessage(outcome.code, outcome.action)) : null}
      {children}
    </p>
  );
}

type Res = { ok: boolean; code?: string };

// Every action button goes through this: disabled while pending (the double-submit guard), a thrown error becomes
// the generic message, and ACCOUNT_SUSPENDED swaps the whole signed-in view for the suspended screen.
export function useSubmit() {
  const markSuspended = useMarkSuspended();
  const busy = useRef(false); // blocks a second call before the disabled state renders
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  async function submit<R extends Res>(call: () => Promise<R>, okText: string | ((r: R) => string), action?: string): Promise<R | null> {
    if (busy.current) return null;
    busy.current = true;
    setPending(true);
    try {
      const r = await call();
      if (r.code === "ACCOUNT_SUSPENDED") markSuspended();
      setOutcome(r.ok ? { ok: true, text: typeof okText === "string" ? okText : okText(r) } : { ok: false, code: r.code, action });
      return r;
    } catch {
      setOutcome({ ok: false });
      return null;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return { pending, outcome, setOutcome, submit };
}
