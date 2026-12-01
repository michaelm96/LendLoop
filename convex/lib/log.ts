import { FORBIDDEN } from "./validation";

// The single log encoder (ASVS 16.4.1): every logged string passes through here, so log lines can't be forged.
// Every C0 control (\t and \n too) and everything stored text may not hold (validation's FORBIDDEN: DEL, C1, bidi,
// zero-width and format characters, line/paragraph separators, BOM) is escaped as \uXXXX. The backslash itself
// becomes \\, so a typed "\u000a" can't pass for an escaped newline.
const UNSAFE = new RegExp(String.raw`[\\\u0000-\u001f]|` + FORBIDDEN.source, "g");
const MAX_CODE_POINTS = 500;
const MAX_DEPTH = 5;

function encodeString(s: string): string {
  // Truncate by code point before escaping, so a surrogate pair is never split.
  if (s.length > MAX_CODE_POINTS) {
    const cps = [...s];
    if (cps.length > MAX_CODE_POINTS) s = cps.slice(0, MAX_CODE_POINTS).join("") + "…";
  }
  return s.replace(UNSAFE, (c) => (c === "\\" ? "\\\\" : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
}

function encode(v: unknown, depth: number): unknown {
  if (typeof v === "string") return encodeString(v);
  if (typeof v === "bigint" || typeof v === "symbol" || typeof v === "function") return encodeString(String(v));
  if (v === null || typeof v !== "object") return v;
  if (v instanceof Error) return encodeString(`${v.name}: ${v.message}`);
  if (depth >= MAX_DEPTH) return "[truncated]"; // also ends cycles
  if (Array.isArray(v)) return v.map((x) => encode(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [encodeString(k), encode(x, depth + 1)]));
}

export function encodeLogValue(v: unknown): unknown {
  return encode(v, 0);
}

// One JSON line per call. Never throws: a throwing logger in a deny path would roll back the deny audit row.
export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void {
  const at = new Date().toISOString();
  let line: string;
  try {
    // Reserved keys go last so fields can't spoof them.
    line = JSON.stringify({ ...(encode(fields, 0) as object), at, level, event: encodeString(event) });
  } catch {
    line = JSON.stringify({ at, level, event: "log.encode_failed" });
  }
  ({ info: console.log, warn: console.warn, error: console.error })[level](line);
}
