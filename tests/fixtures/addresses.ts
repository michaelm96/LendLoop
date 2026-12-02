// R36: one recipient rule, n8n's. These addresses are refused by an n8n check (Verify, or the overdue Compose node's
// UTF-16 bound), so Convex must neither store nor send one. Built from code points, so no literal astral or format
// character lands in a file.
const SMILE = String.fromCodePoint(0x1f600); // one code point, two UTF-16 units

export const REFUSED_ADDRESSES: [label: string, address: string][] = [
  ["a quoted local part", '"pat"@example.test'],
  ["a comma (a list)", "pat,eve@example.test"],
  ["angle brackets (a display name)", "<pat@example.test>"],
  ["parentheses (a comment)", "pat(x)@example.test"],
  ["255 UTF-16 units though only 134 code points", `${SMILE.repeat(121)}@example.test`],
  ["U+2065, on Verify's forbidden list though not a format character", `pat${String.fromCodePoint(0x2065)}@example.test`],
];

// Accepted at the edges: the minimum, non-ASCII letters, and astral characters up to exactly 254 UTF-16 units.
export const EDGE_ADDRESSES: [label: string, address: string][] = [
  ["3 characters (the minimum)", "a@b"],
  ["non-ASCII letters", `j${String.fromCodePoint(0xf6)}rg@ex${String.fromCodePoint(0xe4)}mple.test`],
  ["astral characters, exactly 254 UTF-16 units", `${SMILE.repeat(120)}a@example.test`],
];
