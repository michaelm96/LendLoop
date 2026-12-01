"use client";
import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { ResultMessage, useSubmit } from "../../../components/ResultMessage";
import ToolCard from "../../../components/ToolCard";
import ToolForm from "../../../components/ToolForm";
import { api } from "../../../convex/_generated/api";
import type { ToolCardDto } from "../../../convex/lib/dto";
import { btn } from "../../../lib/ui";

function ListingRow({ tool, pending, onDelete, onSaved }: { tool: ToolCardDto; pending: boolean; onDelete: () => void; onSaved: (text: string) => void }) {
  const [mode, setMode] = useState<"view" | "edit" | "confirm">("view");
  const sr = <span className="sr-only"> {tool.name}</span>;
  return (
    <ToolCard tool={tool}>
      {mode === "edit" && (
        <ToolForm
          tool={tool}
          onCancel={() => setMode("view")}
          onSaved={(text) => {
            setMode("view");
            onSaved(text);
          }}
        />
      )}
      {mode === "confirm" && (
        <div className="space-y-2">
          <p className="text-sm">Delete this listing? A tool with a pending request or an active loan can&apos;t be deleted.</p>
          <div className="flex gap-2">
            <button type="button" disabled={pending} className={btn} onClick={onDelete}>
              Confirm delete{sr}
            </button>
            <button type="button" autoFocus className={btn} onClick={() => setMode("view")}>
              Keep{sr}
            </button>
          </div>
        </div>
      )}
      {mode === "view" && (
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={() => setMode("edit")}>
            Edit{sr}
          </button>
          <button type="button" className={btn} onClick={() => setMode("confirm")}>
            Delete{sr}
          </button>
        </div>
      )}
    </ToolCard>
  );
}

export default function MyListingsPage() {
  const tools = useQuery(api.tools.mine);
  const remove = useMutation(api.tools.remove);
  // Page level: a deleted listing's card unmounts, so its own live region couldn't announce the result.
  const { pending, outcome, setOutcome, submit } = useSubmit();

  return (
    <>
      <h1 className="text-2xl font-bold">My listings</h1>
      <section aria-labelledby="add-listing" className="space-y-2 rounded border border-neutral-300 p-4 dark:border-neutral-700">
        <h2 id="add-listing" className="text-lg font-semibold">
          Add a listing
        </h2>
        <ToolForm />
      </section>
      <section aria-labelledby="your-listings" className="space-y-3">
        <h2 id="your-listings" className="text-lg font-semibold">
          Your listings
        </h2>
        <ResultMessage outcome={outcome} />
        {tools === undefined ? (
          <p role="status">Loading…</p>
        ) : tools.length === 0 ? (
          <p>You haven&apos;t listed any tools yet.</p>
        ) : (
          <ul className="space-y-3">
            {tools.map((t) => (
              <li key={t.id}>
                <ListingRow
                  tool={t}
                  pending={pending}
                  onDelete={() => submit(() => remove({ toolId: t.id }), `Deleted ${t.name}.`, "tools.remove")}
                  onSaved={(text) => setOutcome({ ok: true, text })}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
