// ASVS 15.2.1: holds every advisory Grype matches (CI job supply-chain) to the remediation time frames in
// docs/security/risky-components.md, counted from the day LendLoop first saw it, which security/advisories.json records.
//   node scripts/advisory-gate.mjs sbom/*.cdx.json reports/*.json --ledger security/advisories.json --images "$IMAGES lendloop-app-runtime" [--today YYYY-MM-DD]
// Exits 1, printing one line per problem: an SBOM that lists no package or has no Grype report beside it, an image's
// SBOM with no operating system or report with no distro, a number of image SBOMs other than the number of images CI
// pins (--images, its IMAGES list), a report made without a current, valid vulnerability database,
// an advisory not in the ledger, one past its deadline, an expired exception or one re-rated above its ledger severity,
// a malformed ledger (an exception more than 30 days out among it), or, when --images names lendloop-app-runtime, an app
// runtime SBOM (sbom/image-app-runtime.cdx.json) that is missing or lists npm, corepack or yarn. Ledger entries no longer found
// pass, and are listed as removable, so an empty scan would pass vacuously without the SBOM check. Node built-ins only.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Days from firstSeen, by Grype's severity names (its Medium is the doc's Moderate).
export const DEADLINE_DAYS = { Critical: 3, High: 7, Medium: 30, Low: 90, Negligible: 90, Unknown: 90 };
const DAY = 86_400_000;

// A strict YYYY-MM-DD naming a real day, as ms since the epoch; NaN otherwise. NaN must never reach a comparison: every
// comparison with it is false, so a bad date would pass every deadline.
export function parseDay(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s ? t : NaN;
}

const text = (v) => typeof v === "string" && v.trim() !== "";
const hasSeverity = (s) => typeof s === "string" && Object.hasOwn(DEADLINE_DAYS, s);
const key = (a) => `${a.id} ${a.component}`;
// Fewer days is stricter; a severity outside the table ranks strictest, so its problem is never hidden.
const days = (s) => (hasSeverity(s) ? DEADLINE_DAYS[s] : -1);
// The longest an exception may run from today (docs/security/risky-components.md: at most 30 days out).
export const MAX_EXCEPTION_DAYS = 30;

// Why a CycloneDX SBOM can't vouch for a clean scan, or null. Syft writes no components at all when it finds nothing
// (a cataloger that didn't run, a wrong platform), and Grype then reports no match, which would read as "fixed".
// image: an image's SBOM, which must also name its operating system, or Grype matches none of the OS's packages.
export function sbomProblem(sbom, source = "SBOM", image = false) {
  if (!sbom || sbom.bomFormat !== "CycloneDX") return `${source}: not a CycloneDX SBOM`;
  const components = Array.isArray(sbom.components) ? sbom.components : [];
  if (!components.some((c) => text(c?.purl))) return `${source}: lists no package, so the scan found nothing and its advisories can't be checked`;
  if (image && !components.some((c) => c?.type === "operating-system")) return `${source}: lists no operating-system component, so Grype can't match the image's OS packages`;
  return null;
}

// The app image's runtime stage (CI builds it as lendloop-app-runtime; Dockerfile, AS runtime) drops the npm, corepack and
// yarn the node base image bundles, which the app never runs (15.2.1). The base image's scan still finds that npm's
// advisories, and the ledger keys them by advisory and purl, so only the runtime's own SBOM shows one coming back. Why it
// fails, or null.
export const RUNTIME_IMAGE = "lendloop-app-runtime";
export const RUNTIME_SBOM = "image-app-runtime.cdx.json";
export function runtimeProblem(sbom, source = RUNTIME_SBOM) {
  const found = (Array.isArray(sbom?.components) ? sbom.components : []).map((c) => c?.purl).filter((p) => typeof p === "string" && /^pkg:npm\/(npm|corepack|yarn)@/.test(p));
  return found.length === 0 ? null : `${source}: the app's runtime lists ${found.join(", ")}: the Dockerfile's runtime stage must remove npm, corepack and yarn`;
}

// 7 days: one weekly CI period. Grype's own 5-day check (validate-age, required below; security/grype.yaml) is the tighter
// bound when it scans; this one also holds a report fed to the gate later, against --today.
export const MAX_DB_AGE_DAYS = 7;

// Why a Grype report can't vouch for its matches, or null: without a loaded, valid, current database (descriptor.db, as
// Grype 0.122.1 writes it) every image would read as clean. today: YYYY-MM-DD.
export function dbProblem(report, source = "Grype report", today) {
  const d = report?.descriptor;
  const status = d?.db?.status;
  if (!status || typeof status !== "object") return `${source}: no vulnerability database in its descriptor (descriptor.db.status)`;
  if (status.valid !== true) return `${source}: Grype's vulnerability database is not valid`;
  if (Object.keys(d.db.providers ?? {}).length === 0) return `${source}: the vulnerability database lists no providers`;
  if (d.configuration?.db?.["validate-age"] !== true) return `${source}: Grype ran with validate-age off, so it never checked the database's age`;
  const built = typeof status.built === "string" ? Date.parse(status.built) : NaN;
  if (Number.isNaN(built)) return `${source}: the vulnerability database has no built time`;
  const now = parseDay(today);
  if (built >= now + DAY) return `${source}: the vulnerability database was built ${status.built}, after today (${today})`;
  if (now - built > MAX_DB_AGE_DAYS * DAY) return `${source}: the vulnerability database was built ${status.built}, more than ${MAX_DB_AGE_DAYS} days before ${today}`;
  return null;
}

// Grype's JSON report: one finding per match, keyed by the advisory and the package's purl.
export function findingsFromGrype(report, source = "Grype report") {
  if (!report || !Array.isArray(report.matches)) throw new Error(`${source}: no matches array, so not Grype JSON`);
  return report.matches.map((m, i) => {
    const v = m?.vulnerability;
    const a = m?.artifact;
    if (!text(v?.id) || !text(v?.severity) || !text(a?.name)) throw new Error(`${source}: matches[${i}] has no advisory id, severity or package`);
    return { id: v.id, component: text(a.purl) ? a.purl : `${a.type}:${a.name}@${a.version}`, severity: v.severity };
  });
}

function malformed(ledger, today) {
  if (!ledger || !Array.isArray(ledger.advisories)) return ["malformed ledger: no advisories array"];
  const out = [];
  const seen = new Set();
  ledger.advisories.forEach((a, i) => {
    const at = `malformed ledger: advisories[${i}]${text(a?.id) ? ` (${a.id})` : ""}`;
    if (!text(a?.id) || !text(a.component)) return out.push(`${at}: needs an id and a component`);
    if (!hasSeverity(a.severity)) out.push(`${at}: severity must be one of ${Object.keys(DEADLINE_DAYS).join(", ")}`);
    const first = parseDay(a.firstSeen);
    if (Number.isNaN(first)) out.push(`${at}: firstSeen must be a YYYY-MM-DD date`);
    else if (first > today) out.push(`${at}: firstSeen ${a.firstSeen} is after today`);
    const e = a.exception;
    if (e !== null && (typeof e !== "object" || !text(e.reason) || !text(e.vendor) || Number.isNaN(parseDay(e.until))))
      out.push(`${at}: exception must be null or { reason, vendor, until: YYYY-MM-DD }`);
    else if (e !== null && parseDay(e.until) > today + MAX_EXCEPTION_DAYS * DAY)
      out.push(`${at}: exception until ${e.until} is more than ${MAX_EXCEPTION_DAYS} days after today: review it again sooner`);
    if (seen.has(key(a))) out.push(`${at}: listed twice for ${a.component}`);
    seen.add(key(a));
  });
  return out;
}

// findings: [{ id, component, severity }]; ledger: security/advisories.json; today: YYYY-MM-DD.
// Returns { problems, removable }: the run fails on any problem; removable entries are only listed.
export function gate(findings, ledger, today) {
  const now = parseDay(today);
  if (Number.isNaN(now)) return { problems: [`today must be a YYYY-MM-DD date, not ${today}`], removable: [] };
  const bad = malformed(ledger, now);
  if (bad.length > 0) return { problems: bad, removable: [] };
  const entries = new Map(ledger.advisories.map((a) => [key(a), a]));
  // One advisory on one package, however many SBOMs hold it, at the strictest severity any report gives it.
  const found = new Map();
  for (const f of findings) if (!found.has(key(f)) || days(f.severity) < days(found.get(key(f)).severity)) found.set(key(f), f);
  const problems = [];
  for (const f of found.values()) {
    const name = `${f.id} ${f.component} (${f.severity})`;
    const a = entries.get(key(f));
    if (!hasSeverity(f.severity)) problems.push(`${name}: severity ${f.severity} has no deadline in risky-components.md`);
    else if (!a) problems.push(`${name} is not in the ledger: add it with firstSeen = ${today}`);
    else if (a.exception) {
      if (parseDay(a.exception.until) < now) problems.push(`${name}: its exception expired on ${a.exception.until} (vendor: ${a.exception.vendor})`);
      // An exception was granted at the ledger's severity: a stricter rating needs it reviewed again.
      else if (days(f.severity) < days(a.severity)) problems.push(`${name}: re-rated from ${a.severity}, the severity its exception was granted at, to ${f.severity}: review the exception, then update the ledger's severity`);
    } else {
      // The finding's severity, not the ledger's: Grype may re-rate an advisory, and the stricter deadline applies at once.
      const limit = DEADLINE_DAYS[f.severity];
      const age = (now - parseDay(a.firstSeen)) / DAY;
      if (age > limit) problems.push(`${name}: first seen ${a.firstSeen}, ${age} days ago, past its ${limit}-day deadline: patch it or add an exception`);
    }
  }
  const removable = ledger.advisories.filter((a) => !found.has(key(a))).map((a) => `${a.id} ${a.component} is no longer found: its ledger entry can be removed`);
  return { problems, removable };
}

function main(argv) {
  const files = [];
  const sboms = [];
  let ledgerPath;
  let images;
  let today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ledger") ledgerPath = argv[++i];
    else if (argv[i] === "--today") today = argv[++i];
    else if (argv[i] === "--images") images = argv[++i];
    else if (argv[i].endsWith(".cdx.json")) sboms.push(argv[i]);
    else files.push(argv[i]);
  }
  if (!ledgerPath || sboms.length === 0 || images === undefined) {
    console.error('usage: node scripts/advisory-gate.mjs <sbom.cdx.json…> <grype.json…> --ledger security/advisories.json --images "$IMAGES" [--today YYYY-MM-DD]');
    return 1;
  }
  let findings, ledger;
  // CI names each image's files image-<repo>-<digest prefix> (sbom/<name>.cdx.json, reports/<name>.json).
  const isImage = (f) => f.split("/").pop().startsWith("image-");
  const scanProblems = [];
  const dbs = new Set(); // the databases the reports were matched against, named in the result line
  try {
    for (const f of sboms) {
      const sbom = JSON.parse(readFileSync(f, "utf8"));
      const problem = sbomProblem(sbom, f, isImage(f));
      if (problem) scanProblems.push(problem);
      const npm = f.split("/").pop() === RUNTIME_SBOM ? runtimeProblem(sbom, f) : null;
      if (npm) scanProblems.push(npm);
    }
    if (Number.isNaN(parseDay(today))) throw new Error(`--today must be a YYYY-MM-DD date, not ${today}`);
    findings = files.flatMap((f) => {
      const report = JSON.parse(readFileSync(f, "utf8"));
      const problem = dbProblem(report, f, today);
      if (problem) scanProblems.push(problem);
      else dbs.add(`Grype DB ${report.descriptor.db.status.schemaVersion} built ${report.descriptor.db.status.built}`);
      if (isImage(f) && !text(report?.distro?.name)) scanProblems.push(`${f}: names no distro, so Grype matched none of the image's OS packages`);
      return findingsFromGrype(report, f);
    });
    ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  } catch (e) {
    console.error(`advisory-gate: ${e.message}`);
    return 1;
  }
  // One report per SBOM, by name (sbom/<name>.cdx.json, reports/<name>.json): a scan Grype never matched can't pass.
  const base = (f, ext) => f.split("/").pop().slice(0, -ext.length);
  const reported = new Set(files.map((f) => base(f, ".json")));
  for (const f of sboms) if (!reported.has(base(f, ".cdx.json"))) scanProblems.push(`${f}: no Grype report beside it`);
  // One SBOM per pinned image: two images whose names collided would write one file, and one image would go unscanned.
  const pinned = new Set(images.split(/\s+/).filter(Boolean)).size;
  if (images.split(/\s+/).includes(RUNTIME_IMAGE) && !sboms.some((f) => f.split("/").pop() === RUNTIME_SBOM))
    scanProblems.push(`--images names ${RUNTIME_IMAGE}, but no sbom/${RUNTIME_SBOM} is among the SBOMs: the app runtime's scan is missing`);
  const imageSboms = sboms.filter(isImage).length;
  if (pinned === 0) scanProblems.push("--images names no image: pass CI's IMAGES list, so every pinned image is counted");
  else if (imageSboms !== pinned) scanProblems.push(`${imageSboms} image SBOM(s) for ${pinned} pinned images (--images): every image needs its own sbom/image-*.cdx.json`);
  const gated = gate(findings, ledger, today);
  const problems = [...scanProblems, ...gated.problems];
  const removable = scanProblems.length > 0 ? [] : gated.removable;
  for (const line of [...removable, ...problems]) console.log(line);
  const count = new Set(findings.map(key)).size;
  console.log(
    problems.length > 0
      ? `advisory-gate: ${problems.length} problem(s) in ${count} advisories found (${sboms.length} SBOMs)`
      : `advisory-gate: ${count} advisories found (${sboms.length} SBOMs, each listing packages; ${[...dbs].join(", ")}), each in the ledger and within its deadline or exception`,
  );
  return problems.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
