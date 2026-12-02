"use client";
import { useMutation } from "convex/react";
import { useId, useState, type FormEvent } from "react";
import { api } from "../convex/_generated/api";
import { CATEGORIES, CONDITIONS, LIMITS, type Category, type Condition } from "../convex/lib/domain";
import type { ToolCardDto } from "../convex/lib/dto";
import type { Result } from "../convex/lib/errors";
import { cleanText, hasLink } from "../convex/lib/validation";
import { CATEGORY_LABEL, CONDITION_LABEL } from "../lib/labels";
import { btn, btnPrimary, field } from "../lib/ui";
import { ResultMessage, useSubmit } from "./ResultMessage";

type Values = { name: string; category: Category; condition: Condition; description: string };
const EMPTY: Values = { name: "", category: "power_tools", condition: "good", description: "" };

// The server's own rules (convex/lib/validation.ts), run first so the offending field can be highlighted.
// The server still decides.
function passes(s: string, max: number, multiline: boolean): boolean {
  try {
    cleanText(s, { min: 1, max, multiline });
    return true;
  } catch {
    return false;
  }
}

// Which fields the server would refuse. A name with a web address is refused (R45), so the name is highlighted and its
// hint says why; a description may hold one (it is never mailed).
export function badFields(v: { name: string; description: string }): { name: boolean; description: boolean } {
  return { name: !passes(v.name, LIMITS.nameMax, false) || hasLink(v.name), description: !passes(v.description, LIMITS.descriptionMax, true) };
}

// Create when `tool` is absent; edit it otherwise. onSaved lets the caller close the form and announce the result.
export default function ToolForm({ tool, onSaved, onCancel }: { tool?: ToolCardDto; onSaved?: (text: string) => void; onCancel?: () => void }) {
  const create = useMutation(api.tools.create);
  const update = useMutation(api.tools.update);
  const { pending, outcome, setOutcome, submit } = useSubmit();
  const [v, setV] = useState<Values>(tool ? { name: tool.name, category: tool.category, condition: tool.condition, description: tool.description } : EMPTY);
  const [invalid, setInvalid] = useState({ name: false, description: false });
  const id = useId();
  const set = (k: keyof Values) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value });

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const bad = badFields(v);
    setInvalid(bad);
    if (bad.name || bad.description) {
      setOutcome({ ok: false, code: "INVALID_INPUT" });
      return;
    }
    const text = tool ? "Changes saved." : "Listing added.";
    const r = await submit<Result<unknown>>(() => (tool ? update({ toolId: tool.id, ...v }) : create(v)), text);
    if (r?.ok) {
      if (!tool) setV(EMPTY);
      onSaved?.(text);
    } else if (r?.code === "INVALID_INPUT") setInvalid({ name: true, description: true });
  }

  return (
    <form onSubmit={onSubmit} aria-label={tool ? `Edit ${tool.name}` : "Add a listing"} className="space-y-3">
      <div>
        <label htmlFor={`${id}-name`} className="block text-sm font-medium">
          Name
        </label>
        <input id={`${id}-name`} required autoFocus={!!tool} value={v.name} onChange={set("name")} aria-invalid={invalid.name} aria-describedby={`${id}-name-hint`} className={field} />
        <p id={`${id}-name-hint`} className="text-xs">
          Up to {LIMITS.nameMax} characters. Web addresses aren&apos;t allowed in tool names.
        </p>
      </div>
      <div className="flex flex-wrap gap-4">
        <div>
          <label htmlFor={`${id}-category`} className="block text-sm font-medium">
            Category
          </label>
          <select id={`${id}-category`} value={v.category} onChange={set("category")} className={field}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-condition`} className="block text-sm font-medium">
            Condition
          </label>
          <select id={`${id}-condition`} value={v.condition} onChange={set("condition")} className={field}>
            {CONDITIONS.map((c) => (
              <option key={c} value={c}>
                {CONDITION_LABEL[c]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-description`} className="block text-sm font-medium">
          Description
        </label>
        <textarea
          id={`${id}-description`}
          required
          rows={3}
          value={v.description}
          onChange={set("description")}
          aria-invalid={invalid.description}
          aria-describedby={`${id}-description-hint`}
          className={field}
        />
        <p id={`${id}-description-hint`} className="text-xs">
          Up to {LIMITS.descriptionMax} characters.
        </p>
      </div>
      <div className="flex gap-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {tool ? "Save changes" : "Add listing"}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className={btn}>
            Cancel
          </button>
        )}
      </div>
      <ResultMessage outcome={outcome} />
    </form>
  );
}
