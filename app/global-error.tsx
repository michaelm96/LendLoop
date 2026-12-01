"use client";
import { GENERIC_ERROR } from "../lib/errorMessages";
import { btn } from "../lib/ui";
import "./globals.css";

// Replaces the root layout when it fails: a fixed message only, never error.message (ASVS 16.5.1, 16.5.4).
export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>LendLoop</title>
        <main className="mx-auto max-w-3xl space-y-3 p-4">
          <p role="alert">{GENERIC_ERROR}</p>
          <button type="button" className={btn} onClick={() => retry()}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
