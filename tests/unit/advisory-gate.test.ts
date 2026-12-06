// ASVS 15.2.1, 15.1.2, 15.2.4: the supply-chain job in .github/workflows/ci.yml SBOMs the lockfile, every pinned image and
// the pinned Clerk scripts, matches them with Grype and holds every advisory to the remediation time frames in
// docs/security/risky-components.md through the ledger, security/advisories.json (scripts/advisory-gate.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findingsFromGrype, gate, sbomProblem } from "../../scripts/advisory-gate.mjs";
import { clerkScriptVersions } from "../../scripts/clerk-script-versions.mjs";

const ROOT = new URL("../../", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, ROOT), "utf8");

const TODAY = "2026-12-20";
const daysAgo = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const daysOn = (n: number) => daysAgo(-n);

const COMPONENT = "pkg:apk/alpine/busybox@1.37.0-r18?arch=x86_64&distro=alpine-3.22.2";
const finding = (severity: string, id = "CVE-2026-0001", component = COMPONENT) => ({ id, component, severity });
type Exception = { reason?: string; vendor?: string; until?: string } | null;
const entry = (severity: string, firstSeen: string, exception: Exception = null, id = "CVE-2026-0001", component = COMPONENT) => ({
  id,
  component,
  severity,
  firstSeen,
  exception,
});
const run = (findings: ReturnType<typeof finding>[], advisories: ReturnType<typeof entry>[], today = TODAY) =>
  gate(findings, { advisories }, today);

describe("gate", () => {
  it('an advisory missing from the ledger fails, naming the id, component and "add it with firstSeen = today"', () => {
    const { problems } = run([finding("Low")], []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("CVE-2026-0001");
    expect(problems[0]).toContain(COMPONENT);
    expect(problems[0]).toContain(`add it with firstSeen = ${TODAY}`);
  });

  it.each([
    ["High", 7],
    ["Critical", 3],
    ["Medium", 30],
    ["Low", 90],
    ["Negligible", 90],
    ["Unknown", 90],
  ])("a %s first seen %i days ago passes, and a day later fails", (severity, days) => {
    expect(run([finding(severity)], [entry(severity, daysAgo(days))]).problems).toEqual([]);
    const { problems } = run([finding(severity)], [entry(severity, daysAgo(days + 1))]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${days}-day deadline`);
  });

  it("the deadline follows the finding's severity, not the ledger's: a re-rated advisory is held to its new one", () => {
    expect(run([finding("Critical")], [entry("Medium", daysAgo(4))]).problems[0]).toContain("3-day deadline");
  });

  it("an expired exception fails; an unexpired one passes", () => {
    const exception = (until: string) => ({ reason: "no fixed version", vendor: "Alpine", until });
    const old = daysAgo(60); // past every deadline but Low's
    expect(run([finding("High")], [entry("High", old, exception(TODAY))]).problems).toEqual([]);
    expect(run([finding("High")], [entry("High", old, exception(daysOn(30)))]).problems).toEqual([]);
    const { problems } = run([finding("High")], [entry("High", old, exception(daysAgo(1)))]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`exception expired on ${daysAgo(1)}`);
  });

  it('a ledger entry no longer found passes (fixed upstream), and is listed as "can be removed"', () => {
    const { problems, removable } = run([], [entry("Critical", daysAgo(400))]);
    expect(problems).toEqual([]);
    expect(removable).toHaveLength(1);
    expect(removable[0]).toContain("CVE-2026-0001");
    expect(removable[0]).toContain("can be removed");
  });

  it("the same advisory on the same package in several SBOMs is one ledger entry; another package is another", () => {
    const other = "pkg:apk/alpine/busybox@1.36.1-r29?arch=x86_64&distro=alpine-3.21.3";
    const { problems } = run([finding("High"), finding("High"), finding("High", undefined, other)], [entry("High", TODAY)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(other);
  });

  it.each([
    ["without a reason", { vendor: "Alpine", until: daysOn(10) }],
    ["without a vendor", { reason: "no fix", until: daysOn(10) }],
    ["without an until", { reason: "no fix", vendor: "Alpine" }],
    ["with an empty reason", { reason: " ", vendor: "Alpine", until: daysOn(10) }],
    ["with an until that is no date", { reason: "no fix", vendor: "Alpine", until: "2026-02-30" }],
  ])("an exception %s is refused as a malformed ledger", (_label, exception) => {
    const { problems } = run([finding("High")], [entry("High", TODAY, exception)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^malformed ledger: advisories\[0\] \(CVE-2026-0001\): exception/);
  });

  it.each([
    ["a firstSeen that is no date (it would never age)", { firstSeen: "2026-13-01" }, /firstSeen/],
    ["a firstSeen after today (it would hold the clock back)", { firstSeen: daysOn(1) }, /after today/],
    ["a severity Grype doesn't use", { severity: "Moderate" }, /severity/],
    ["a missing exception field (null is the explicit none)", { exception: undefined }, /exception/],
  ])("%s is refused as a malformed ledger", (_label, override, message) => {
    const { problems } = run([finding("High")], [{ ...entry("High", TODAY), ...override } as ReturnType<typeof entry>]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^malformed ledger/);
    expect(problems[0]).toMatch(message);
  });

  it("an entry listed twice, or a ledger without an advisories array, is malformed", () => {
    expect(run([], [entry("High", TODAY), entry("High", TODAY)]).problems[0]).toMatch(/^malformed ledger.*twice/);
    expect(gate([], {} as never, TODAY).problems).toEqual(["malformed ledger: no advisories array"]);
  });

  it("a today that is no date fails rather than passing every deadline", () => {
    expect(run([finding("High")], [entry("High", "2020-01-01")], "20261220").problems[0]).toMatch(/today/);
  });

  it("a finding with a severity outside the deadline table fails", () => {
    expect(run([finding("Severe")], [entry("High", TODAY)]).problems[0]).toMatch(/severity Severe/);
  });

  it("the committed ledger is well formed", () => {
    const ledger = JSON.parse(read("security/advisories.json"));
    expect(gate([], ledger, new Date().toISOString().slice(0, 10)).problems).toEqual([]);
  });
});

describe("findingsFromGrype", () => {
  it("takes the advisory id, the package's purl and Grype's severity from each match", () => {
    const report = {
      matches: [
        { vulnerability: { id: "CVE-2026-0002", severity: "Critical" }, artifact: { name: "busybox", version: "1.37.0-r18", type: "apk", purl: COMPONENT } },
        { vulnerability: { id: "GHSA-aaaa-bbbb-cccc", severity: "Medium" }, artifact: { name: "x", version: "1.0.0", type: "binary", purl: "" } },
      ],
    };
    expect(findingsFromGrype(report)).toEqual([
      { id: "CVE-2026-0002", component: COMPONENT, severity: "Critical" },
      { id: "GHSA-aaaa-bbbb-cccc", component: "binary:x@1.0.0", severity: "Medium" },
    ]);
  });

  it("refuses anything but Grype JSON, so a broken scan can't pass as a clean one", () => {
    expect(() => findingsFromGrype({}, "grype/x.json")).toThrow(/grype\/x.json/);
    expect(() => findingsFromGrype({ matches: [{ vulnerability: {}, artifact: {} }] })).toThrow();
  });
});

describe("an empty scan can't pass", () => {
  const busybox = { type: "library", name: "busybox", purl: COMPONENT };
  it("an SBOM must list at least one package (a component with a purl)", () => {
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [busybox] }, "sbom/x.cdx.json")).toBeNull();
    // What Syft writes when it finds nothing: no components at all (the Clerk tarballs without the package cataloger).
    expect(sbomProblem({ bomFormat: "CycloneDX" }, "sbom/x.cdx.json")).toMatch(/^sbom\/x.cdx.json: lists no package/);
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [{ type: "operating-system", name: "alpine" }, { type: "file", name: "/etc/passwd" }] })).toMatch(/lists no package/);
    expect(sbomProblem({ matches: [] })).toMatch(/not a CycloneDX SBOM/);
  });

  // The CLI as CI runs it, on files: sbom/<name>.cdx.json and reports/<name>.json.
  const runCli = (sbom: object | null, report: object | null, advisories: object[]) => {
    const dir = mkdtempSync(join(tmpdir(), "advisory-gate-"));
    try {
      mkdirSync(join(dir, "sbom"));
      mkdirSync(join(dir, "reports"));
      const args = [];
      if (sbom) writeFileSync(join(dir, "sbom/image-x.cdx.json"), JSON.stringify(sbom));
      if (report) writeFileSync(join(dir, "reports/image-x.json"), JSON.stringify(report));
      writeFileSync(join(dir, "ledger.json"), JSON.stringify({ advisories }));
      if (sbom) args.push(join(dir, "sbom/image-x.cdx.json"));
      if (report) args.push(join(dir, "reports/image-x.json"));
      try {
        const out = execFileSync(process.execPath, [new URL("scripts/advisory-gate.mjs", ROOT).pathname, ...args, "--ledger", join(dir, "ledger.json"), "--today", TODAY], { encoding: "utf8", stdio: "pipe" });
        return { code: 0, out };
      } catch (e) {
        const err = e as { status: number; stdout: string; stderr: string };
        return { code: err.status, out: err.stdout + err.stderr };
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const ledgered = [entry("High", TODAY, { reason: "no fix", vendor: "Alpine", until: TODAY })];

  it("an image whose SBOM came back empty fails the run, rather than turning its ledger entries into removable ones", () => {
    const { code, out } = runCli({ bomFormat: "CycloneDX" }, { matches: [] }, ledgered);
    expect(code).toBe(1);
    expect(out).toContain("lists no package");
    expect(out).not.toContain("can be removed");
  });

  it("an SBOM with no Grype report beside it fails; without any SBOM the CLI refuses to run", () => {
    expect(runCli({ bomFormat: "CycloneDX", components: [busybox] }, null, ledgered).code).toBe(1);
    expect(runCli({ bomFormat: "CycloneDX", components: [busybox] }, null, ledgered).out).toContain("no Grype report beside it");
    expect(runCli(null, { matches: [] }, ledgered).code).toBe(1);
  });

  it("control: a scan with packages and the ledger's advisory passes", () => {
    const report = { matches: [{ vulnerability: { id: "CVE-2026-0001", severity: "High" }, artifact: { name: "busybox", version: "1.37.0-r18", type: "apk", purl: COMPONENT } }] };
    const { code, out } = runCli({ bomFormat: "CycloneDX", components: [busybox] }, report, ledgered);
    expect(out).toContain("1 SBOMs, each listing packages");
    expect(code).toBe(0);
  });
});

describe("the supply-chain job", () => {
  const ci = read(".github/workflows/ci.yml");
  const job = /^ {2}supply-chain:\n([\s\S]*?)(?=^ {2}\S|(?![\s\S]))/m.exec(ci)?.[1] ?? "";

  it("scans every image docker-compose.yml runs and every base image the Dockerfile builds from, and no other", () => {
    const listed = /^ {6}IMAGES: \|\n((?: {8}\S+\n)+)/m.exec(job)?.[1].split("\n").map((l) => l.trim()).filter(Boolean) ?? [];
    const compose = [...read("docker-compose.yml").matchAll(/^ +image: (\S+)/gm)].map((m) => m[1]);
    const from = [...read("Dockerfile").matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
    expect(compose.length).toBeGreaterThan(6);
    expect(from.length).toBeGreaterThan(0);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...new Set([...compose, ...from])].sort());
  });

  it("gates on the ledger, and runs on the same triggers as the audit job (the weekly run included)", () => {
    expect(job).toContain("node scripts/advisory-gate.mjs sbom/*.cdx.json reports/*.json --ledger security/advisories.json");
    expect(job).toContain("node scripts/clerk-script-versions.mjs");
    expect(job).not.toMatch(/^ {4}if:/m);
    expect(ci).toMatch(/^on:\n {2}pull_request:[\s\S]*^ {2}schedule:/m);
  });
});

describe("the Clerk script pins: one source for every build and the scan", () => {
  const PINS = "security/clerk-scripts.json";
  const NAMES = ["NEXT_PUBLIC_CLERK_JS_VERSION", "NEXT_PUBLIC_CLERK_UI_VERSION"];

  it("security/clerk-scripts.json holds exact versions, which the scan reads", () => {
    expect(clerkScriptVersions(JSON.parse(read(PINS)))).toEqual({ js: "6.50.1", ui: "1.47.2" });
    expect(read("scripts/clerk-script-versions.mjs")).toContain(`new URL("../${PINS}", import.meta.url)`);
  });

  it("next.config.ts sets both names from that file, over the environment, so next dev, next build and the app image load them", () => {
    const config = read("next.config.ts");
    expect(config).toContain(`import clerkScripts from "./${PINS}";`);
    for (const n of NAMES) expect(config).toContain(`process.env.${n} = clerkScripts.${n};`);
    // The app image builds from the whole context (COPY . .), so it gets both files.
    const ignored = read(".dockerignore").split("\n").map((l) => l.trim());
    expect(ignored.filter((p) => ["security", "next.config.ts", "security/clerk-scripts.json"].includes(p))).toEqual([]);
    expect(read("Dockerfile")).toContain("COPY . .");
  });

  it("no second source: no env file, compose file or Dockerfile sets either name", () => {
    for (const f of [".env.local.example", "compose.env.example", "docker-compose.yml", "docker-compose.test.yml", "Dockerfile"])
      for (const n of NAMES) expect(read(f), `${f} sets ${n}`).not.toContain(n);
  });

  it.each([
    ["a major-version tag", { NEXT_PUBLIC_CLERK_JS_VERSION: "6", NEXT_PUBLIC_CLERK_UI_VERSION: "1.47.2" }],
    ["a missing UI version", { NEXT_PUBLIC_CLERK_JS_VERSION: "6.50.1" }],
    ["a range", { NEXT_PUBLIC_CLERK_JS_VERSION: "^6.50.1", NEXT_PUBLIC_CLERK_UI_VERSION: "1.47.2" }],
  ])("refuses %s: the scan must name the exact script the browser loads", (_label, pins) => {
    expect(() => clerkScriptVersions(pins)).toThrow(/exact version/);
  });
});
