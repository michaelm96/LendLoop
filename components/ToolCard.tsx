import type { ReactNode } from "react";
import type { ToolCardDto } from "../convex/lib/dto";
import { availabilityLabel, CATEGORY_LABEL, CONDITION_LABEL } from "../lib/labels";
import { badge, card, muted } from "../lib/ui";

const AVAILABILITY_STYLE = {
  available: "bg-green-50 text-green-800 dark:bg-green-950 dark:text-green-300",
  on_loan: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  overdue: "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-300",
} as const;

export function TrustedBadge() {
  return <span className={`${badge} bg-accent-50 text-accent-700 dark:bg-accent-950 dark:text-accent-300`}>Trusted Lender</span>;
}

// Text is rendered as React text nodes only, so names and descriptions can't inject markup.
export default function ToolCard({ tool, children }: { tool: ToolCardDto; children?: ReactNode }) {
  return (
    <article aria-labelledby={`tool-${tool.id}`} className={`${card} flex h-full min-w-0 flex-col gap-3`}>
      <div className="flex items-start justify-between gap-3">
        <h3 id={`tool-${tool.id}`} className="min-w-0 font-medium wrap-anywhere">
          {tool.name}
        </h3>
        <span className={`${badge} mt-0.5 shrink-0 ${AVAILABILITY_STYLE[tool.availability.state]}`}>{availabilityLabel(tool.availability)}</span>
      </div>
      <p className={muted}>
        {CATEGORY_LABEL[tool.category]} · Condition: {CONDITION_LABEL[tool.condition]}
      </p>
      <p className="text-sm whitespace-pre-line wrap-anywhere">{tool.description}</p>
      <p className={`${muted} flex flex-wrap items-center gap-2`}>
        <span className="min-w-0 wrap-anywhere">Lender: {tool.isMine ? "You" : tool.owner.displayName}</span>
        {tool.owner.trustedLender && <TrustedBadge />}
      </p>
      {children && <div className="mt-auto border-t border-neutral-200 pt-4 dark:border-neutral-800">{children}</div>}
    </article>
  );
}
