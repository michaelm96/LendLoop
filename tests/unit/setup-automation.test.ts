// @vitest-environment node
// scripts/setup-automation.sh's n8n-owner gate (R6; ASVS 8.4.2, 13.2.2), run for real by bash. The script reads the
// keys from .env before the gate, so it runs in a temp copy of the repo layout with a dummy .env, and stub curl, docker
// and npx come first on PATH and record every call. No real key, n8n, container or Convex deployment is ever touched.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = new URL("../../scripts/setup-automation.sh", import.meta.url);
const OWNER_MESSAGE = "n8n has no owner account yet";
const PS = "docker compose ps --status running --services"; // the n8n-running check, before the gate
const SETTINGS = "curl -sf -m 10 http://127.0.0.1:5678/rest/settings";
const settings = (setup: boolean) =>
  JSON.stringify({ data: { userManagement: { authenticationMethod: "email", showSetupOnFirstLoad: setup, smtpSetup: false, passwordMinLength: 8 } } });

type Mode = "false" | "true" | "empty" | "fail";
const STUBS: Record<string, string> = {
  curl: `#!/bin/bash
echo "curl $*" >> "$REC"
case "$CURL_MODE" in
  false) printf '%s' '${settings(false)}' ;;
  true) printf '%s' '${settings(true)}' ;;
  empty) ;;
  fail) exit 7 ;;
esac
`,
  docker: `#!/bin/bash
echo "docker $*" >> "$REC"
if [ "$*" = "compose ps --status running --services" ]; then echo n8n; fi
`,
  // Past the gate the first call is \`npx convex env set\`: it records the call and stops the script there.
  npx: `#!/bin/bash
echo "npx $*" >> "$REC"
exit 97
`,
};

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function run(mode: Mode) {
  dir = mkdtempSync(join(tmpdir(), "lendloop-setup-gate-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "bin"));
  copyFileSync(SCRIPT, join(dir, "scripts", "setup-automation.sh"));
  // Keys of the right shape, made up here: the pre-gate checks pass, and no real key is ever read.
  const env = [`LENDLOOP_C2N_KEY=${"a".repeat(64)}`, `LENDLOOP_N2C_KEY=${"b".repeat(64)}`, "LENDLOOP_C2N_KEY_ID=c2n-1", "LENDLOOP_N2C_KEY_ID=n2c-1"];
  writeFileSync(join(dir, ".env"), `${env.join("\n")}\n`);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, "bin", name), body);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const rec = join(dir, "calls.txt");
  const r = spawnSync("/bin/bash", [join(dir, "scripts", "setup-automation.sh")], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: { NODE_ENV: "test", PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir, REC: rec, CURL_MODE: mode },
  });
  return { status: r.status, stderr: r.stderr, calls: existsSync(rec) ? readFileSync(rec, "utf8").trim().split("\n") : [] };
}

describe("setup-automation.sh refuses to change anything while n8n has no owner", () => {
  it.each<[string, Mode]>([
    ["a body with showSetupOnFirstLoad true", "true"],
    ["an empty body", "empty"],
    ["curl failing (n8n not answering)", "fail"],
  ])("%s → exit 1 with the owner message; nothing past the gate runs (no npx, no further docker call)", (_label, mode) => {
    const r = run(mode);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(OWNER_MESSAGE);
    expect(r.calls).toEqual([PS, SETTINGS]);
  });

  it("an explicit showSetupOnFirstLoad false passes the gate: the next call is the first `npx convex env set`", () => {
    const r = run("false");
    expect(r.stderr).not.toContain(OWNER_MESSAGE);
    expect(r.calls).toEqual([PS, SETTINGS, "npx convex env set N8N_WEBHOOK_BASE_URL"]);
    expect(r.status).toBe(97); // the npx stub's own exit: the script reached it and stopped there
  });
});
