"use client";
import { GENERIC_ERROR } from "../lib/errorMessages";
import { btn } from "../lib/ui";

// Last-resort boundary: a fixed message only, never error.message (ASVS 16.5.1, 16.5.4).
export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto max-w-3xl space-y-3 p-4">
      <p role="alert">{GENERIC_ERROR}</p>
      <button type="button" className={btn} onClick={() => retry()}>
        Try again
      </button>
    </main>
  );
}
