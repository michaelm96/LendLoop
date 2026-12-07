// The admin assertion (ASVS 7.4.2 part 2, 8.3.1): every admin mutation carries one, minted by the Next server
// (app/(signed-in)/admin/assert.ts) and verified by adminMutation (lib/functions.ts). It binds one action, the exact
// args and the admin's Clerk id for 60 s, and its nonce is spent in adminNonces, so the browser can't call an admin
// mutation on its own and a captured assertion works once. Web Crypto only: it runs in Next and in Convex.
// Token: base64url(JSON payload) + "." + HMAC-SHA256 hex over the base64url text, with ADMIN_ASSERTION_KEY.
import { hmacHex, newNonce, verifySignature } from "./signing";

export type AdminAssertion = { v: 1; keyId: "adm-1"; action: string; argsHash: string; sub: string; nonce: string; exp: number };
export type AssertionCheck = { ok: true; nonce: string; exp: number } | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "mismatch" };

export const ASSERTION_TTL_MS = 60_000;
// How far ahead of Convex's clock the Next server's may run: an exp beyond now + TTL + this is refused, so a minting
// clock far ahead can't make an assertion (and its nonce row in adminNonces) live for longer than a minute.
export const ASSERTION_SKEW_MS = 5_000;
const MAX_TOKEN = 2048; // a real one is about 400 characters
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

// btoa/atob work on Latin-1 strings, so the UTF-8 bytes go through String.fromCharCode. No Buffer: Convex has none.
const toB64url = (s: string) => btoa(String.fromCharCode(...enc.encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

// Objects get their keys sorted (code-unit order), recursively; arrays keep their order.
const sortKeys = (_k: string, v: unknown) =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;

// A copy of the args without the top-level assertion key.
export function withoutAssertion<A extends Record<string, unknown>>(args: A): Omit<A, "assertion"> {
  const rest = { ...args };
  delete rest.assertion;
  return rest;
}

// SHA-256 hex of the args as sorted JSON, without the top-level assertion key.
export async function argsHash(args: Record<string, unknown>): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(withoutAssertion(args), sortKeys))));
}

export async function mintAssertion(key: string, a: Omit<AdminAssertion, "v" | "keyId" | "nonce" | "exp">, now: number): Promise<string> {
  if (!key) throw new Error("ADMIN_ASSERTION_KEY is not set"); // fail closed; names the variable, never a value
  const payload: AdminAssertion = { v: 1, keyId: "adm-1", action: a.action, argsHash: a.argsHash, sub: a.sub, nonce: newNonce(), exp: now + ASSERTION_TTL_MS };
  const p = toB64url(JSON.stringify(payload));
  return `${p}.${await hmacHex(key, p)}`;
}

// Shape, then the HMAC (verifySignature: crypto.subtle.verify, constant time; an empty key fails closed), and only then
// is the payload decoded. A reason never carries any part of the token.
export async function verifyAssertion(
  key: string | undefined,
  token: string | undefined,
  expect: { action: string; argsHash: string; sub: string },
  now: number,
): Promise<AssertionCheck> {
  const fail = (reason: "malformed" | "bad_signature" | "expired" | "mismatch"): AssertionCheck => ({ ok: false, reason });
  if (typeof token !== "string" || token.length > MAX_TOKEN) return fail("malformed");
  const m = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(token);
  if (m === null) return fail("malformed");
  const [, p, sig] = m;
  if (!(await verifySignature(key ?? "", enc.encode(p), `v1=${sig}`))) return fail("bad_signature");
  let a: unknown;
  try {
    a = JSON.parse(fromB64url(p));
  } catch {
    return fail("malformed");
  }
  if (typeof a !== "object" || a === null || Array.isArray(a)) return fail("malformed");
  const x = a as Record<string, unknown>;
  const strings = ["action", "argsHash", "sub", "nonce"].every((k) => typeof x[k] === "string");
  if (x.v !== 1 || x.keyId !== "adm-1" || !strings || !/^[0-9a-f]{32}$/.test(x.nonce as string) || !Number.isFinite(x.exp)) return fail("malformed");
  const exp = x.exp as number;
  if (now > exp) return fail("expired");
  if (exp - now > ASSERTION_TTL_MS + ASSERTION_SKEW_MS) return fail("malformed"); // review M-8
  if (x.action !== expect.action || x.argsHash !== expect.argsHash || x.sub !== expect.sub) return fail("mismatch");
  return { ok: true, nonce: x.nonce as string, exp };
}
