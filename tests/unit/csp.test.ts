// The app's CSP directives (ASVS 3.4.3, 3.4.6): lib/csp.ts, merged by Clerk's strict policy in proxy.ts.
import { expect, test } from "vitest";
import { cspDirectives } from "../../lib/csp";

test("adds the Convex origin for HTTP and its WebSocket twin, origin only", () => {
  expect(cspDirectives("http://127.0.0.1:3210/")["connect-src"]).toEqual(["http://127.0.0.1:3210", "ws://127.0.0.1:3210"]);
  expect(cspDirectives("https://x.convex.cloud")["connect-src"]).toEqual(["https://x.convex.cloud", "wss://x.convex.cloud"]);
});
test("sets the 3.4.3 and 3.4.6 floor", () => {
  const d = cspDirectives("http://127.0.0.1:3210");
  expect([d["object-src"], d["base-uri"], d["frame-ancestors"]]).toEqual([["none"], ["none"], ["none"]]);
});
test("allows data: images and nothing else beyond Clerk's image sources", () => {
  expect(cspDirectives("http://127.0.0.1:3210")["img-src"]).toEqual(["data:"]);
});
test("refuses anything but an http(s) URL", () => {
  for (const bad of ["", "javascript:alert(1)", "ws://127.0.0.1:3210", "not a url"]) expect(() => cspDirectives(bad)).toThrow();
});
