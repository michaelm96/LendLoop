import { CATEGORIES, CONDITIONS, LIMITS, type Category, type Condition } from "./domain";
import { addDays, daysBetween, isIsoDate } from "./dates";
import { AppError } from "./errors";

// C0 (except \t \n), DEL, C1, bidi controls, zero-width/format chars, line/para separators, word joiner, BOM.
// The log encoder (lib/log.ts) escapes this same set, so a character stored text may not hold can't reach a log raw.
export const FORBIDDEN =/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;

// Lone surrogates survive NFC and would make persistence throw a non-AppError.
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function bad(reason: string): never {
  throw new AppError("INVALID_INPUT", reason);
}

export function cleanText(s: string, opts: { min: number; max: number; multiline: boolean }): string {
  if (typeof s !== "string") bad("text must be a string");
  let t = s.normalize("NFC");
  if (opts.multiline) t = t.replace(/\r\n/g, "\n"); // a lone \r is still rejected below
  t = t.trim();
  if (LONE_SURROGATE.test(t)) bad("text is not well-formed unicode");
  if (FORBIDDEN.test(t)) bad("text contains forbidden characters");
  if (!opts.multiline && t.includes("\n")) bad("line breaks not allowed");
  const len = [...t].length;
  if (len < opts.min || len > opts.max) bad(`length must be ${opts.min}-${opts.max}`);
  return t;
}

// Text a mail client would turn into a link (R45; ASVS 2.2.1): a URL scheme, `www.`, `@`, a bare domain (a dot, then
// 2-24 letters, each with its combining marks, then the end or a non-letter: `Bosch.de` and `x.भारत`, not `v2.0`,
// `St. John` or `e.g. a drill`), or a dotted IPv4 address. Names are mailed from LendLoop's own sender, so a link there
// would be phishing in genuine LendLoop mail. Matched on a copy: after NFKC, which folds fullwidth lookalikes (`．`, `＠`,
// `ｗｗｗ`) into ASCII; with the default-ignorable characters removed, which render as nothing and which a URL parser
// drops (soft hyphen, CGJ, variation selectors: R58); and with the ideographic full stop (U+3002, which NFKC keeps but
// IDNA reads as a dot) as a dot. They stay storable (VS16 makes emoji), so only the matched copy loses them.
const LINK = /[a-z][a-z0-9+.-]*:\/\/|www\.|@|\.(?:\p{L}\p{M}*){2,24}(?![\p{L}\p{M}])|\b\d{1,3}(?:\.\d{1,3}){3}\b/iu;
export const hasLink = (text: string): boolean =>
  LINK.test(text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\u3002/g, "."));

export function validateToolInput(i: { name: string; category: string; condition: string; description: string }): {
  name: string;
  category: Category;
  condition: Condition;
  description: string;
} {
  const name = cleanText(i.name, { min: 1, max: LIMITS.nameMax, multiline: false });
  if (hasLink(name)) bad("name contains a web address");
  const description = cleanText(i.description, { min: 1, max: LIMITS.descriptionMax, multiline: true });
  if (!(CATEGORIES as readonly string[]).includes(i.category)) bad("invalid category");
  if (!(CONDITIONS as readonly string[]).includes(i.condition)) bad("invalid condition");
  return { name, category: i.category as Category, condition: i.condition as Condition, description };
}

export function validateLoanDates(start: string, end: string, today: string): void {
  if (!isIsoDate(start) || !isIsoDate(end) || !isIsoDate(today)) bad("invalid date");
  if (start < today) bad("start date is in the past");
  if (start > addDays(today, LIMITS.bookAheadMaxDays)) bad("start date too far ahead");
  if (end < start) bad("end date before start date");
  if (daysBetween(start, end) + 1 > LIMITS.loanMaxDays) bad("loan too long");
}

// Admin and operator reasons (listing removal, suspension): one line, 1-200 code points.
export const cleanReason = (s: string) => cleanText(s, { min: 1, max: LIMITS.reasonMax, multiline: false });
