"use client";
import type { ReactNode } from "react";
import { btn } from "../lib/ui";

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
  if (status === "LoadingFirstPage") return <p role="status">Loading…</p>;
  return (
    <>
      {count === 0 && status === "Exhausted" ? <p>{empty}</p> : children}
      {status !== "Exhausted" && (
        <button type="button" className={btn} disabled={status === "LoadingMore"} onClick={() => loadMore(PAGE_SIZE)}>
          Load more
        </button>
      )}
    </>
  );
}
