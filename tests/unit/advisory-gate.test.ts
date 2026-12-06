// ASVS 15.2.1, 15.1.2, 15.2.4: the supply-chain job in .github/workflows/ci.yml SBOMs the lockfile, every pinned image and
// the pinned Clerk scripts, matches them with Grype and holds every advisory to the remediation time frames in
// docs/security/risky-components.md through the ledger, security/advisories.json (scripts/advisory-gate.mjs).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findingsFromGrype, gate } from "../../scripts/advisory-gate.mjs";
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
    expect(job).toContain("node scripts/advisory-gate.mjs reports/*.json --ledger security/advisories.json");
    expect(job).toContain("node scripts/clerk-script-versions.mjs");
    expect(job).not.toMatch(/^ {4}if:/m);
    expect(ci).toMatch(/^on:\n {2}pull_request:[\s\S]*^ {2}schedule:/m);
  });
});

describe("clerkScriptVersions", () => {
  it("reads the exact clerk-js and UI versions from .env.local.example", () => {
    expect(clerkScriptVersions(read(".env.local.example"))).toEqual({ js: "6.50.1", ui: "1.47.2" });
  });

  it.each([
    ["a major-version tag", "NEXT_PUBLIC_CLERK_JS_VERSION=6\nNEXT_PUBLIC_CLERK_UI_VERSION=1.47.2\n"],
    ["a missing UI version", "NEXT_PUBLIC_CLERK_JS_VERSION=6.50.1\n"],
    ["a range", "NEXT_PUBLIC_CLERK_JS_VERSION=^6.50.1\nNEXT_PUBLIC_CLERK_UI_VERSION=1.47.2\n"],
  ])("refuses %s: the scan must name the exact script the browser loads", (_label, text) => {
    expect(() => clerkScriptVersions(text)).toThrow(/exact version/);
  });
});
