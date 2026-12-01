"use client";
import { usePaginatedQuery, useQuery } from "convex/react";
import LoanRow from "../../../components/LoanRow";
import Paged, { PAGE_SIZE } from "../../../components/Paged";
import { api } from "../../../convex/_generated/api";

export default function IncomingPage() {
  const me = useQuery(api.users.me);
  const { results, status, loadMore } = usePaginatedQuery(api.loans.incoming, {}, { initialNumItems: PAGE_SIZE });
  return (
    <>
      <h1 className="text-2xl font-bold">Incoming requests</h1>
      {me === undefined ? (
        <p role="status">Loading…</p>
      ) : (
        <Paged status={status} count={results.length} empty="No one has requested your tools yet." loadMore={loadMore}>
          <ul className="space-y-3">
            {results.map((l) => (
              <LoanRow key={l.id} loan={l} as="lender" today={me.todayUtc} />
            ))}
          </ul>
        </Paged>
      )}
    </>
  );
}
