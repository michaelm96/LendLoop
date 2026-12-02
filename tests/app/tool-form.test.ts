// @vitest-environment node
// R45 on the listing form: the name field says web addresses aren't allowed, and that hint is the name input's
// description, so it is read out with the field. Server-rendered with the Convex hooks stubbed: no backend, no browser.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("convex/react", () => ({ useMutation: () => async () => ({ ok: true, data: null }) }));
vi.mock("../../components/EnsureUser", () => ({ useMarkSuspended: () => () => {} }));

import ToolForm from "../../components/ToolForm";

describe("ToolForm: no web addresses in tool names (R45)", () => {
  it("the name hint says so, and it describes the name input", () => {
    const html = renderToString(createElement(ToolForm)).replace(/<!-- -->/g, "");
    const hint = /<p id="([^"]+)" class="text-xs">Up to 80 characters\. Web addresses aren&#x27;t allowed in tool names\.<\/p>/.exec(html);
    expect(hint).not.toBeNull();
    expect(html).toMatch(new RegExp(`<input id="[^"]+-name"[^>]*aria-describedby="${hint![1]}"`));
  });
});
