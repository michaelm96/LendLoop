// HMAC-signed JSON protocol between Convex and n8n (both directions). Web Crypto only, so it runs in
// Convex actions and HTTP actions. Header: `x-lendloop-signature: v1=<64 lowercase hex>` over the raw body bytes.
import { isIsoDate } from "./dates";
import { FORBIDDEN, LONE_SURROGATE } from "./validation";

export const SIGNATURE_HEADER = "x-lendloop-signature";
export const MAX_BODY_BYTES = 16384; // enforced by the HTTP route; exported here so there is one number
export const WINDOW_MS = 300_000;

export type Envelope = { v: 1; keyId: string; issuedAt: string; nonce: string; eventId: string };
export type FieldCheck = (v: unknown) => boolean;

const ENVELOPE_KEYS = ["v", "keyId", "issuedAt", "nonce", "eventId"];
const enc = new TextEncoder();

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// The key is the UTF-8 bytes of the secret string (matches n8n hmacSecret and `openssl dgst -hmac`).
function hmacKey(key: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function hmacHex(key: string, body: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const data = typeof body === "string" ? enc.encode(body) : body;
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(key, "sign"), data)));
}

export async function verifySignature(key: string, body: Uint8Array<ArrayBuffer>, header: string | null): Promise<boolean> {
  // empty key = unconfigured secret: fail closed instead of throwing
  if (key === "" || header === null || !/^v1=[0-9a-f]{64}$/.test(header)) return false;
  const sig = Uint8Array.from(header.slice(3).match(/../g)!, (h) => parseInt(h, 16));
  // crypto.subtle.verify is the constant-time comparison; never compare hex strings with ===.
  return crypto.subtle.verify("HMAC", await hmacKey(key, "verify"), sig, body);
}

export function newNonce(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export function buildBody(keyId: string, eventId: string, payload: Record<string, unknown>, now: number): string {
  for (const k of ENVELOPE_KEYS) if (k in payload) throw new Error(`payload may not contain envelope key: ${k}`);
  const env: Envelope = { v: 1, keyId, issuedAt: new Date(now).toISOString(), nonce: newNonce(), eventId };
  return JSON.stringify({ ...env, ...payload });
}

export const text =
  (min: number, max: number): FieldCheck =>
  (v) => {
    if (typeof v !== "string") return false;
    const n = [...v].length;
    // A lone surrogate can't cross into a Convex function argument: refused here, it is a 400 instead of a 500.
    return n >= min && n <= max && !FORBIDDEN.test(v) && !LONE_SURROGATE.test(v);
  };
export const oneOf =
  (...values: unknown[]): FieldCheck =>
  (v) =>
    values.some((x) => x === v);
export const isoDate: FieldCheck = (v) => typeof v === "string" && isIsoDate(v);

const eventIdCheck = text(1, 200);

type Parsed =
  | { ok: true; env: Envelope; payload: Record<string, unknown> }
  | { ok: false; layer: "envelope" | "payload"; reason: string };

export function parseSigned(
  raw: string,
  o: { now: number; keyId: string; fields: Record<string, FieldCheck>; optional?: string[] },
): Parsed {
  const fail = (layer: "envelope" | "payload", reason: string): Parsed => ({ ok: false, layer, reason });
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return fail("envelope", "bad_json");
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return fail("envelope", "bad_json");
  const m = j as Record<string, unknown>;

  if (m.v !== 1) return fail("envelope", "bad_version");
  if (m.keyId !== o.keyId) return fail("envelope", "unknown_key");
  const at = m.issuedAt;
  // round-trip rejects 2026-02-30 and similar rollovers
  if (typeof at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)) return fail("envelope", "bad_issued_at");
  const ms = new Date(at).getTime();
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== at) return fail("envelope", "bad_issued_at");
  if (Math.abs(o.now - ms) > WINDOW_MS) return fail("envelope", "stale");
  if (typeof m.nonce !== "string" || !/^[0-9a-f]{32}$/.test(m.nonce)) return fail("envelope", "bad_nonce");
  if (!eventIdCheck(m.eventId)) return fail("envelope", "bad_event_id");

  const present = Object.keys(m).filter((k) => !ENVELOPE_KEYS.includes(k)).sort();
  for (const k of present) if (!Object.hasOwn(o.fields, k)) return fail("payload", `unknown_field:${k}`);
  const payload: Record<string, unknown> = {};
  for (const k of present) payload[k] = m[k]; // every key is a declared field here, so no __proto__ assignment
  const optional = o.optional ?? [];
  for (const k of Object.keys(o.fields).sort()) {
    if (!optional.includes(k) && !Object.hasOwn(payload, k)) return fail("payload", `missing_field:${k}`);
  }
  for (const k of present) if (!o.fields[k](payload[k])) return fail("payload", `bad_field:${k}`);

  return { ok: true, env: { v: 1, keyId: m.keyId, issuedAt: at, nonce: m.nonce, eventId: m.eventId as string }, payload };
}
