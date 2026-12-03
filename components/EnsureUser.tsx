"use client";
// Provisions the caller's users row (users.ensure) before any child query runs: getCaller answers NOT_PROVISIONED
// for a new or anonymized user until ensure has run. ensure doesn't check suspension, so a suspension shows up later,
// as ACCOUNT_SUSPENDED from a query (caught by the boundary below) or a mutation result (reported through context).
import { SignInButton, SignOutButton, useAuth } from "@clerk/nextjs";
import { useConvexAuth, useMutation } from "convex/react";
import { catchError, type ErrorInfo } from "next/error";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "../convex/_generated/api";
import type { Result } from "../convex/lib/errors";
import { codeOf, errorMessage } from "../lib/errorMessages";
import { btn } from "../lib/ui";

type Outcome = "ok" | string | undefined; // "ok", an error code, or undefined for an unexpected throw
type Ctx = { markSuspended: () => void; retry: () => void };

const EnsureContext = createContext<Ctx>({ markSuspended: () => {}, retry: () => {} });
export const useMarkSuspended = () => useContext(EnsureContext).markSuspended;

// One ensure call per Clerk session per tab, even across remounts and StrictMode's double effects.
const ensureCalls = new Map<string, Promise<Outcome>>();

// RATE_LIMITED is not fatal (R52): the first ensure of any window passes, so a subject over the limit already has its
// users row, and the limit still bounds the writes. Every other refusal shows its panel.
export function ensureOutcome(r: Result<null>): Outcome {
  return r.ok || r.code === "RATE_LIMITED" ? "ok" : r.code;
}

function Panel({ children }: { children: ReactNode }) {
  return (
    <main>
      <div role="alert" className="space-y-3">
        {children}
      </div>
    </main>
  );
}

function Suspended() {
  return (
    <Panel>
      <p>{errorMessage("ACCOUNT_SUSPENDED")}</p>
      {/* SignOutButton defaults redirectUrl to "/", ignoring the provider's afterSignOutUrl, so name it here too. */}
      <SignOutButton redirectUrl="/signed-out">
        <button className={btn}>Sign out</button>
      </SignOutButton>
    </Panel>
  );
}

function Problem({ code }: { code: string | undefined }) {
  const { retry } = useContext(EnsureContext);
  if (code === "ACCOUNT_SUSPENDED") return <Suspended />;
  return (
    <Panel>
      <p>{errorMessage(code)}</p>
      {code === "UNAUTHENTICATED" ? (
        <SignInButton>
          <button className={btn}>Sign in</button>
        </SignInButton>
      ) : (
        <button className={btn} onClick={retry}>
          Try again
        </button>
      )}
    </Panel>
  );
}

// A query that denies throws ConvexError({ code }) during render; show its fixed message, never the error's text.
const QueryBoundary = catchError((_props: object, { error }: ErrorInfo) => <Problem code={codeOf(error)} />);

export default function EnsureUser({ children }: { children: ReactNode }) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const { sessionId } = useAuth();
  const ensure = useMutation(api.users.ensure);
  const [result, setResult] = useState<{ sessionId: string; outcome: Outcome }>();
  const [suspended, setSuspended] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isAuthenticated || !sessionId) return;
    let call = ensureCalls.get(sessionId);
    if (!call) {
      call = ensure().then(ensureOutcome, () => undefined);
      ensureCalls.set(sessionId, call);
    }
    let live = true;
    void call.then((outcome) => live && setResult({ sessionId, outcome }));
    return () => {
      live = false;
    };
  }, [isAuthenticated, sessionId, ensure, attempt]);

  const retry = useCallback(() => {
    if (sessionId) ensureCalls.delete(sessionId);
    setResult(undefined); // unmounts the boundary, so its error state resets too
    setAttempt((a) => a + 1);
  }, [sessionId]);
  const markSuspended = useCallback(() => setSuspended(true), []);

  let body: ReactNode;
  if (suspended) body = <Suspended />;
  else if (!isLoading && !isAuthenticated) body = <Problem code="UNAUTHENTICATED" />;
  else if (!result || result.sessionId !== sessionId) {
    body = (
      <main>
        <p role="status">Loading…</p>
      </main>
    );
  } else if (result.outcome !== "ok") body = <Problem code={result.outcome} />;
  else body = <QueryBoundary>{children}</QueryBoundary>;

  return <EnsureContext.Provider value={{ markSuspended, retry }}>{body}</EnsureContext.Provider>;
}
