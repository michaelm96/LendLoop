import { describe, expect, it } from "vitest";
import { BACKOFF_MS, retryDelay, webhookUrl } from "../../convex/lib/outbox";

const JUST_UNDER_1 = 1 - Number.EPSILON;

describe("retryDelay", () => {
  it("pins the schedule: 1 m, 5 m, 30 m, 2 h, 6 h", () => {
    expect(BACKOFF_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]);
  });

  it.each([1, 2, 3, 4, 5])("attempt %i: rand 0 gives exactly -10 %, rand just under 1 reaches +10 % and never passes it", (attempt) => {
    const base = BACKOFF_MS[attempt - 1];
    expect(retryDelay(attempt, 0)).toBe(base * 0.9);
    const top = retryDelay(attempt, JUST_UNDER_1);
    expect(top).toBeLessThanOrEqual(base * 1.1); // 0.9 + 0.2·(1 − ε) rounds to 1.1 in floating point
    expect(top).toBeGreaterThan(base * 1.1 - 1); // within a millisecond of the bound
    expect(retryDelay(attempt, 0.5)).toBe(base);
  });

  it.each([0, 6, -1, 1.5, Number.NaN])("throws for attempt %s instead of returning NaN", (attempt) => {
    expect(() => retryDelay(attempt, 0)).toThrow();
  });
});

describe("webhookUrl", () => {
  it("accepts the compose base URL and appends the webhook path", () => {
    expect(webhookUrl("http://n8n:5678/webhook")).toBe("http://n8n:5678/webhook/lendloop-notify");
  });

  it.each([
    ["https://n8n.evil"],
    ["http://n8n.example"],
    ["http://127.0.0.1:5678"],
    ["file:///x"],
    [""],
    [undefined],
    ["https://n8n:5678/webhook"], // the right host over the wrong scheme
    ["not a url"],
    ["http://user:pw@n8n:5678/webhook"], // credentials in the URL
    ["http://user@n8n:5678/webhook"], // a username alone
    ["http://:pw@n8n:5678/webhook"], // a password alone
    ["http://n8n:5678/webhook#"], // the appended path would become a fragment
    ["http://n8n:5678/webhook?x="], // the appended path would become a query
    ["http://evil.example/webhook"],
    ["http://n8n.evil.example:5678/webhook"],
  ])("rejects %s", (base) => {
    expect(webhookUrl(base)).toBeNull();
  });
});
