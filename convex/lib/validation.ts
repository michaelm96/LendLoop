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

export function validateToolInput(i: { name: string; category: string; condition: string; description: string }): {
  name: string;
  category: Category;
  condition: Condition;
  description: string;
} {
  const name = cleanText(i.name, { min: 1, max: LIMITS.nameMax, multiline: false });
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
