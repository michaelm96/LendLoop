// The docs checker: every citation in the docs resolves, every README command exists, and no doc claims conformance.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MATRIX } from "../security/asvs-matrix";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const exists = (path: string) => existsSync(new URL(path, ROOT));

// Tasks 4–9 add docs to these paths only. The email talking points are checked too, as a reviewer reads them.
const SECURITY = readdirSync(new URL("docs/security/", ROOT)).filter((f) => f.endsWith(".md")).map((f) => `docs/security/${f}`);
const DOCS = ["README.md", ...SECURITY, "docs/automation.md", "docs/production-note.md", "tasks/email-talking-points.md"].filter(exists);

// An ASVS ID counts only as itself: 3.4.1 is not inside 13.4.1 or 3.4.10, and "12.3.x" names no row.
const mentionsId = (md: string, id: string) => new RegExp(`(?<![\\d.])${id.replace(/\./g, "\\.")}(?!\\.?\\d)`).test(md);

// Written by the E2E setup and the secret scripts (gitignored), so a fresh checkout doesn't have them.
const UNTRACKED_OK = ["playwright/.auth/", "secrets/", "secrets-test/"];
const ROOT_ENTRIES = new Set(readdirSync(ROOT));
const EXT = /\.(ts|tsx|mjs|js|json|md|yml|yaml|sh|tsv)$/;
const LINE_CITE = /\.(ts|tsx|mjs|js|json|md|yml|yaml|sh|tsv):\d+/;
// The generated matrix quotes ASVS itself (12.1.4: "proper certification revocation"), so it is exempt here;
// tests/unit/asvs-matrix.test.ts holds every MATRIX reason to the same pattern instead.
const BANNED = /\b(compliant|certified|certification)\b/i;

// Inline code spans only: fenced blocks hold commands, not citations.
const tokens = (md: string) => [...md.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

// The skip rules look at the path part only (before the first #), so a needle may hold spaces, colons or a URL.
function citationProblem(token: string): string | null {
  const hash = token.indexOf("#");
  const path = hash === -1 ? token : token.slice(0, hash);
  if (/\s/.test(path) || path.includes("://")) return null;
  if (LINE_CITE.test(path)) return "cite a symbol, not a line";
  if (path.includes(":")) return null; // a Convex function ref such as internal/admin:setRole
  if (!ROOT_ENTRIES.has(path.split("/")[0]) && !EXT.test(path)) return null;
  if (UNTRACKED_OK.some((p) => path.startsWith(p))) return null;
  if (!exists(path)) return "path does not exist";
  if (hash !== -1 && !read(path).includes(token.slice(hash + 1))) return "needle not found";
  return null;
}

describe("docs", () => {
  it("covers at least README.md and docs/security/authorization.md", () => {
    expect(DOCS).toEqual(expect.arrayContaining(["README.md", "docs/security/authorization.md"]));
  });

  it("(a) every backticked path exists, and its #needle occurs in it", () => {
    const problems = DOCS.flatMap((doc) =>
      tokens(read(doc)).flatMap((t) => {
        const p = citationProblem(t);
        return p === null ? [] : [`${doc}: \`${t}\`: ${p}`];
      }),
    );
    expect(problems).toEqual([]);
  });

  it("(b) every `npm run <name>` in README.md names a package.json script", () => {
    const scripts = Object.keys(JSON.parse(read("package.json")).scripts);
    const named = [...read("README.md").matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((n) => !scripts.includes(n))).toEqual([]);
  });

  it("(c) no doc but the generated matrix says compliant, certified or certification", () => {
    const hits = DOCS.filter((d) => d !== "docs/security/asvs-matrix.md").flatMap((doc) => {
      const m = read(doc).match(BANNED);
      return m ? [`${doc}: ${m[0]}`] : [];
    });
    expect(hits).toEqual([]);
  });

  it("(d) the README's Environment variables section names every variable the repo reads", () => {
    const section = read("README.md").split(/^## /m).find((s) => s.startsWith("Environment variables"));
    expect(section).toBeDefined();
    const names = new Set<string>();
    for (const f of ["compose.env.example", ".env.local.example"]) for (const m of read(f).matchAll(/^([A-Z0-9_]+)=/gm)) names.add(m[1]);
    for (const m of read("docker-compose.yml").matchAll(/\$\{([A-Z0-9_]+)/g)) names.add(m[1]);
    const sources = ["app", "components", "lib", "convex"].flatMap((d) =>
      readdirSync(new URL(`${d}/`, ROOT), { recursive: true, encoding: "utf8" })
        .filter((f) => /\.(ts|tsx)$/.test(f))
        .map((f) => `${d}/${f}`),
    );
    for (const f of [...sources, "proxy.ts", "next.config.ts"].filter(exists))
      for (const m of read(f).matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1]);
    names.delete("NODE_ENV");
    expect(names.size).toBeGreaterThan(15);
    expect([...names].filter((n) => !section!.includes(`\`${n}\``))).toEqual([]);
  });

  it("(e) every gap row whose reason defers to the production note has its ID in docs/production-note.md", () => {
    const note = read("docs/production-note.md");
    const ids = Object.entries(MATRIX)
      .filter(([, row]) => row.status === "gap" && /production note/i.test(row.reason))
      .map(([id]) => id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !mentionsId(note, id))).toEqual([]);
  });

  it("(f) the email talking points quote the matrix's current counts", () => {
    const rows = Object.values(MATRIX);
    const status = (s: string) => rows.filter((r) => r.status === s).length;
    const cause = (c: string) => rows.filter((r) => r.status === "gap" && r.cause === c).length;
    const text = read("tasks/email-talking-points.md");
    expect(text).toContain(
      `${rows.length} requirements: ${status("owned")} owned, ${status("inherited")} inherited, ${status("N/A")} N/A and ${status("gap")} gaps`,
    );
    expect(text).toContain(`${cause("vendor")} vendor, ${cause("hosting")} hosting, ${cause("app")} app and ${cause("unverified")} unverified`);
    const level1 = read("docs/security/asvs-5.0-requirements.tsv")
      .split("\n")
      .filter((l) => !l.startsWith("#") && l.split("\t")[2] === "1")
      .map((l) => l.split("\t")[1]);
    expect(level1.length).toBeGreaterThan(0);
    expect(text).toContain(`Level 1 is not met: ${level1.filter((id) => MATRIX[id].status === "gap").length} of its ${level1.length} requirements are gaps`);
    const closable = rows.filter((r) => r.status === "gap" && (r.cause === "app" || r.cause === "unverified"));
    const layer4 = closable.filter((r) => /Layer 4/.test(r.reason)).length;
    expect(text).toContain(`${layer4} of those ${closable.length} are planned for Layer 4; the other ${closable.length - layer4} go to`);
  });

  it.each([
    ["(3.4.1, 3.4.4)", "3.4.1", true],
    ["ends a sentence with 7.4.1.", "7.4.1", true],
    ["only 13.4.1 here", "3.4.1", false],
    ["only 11.1.1 here", "1.1.1", false],
    ["only 7.4.10 here", "7.4.1", false],
    ["only 6.2.11 here", "6.2.1", false],
    ["12.3.x", "12.3.1", false],
  ])("control: %j mentions %j → %j", (md, id, expected) => {
    expect(mentionsId(md, id)).toBe(expected);
  });

  // Controls: the checker's own rules, so a check that passes is not vacuous.
  it.each([
    ["convex/lib/validation.ts:12", "cite a symbol, not a line"],
    ["tests/e2e/headers.spec.ts:3", "cite a symbol, not a line"],
    ["convex/nope.ts", "path does not exist"],
    ["setup-automation.sh", "path does not exist"],
    ["convex/lib/validation.ts#noSuchNeedleAnywhere", "needle not found"],
    ["convex/lib/validation.ts#hasLink", null],
    // A needle may hold spaces (a test title): only the path part decides whether the token is a citation.
    ["convex/lib/validation.ts#no such needle anywhere", "needle not found"],
    ["tests/unit/validation.test.ts#a soft hyphen inside the TLD", null],
    ["lib/csp.ts#ws:// only, never this", "needle not found"],
    ["npx convex run x#y z", null], // whitespace in the path part: a command, not a citation
    ["internal/admin:setRole", null],
    ["playwright/.auth/lender.json", null],
    ["users.ensure", null],
    ["https://example.com/x.ts", null],
    ["https://example.com/x.ts#a fragment", null],
  ])("control: %j → %j", (token, expected) => {
    expect(citationProblem(token)).toBe(expected);
  });

  it("control: fenced blocks are skipped and spans are found", () => {
    expect(tokens("a `x` b\n```bash\nnpm ci `y`\n```\n`z`")).toEqual(["x", "z"]);
  });

  it("every pg_dump command in the README runs under umask 077: the dump holds n8n's credential store", () => {
    const cmds = read("README.md").split("\n").filter((l) => l.includes("pg_dump -"));
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) expect(c, c).toMatch(/^\(umask 077; .*\)$/);
  });

  // The split changes no image, so without an up after it the owner's n8n stays on the image it runs (3.4.1, not 3.4.4).
  it("the README's split block applies the pinned images after the split, then runs the smoke test", () => {
    const block = [...read("README.md").matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((m) => m[1]).find((b) => b.includes("scripts/migrate-env-split.sh --yes"));
    const commands = (block ?? "").split("\n").map((l) => l.replace(/\s+#.*$/, "").trim());
    const at = (c: string) => commands.indexOf(c);
    expect(at("bash scripts/migrate-env-split.sh --yes")).toBeGreaterThan(at(commands.find((c) => c.includes("pg_dump"))!));
    expect(at("scripts/compose up -d --wait")).toBeGreaterThan(at("bash scripts/migrate-env-split.sh --yes"));
    expect(at("bash scripts/smoke-infra.sh")).toBeGreaterThan(at("scripts/compose up -d --wait"));
  });

  it("the README writes the Convex admin key from a checked variable, never a $(...) inside printf's arguments", () => {
    const line = read("README.md").split("\n").find((l) => l.includes("CONVEX_SELF_HOSTED_ADMIN_KEY=%s"))!;
    expect(line).toMatch(/\[ -n "\$key" \]/);
    expect(line).toMatch(/umask 077/);
    expect(line).not.toMatch(/printf[^)]*\$\(/);
  });
});
