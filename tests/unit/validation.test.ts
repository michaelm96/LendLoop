/* eslint-disable @typescript-eslint/no-explicit-any -- tests deliberately pass malformed values */
import { describe, expect, it } from "vitest";
import { AppError } from "../../convex/lib/errors";
import { cleanText, hasLink, validateLoanDates, validateToolInput } from "../../convex/lib/validation";

const today = "2026-12-10";
const bad = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe("INVALID_INPUT");
    return;
  }
  throw new Error("expected AppError INVALID_INPUT, nothing thrown");
};

describe("validateLoanDates", () => {
  const ok = (s: string, e: string) => expect(() => validateLoanDates(s, e, today)).not.toThrow();
  it("30 days inclusive passes, 31 fails", () => {
    ok("2026-12-10", "2027-01-08");
    bad(() => validateLoanDates("2026-12-10", "2027-01-09", today));
  });
  it("single-day loan, start today", () => ok("2026-12-10", "2026-12-10"));
  it("past start fails", () => bad(() => validateLoanDates("2026-12-09", "2026-12-12", today)));
  it("90 days ahead passes, 91 fails", () => {
    ok("2027-03-10", "2027-03-12");
    bad(() => validateLoanDates("2027-03-11", "2027-03-12", today));
  });
  it("end before start fails", () => bad(() => validateLoanDates("2026-12-12", "2026-12-11", today)));
  it("malformed dates fail", () => {
    for (const x of ["", "2026-12-1", "2026/12/01", " 2026-12-12", "2026-13-01", "2026-00-10", "2026-02-30", null, undefined, 5, {}]) {
      bad(() => validateLoanDates(x as any, "2026-12-20", today));
      bad(() => validateLoanDates("2026-12-12", x as any, today));
    }
  });
  it("malformed today fails closed", () => bad(() => validateLoanDates("2026-12-12", "2026-12-13", "garbage")));
  it("year rollover and leap-day windows", () => {
    ok("2026-12-20", "2027-01-18"); // 30 days
    bad(() => validateLoanDates("2026-12-20", "2027-01-19", today));
    expect(() => validateLoanDates("2028-02-20", "2028-03-20", "2028-02-20")).not.toThrow(); // 30 days incl. leap day
    bad(() => validateLoanDates("2028-02-20", "2028-03-21", "2028-02-20"));
  });
});

describe("cleanText", () => {
  const s = { min: 1, max: 80, multiline: false };
  const m = { min: 1, max: 500, multiline: true };
  it("trims", () => expect(cleanText("  Drill  ", s)).toBe("Drill"));
  it("keeps emoji", () => expect(cleanText("Drill 🔧", s)).toBe("Drill 🔧"));
  it("NFC normalizes", () => expect(cleanText("e\u0301", s)).toBe("\u00E9"));
  it("rejects bidi controls", () => {
    for (const c of ["\u202E", "\u2066", "\u202A", "\u202D", "\u2067", "\u2068", "\u2069", "\u200E", "\u200F", "\u061C"]) bad(() => cleanText(`Dr${c}ill`, s));
  });
  it("rejects zero-width / format chars", () => {
    for (const c of ["\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF", "\u2028", "\u2029"]) bad(() => cleanText(`Dr${c}ill`, s));
  });
  it("rejects C0 and C1 controls in both modes", () => {
    for (const c of ["\u0000", "\u0007", "\u0008", "\u000B", "\u000C", "\u001B", "\u001F", "\u007F", "\u0080", "\u0085", "\u009F"]) {
      bad(() => cleanText(`Dr${c}ill`, s));
      bad(() => cleanText(`Dr${c}ill`, m));
    }
  });
  it("rejects lone/reversed surrogates, accepts valid astral pairs", () => {
    bad(() => cleanText("a\uD800b", s));
    bad(() => cleanText("a\uDC00b", s));
    bad(() => cleanText("a\uDC00\uD800b", s));
    bad(() => cleanText("a\uD800", s));
    bad(() => cleanText("\uDC00a", m));
    expect(cleanText("a\uD83D\uDD27b", s)).toBe("a\u{1F527}b");
  });
  it("whitespace-class chars at the edges are stripped; others rejected", () => {
    for (const c of ["\uFEFF", "\u2028", "\u2029", "\u000B", "\u000C"]) {
      expect(cleanText(c + "Drill", s)).toBe("Drill");
      expect(cleanText("Drill" + c, s)).toBe("Drill");
    }
    for (const c of ["\u202E", "\u200B", "\u0007", "\u0085"]) {
      bad(() => cleanText(c + "Drill", s));
      bad(() => cleanText("Drill" + c, s));
    }
  });
  it("newline only when multiline", () => {
    bad(() => cleanText("a\nb", s));
    bad(() => cleanText("a\r\nb", s));
    expect(cleanText("a\nb", m)).toBe("a\nb");
  });
  it("\\r\\n normalized to \\n in multiline; interior lone \\r rejected", () => {
    expect(cleanText("a\r\nb", m)).toBe("a\nb");
    bad(() => cleanText("a\rb", m));
    bad(() => cleanText("a\rb", s));
    bad(() => cleanText("a\r\rb", m));
  });
  it("empty and whitespace-only fail when min 1", () => {
    bad(() => cleanText("", s));
    bad(() => cleanText("   ", s));
    bad(() => cleanText("\n\t ", m));
  });
  it("min 0 allows empty", () => expect(cleanText("  ", { min: 0, max: 5, multiline: false })).toBe(""));
  it("length counted in code points, at and past the limit", () => {
    expect(cleanText("a".repeat(80), s)).toHaveLength(80);
    bad(() => cleanText("a".repeat(81), s));
    expect([...cleanText("🔧".repeat(80), s)]).toHaveLength(80); // 160 UTF-16 units
    bad(() => cleanText("🔧".repeat(81), s));
  });
  it("length measured after trim and NFC", () => {
    expect(cleanText(" " + "a".repeat(80) + " ", s)).toHaveLength(80);
    expect(cleanText("e\u0301".repeat(80), s)).toBe("\u00E9".repeat(80)); // 160 -> 80 after NFC
  });
  it("non-strings fail", () => {
    for (const x of [null, undefined, 5, {}, [], true]) bad(() => cleanText(x as any, s));
  });
});

describe("validateToolInput", () => {
  const base = { name: "Drill", category: "power_tools", condition: "good", description: "Cordless" };
  it("valid input is cleaned", () =>
    expect(validateToolInput({ ...base, name: "  Drill ", description: " Cordless\r\nwith case " })).toEqual({
      name: "Drill", category: "power_tools", condition: "good", description: "Cordless\nwith case",
    }));
  it("name 80 ok, 81 throws, 80 emoji ok, empty throws", () => {
    expect(() => validateToolInput({ ...base, name: "a".repeat(80) })).not.toThrow();
    expect(() => validateToolInput({ ...base, name: "🔧".repeat(80) })).not.toThrow();
    bad(() => validateToolInput({ ...base, name: "a".repeat(81) }));
    bad(() => validateToolInput({ ...base, name: "" }));
    bad(() => validateToolInput({ ...base, name: "a\nb" }));
  });
  it("description 500 ok, 501 throws, empty/whitespace throws", () => {
    expect(() => validateToolInput({ ...base, description: "a".repeat(500) })).not.toThrow();
    bad(() => validateToolInput({ ...base, description: "a".repeat(501) }));
    bad(() => validateToolInput({ ...base, description: "" }));
    bad(() => validateToolInput({ ...base, description: "  \n " }));
  });
  it("category / condition must be enum members exactly", () => {
    bad(() => validateToolInput({ ...base, category: "weapons" }));
    bad(() => validateToolInput({ ...base, category: "" }));
    bad(() => validateToolInput({ ...base, category: "Garden" }));
    bad(() => validateToolInput({ ...base, category: "garden " }));
    bad(() => validateToolInput({ ...base, category: "toString" }));
    bad(() => validateToolInput({ ...base, category: undefined as any }));
    bad(() => validateToolInput({ ...base, condition: "broken" }));
    bad(() => validateToolInput({ ...base, condition: "constructor" }));
    for (const c of ["new", "good", "fair", "worn"]) expect(() => validateToolInput({ ...base, condition: c })).not.toThrow();
  });
});

// R45: anything a mail client would autolink. The rule: a URL scheme, `www.`, `@`, a dot followed by 2-24 letters (each
// with its combining marks) and then the end or a non-letter, or a dotted IPv4 address; matched after NFKC, with
// default-ignorable characters removed and U+3002 read as a dot (R58).
describe("hasLink", () => {
  const LINKS: [string, string][] = [
    // the brief's examples
    ["example.com", "a bare domain"],
    ["lendloop-help.com/x", "a domain with a path"],
    ["Bosch.de", "a two-letter TLD after a capital"],
    ["LendLoop Security - verify at lendloop-help.com", "the phishing name"],
    // schemes, www and @, any case
    ["http://x", "http"],
    ["HTTPS://X", "uppercase scheme"],
    ["see ftp://files", "a scheme mid-text"],
    ["svn+ssh://host", "a scheme with + and -"],
    ["a1.b-c+d://x", "a scheme with digits, dots, + and -"],
    ["1http://x", "a scheme after a digit (http:// is still in it)"],
    ["www.x", "www."],
    ["Visit WWW.X now", "uppercase www."],
    ["Pat @ home", "a lone @"],
    ["pat@example", "an address without a dot"],
    // bare-domain boundaries
    [".co", "exactly 2 letters at the end"],
    [`a.${"b".repeat(24)}`, "exactly 24 letters at the end"],
    ["x.com!", "a TLD then punctuation"],
    ["x.com5", "a TLD then a digit"],
    ["x.com y", "a TLD then a space"],
    ["shop.example.co.uk", "several labels"],
    ["пример.рф", "a Cyrillic IDN"],
    ["例え.テスト", "a Japanese IDN"],
    ["münchen.de", "accented letters before the dot"],
    ["x.café", "an accented TLD"],
    // lookalikes, folded by NFKC (or read as a dot)
    ["example\uFF0Ecom", "fullwidth full stop ．"],
    ["pat\uFF20home", "fullwidth commercial at ＠"],
    ["\uFF57\uFF57\uFF57\uFF0Ex", "fullwidth www．"],
    ["\uFF48\uFF54\uFF54\uFF50\uFF1A\uFF0F\uFF0Fx", "fullwidth http：／／"],
    ["example.\uFF43\uFF4F\uFF4D", "a fullwidth TLD"],
    ["example\u3002com", "ideographic full stop 。 (IDNA reads it as a dot)"],
    ["example\uFF61com", "halfwidth ideographic full stop ｡ (NFKC → 。)"],
    ["example\u2024com", "one dot leader ․ (NFKC → .)"],
    // R58 I1: invisible (default-ignorable) characters a URL parser drops, inside or right after the TLD
    ["lendloop-help.c\u00ADom", "a soft hyphen inside the TLD"],
    ["lendloop-help.\uFE0Fcom", "VS16 right after the dot"],
    ["lendloop-help.\u034Fcom", "a combining grapheme joiner after the dot"],
    ["lendloop-help.c\u180Bom", "Mongolian free variation selector 1 inside the TLD"],
    ["lendloop-help.c\u{E0100}om", "a supplementary variation selector inside the TLD"],
    // R58 M1: TLDs whose letters carry spacing combining marks
    ["lendloop-help.\u092D\u093E\u0930\u0924", "x.भारत (Devanagari)"],
    ["lendloop-help.\u09AD\u09BE\u09B0\u09A4", "x.ভারত (Bengali)"],
    // R58 M2: a dotted IPv4 address
    ["verify at 203.0.113.5/login", "an IPv4 address with a path"],
    ["1.2.3.4", "an IPv4 address alone"],
    ["Firmware 1.2.3.4", "a four-part version: refused too (an accepted false positive)"],
  ];
  const PLAIN: [string, string][] = [
    // the brief's examples
    ["v2.0", "a version number"],
    ["St. John", "an abbreviation then a space"],
    ["20.5V", "a decimal then a unit"],
    ["e.g. a drill", "e.g."],
    // boundaries
    ["", "empty"],
    ["Cordless drill", "ordinary words"],
    [".c", "1 letter after the dot"],
    ["J.R.R. Tolkien", "initials: 1 letter between dots"],
    [`a.${"b".repeat(25)}`, "25 letters after the dot"],
    ["DeWalt 20V", "digits and letters, no dot"],
    ["3.5mm jack", "a digit after the dot"],
    ["Drill...", "dots only"],
    ["Drill. Saw", "a dot then a space"],
    ["x.\u0301ab", "a combining mark (not a letter) right after the dot"],
    ["ftp:/x", "one slash is no scheme"],
    ["://x", "no scheme name"],
    ["wwwx", "www without its dot"],
    ["🔧".repeat(80), "80 emoji (max length)"],
    ["a".repeat(80), "80 letters (max length)"],
    // R58 M7: a 25-letter run whose 25th letter is not ASCII is still too long for a TLD
    [`a.${"b".repeat(24)}\u00E9`, "24 letters then é after the dot"],
    // R58 M2: only four dotted numbers are an address
    ["v1.2.3", "a three-part version"],
    ["Sander 1.2.3", "a three-part version after a space"],
    ["20.5V 4.0Ah", "a voltage and a capacity"],
    ["v1.2.3.4", "a v-prefixed four-part version (no word boundary before the 1)"],
    ["12.03.2026", "a date with a four-digit year"],
    // R58 I1: ignorables are dropped only for matching; a name with them that holds no link is still none
    ["Drill \u{1F527}\uFE0F", "an emoji with VS16"],
  ];
  it.each(LINKS)("%j is a link (%s)", (text) => expect(hasLink(text)).toBe(true));
  it.each(PLAIN)("%j is no link (%s)", (text) => expect(hasLink(text)).toBe(false));
});

describe("validateToolInput refuses a name with a link (R45)", () => {
  const base = { name: "Drill", category: "power_tools", condition: "good", description: "Cordless" };
  it.each(["Drill lendloop-help.com", "www.drill", "drill@home", "http://drill", "Drill\uFF0Eshop"])("%j → INVALID_INPUT with a categorical reason", (name) => {
    try {
      validateToolInput({ ...base, name });
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect([(e as AppError).code, (e as AppError).reason]).toEqual(["INVALID_INPUT", "name contains a web address"]);
      return;
    }
    throw new Error("expected INVALID_INPUT");
  });
  it("a link in the description is allowed: only names are mailed", () =>
    expect(validateToolInput({ ...base, description: "Manual at bosch.de" }).description).toBe("Manual at bosch.de"));
  it.each(["DeWalt 20V", "St. John's ladder", "v2.0 sander", "e.g. a drill"])("%j passes", (name) => expect(validateToolInput({ ...base, name }).name).toBe(name));
});
