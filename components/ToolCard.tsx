import type { ReactNode } from "react";
import type { ToolCardDto } from "../convex/lib/dto";
import { availabilityLabel, CATEGORY_LABEL, CONDITION_LABEL } from "../lib/labels";
import { badge } from "../lib/ui";

const AVAILABILITY_STYLE = {
  available: "bg-green-100 text-green-900",
  on_loan: "bg-amber-100 text-amber-900",
  overdue: "bg-red-100 text-red-900",
} as const;

export function TrustedBadge() {
  return <span className={`${badge} bg-blue-100 text-blue-900`}>Trusted Lender</span>;
}

// Text is rendered as React text nodes only, so names and descriptions can't inject markup.
export default function ToolCard({ tool, children }: { tool: ToolCardDto; children?: ReactNode }) {
  return (
    <article aria-labelledby={`tool-${tool.id}`} className="space-y-2 rounded border border-neutral-300 p-4 dark:border-neutral-700">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`tool-${tool.id}`} className="font-semibold">
          {tool.name}
        </h3>
        <span className={`${badge} ${AVAILABILITY_STYLE[tool.availability.state]}`}>{availabilityLabel(tool.availability)}</span>
      </div>
      <p className="text-sm">
        {CATEGORY_LABEL[tool.category]} · Condition: {CONDITION_LABEL[tool.condition]}
      </p>
      <p className="whitespace-pre-line text-sm">{tool.description}</p>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        Lender: {tool.isMine ? "You" : tool.owner.displayName}
        {tool.owner.trustedLender && <TrustedBadge />}
      </p>
      {children}
    </article>
  );
}
