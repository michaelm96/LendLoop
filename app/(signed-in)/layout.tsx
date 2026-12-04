"use client";
import { UserButton } from "@clerk/nextjs";
import { useQuery } from "convex/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import EnsureUser from "../../components/EnsureUser";
import TopBar from "../../components/TopBar";
import { api } from "../../convex/_generated/api";
import { pageWidth } from "../../lib/ui";

const LINKS = [
  ["/tools", "Browse"],
  ["/listings", "My listings"],
  ["/requests", "My requests"],
  ["/incoming", "Incoming"],
] as const;

const navLink =
  "block rounded-md px-3 py-1.5 text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 aria-[current=page]:bg-accent-50 aria-[current=page]:text-accent-700 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100 dark:aria-[current=page]:bg-accent-950 dark:aria-[current=page]:text-accent-300";

// Inside EnsureUser, so users.me runs only after users.ensure. The Admin link is UX only; Convex enforces the role.
// A portal puts the nav in the top bar while it stays in EnsureUser's tree: its query errors still reach EnsureUser's
// boundary, and the nav goes whenever EnsureUser shows its loading or problem panel.
// Below sm its min width (the row less 4rem) is too wide to sit beside the wordmark, so it wraps to a second row, and
// leaves room at that row's end for the account control (up to 3rem, plus the 1rem gap).
function Nav({ slot }: { slot: HTMLElement | null }) {
  const me = useQuery(api.users.me);
  const pathname = usePathname();
  const links = me?.role === "admin" ? [...LINKS, ["/admin", "Admin"] as const] : LINKS;
  return (
    slot &&
    createPortal(
      <nav aria-label="Main" className="min-w-[calc(100%-4rem)] flex-1 sm:min-w-0 sm:flex-initial">
        <ul className="-mx-3 flex flex-wrap gap-1 sm:mx-0">
          {links.map(([href, label]) => (
            <li key={href}>
              <Link href={href} aria-current={pathname.startsWith(href) ? "page" : undefined} className={navLink}>
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>,
      slot,
    )
  );
}

export default function SignedInLayout({ children }: { children: ReactNode }) {
  const [navSlot, setNavSlot] = useState<HTMLElement | null>(null);
  return (
    <>
      {/* Outside EnsureUser: sign-out stays reachable on every page, even while suspended or erroring (ASVS 7.4.4).
          C5b's SignOut control goes next to UserButton, in the same group. */}
      <TopBar account={<UserButton />}>
        <div ref={setNavSlot} className="contents" />
      </TopBar>
      <div className={`${pageWidth} py-8`}>
        <EnsureUser>
          <Nav slot={navSlot} />
          <main className="space-y-6">{children}</main>
        </EnsureUser>
      </div>
    </>
  );
}
