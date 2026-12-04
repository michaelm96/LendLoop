import Link from "next/link";
import type { ReactNode } from "react";
import { pageWidth } from "../lib/ui";

// The app's top bar, signed in and out: the wordmark, then `children` (the nav), then `account` in one flex group on
// the right. On narrow screens the nav wraps under the wordmark (its own classes), with no menu script.
export default function TopBar({ account, children }: { account: ReactNode; children?: ReactNode }) {
  return (
    <header className="border-b border-neutral-200 dark:border-neutral-800">
      <div className={`${pageWidth} flex min-h-16 flex-wrap items-center gap-x-8 gap-y-2 py-3`}>
        <Link href="/" className="text-lg font-semibold tracking-tight">
          LendLoop
        </Link>
        {children}
        <div className="ml-auto flex items-center gap-3">{account}</div>
      </div>
    </header>
  );
}
