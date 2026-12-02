// Every address in a raw RFC 5322 message, for the leak check (expectOnlyRecipient; ASVS 14.2.6). Parsed the way a
// mail client reads it (R57), so nothing hides in the encoding:
// - headers end at the first blank line. Folded lines are unfolded (RFC 5322 §2.2.3), then Message-ID is dropped by
//   name: an id in address form, not anyone's address. Every other header is scanned, its RFC 2047 encoded-words
//   decoded (an address in an encoded Subject is found);
// - the body is decoded by its Content-Transfer-Encoding: quoted-printable (soft breaks joined, =XX as UTF-8), base64,
//   or as is (7bit, 8bit, binary). A multipart body or another encoding throws: the check fails closed.
const ADDRESS = /[^\s<>()[\]\\,;:"@]+@[^\s<>()[\]\\,;:"@]+/g;
const ENCODED_WORD = /=\?([^?\s]+)\?([QqBb])\?([^?\s]*)\?=/g;

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
// =XX is one byte; everything else is its own UTF-8. A lone `=` stays as it is.
const qpBytes = (s: string) =>
  concat(s.split(/(=[0-9A-Fa-f]{2})/).map((p) => (/^=[0-9A-Fa-f]{2}$/.test(p) ? Uint8Array.of(parseInt(p.slice(1), 16)) : new TextEncoder().encode(p))));
const b64Bytes = (s: string) => Uint8Array.from(atob(s.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
const decode = (bytes: Uint8Array, charset = "utf-8") => {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes); // an unknown charset label: read it as UTF-8 rather than skip it
  }
};

// RFC 2047: whitespace between two adjacent encoded-words is not part of the text; `_` is a space in Q.
function decodeWords(value: string): string {
  const joined = value.replace(/(\?=)\s+(?==\?)/g, "$1");
  return joined.replace(ENCODED_WORD, (_w, charset: string, enc: string, text: string) =>
    decode(enc.toUpperCase() === "B" ? b64Bytes(text) : qpBytes(text.replace(/_/g, " ")), charset),
  );
}

export function addressesInRaw(raw: string): string[] {
  const text = raw.replace(/\r\n/g, "\n");
  const split = text.indexOf("\n\n");
  const head = split < 0 ? text : text.slice(0, split);
  const body = split < 0 ? "" : text.slice(split + 2);
  const headers = head
    .replace(/\n(?=[ \t])/g, "") // unfold: a line starting with whitespace continues the one before
    .split("\n")
    .map((l) => ({ name: l.slice(0, Math.max(l.indexOf(":"), 0)).trim().toLowerCase(), line: l }));
  const valueOf = (name: string) => {
    const line = headers.find((h) => h.name === name)?.line ?? "";
    return line.slice(line.indexOf(":") + 1).trim().toLowerCase();
  };
  if (valueOf("content-type").startsWith("multipart/")) throw new Error("multipart mail is not parsed: the check would miss its parts");
  const cte = valueOf("content-transfer-encoding") || "7bit";
  let decoded: string;
  if (cte === "quoted-printable") decoded = decode(qpBytes(body.replace(/=\n/g, "")));
  else if (cte === "base64") decoded = decode(b64Bytes(body));
  else if (["7bit", "8bit", "binary"].includes(cte)) decoded = body;
  else throw new Error(`unknown transfer encoding ${cte}: the check can't read the body`);
  const scanned = [...headers.filter((h) => h.name !== "message-id").map((h) => decodeWords(h.line)), decoded].join("\n");
  // A sentence's full stop is no part of an address.
  return [...new Set((scanned.match(ADDRESS) ?? []).map((a) => a.replace(/\.+$/, "").toLowerCase()))].sort();
}
