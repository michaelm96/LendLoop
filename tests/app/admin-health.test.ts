// @vitest-environment node
// F-13 on the admin page itself: the counts go through countLabel (1001 rows read shows "1000+"), and every event field
// renders as text, never HTML (R37). Server-rendered with the Convex hooks stubbed: no backend, no browser.
import { getFunctionName } from "convex/server";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AutomationHealthDto } from "../../convex/lib/dto";

const h = vi.hoisted(() => ({ health: undefined as unknown }));
vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0]) =>
    getFunctionName(ref) === "users:me" ? { displayName: "Ada", role: "admin", trustedLender: false, todayUtc: "2026-12-10" } : h.health,
  usePaginatedQuery: () => ({ results: [], status: "Exhausted", loadMore: () => {} }),
  useMutation: () => async () => ({ ok: true, data: null }),
}));
// The page's other imports reach Clerk; nothing here calls them.
vi.mock("../../app/(signed-in)/admin/actions", () => ({ suspendUserAction: vi.fn(), unsuspendUserAction: vi.fn(), retryClerkBanAction: vi.fn() }));
vi.mock("../../components/EnsureUser", () => ({ useMarkSuspended: () => () => {} }));

import AdminPage from "../../app/(signed-in)/admin/page";

function render(health: AutomationHealthDto | undefined) {
  h.health = health;
  return renderToString(createElement(AdminPage));
}
const countOf = (html: string, label: string) => new RegExp(`${label}</dt><dd>([^<]*)</dd>`).exec(html)?.[1];
const LOAN = "k57loanaaaa" as AutomationHealthDto["recent"][number]["loanId"];

describe("admin page: Automation health (F-13)", () => {
  it("shows a loading status until the query answers", () => {
    const html = render(undefined);
    expect(html).toContain("Automation health");
    expect(html).toContain('<p role="status">Loading…</p>');
  });

  it("counts through countLabel: 1001 (the query's cap) shows 1000+, 1000 shows 1000, 0 shows 0", () => {
    const a = render({ pending: 1001, dead: 1000, recent: [] });
    expect([countOf(a, "Pending notifications"), countOf(a, "Dead notifications")]).toEqual(["1000+", "1000"]);
    const b = render({ pending: 0, dead: 1001, recent: [] });
    expect([countOf(b, "Pending notifications"), countOf(b, "Dead notifications")]).toEqual(["0", "1000+"]);
    expect(b).toContain("No recent automation failures.");
  });

  it("renders each event as text: markup in a detail is escaped, never parsed; a loan-less event shows a dash; times are UTC", () => {
    const html = render({
      pending: 0,
      dead: 0,
      recent: [
        { kind: "n8n_error", at: Date.UTC(2026, 11, 10, 12, 0, 5), detail: '<img src=x onerror="alert(1)"><b>bold</b>' },
        { kind: "notification_dead", at: Date.UTC(2026, 11, 9, 23, 59, 59), loanId: LOAN, detail: "attempts=6 lastError=http_401" },
      ],
    });
    expect(html).toContain("Recent automation failures, newest first");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    const cells = [...html.matchAll(/<tr><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><td>/g)].map((m) => [m[1], m[2], m[3]]);
    expect(cells).toEqual([
      ["2026-12-10 12:00:05", "n8n_error", "—"],
      ["2026-12-09 23:59:59", "notification_dead", LOAN],
    ]);
  });
});
