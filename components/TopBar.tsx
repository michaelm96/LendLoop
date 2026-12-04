import Link from "next/link";
import type { ReactNode } from "react";
import { pageWidth } from "../lib/ui";

// The app's top bar, signed in and out: the wordmark, `account` in one flex group on the right, then `children` (the
// nav). Below sm the nav wraps onto its own row under the wordmark (its own classes), with no menu script; from sm the
// account group moves to the end of the row. The DOM order is the phone's visual order, so focus follows it there;
// from sm the account group is focused before the nav, though shown after it.
export default function TopBar({ account, children }: { account: ReactNode; children?: ReactNode }) {
  return (
    <header className="border-b border-neutral-200 dark:border-neutral-800">
      <div className={`${pageWidth} flex min-h-16 flex-wrap items-center gap-x-8 gap-y-2 py-3`}>
        <Link href="/" className="text-lg font-semibold tracking-tight">
          LendLoop
        </Link>
        <div className="ml-auto flex items-center gap-3 sm:order-last">{account}</div>
        {children}
      </div>
    </header>
  );
}
