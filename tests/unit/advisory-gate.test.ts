// ASVS 15.2.1, 15.1.2, 15.2.4: the supply-chain job in .github/workflows/ci.yml SBOMs the lockfile, every pinned image and
// the pinned Clerk scripts, matches them with Grype and holds every advisory to the remediation time frames in
// docs/security/risky-components.md through the ledger, security/advisories.json (scripts/advisory-gate.mjs).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEADLINE_DAYS, findingsFromGrype, gate, runtimeProblem, sbomProblem } from "../../scripts/advisory-gate.mjs";
import { clerkScriptVersions } from "../../scripts/clerk-script-versions.mjs";
import { MATRIX } from "../security/asvs-matrix";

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
// A Grype JSON report with its descriptor; db defaults to a healthy one built the day before TODAY.
function grypeReport(matches: object[], db?: object) {
  const built = `${daysAgo(1)}T06:20:04Z`;
  return {
    matches,
    distro: { name: "alpine", version: "3.22.2", idLike: ["alpine"] },
    descriptor: {
      name: "grype",
      version: "0.122.1",
      configuration: { db: { "validate-age": true, "max-allowed-built-age": 432000000000000 } as Record<string, unknown> },
      db: db ?? {
        status: { schemaVersion: "v6.1.10", from: "https://grype.anchore.io/databases/v6/x.tar.zst", built, path: "/db/6/vulnerability.db", valid: true },
        providers: { alpine: { captured: built, input: "xxh64:0953ee09bb06cafe" } },
      },
    },
  };
}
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

  it("an exception more than 30 days out is malformed: 30 days passes, 31 fails", () => {
    const exception = (until: string) => ({ reason: "no fixed version", vendor: "Alpine", until });
    expect(run([finding("High")], [entry("High", daysAgo(60), exception(daysOn(30)))]).problems).toEqual([]);
    const { problems } = run([finding("High")], [entry("High", daysAgo(60), exception(daysOn(31)))]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^malformed ledger: advisories\[0\] \(CVE-2026-0001\): exception until .* more than 30 days after today/);
  });

  it("an exception holds only while the finding is no stricter than its ledger severity: a re-rate upward fails, naming both", () => {
    const exception = { reason: "no fixed version", vendor: "Alpine", until: daysOn(10) };
    const { problems } = run([finding("Critical")], [entry("Medium", daysAgo(1), exception)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("CVE-2026-0001");
    expect(problems[0]).toMatch(/Medium.*Critical|Critical.*Medium/);
    // the same or a milder severity keeps the exception (Low, Negligible and Unknown share one deadline)
    expect(run([finding("Medium")], [entry("Medium", daysAgo(60), exception)]).problems).toEqual([]);
    expect(run([finding("Low")], [entry("Medium", daysAgo(60), exception)]).problems).toEqual([]);
    expect(run([finding("Unknown")], [entry("Negligible", daysAgo(60), exception)]).problems).toEqual([]);
  });

  it("the same advisory on the same package in several reports keeps its strictest severity, not the last", () => {
    const tenDays = entry("High", daysAgo(10)); // past High's 7 days, within Medium's 30
    expect(run([finding("High"), finding("Medium")], [tenDays]).problems[0]).toContain("7-day deadline");
    expect(run([finding("Medium"), finding("High")], [tenDays]).problems[0]).toContain("7-day deadline");
    // a severity with no deadline is never hidden behind a known one
    expect(run([finding("Severe"), finding("Low")], [entry("Low", TODAY)]).problems[0]).toMatch(/severity Severe/);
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

  // Checked on the later of the newest firstSeen and today (UTC), but never past tomorrow: today alone can still be the day
  // before an entry seeded today (a UTC+8 machine before 08:00), which the gate rightly calls "after today"; the newest
  // firstSeen alone would call a renewed exception (until more than 30 days after it) malformed; and the cap keeps a
  // future-dated firstSeen (a typo) failing.
  const checkDay = (ledger: { advisories: { firstSeen: string }[] }, now = Date.now()) => {
    const newest = ledger.advisories.map((a) => a.firstSeen).sort().at(-1)!;
    const today = new Date(now).toISOString().slice(0, 10);
    const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10);
    return [newest > today ? newest : today, tomorrow].sort()[0];
  };
  it("the committed ledger is well formed", () => {
    const ledger = JSON.parse(read("security/advisories.json"));
    expect(gate([], ledger, checkDay(ledger)).problems).toEqual([]);
  });
  it("that check's day: today, the newest firstSeen up to tomorrow, never later, so a firstSeen typo past tomorrow fails", () => {
    const now = Date.parse(`${TODAY}T12:00:00Z`);
    const at = (firstSeen: string) => ({ advisories: [entry("Low", firstSeen)] });
    expect(checkDay(at(daysAgo(3)), now)).toBe(TODAY);
    expect(checkDay(at(daysOn(1)), now)).toBe(daysOn(1)); // seeded "today" on a machine ahead of UTC
    expect(checkDay(at(daysOn(5)), now)).toBe(daysOn(1));
    expect(gate([], at(daysOn(5)), checkDay(at(daysOn(5)), now)).problems[0]).toMatch(/firstSeen .* is after today/);
  });

  // An owner-deferred exception (docs/security/risky-components.md: the fix is LendLoop's, put off) is a gap of LendLoop's
  // own: 15.2.1 can't be owned while one stands. One marker for both kinds: the reason starts "Owner-deferred", and
  // the vendor, who makes the change, is LendLoop.
  it("15.2.1 stays a gap while any exception is owner-deferred", () => {
    type Advisory = { id: string; exception: { reason: string; vendor: string } | null };
    const all: Advisory[] = JSON.parse(read("security/advisories.json")).advisories;
    const deferred = all.filter((a) => a.exception !== null && /^Owner-deferred\b/.test(a.exception.reason));
    for (const a of all.filter((a) => a.exception !== null)) {
      expect(/^Owner-deferred\b/.test(a.exception!.reason), `${a.id}: an Owner-deferred reason iff a LendLoop vendor`).toBe(a.exception!.vendor.startsWith("LendLoop"));
    }
    // Deliberate for today (ws, n8n 3.5.3; the node image's npm is build stage only since Part B Task 5): remove this line
    // with the last owner-deferred exception, when 15.2.1 can be reconsidered.
    expect(deferred.length).toBeGreaterThan(0);
    expect([MATRIX["15.2.1"].status, MATRIX["15.2.1"].cause]).toEqual(["gap", "app"]);
  });

  // The exceptions are what 15.2.1's gate passes on, so the matrix discloses them, recounted from the ledger.
  it("15.2.1's reason gives the ledger's exception counts, their staggered until dates, and that CI isn't enforced", () => {
    type Advisory = { severity: string; exception: { reason: string; until: string } | null };
    const all: Advisory[] = JSON.parse(read("security/advisories.json")).advisories;
    const excepted = all.filter((a) => a.exception !== null);
    const bySeverity = Object.keys(DEADLINE_DAYS)
      .map((s) => [s, excepted.filter((a) => a.severity === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`)
      .join(", ");
    const fixedUpstream = excepted.filter((a) => ["Critical", "High"].includes(a.severity) && /\bFixed in\b/.test(a.exception!.reason)).length;
    const reason = MATRIX["15.2.1"].reason;
    expect(reason).toContain(
      `Policy exceptions: ${excepted.length} of ${all.length.toLocaleString("en-US")} (${bySeverity}; ${fixedUpstream} Critical/High fixed upstream, not in our pins), until 2026-12-27 (Critical, High), 2027-01-03 (Medium), 2027-01-05 (Low, Negligible).`,
    );
    expect(reason).toContain("CI isn't enforced");
  });
});

describe("the owner's expiry schedule (2026-12-07)", () => {
  it("every exception expires by its severity: Critical/High 2026-12-27, Medium 2027-01-03, the rest 2027-01-05", () => {
    type Advisory = { id: string; severity: string; exception: { until: string } | null };
    const all: Advisory[] = JSON.parse(read("security/advisories.json")).advisories;
    const schedule: Record<string, string> = { Critical: "2026-12-27", High: "2026-12-27", Medium: "2027-01-03" };
    const excepted = all.filter((a) => a.exception !== null);
    expect(excepted.length).toBeGreaterThan(0);
    for (const a of excepted) {
      expect(a.exception!.until, `${a.id} (${a.severity})`).toBe(schedule[a.severity] ?? "2027-01-05");
    }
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
  const alpine = { type: "operating-system", name: "alpine", version: "3.22.2" }; // what Syft writes for every image
  it("an SBOM must list at least one package (a component with a purl)", () => {
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [busybox] }, "sbom/x.cdx.json")).toBeNull();
    // What Syft writes when it finds nothing: no components at all (the Clerk tarballs without the package cataloger).
    expect(sbomProblem({ bomFormat: "CycloneDX" }, "sbom/x.cdx.json")).toMatch(/^sbom\/x.cdx.json: lists no package/);
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [{ type: "operating-system", name: "alpine" }, { type: "file", name: "/etc/passwd" }] })).toMatch(/lists no package/);
    expect(sbomProblem({ matches: [] })).toMatch(/not a CycloneDX SBOM/);
  });

  // The CLI as CI runs it, on files: sbom/<name>.cdx.json and reports/<name>.json for each name (the same SBOM and
  // report under each), with CI's IMAGES list (one image, x, by default; null leaves --images out).
  const runCli = (sbom: object | null, report: object | null, advisories: object[], name: string | string[] = "image-x", images: string | null = "x@sha256:01") => {
    const dir = mkdtempSync(join(tmpdir(), "advisory-gate-"));
    try {
      mkdirSync(join(dir, "sbom"));
      mkdirSync(join(dir, "reports"));
      const args = [];
      writeFileSync(join(dir, "ledger.json"), JSON.stringify({ advisories }));
      for (const n of [name].flat()) {
        if (sbom) writeFileSync(join(dir, `sbom/${n}.cdx.json`), JSON.stringify(sbom));
        if (report) writeFileSync(join(dir, `reports/${n}.json`), JSON.stringify(report));
        if (sbom) args.push(join(dir, `sbom/${n}.cdx.json`));
        if (report) args.push(join(dir, `reports/${n}.json`));
      }
      if (images !== null) args.push("--images", images);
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
  const sbom = { bomFormat: "CycloneDX", components: [alpine, busybox] };
  const match = { vulnerability: { id: "CVE-2026-0001", severity: "High" }, artifact: { name: "busybox", version: "1.37.0-r18", type: "apk", purl: COMPONENT } };

  it("an image whose SBOM came back empty fails the run, rather than turning its ledger entries into removable ones", () => {
    const { code, out } = runCli({ bomFormat: "CycloneDX" }, { matches: [] }, ledgered);
    expect(code).toBe(1);
    expect(out).toContain("lists no package");
    expect(out).not.toContain("can be removed");
  });

  it("an SBOM with no Grype report beside it fails; without any SBOM the CLI refuses to run", () => {
    expect(runCli(sbom, null, ledgered).code).toBe(1);
    expect(runCli(sbom, null, ledgered).out).toContain("no Grype report beside it");
    expect(runCli(null, grypeReport([]), ledgered).code).toBe(1);
  });

  // Every image SBOM in CI run 47636408149 lists an operating-system component and every image report names its distro;
  // the lockfile's and the Clerk scripts' have neither. Without them Grype matches no OS package, which reads as clean.
  it("an image SBOM without an operating-system component, or an image report with no distro name, fails", () => {
    const noOs = runCli({ bomFormat: "CycloneDX", components: [busybox] }, grypeReport([match]), ledgered);
    expect(noOs.code).toBe(1);
    expect(noOs.out).toContain("sbom/image-x.cdx.json: lists no operating-system component");
    const report = { ...grypeReport([]), distro: { name: "", version: "", idLike: null } };
    const noDistro = runCli(sbom, report, ledgered);
    expect(noDistro.code).toBe(1);
    expect(noDistro.out).toContain("reports/image-x.json: names no distro");
    expect(noDistro.out).not.toContain("can be removed");
  });

  it("control: an SBOM that is not an image's (the lockfile, a Clerk script) needs no operating system or distro", () => {
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [busybox] }, "sbom/npm.cdx.json")).toBeNull();
    expect(sbomProblem({ bomFormat: "CycloneDX", components: [busybox] }, "sbom/image-x.cdx.json", true)).toMatch(/operating-system/);
  });

  // CI names each image's SBOM image-<repo>-<first 12 of its digest>: two pins of one repo (or two repos one name) would
  // otherwise write one file, and the image scanned second would hide the first.
  it("fails unless there is one image SBOM per entry in CI's IMAGES list, and refuses to run without the list", () => {
    // A ledger entry the scan doesn't find: it would print "can be removed" if the count problem didn't hold that back.
    const withGone = [...ledgered, entry("Low", TODAY, null, "CVE-2026-0009")];
    expect(runCli(sbom, grypeReport([match]), withGone).out).toContain("CVE-2026-0009 " + COMPONENT + " is no longer found"); // control
    const short = runCli(sbom, grypeReport([match]), withGone, "image-x", "x@sha256:01\n  y@sha256:02\n");
    expect(short.code).toBe(1);
    expect(short.out).toContain("1 image SBOM(s) for 2 pinned images (--images)");
    expect(short.out).not.toContain("can be removed");
    const extra = runCli(sbom, grypeReport([match]), ledgered, ["image-x", "image-y"], "x@sha256:01");
    expect(extra.code).toBe(1);
    expect(extra.out).toContain("2 image SBOM(s) for 1 pinned images (--images)");
    expect(runCli(sbom, grypeReport([match]), ledgered, "image-x", "x@sha256:01\nx@sha256:01\n").code).toBe(0); // one image, listed twice
    expect(runCli(sbom, grypeReport([match]), ledgered, ["npm", "image-x"], "x@sha256:01").code).toBe(0); // the lockfile's isn't an image's
    const none = runCli(sbom, grypeReport([match]), ledgered, "image-x", null);
    expect(none.code).toBe(1);
    expect(none.out).toContain("usage:");
    const empty = runCli(sbom, grypeReport([match]), ledgered, "npm", " \n");
    expect(empty.code).toBe(1);
    expect(empty.out).toContain("--images names no image");
  });

  // 15.2.1: the ledger is keyed by advisory and purl, and the node base image's scan still finds its npm, so the ledger
  // can't notice npm coming back into the app's runtime. The runtime stage's own SBOM must list neither npm nor corepack.
  describe("the app image's runtime stage holds no npm, corepack or yarn", () => {
    const pkg = (name: string, version = "1.0.0") => ({ type: "library", name, version, purl: `pkg:npm/${name}@${version}` });
    const runtime = (...names: string[]) => ({ bomFormat: "CycloneDX", components: [alpine, busybox, ...names.map((n) => pkg(n))] });
    it.each([
      ["npm", ["next", "npm"], ["pkg:npm/npm@1.0.0"]],
      ["corepack", ["corepack"], ["pkg:npm/corepack@1.0.0"]],
      ["yarn", ["yarn"], ["pkg:npm/yarn@1.0.0"]],
      ["all three", ["npm", "corepack", "yarn"], ["pkg:npm/npm@1.0.0", "pkg:npm/corepack@1.0.0", "pkg:npm/yarn@1.0.0"]],
    ])("a runtime SBOM listing %s fails, naming each", (_what, names, purls) => {
      const problem = runtimeProblem(runtime(...names), "sbom/image-app-runtime.cdx.json");
      expect(problem).toMatch(/^sbom\/image-app-runtime\.cdx\.json: the app's runtime lists /);
      for (const p of purls) expect(problem).toContain(p);
    });
    it.each([
      ["no npm (Next's standalone packages only)", ["next", "react", "styled-jsx"]],
      ["packages whose names only start with npm, corepack or yarn", ["npm-run-path", "npmlog", "corepack-shim", "@npmcli/arborist", "yarn-deduplicate"]],
    ])("control: a runtime SBOM with %s passes", (_what, names) => {
      expect(runtimeProblem(runtime(...names), "sbom/image-app-runtime.cdx.json")).toBeNull();
    });

    const images = "x@sha256:01 lendloop-app-runtime";
    it("the CLI checks image-app-runtime when --images names lendloop-app-runtime, and only that SBOM", () => {
      const ok = runCli(runtime("next"), grypeReport([match]), ledgered, ["image-x", "image-app-runtime"], images);
      expect(ok.out).toContain("2 SBOMs, each listing packages");
      expect(ok.code).toBe(0); // control
      const bad = runCli(runtime("npm"), grypeReport([match]), ledgered, ["image-x", "image-app-runtime"], images);
      expect(bad.code).toBe(1);
      expect(bad.out).toContain("image-app-runtime.cdx.json: the app's runtime lists pkg:npm/npm@1.0.0");
      expect(bad.out).not.toMatch(/image-x\.cdx\.json: the app's runtime/);
    });
    it("fails when --images names lendloop-app-runtime but no image-app-runtime SBOM is there, so a renamed scan can't skip the check", () => {
      const missing = runCli(runtime("next"), grypeReport([match]), ledgered, ["image-x", "image-y"], images);
      expect(missing.code).toBe(1);
      expect(missing.out).toContain("--images names lendloop-app-runtime, but no sbom/image-app-runtime.cdx.json");
    });
  });

  it("control: a scan with packages and the ledger's advisory passes", () => {
    const { code, out } = runCli(sbom, grypeReport([match]), ledgered);
    expect(out).toContain("1 SBOMs, each listing packages");
    expect(code).toBe(0);
  });

  describe("a scan made without a current vulnerability database can't pass", () => {
    // descriptor.db as Grype 0.122.1 writes it (a real report from the CI artifact of run 47632648132): status, providers.
    const db = (built: string, over: object = {}) => ({
      status: { schemaVersion: "v6.1.10", from: "https://grype.anchore.io/databases/v6/x.tar.zst", built, path: "/db/6/vulnerability.db", valid: true, ...over },
      providers: { alpine: { captured: built, input: "xxh64:0953ee09bb06cafe" }, nvd: { captured: built, input: "xxh64:dcdfb744c02e0c9d" } },
    });
    const at = (day: string) => `${day}T06:20:04Z`;
    const failsNaming = (report: object, message: RegExp) => {
      const { code, out } = runCli(sbom, report, ledgered);
      expect(code).toBe(1);
      expect(out).toMatch(/reports\/image-x\.json: /);
      expect(out).toMatch(message);
    };

    it("a healthy report passes, and the gate line names the database it checked", () => {
      const { code, out } = runCli(sbom, grypeReport([match], db(at(daysAgo(1)))), ledgered);
      expect(code).toBe(0);
      expect(out).toContain(`Grype DB v6.1.10 built ${at(daysAgo(1))}`);
    });

    it("a report with no descriptor.db fails, naming the report", () => {
      failsNaming({ matches: [] }, /no vulnerability database/);
      failsNaming({ matches: [], descriptor: { name: "grype", version: "0.122.1" } }, /no vulnerability database/);
      failsNaming({ matches: [], descriptor: { name: "grype", db: { providers: {} } } }, /no vulnerability database/);
    });

    // An image report that names its distro, and any report that isn't an image's (the lockfile, a Clerk script), skip the
    // distro check: the database problem must still be the line the run prints, not a crash on the missing descriptor.
    it.each([
      ["an image report with a distro", "image-x", "x@sha256:01"],
      ["a report that is not an image's, beside an image's", ["npm", "image-x"], "x@sha256:01"],
    ])("%s and no descriptor.db fails with the file named, not a TypeError", (_what, names, images) => {
      const { code, out } = runCli(sbom, { matches: [], distro: { name: "alpine", version: "3.22.2" } }, ledgered, names, images);
      const name = [names].flat()[0];
      expect(code).toBe(1);
      expect(out).toContain(`reports/${name}.json: no vulnerability database in its descriptor`);
      expect(out).not.toMatch(/TypeError|Cannot read properties/);
    });

    it("a report whose database was built more than 7 days before today fails; 7 days passes", () => {
      expect(runCli(sbom, grypeReport([match], db(`${daysAgo(7)}T00:00:00Z`)), ledgered).code).toBe(0);
      failsNaming(grypeReport([match], db(`${daysAgo(8)}T00:00:00Z`)), /more than 7 days before/);
      failsNaming(grypeReport([], db("not a date")), /built time/);
      failsNaming(grypeReport([], db(at(daysOn(2)))), /after today/);
    });

    it("a database built at 23:59 today passes; one built at 00:00 tomorrow fails", () => {
      expect(runCli(sbom, grypeReport([match], db(`${TODAY}T23:59:59Z`)), ledgered).code).toBe(0);
      failsNaming(grypeReport([match], db(`${daysOn(1)}T00:00:00Z`)), /after today/);
    });

    it("a database Grype marked invalid, or one with no providers, fails", () => {
      failsNaming(grypeReport([match], db(at(TODAY), { valid: false })), /not valid/);
      failsNaming(grypeReport([match], db(at(TODAY), { valid: undefined })), /not valid/); // only true vouches
      failsNaming(grypeReport([match], { ...db(at(TODAY)), providers: {} }), /no providers/);
    });

    it("a report made with Grype's own age check off fails", () => {
      const report = grypeReport([match], db(at(TODAY)));
      report.descriptor.configuration.db["validate-age"] = false;
      failsNaming(report, /validate-age/);
    });

    it('no "can be removed" line while a database problem stands', () => {
      const { code, out } = runCli(sbom, grypeReport([], db(at(TODAY), { valid: false })), ledgered);
      expect(code).toBe(1);
      expect(out).not.toContain("can be removed");
    });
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

  it("the gate step can't be softened: no continue-on-error, no || and no set +e anywhere in the job", () => {
    expect(job).not.toMatch(/continue-on-error/);
    expect(job).not.toMatch(/\|\|/); // || true, || :, || exit 0
    expect(job).not.toMatch(/set \+e|set \+o errexit/);
  });

  it("every Syft and Grype line, and every loop over what they scan, is exactly as reviewed", () => {
    const pinned = job
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /(^|\s)\.\/(syft|grype)\b|^for |^docker build /.test(l));
    expect(pinned).toEqual([
      "./syft -c security/syft.yaml scan file:package-lock.json -o cyclonedx-json=sbom/npm.cdx.json",
      "for image in $IMAGES; do",
      './syft -c security/syft.yaml scan --platform linux/amd64 "registry:${image#docker.n8n.io/}" -o "cyclonedx-json=sbom/image-$name.cdx.json"',
      // The app image's runtime stage (15.2.1), built here with dummy public build arguments, and read from the daemon.
      "docker build --target runtime -t lendloop-app-runtime --build-arg NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_x --build-arg NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210 .",
      "./syft -c security/syft.yaml scan docker:lendloop-app-runtime -o cyclonedx-json=sbom/image-app-runtime.cdx.json",
      "for tarball in clerk/*.tgz; do",
      './syft -c security/syft.yaml scan "dir:$dir" --select-catalogers +javascript-package-cataloger -o "cyclonedx-json=sbom/$(basename "$dir").cdx.json"',
      "./grype -c security/grype.yaml db update",
      "./grype -c security/grype.yaml db status",
      "for sbom in sbom/*.cdx.json; do",
      './grype -c security/grype.yaml "sbom:$sbom" -o "json=reports/$(basename "$sbom" .cdx.json).json"',
    ]);
    // Each image's file: its repo, then the first 12 hex of its digest, so no two pins write one file (the gate counts them).
    const naming = job
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^(digest|name)=/.test(l));
    expect(naming).toEqual(["digest=${image##*@sha256:}", `name=$(printf '%s' "\${image%@*}" | tr -c 'A-Za-z0-9._-' '_')-\${digest:0:12}`]);
  });

  // The whole files: an added only-fixed, ignore:, exclude: or catalogers line would drop findings without failing.
  it("security/grype.yaml and security/syft.yaml are exactly as reviewed", () => {
    expect(read("security/grype.yaml")).toBe(
      [
        "# Grype's whole configuration in CI (.github/workflows/ci.yml passes -c, so no .grype.yaml in the checkout can add",
        "# ignore rules). No ignore list of its own: Grype's defaults apply. The database settings are Grype's defaults, pinned so",
        "# a scan refuses a database it can't validate or that is over 5 days old.",
        "check-for-app-update: false",
        "db:",
        "  auto-update: true",
        "  validate-by-hash-on-start: true",
        "  validate-age: true",
        "  max-allowed-built-age: 120h",
        "",
      ].join("\n"),
    );
    expect(read("security/syft.yaml")).toBe(
      [
        "# Syft's whole configuration in CI (.github/workflows/ci.yml passes -c, so no .syft.yaml in the checkout is read).",
        "check-for-app-update: false",
        "javascript:",
        "  # the lockfile's dev dependencies too, as npm audit: the build and test tooling runs on developers' machines and in CI",
        "  include-dev-dependencies: true",
        "",
      ].join("\n"),
    );
  });

  it("Syft and Grype run only with the committed configs, after a database update that must succeed", () => {
    const calls = job.split("\n").filter((l) => /(^|\s)\.\/(syft|grype) /.test(l));
    expect(calls.length).toBeGreaterThan(4);
    for (const l of calls) expect(l, l).toMatch(/\.\/syft -c security\/syft\.yaml |\.\/grype -c security\/grype\.yaml /);
    // -c replaces the search for .syft.yaml / .grype.yaml, and no job variable reconfigures either tool
    expect(job).not.toMatch(/\b(SYFT|GRYPE)_(?!SHA256:)[A-Z0-9_]+:/); // the install steps' checksums aside
    const update = job.indexOf("./grype -c security/grype.yaml db update");
    expect(update).toBeGreaterThan(-1);
    expect(update).toBeLessThan(job.indexOf('./grype -c security/grype.yaml "sbom:'));
  });

  it("no repo file could reconfigure Syft or Grype", () => {
    for (const f of [".syft.yaml", ".syft.yml", ".syft", ".grype.yaml", ".grype.yml", ".grype"]) expect(existsSync(new URL(f, ROOT)), f).toBe(false);
  });

  // The whole step, so nothing can be appended (a --today in the past) or wrapped (`if node …; then :; fi`), and no step is
  // skipped: the job's one `if:` is the upload's, which runs even after a failure.
  it("the gate step is exactly as reviewed, and the job's only `if:` is the artifact upload's", () => {
    const steps = job.split("\n").filter((l) => l.includes("scripts/advisory-gate.mjs"));
    expect(steps).toEqual(['      - run: node scripts/advisory-gate.mjs sbom/*.cdx.json reports/*.json --ledger security/advisories.json --images "$IMAGES lendloop-app-runtime"']);
    const ifs = job.split("\n").filter((l) => /^\s*(- )?if:/.test(l));
    expect(ifs.map((l) => l.trim())).toEqual(["if: ${{ !cancelled() }}"]);
    expect(job).toMatch(/^ {6}- uses: actions\/upload-artifact@\S+ # v7\.0\.2\n {8}if: \$\{\{ !cancelled\(\) \}\}\n/m);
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
