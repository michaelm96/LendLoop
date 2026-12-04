import Link from "next/link";
import type { ReactNode } from "react";
import { pageWidth } from "../lib/ui";

// The app's top bar, signed in and out: the wordmark, then `children` (the nav), then `account` in one flex group at
// the end. From sm it is one row. Below sm the nav's own classes push it onto a second row, where the account group
// ends that row (it moves to the first row, beside the wordmark, when there is no nav). DOM order is visual order at
// every width, so focus follows the layout; no menu script.
export default function TopBar({ account, children }: { account: ReactNode; children?: ReactNode }) {
  return (
    <header className="border-b border-neutral-200 dark:border-neutral-800">
      <div className={`${pageWidth} flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-3 sm:gap-x-8`}>
        <Link href="/" className="text-lg font-semibold tracking-tight">
          LendLoop
        </Link>
        {children}
        <div className="ml-auto flex items-center gap-3">{account}</div>
      </div>
    </header>
  );
}
