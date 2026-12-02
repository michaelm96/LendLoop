import { describe, expect, it } from "vitest";
import vectors from "../fixtures/signing-vectors.json";
import {
  MAX_BODY_BYTES, SIGNATURE_HEADER, WINDOW_MS, buildBody, hmacHex, isoDate, newNonce, oneOf, parseSigned, text,
  verifySignature,
} from "../../convex/lib/signing";

const enc = new TextEncoder();
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const NONCE = "0123456789abcdef0123456789abcdef";
const iso = (ms: number) => new Date(ms).toISOString();
const fields = { note: text(1, 10), kind: oneOf("a", "b"), day: isoDate };
const opts = { now: NOW, keyId: "n2c-1", fields, optional: ["day"] };

function env(over: Record<string, unknown> = {}) {
  return { v: 1, keyId: "n2c-1", issuedAt: iso(NOW), nonce: NONCE, eventId: "evt-1", note: "hi", kind: "a", ...over };
}
const parse = (o: Record<string, unknown>, p = opts) => parseSigned(JSON.stringify(o), p);
const reason = (r: ReturnType<typeof parseSigned>) => (r.ok ? "ok" : r.layer + ":" + r.reason);
const without = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("constants", () => {
  it("exports protocol constants", () => {
    expect(SIGNATURE_HEADER).toBe("x-lendloop-signature");
    expect(MAX_BODY_BYTES).toBe(16384);
    expect(WINDOW_MS).toBe(300_000);
  });
});

describe("golden vectors (generated with openssl)", () => {
  it("has the required vectors", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(4);
    expect(enc.encode(vectors.find((v) => v.name === "max-16384-bytes")!.body).length).toBe(16384);
    const emoji = vectors.find((v) => v.name === "emoji-4-byte")!.body;
    expect(enc.encode(emoji).length).toBeGreaterThan(emoji.length);
  });
  for (const v of vectors) {
    it(v.name + ": hmacHex and verifySignature agree with openssl", async () => {
      expect(await hmacHex(v.key, v.body)).toBe(v.signature);
      expect(await hmacHex(v.key, enc.encode(v.body))).toBe(v.signature);
      expect(await verifySignature(v.key, enc.encode(v.body), "v1=" + v.signature)).toBe(true);
    });
  }
});

describe("verifySignature", () => {
  const v = vectors[0];
  const body = enc.encode(v.body);
  const s = v.signature;
  const good = "v1=" + s;
  it("rejects a one-byte tamper", async () => {
    const t = body.slice();
    t[t.length - 2] ^= 1;
    expect(await verifySignature(v.key, t, good)).toBe(false);
  });
  it("rejects appended and truncated bodies", async () => {
    expect(await verifySignature(v.key, enc.encode(v.body + " "), good)).toBe(false);
    expect(await verifySignature(v.key, body.slice(0, -1), good)).toBe(false);
  });
  it("rejects the wrong key and an empty key", async () => {
    expect(await verifySignature("jefe", body, good)).toBe(false);
    expect(await verifySignature("", body, good)).toBe(false);
  });
  it("rejects a flipped signature nibble", async () => {
    const f = (s[0] === "0" ? "1" : "0") + s.slice(1);
    expect(await verifySignature(v.key, body, "v1=" + f)).toBe(false);
  });
  const headers: [string, string | null][] = [
    ["missing", null],
    ["empty", ""],
    ["63 hex", "v1=" + s.slice(1)],
    ["65 hex", "v1=" + s + "0"],
    ["uppercase", "v1=" + s.toUpperCase()],
    ["v2", "v2=" + s],
    ["no prefix", s],
    ["leading space", " v1=" + s],
    ["trailing space", "v1=" + s + " "],
    ["trailing newline", "v1=" + s + "\n"],
    ["two signatures", "v1=" + s + ",v1=" + s],
    ["non-hex char", "v1=" + s.slice(0, 63) + "g"],
  ];
  for (const [name, h] of headers) {
    it("rejects header: " + name, async () => {
      expect(await verifySignature(v.key, body, h)).toBe(false);
    });
  }
  // ASVS 11.2.4. A hex === gives the same answers, so only the source shows it (as the n8n Verify pin does).
  it("compares in constant time: crypto.subtle.verify, never a hex string compare", () => {
    const [src] = Object.values(import.meta.glob("../../convex/lib/signing.ts", { query: "?raw", import: "default", eager: true })) as string[];
    const start = src.indexOf("export async function verifySignature(");
    expect(start).toBeGreaterThan(-1);
    const fn = src.slice(start, src.indexOf("\n}\n", start) + 2);
    expect(fn).toContain('crypto.subtle.verify("HMAC"');
    expect(fn).not.toMatch(/hmacHex|slice\(3\)\s*[!=]==/);
  });
});

describe("newNonce / buildBody", () => {
  it("newNonce is 32 lowercase hex and unique over 1000 calls", () => {
    const set = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const n = newNonce();
      expect(n).toMatch(/^[0-9a-f]{32}$/);
      set.add(n);
    }
    expect(set.size).toBe(1000);
  });
  it("buildBody orders envelope first then payload", () => {
    const o = JSON.parse(buildBody("c2n-1", "evt-9", { z: 1, a: "x" }, NOW));
    expect(Object.keys(o)).toEqual(["v", "keyId", "issuedAt", "nonce", "eventId", "z", "a"]);
    expect(o.v).toBe(1);
    expect(o.keyId).toBe("c2n-1");
    expect(o.issuedAt).toBe("2026-06-01T12:00:00.000Z");
    expect(o.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(o.eventId).toBe("evt-9");
  });
  it("buildBody uses a fresh nonce each call", () => {
    expect(buildBody("c2n-1", "e", {}, NOW)).not.toBe(buildBody("c2n-1", "e", {}, NOW));
  });
  for (const k of ["v", "keyId", "issuedAt", "nonce", "eventId"]) {
    it("buildBody throws when payload contains " + k, () => {
      expect(() => buildBody("c2n-1", "e", { [k]: 1 }, NOW)).toThrow(Error);
    });
  }
  it("a built body round-trips through parseSigned", () => {
    const r = parseSigned(buildBody("n2c-1", "evt-1", { note: "hi", kind: "b" }, NOW), opts);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload).toEqual({ note: "hi", kind: "b" });
  });
});

describe("parseSigned envelope", () => {
  it("accepts a valid body and splits envelope from payload", () => {
    const r = parse(env());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.env).toEqual({ v: 1, keyId: "n2c-1", issuedAt: iso(NOW), nonce: NONCE, eventId: "evt-1" });
      expect(r.payload).toEqual({ note: "hi", kind: "a" });
    }
  });
  it("is deterministic", () => {
    expect(JSON.stringify(parse(env()))).toBe(JSON.stringify(parse(env())));
  });
  for (const raw of ["[]", "null", "42", '"s"', "true", "{", ""]) {
    it("bad_json for " + JSON.stringify(raw), () => {
      expect(reason(parseSigned(raw, opts))).toBe("envelope:bad_json");
    });
  }
  for (const v of [2, "1", 0, null, 1.5, true]) {
    it("bad_version for v=" + JSON.stringify(v), () => {
      expect(reason(parse(env({ v })))).toBe("envelope:bad_version");
    });
  }
  it("bad_version when v is absent", () => {
    expect(reason(parse(without(env(), "v")))).toBe("envelope:bad_version");
  });
  it("unknown_key", () => {
    expect(reason(parse(env({ keyId: "c2n-1" })))).toBe("envelope:unknown_key");
    expect(reason(parse(env({ keyId: 5 })))).toBe("envelope:unknown_key");
  });
  it("window boundaries are inclusive at exactly 300000 ms", () => {
    expect(parse(env({ issuedAt: iso(NOW - 300_000) })).ok).toBe(true);
    expect(parse(env({ issuedAt: iso(NOW + 300_000) })).ok).toBe(true);
    expect(reason(parse(env({ issuedAt: iso(NOW - 300_001) })))).toBe("envelope:stale");
    expect(reason(parse(env({ issuedAt: iso(NOW + 300_001) })))).toBe("envelope:stale");
  });
  const badIssued = [
    "2026-06-01T12:00:00Z",
    "2026-06-01T12:00:00.000",
    "2026-06-01T12:00:00.000+00:00",
    "2026-06-01 12:00:00.000Z",
    "2026-02-30T12:00:00.000Z",
    "2026-06-01T25:00:00.000Z",
    "",
  ];
  for (const issuedAt of badIssued) {
    it("bad_issued_at for " + JSON.stringify(issuedAt), () => {
      expect(reason(parse(env({ issuedAt })))).toBe("envelope:bad_issued_at");
    });
  }
  it("bad_issued_at for non-string", () => {
    expect(reason(parse(env({ issuedAt: NOW })))).toBe("envelope:bad_issued_at");
  });
  const badNonces = ["a".repeat(31), "a".repeat(33), "A".repeat(32), "g".repeat(32), "", 5];
  for (const nonce of badNonces) {
    it("bad_nonce for " + JSON.stringify(nonce), () => {
      expect(reason(parse(env({ nonce })))).toBe("envelope:bad_nonce");
    });
  }
  it("eventId length bounds 1..200", () => {
    expect(parse(env({ eventId: "e" })).ok).toBe(true);
    expect(parse(env({ eventId: "e".repeat(200) })).ok).toBe(true);
    expect(reason(parse(env({ eventId: "" })))).toBe("envelope:bad_event_id");
    expect(reason(parse(env({ eventId: "e".repeat(201) })))).toBe("envelope:bad_event_id");
  });
  it("eventId counts code points and rejects FORBIDDEN / non-strings", () => {
    expect(parse(env({ eventId: "😀".repeat(200) })).ok).toBe(true);
    expect(reason(parse(env({ eventId: "😀".repeat(201) })))).toBe("envelope:bad_event_id");
    expect(reason(parse(env({ eventId: "a\u0000b" })))).toBe("envelope:bad_event_id");
    expect(reason(parse(env({ eventId: "a‮b" })))).toBe("envelope:bad_event_id");
    expect(reason(parse(env({ eventId: 7 })))).toBe("envelope:bad_event_id");
  });
  it("checks in documented order: version, key, issuedAt format, window, nonce, eventId", () => {
    expect(reason(parse(env({ v: 2, keyId: "x", issuedAt: "bad" })))).toBe("envelope:bad_version");
    expect(reason(parse(env({ keyId: "x", issuedAt: "bad" })))).toBe("envelope:unknown_key");
    expect(reason(parse(env({ issuedAt: "bad", nonce: "x" })))).toBe("envelope:bad_issued_at");
    expect(reason(parse(env({ issuedAt: iso(NOW - 999_999), nonce: "x" })))).toBe("envelope:stale");
    expect(reason(parse(env({ nonce: "x", eventId: "" })))).toBe("envelope:bad_nonce");
  });
});

describe("parseSigned payload", () => {
  it("unknown_field first, in sorted order, even if other fields are bad", () => {
    expect(reason(parse(env({ x: 1 })))).toBe("payload:unknown_field:x");
    expect(reason(parse(env({ zz: 1, aa: 1, note: "" })))).toBe("payload:unknown_field:aa");
  });
  it("missing required field (sorted); optional may be absent", () => {
    expect(reason(parse(without(env(), "note", "kind")))).toBe("payload:missing_field:kind");
    expect(reason(parse(without(env(), "kind")))).toBe("payload:missing_field:kind");
    expect(parse(env()).ok).toBe(true);
    expect(parse(env({ day: "2026-06-01" })).ok).toBe(true);
  });
  it("missing beats bad", () => {
    expect(reason(parse(without(env({ note: "" }), "kind")))).toBe("payload:missing_field:kind");
  });
  it("bad_field, sorted, including present optional fields", () => {
    expect(reason(parse(env({ note: "" })))).toBe("payload:bad_field:note");
    expect(reason(parse(env({ note: "", kind: "z" })))).toBe("payload:bad_field:kind");
    expect(reason(parse(env({ day: "2026-02-30" })))).toBe("payload:bad_field:day");
    expect(reason(parse(env({ day: null })))).toBe("payload:bad_field:day");
  });
  it("duplicate JSON keys collapse to the last value, so the envelope check sees it", () => {
    const raw =
      '{"v":1,"keyId":"n2c-1","issuedAt":"' + iso(NOW) + '","nonce":"' + NONCE +
      '","eventId":"e","eventId":"","note":"hi","kind":"a"}';
    expect(reason(parseSigned(raw, opts))).toBe("envelope:bad_event_id");
  });
});

describe("prototype keys", () => {
  it("__proto__ and constructor in the payload are unknown_field", () => {
    const base = JSON.stringify(env()).slice(0, -1);
    expect(reason(parseSigned(base + ',"__proto__":1}', opts))).toBe("payload:unknown_field:__proto__");
    expect(reason(parse(env({ constructor: 1 })))).toBe("payload:unknown_field:constructor");
  });
});

describe("field helpers", () => {
  it("text counts code points at both bounds", () => {
    const t = text(2, 3);
    expect(t("a")).toBe(false);
    expect(t("ab")).toBe(true);
    expect(t("abc")).toBe(true);
    expect(t("abcd")).toBe(false);
    expect(t("😀😀")).toBe(true);
    expect(t("😀😀😀")).toBe(true);
    expect(t("😀😀😀😀")).toBe(false);
  });
  it("text rejects non-strings and FORBIDDEN, allows tab/newline", () => {
    const t = text(0, 10);
    expect(t(5)).toBe(false);
    expect(t(null)).toBe(false);
    expect(t("a\u0000")).toBe(false);
    expect(t("a​b")).toBe(false);
    expect(t("a\tb\n")).toBe(true);
  });
  // Convex can't carry a lone surrogate in a function argument, so it must stop at the field check (a 400), never
  // reach runMutation (a 500).
  it("text rejects lone surrogates and keeps paired ones", () => {
    const t = text(0, 10);
    expect(t("a\uD800")).toBe(false);
    expect(t("\uDC00b")).toBe(false);
    expect(t("\uDC00\uD800")).toBe(false);
    expect(t("\uD83D\uDE00")).toBe(true);
  });
  it("oneOf is strict", () => {
    const o = oneOf("a", 1);
    expect(o("a")).toBe(true);
    expect(o(1)).toBe(true);
    expect(o("1")).toBe(false);
    expect(o(undefined)).toBe(false);
  });
  it("isoDate", () => {
    expect(isoDate("2026-02-28")).toBe(true);
    expect(isoDate("2026-02-30")).toBe(false);
    expect(isoDate(20260228)).toBe(false);
  });
});
