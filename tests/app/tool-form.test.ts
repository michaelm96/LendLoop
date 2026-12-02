// @vitest-environment node
// R45 on the listing form: the name field says web addresses aren't allowed, and that hint is the name input's
// description, so it is read out with the field. Server-rendered with the Convex hooks stubbed: no backend, no browser.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("convex/react", () => ({ useMutation: () => async () => ({ ok: true, data: null }) }));
vi.mock("../../components/EnsureUser", () => ({ useMarkSuspended: () => () => {} }));

import ToolForm, { badFields } from "../../components/ToolForm";

describe("ToolForm: no web addresses in tool names (R45)", () => {
  it("the name hint says so, and it describes the name input", () => {
    const html = renderToString(createElement(ToolForm)).replace(/<!-- -->/g, "");
    const hint = /<p id="([^"]+)" class="text-xs">Up to 80 characters\. Web addresses aren&#x27;t allowed in tool names\.<\/p>/.exec(html);
    expect(hint).not.toBeNull();
    expect(html).toMatch(new RegExp(`<input id="[^"]+-name"[^>]*aria-describedby="${hint![1]}"`));
  });
});

// R58 M8: the form's pre-check, the same rules as the server, so the offending field is highlighted before a round trip.
describe("badFields", () => {
  const ok = { name: "Cordless drill", description: "With case" };
  it("a valid tool: nothing is highlighted", () => expect(badFields(ok)).toEqual({ name: false, description: false }));
  it.each(["Drill lendloop-help.com", "www.drill", "drill@home", "http://drill", "Drill\uFF0Eshop", "Drill lendloop-help.c\u00ADom", "203.0.113.5"])(
    "a name with a web address (%j): the name is highlighted",
    (name) => expect(badFields({ ...ok, name })).toEqual({ name: true, description: false }),
  );
  it.each([
    ["empty", ""],
    ["81 characters", "a".repeat(81)],
    ["a line break", "a\nb"],
    ["a bidi override", "a\u202Eb"],
  ])("a name that cleanText refuses (%s): the name is highlighted", (_l, name) => expect(badFields({ ...ok, name })).toEqual({ name: true, description: false }));
  it("near misses pass: DeWalt 20V, v2.0, St. John", () => {
    for (const name of ["DeWalt 20V", "Sander v2.0", "St. John's ladder"]) expect(badFields({ ...ok, name }).name).toBe(false);
  });
  it("a description may hold a link; an empty or 501-character one is highlighted", () => {
    expect(badFields({ ...ok, description: "Manual at bosch.de" })).toEqual({ name: false, description: false });
    expect(badFields({ ...ok, description: "" }).description).toBe(true);
    expect(badFields({ ...ok, description: "d".repeat(501) }).description).toBe(true);
  });
});
