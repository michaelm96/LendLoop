// The public page's limit (ASVS 2.4.1): 60 requests a minute per client IP, as a fixed window from each IP's first request.
// shortcut: in-memory, per process; production uses an edge or WAF rate limit. x-forwarded-for is client-controlled
// unless a proxy you control overwrites it (proxies that append, like nginx, ALB or Cloudflare, leave the client's
// first hop in place), so this limit can be bypassed by spoofing the header.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 60;
const MAX_KEYS = 10_000;
const MAX_KEY_LENGTH = 64; // an IPv6 address with a zone fits; anything longer is not an address

// Insertion order is window-start order (a new window re-inserts its key), so the first key is the oldest window.
const windows = new Map<string, { start: number; count: number }>();

export function clientIp(forwardedFor: string | null): string {
  return forwardedFor?.split(",")[0].trim().slice(0, MAX_KEY_LENGTH) || "local";
}

export function allow(ip: string, now: number): { ok: boolean; retryAfterSec: number } {
  let w = windows.get(ip);
  if (w === undefined || now - w.start >= WINDOW_MS) {
    windows.delete(ip);
    if (windows.size >= MAX_KEYS) windows.delete(windows.keys().next().value!);
    w = { start: now, count: 0 };
    windows.set(ip, w);
  }
  if (w.count >= MAX_PER_WINDOW) return { ok: false, retryAfterSec: Math.ceil((w.start + WINDOW_MS - now) / 1000) };
  w.count++;
  return { ok: true, retryAfterSec: 0 };
}
