// The Clerk script versions the app pins (NEXT_PUBLIC_CLERK_JS_VERSION, NEXT_PUBLIC_CLERK_UI_VERSION in
// .env.local.example), printed as "<clerk-js> <ui>" for the CI supply-chain job to npm pack and scan. Exact versions
// only: a tag like 6 would scan whatever npm calls 6 today, not the script the browser loads.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

export function clerkScriptVersions(envText) {
  const env = parseEnv(envText);
  const exact = (name) => {
    const v = env[name];
    if (!/^\d+\.\d+\.\d+$/.test(v ?? "")) throw new Error(`${name} must be an exact version (x.y.z) in .env.local.example`);
    return v;
  };
  return { js: exact("NEXT_PUBLIC_CLERK_JS_VERSION"), ui: exact("NEXT_PUBLIC_CLERK_UI_VERSION") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { js, ui } = clerkScriptVersions(readFileSync(new URL("../.env.local.example", import.meta.url), "utf8"));
    console.log(`${js} ${ui}`);
  } catch (e) {
    console.error(`clerk-script-versions: ${e.message}`);
    process.exitCode = 1;
  }
}
