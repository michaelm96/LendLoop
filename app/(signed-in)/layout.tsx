"use client";
import { UserButton } from "@clerk/nextjs";
import { useQuery } from "convex/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import EnsureUser from "../../components/EnsureUser";
import { api } from "../../convex/_generated/api";

const LINKS = [
  ["/tools", "Browse"],
  ["/listings", "My listings"],
  ["/requests", "My requests"],
  ["/incoming", "Incoming"],
] as const;

// Inside EnsureUser, so users.me runs only after users.ensure. The Admin link is UX only; Convex enforces the role.
function Nav() {
  const me = useQuery(api.users.me);
  const pathname = usePathname();
  const links = me?.role === "admin" ? [...LINKS, ["/admin", "Admin"] as const] : LINKS;
  return (
    <nav aria-label="Main">
      <ul className="flex flex-wrap gap-4">
        {links.map(([href, label]) => (
          <li key={href}>
            <Link href={href} aria-current={pathname.startsWith(href) ? "page" : undefined} className="underline-offset-4 hover:underline aria-[current=page]:font-semibold aria-[current=page]:underline">
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4">
      {/* Outside EnsureUser: sign-out stays reachable on every page, even while suspended or erroring (ASVS 7.4.4). */}
      <header className="flex items-center justify-between">
        <Link href="/" className="text-xl font-bold">
          LendLoop
        </Link>
        <UserButton />
      </header>
      <EnsureUser>
        <Nav />
        <main className="space-y-4">{children}</main>
      </EnsureUser>
    </div>
  );
}
