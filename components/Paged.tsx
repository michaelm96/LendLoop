"use client";
import type { ReactNode } from "react";
import { btn, emptyState, muted } from "../lib/ui";

export const PAGE_SIZE = 20;

// The loading, empty and "Load more" states shared by every paginated list (convex usePaginatedQuery).
export default function Paged({
  status,
  count,
  empty,
  loadMore,
  children,
}: {
  status: "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
  count: number;
  empty: string;
  loadMore: (n: number) => void;
  children: ReactNode;
}) {
  if (status === "LoadingFirstPage")
    return (
      <p role="status" className={muted}>
        Loading…
      </p>
    );
  return (
    <>
      {count === 0 && status === "Exhausted" ? <p className={emptyState}>{empty}</p> : children}
      {status !== "Exhausted" && (
        <div className="flex justify-center">
          <button type="button" className={btn} disabled={status === "LoadingMore"} onClick={() => loadMore(PAGE_SIZE)}>
            Load more
          </button>
        </div>
      )}
    </>
  );
}
