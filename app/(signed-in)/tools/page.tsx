"use client";
import { usePaginatedQuery, useQuery } from "convex/react";
import { useState } from "react";
import Paged, { PAGE_SIZE } from "../../../components/Paged";
import RequestForm from "../../../components/RequestForm";
import ToolCard from "../../../components/ToolCard";
import { api } from "../../../convex/_generated/api";
import { CATEGORIES, type Category } from "../../../convex/lib/domain";
import { CATEGORY_LABEL } from "../../../lib/labels";
import { field } from "../../../lib/ui";

export default function BrowsePage() {
  const me = useQuery(api.users.me);
  const [category, setCategory] = useState<Category | "">("");
  const { results, status, loadMore } = usePaginatedQuery(api.tools.browse, category ? { category } : {}, { initialNumItems: PAGE_SIZE });

  return (
    <>
      <h1 className="text-2xl font-bold">Browse tools</h1>
      <div className="max-w-xs">
        <label htmlFor="category" className="block text-sm font-medium">
          Category
        </label>
        <select id="category" value={category} onChange={(e) => setCategory(e.target.value as Category | "")} className={field}>
          <option value="">All categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_LABEL[c]}
            </option>
          ))}
        </select>
      </div>
      <Paged status={status} count={results.length} empty="No tools listed here yet." loadMore={loadMore}>
        <ul className="space-y-3">
          {results.map((t) => (
            <li key={t.id}>
              <ToolCard tool={t}>
                {t.isMine ? (
                  <p className="text-sm">This is your listing.</p>
                ) : (
                  me && <RequestForm toolId={t.id} toolName={t.name} today={me.todayUtc} />
                )}
              </ToolCard>
            </li>
          ))}
        </ul>
      </Paged>
    </>
  );
}
