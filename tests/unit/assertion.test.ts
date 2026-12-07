// The admin assertion (ASVS 7.4.2, 8.3.1): minted by the Next server, verified by Convex. Web Crypto only.
import { describe, expect, it } from "vitest";
import { ASSERTION_SKEW_MS, ASSERTION_TTL_MS, argsHash, mintAssertion, verifyAssertion } from "../../convex/lib/assertion";

const KEY = "k".repeat(64);
const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const ARGS = { userId: "j57abc", reason: "spam" };
const claim = async (over: Partial<{ action: string; args: Record<string, unknown>; sub: string }> = {}) => ({
  action: over.action ?? "admin.users.suspend",
  argsHash: await argsHash(over.args ?? ARGS),
  sub: over.sub ?? "user_admin",
});
const mint = async (now = NOW) => mintAssertion(KEY, await claim(), now);
const expect_ = async () => claim();
const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const payloadOf = (token: string) => JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

describe("mintAssertion and verifyAssertion", () => {
  it("round trip: a fresh assertion verifies and returns its nonce and exp", async () => {
    const token = await mint();
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    const p = payloadOf(token);
    expect(p).toEqual({ v: 1, keyId: "adm-1", action: "admin.users.suspend", argsHash: await argsHash(ARGS), sub: "user_admin", nonce: expect.stringMatching(/^[0-9a-f]{32}$/), exp: NOW + 60_000 });
    expect(ASSERTION_TTL_MS).toBe(60_000);
    expect(await verifyAssertion(KEY, token, await expect_(), NOW)).toEqual({ ok: true, nonce: p.nonce, exp: NOW + 60_000 });
  });

  it("every mint has its own nonce", async () => {
    const nonces = new Set(await Promise.all(Array.from({ length: 50 }, async () => payloadOf(await mint()).nonce)));
    expect(nonces.size).toBe(50);
  });

  it("one changed byte in the payload is bad_signature", async () => {
    const token = await mint();
    const [p, sig] = token.split(".");
    const i = 10;
    const flipped = p.slice(0, i) + (p[i] === "A" ? "B" : "A") + p.slice(i + 1);
    expect(await verifyAssertion(KEY, `${flipped}.${sig}`, await expect_(), NOW)).toEqual({ ok: false, reason: "bad_signature" });
    // and one changed hex digit in the tag
    const tag = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
    expect(await verifyAssertion(KEY, `${p}.${tag}`, await expect_(), NOW)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("another key's assertion is bad_signature", async () => {
    const other = await mintAssertion("o".repeat(64), await claim(), NOW);
    expect(await verifyAssertion(KEY, other, await expect_(), NOW)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("exp in the past is expired; exactly at exp it still verifies", async () => {
    const token = await mint();
    expect((await verifyAssertion(KEY, token, await expect_(), NOW + 60_000)).ok).toBe(true);
    expect(await verifyAssertion(KEY, token, await expect_(), NOW + 60_001)).toEqual({ ok: false, reason: "expired" });
  });

  // Review M-8: a minting clock far ahead can't make an assertion live for longer than its TTL plus the allowed skew.
  it("an exp further ahead than the TTL plus 5 s of clock skew is malformed; one at that bound verifies", async () => {
    expect(ASSERTION_SKEW_MS).toBe(5_000);
    const ahead = NOW + ASSERTION_SKEW_MS; // the minting clock 5 s ahead: exp is NOW + 65 s
    expect((await verifyAssertion(KEY, await mint(ahead), await expect_(), NOW)).ok).toBe(true);
    expect(await verifyAssertion(KEY, await mint(ahead + 1), await expect_(), NOW)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyAssertion(KEY, await mint(NOW + 365 * 86_400_000), await expect_(), NOW)).toEqual({ ok: false, reason: "malformed" });
  });

  it("the wrong action, argsHash or sub is mismatch", async () => {
    const token = await mint();
    for (const over of [{ action: "admin.users.unsuspend" }, { args: { ...ARGS, reason: "other" } }, { args: { userId: "j57other", reason: "spam" } }, { sub: "user_admin2" }]) {
      expect(await verifyAssertion(KEY, token, await claim(over), NOW), JSON.stringify(over)).toEqual({ ok: false, reason: "mismatch" });
    }
  });

  it("garbage is malformed, and so is a missing assertion", async () => {
    const token = await mint();
    const [p, sig] = token.split(".");
    for (const g of [undefined, "", "garbage", ".", `${p}.`, `.${sig}`, `${p}.${sig}.x`, `${p}.${sig.toUpperCase()}`, `${p}!.${sig}`, `${p}.${sig}0`, `${"A".repeat(5000)}.${sig}`]) {
      expect(await verifyAssertion(KEY, g, await expect_(), NOW), String(g).slice(0, 40)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("a correctly signed payload of the wrong shape is malformed", async () => {
    const { hmacHex } = await import("../../convex/lib/signing");
    const good = payloadOf(await mint());
    const signed = async (o: unknown) => {
      const p = b64(JSON.stringify(o));
      return `${p}.${await hmacHex(KEY, p)}`;
    };
    for (const bad of [{ ...good, v: 2 }, { ...good, keyId: "adm-2" }, { ...good, nonce: "short" }, { ...good, exp: "soon" }, { ...good, sub: 1 }, [good], "text", null]) {
      expect(await verifyAssertion(KEY, await signed(bad), await expect_(), NOW), JSON.stringify(bad)).toEqual({ ok: false, reason: "malformed" });
    }
    expect((await verifyAssertion(KEY, await signed(good), await expect_(), NOW)).ok).toBe(true); // control
  });

  it("an empty key never verifies and never mints", async () => {
    const token = await mint();
    expect(await verifyAssertion("", token, await expect_(), NOW)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifyAssertion(undefined, token, await expect_(), NOW)).toEqual({ ok: false, reason: "bad_signature" });
    await expect(mintAssertion("", await claim(), NOW)).rejects.toThrow("ADMIN_ASSERTION_KEY is not set");
  });
});

describe("argsHash", () => {
  it("is the SHA-256 hex of the args with keys sorted recursively", async () => {
    const h = await argsHash({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: "x" } });
    const want = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}')));
    expect(h).toBe(Array.from(want, (x) => x.toString(16).padStart(2, "0")).join(""));
  });
  it("ignores key order and the assertion key, and nothing else", async () => {
    const h = await argsHash({ userId: "u1", reason: "r" });
    expect(await argsHash({ reason: "r", userId: "u1" })).toBe(h);
    expect(await argsHash({ reason: "r", assertion: "anything", userId: "u1" })).toBe(h);
    expect(await argsHash({ reason: "r", userId: "u2" })).not.toBe(h);
    expect(await argsHash({ reason: "r", userId: "u1", trusted: true })).not.toBe(h);
    expect(await argsHash({ x: { assertion: 1 } })).not.toBe(await argsHash({ x: {} })); // only the top-level key is dropped
  });
});
