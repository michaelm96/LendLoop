// The Clerk script versions every build loads, from their one source, security/clerk-scripts.json (next.config.ts sets
// both NEXT_PUBLIC_ names from it for next dev, next build and the app image's build alike), printed as "<clerk-js> <ui>"
// for the CI supply-chain job to npm pack and scan. Exact versions only: a tag like 6 would scan whatever npm calls 6
// today, not the script the browser loads.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function clerkScriptVersions(pins) {
  const exact = (name) => {
    const v = pins?.[name];
    if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`${name} must be an exact version (x.y.z) in security/clerk-scripts.json`);
    return v;
  };
  return { js: exact("NEXT_PUBLIC_CLERK_JS_VERSION"), ui: exact("NEXT_PUBLIC_CLERK_UI_VERSION") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { js, ui } = clerkScriptVersions(JSON.parse(readFileSync(new URL("../security/clerk-scripts.json", import.meta.url), "utf8")));
    console.log(`${js} ${ui}`);
  } catch (e) {
    console.error(`clerk-script-versions: ${e.message}`);
    process.exitCode = 1;
  }
}
