// Checks every MATRIX row against the authoring rules and renders docs/security/asvs-matrix.md from it.
// Regenerate with: UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MATRIX, type Cause, type Row, type Status } from "../security/asvs-matrix";

const ROOT = new URL("../../", import.meta.url);
const DOC = new URL("docs/security/asvs-matrix.md", ROOT);

type Req = { id: string; level: number; text: string };
const TSV: Req[] = readFileSync(new URL("docs/security/asvs-5.0-requirements.tsv", ROOT), "utf8")
  .split("\n")
  .filter((l) => l.trim() !== "" && !l.startsWith("#"))
  .map((l) => {
    const [, id, level, text] = l.split("\t");
    return { id, level: Number(level), text };
  });
const IDS = new Set(TSV.map((r) => r.id));

// ASVS 5.0's chapter names (github.com/OWASP/ASVS, 5.0/en).
const CHAPTERS = [
  "Encoding and Sanitization", "Validation and Business Logic", "Web Frontend Security", "API and Web Service",
  "File Handling", "Authentication", "Session Management", "Authorization", "Self-contained Tokens", "OAuth and OIDC",
  "Cryptography", "Secure Communication", "Configuration", "Data Protection", "Secure Coding and Architecture",
  "Security Logging and Error Handling", "WebRTC",
];
const STATUSES: Status[] = ["owned", "inherited", "gap", "N/A"];
// In priority order: a gap takes the first cause that applies.
const CAUSES: Cause[] = ["app", "unverified", "vendor", "hosting"];
const CAUSE_MEANING: Record<Cause, string> = {
  app: "a change to LendLoop's own code, configuration, compose file, scripts or docs can close at least part of the gap.",
  unverified: "no repo change is needed if a platform does what it probably does, and a probe or test written in this repo would settle it.",
  vendor: "the shortfall is in Clerk, Convex, n8n, Next.js, Mailpit or Postgres behaviour that LendLoop can't change from this repo.",
  hosting: "closing it needs production infrastructure: TLS and certificates, HSTS preload, a CDN, an edge or WAF limit, a vault or HSM, log shipping, or separate hostnames.",
};

// Fixed by spec §7 and the Layer 3 authoring rules.
const FIXED_GAP = ["4.4.1", "7.5.3", "3.4.7", "3.3.4", "8.2.4", "11.7.1", "12.1.4", "12.1.5", "13.3.1", "13.3.3", "14.3.1", "16.4.3"];
const FIXED_NA = (id: string) => id === "2.3.5" || ["5.", "17.", "4.3.", "10.4.", "10.6."].some((p) => id.startsWith(p));
const FIXED: Record<string, Status> = Object.fromEntries(
  TSV.flatMap((r): [string, Status][] => (FIXED_GAP.includes(r.id) ? [[r.id, "gap"]] : FIXED_NA(r.id) ? [[r.id, "N/A"]] : [])),
);

// Same pattern as tests/unit/docs.test.ts (c), which exempts the generated doc because it quotes ASVS.
const BANNED = /\b(compliant|certified|certification)\b/i;

const isUrl = (e: string) => e.startsWith("https://");
// A file evidence entry resolves when its path exists and, with #needle, the file holds the needle.
function resolves(e: string): boolean {
  const hash = e.indexOf("#");
  const path = new URL(hash === -1 ? e : e.slice(0, hash), ROOT);
  if (!existsSync(path)) return false;
  return hash === -1 || (statSync(path).isFile() && readFileSync(path, "utf8").includes(e.slice(hash + 1)));
}

const cell = (s: string) => s.replace(/\|/g, "\\|");
function requirement(text: string): string {
  let s = text.replace(/^Verify that /, "");
  s = s[0].toUpperCase() + s.slice(1);
  if (s.length <= 100) return s;
  const cut = s.slice(0, 101);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:]$/, "") + "…";
}
const evidence = (r: Row) => r.evidence.map((e) => (isUrl(e) ? `<${e}>` : `\`${e}\``)).join(", ");

function renderMatrixDoc(matrix: Record<string, Row>): string {
  const count = (level: number | null, status: Status) => TSV.filter((r) => (level === null || r.level === level) && matrix[r.id].status === status).length;
  const levelRow = (label: string, level: number | null) =>
    `| ${label} | ${STATUSES.map((s) => count(level, s)).join(" | ")} | ${TSV.filter((r) => level === null || r.level === level).length} |`;
  const gaps = (level: number | null, cause: Cause | null) =>
    TSV.filter((r) => (level === null || r.level === level) && matrix[r.id].status === "gap" && (cause === null || matrix[r.id].cause === cause)).length;
  const causeRow = (label: string, cause: Cause | null) => `| ${label} | ${[1, 2, 3, null].map((l) => gaps(l, cause)).join(" | ")} |`;
  const status = (row: Row) => (row.status === "gap" ? `gap (${row.cause})` : row.status);
  return [
    "# ASVS 5.0 matrix",
    "",
    "<!-- Generated from tests/security/asvs-matrix.ts by tests/unit/asvs-matrix.test.ts. Do not edit by hand. Regenerate with: UPDATE_DOCS=1 npx vitest run tests/unit/asvs-matrix.test.ts -->",
    "",
    `Every OWASP ASVS 5.0 requirement, classified for LendLoop, with a Level 3 bar as the target. Level 1 is not yet met: ${count(1, "gap")} of its ${TSV.filter((r) => r.level === 1).length} requirements are gaps, and the summary below lists the open gaps at every level. This matrix is a classification, not a claim of conformance: each row says who carries the requirement and on what evidence, and every shortfall stays listed as a gap.`,
    "",
    "- **owned**: LendLoop's own code or configuration does it. Evidence cites the file that enforces it and, where one exists, the test that proves it.",
    "- **inherited**: a platform does it (Clerk, Convex, Next.js, n8n or the browser). Evidence cites a spike probe in `docs/spike/layer0-results.md` or the vendor's documentation.",
    "- **gap**: not met, or only partly met. The reason says what is covered and where the rest is tracked: Layer 4, the production note, or an accepted decision. The Status cell also names the gap's cause (see Gaps by cause): **app** and **unverified** gaps are the ones this repo can still close, in whole or in part; **vendor** and **hosting** gaps are not. By owner decision (2026-12-04), the **app** and **unverified** gaps left at submission are planned for Layer 4, except where the reason sends one to the production note or records an acceptance.",
    "- **N/A**: the feature the requirement is about does not exist in LendLoop (for example file uploads, GraphQL or WebRTC).",
    "",
    "L is the requirement's ASVS level. Evidence is `path#needle`: a file, and text that occurs in it (a symbol or a test title); `tests/unit/asvs-matrix.test.ts` checks that every one resolves. End-to-end evidence comes from Playwright in Chromium only.",
    "",
    "## Summary",
    "",
    "| Level | owned | inherited | gap | N/A | total |",
    "|---|---|---|---|---|---|",
    levelRow("L1", 1),
    levelRow("L2", 2),
    levelRow("L3", 3),
    levelRow("All", null),
    "",
    "## Gaps by cause",
    "",
    "Each gap takes the first of these causes that applies, in this order:",
    "",
    ...CAUSES.map((c) => `- **${c}**: ${CAUSE_MEANING[c]}`),
    "",
    "| Cause | L1 | L2 | L3 | All |",
    "|---|---|---|---|---|",
    ...CAUSES.map((c) => causeRow(c, c)),
    causeRow("All gaps", null),
    ...CHAPTERS.flatMap((name, i) => {
      const reqs = TSV.filter((r) => r.id.split(".")[0] === String(i + 1));
      return [
        "",
        `## V${i + 1} ${name}`,
        "",
        "| ID | L | Requirement | Status | Reason | Evidence |",
        "|---|---|---|---|---|---|",
        ...reqs.map((r) => {
          const row = matrix[r.id];
          return `| ${r.id} | ${r.level} | ${cell(requirement(r.text))} | ${status(row)} | ${cell(row.reason)} | ${cell(evidence(row))} |`;
        }),
      ];
    }),
    "",
  ].join("\n");
}

const ROWS = Object.entries(MATRIX);

describe("ASVS matrix rows", () => {
  it("every key is an ASVS 5.0 ID", () => {
    expect(Object.keys(MATRIX).filter((id) => !IDS.has(id))).toEqual([]);
  });

  // Completeness: the matrix classifies every requirement, so the generator never meets an unclassified one.
  it("the TSV holds 345 unique requirements, 70 at L1, 183 at L2 and 92 at L3", () => {
    expect(TSV).toHaveLength(345);
    expect(IDS.size).toBe(345);
    expect([1, 2, 3].map((l) => TSV.filter((r) => r.level === l).length)).toEqual([70, 183, 92]);
  });

  it("every ASVS 5.0 requirement has a row: the keys are exactly the TSV's IDs", () => {
    expect(TSV.filter((r) => !(r.id in MATRIX)).map((r) => r.id)).toEqual([]);
    expect(Object.keys(MATRIX).sort()).toEqual([...IDS].sort());
  });

  it("every row takes its level from the TSV: each key joins to exactly one requirement with a level of 1 to 3", () => {
    const bad = Object.keys(MATRIX).filter((id) => {
      const reqs = TSV.filter((r) => r.id === id);
      return reqs.length !== 1 || ![1, 2, 3].includes(reqs[0].level);
    });
    expect(bad).toEqual([]);
  });

  it("every chapter V1–V17 has rows", () => {
    expect(CHAPTERS.map((_, i) => Object.keys(MATRIX).filter((id) => id.split(".")[0] === String(i + 1)).length).filter((n) => n === 0)).toEqual([]);
  });

  it.each(ROWS)("%s: reason is one non-empty line of at most 300 characters, free of conformance words", (_id, row) => {
    expect(row.reason.trim()).not.toBe("");
    expect(row.reason).not.toMatch(/[\n\r\u2028\u2029]/);
    expect(row.reason.length).toBeLessThanOrEqual(300);
    expect(row.reason).not.toMatch(BANNED);
  });

  it.each(ROWS)("%s: evidence cites symbols, not lines, and every file entry resolves", (_id, row) => {
    for (const e of row.evidence) {
      expect(e).not.toMatch(/:\d+$|#L\d+$/);
      expect(e).not.toMatch(/[`|]/); // they would break the rendered code span
      if (!isUrl(e)) expect(resolves(e), e).toBe(true);
    }
  });

  it.each(ROWS)("%s: a gap row has exactly one cause, and no other row has one", (_id, row) => {
    if (row.status === "gap") expect(CAUSES).toContain(row.cause);
    else expect(row).not.toHaveProperty("cause");
  });

  it.each(ROWS)("%s: status has the evidence or tracking it needs", (_id, row) => {
    const needles = row.evidence.filter((e) => !isUrl(e) && e.includes("#") && resolves(e));
    if (row.status === "owned") expect(needles.length).toBeGreaterThan(0);
    if (row.status === "inherited") expect(needles.length + row.evidence.filter(isUrl).length).toBeGreaterThan(0);
    if (row.status === "gap") expect(row.reason).toMatch(/Layer 4|production note|accepted/i);
  });

  it("every fixed ID present has its fixed status (spec §7)", () => {
    const wrong = Object.entries(FIXED).filter(([id, s]) => id in MATRIX && MATRIX[id].status !== s);
    expect(wrong).toEqual([]);
  });

  it("control: the fixed list holds the spec's IDs", () => {
    expect(FIXED["14.3.1"]).toBe("gap");
    expect(FIXED["2.3.5"]).toBe("N/A");
    expect(Object.keys(FIXED).filter((id) => id.startsWith("5."))).toHaveLength(13);
    expect(Object.values(FIXED).filter((s) => s === "gap")).toHaveLength(FIXED_GAP.length);
  });

  // Controls: if resolves() were always true, every evidence check above would pass vacuously.
  it.each([
    ["convex/nope.ts", false],
    ["convex/lib/validation.ts#noSuchNeedleAnywhere", false],
    ["convex/lib#hasLink", false], // a directory never holds a needle
    ["convex/lib/validation.ts#hasLink", true],
  ])("control: resolves(%j) → %j", (e, expected) => {
    expect(resolves(e)).toBe(expected);
  });

  it("control: requirement text drops 'Verify that ' and cuts at a word boundary", () => {
    expect(requirement("Verify that a b")).toBe("A b");
    const long = requirement(`Verify that ${"word ".repeat(40)}`);
    expect(long.length).toBeLessThanOrEqual(101);
    expect(long).toMatch(/word…$/);
  });

  it("docs/security/asvs-matrix.md is generated from the matrix", () => {
    const doc = renderMatrixDoc(MATRIX);
    if (process.env.UPDATE_DOCS === "1") writeFileSync(DOC, doc);
    expect(readFileSync(DOC, "utf8")).toBe(doc);
  });
});
