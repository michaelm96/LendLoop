// @vitest-environment node
// The ESLint processor in eslint.config.mjs lints every n8n Code node, so strict equality (eqeqeq, ASVS 15.3.5) holds
// in the workflow exports too. If an ESLint upgrade or a glob change stopped the processor from matching, lint would
// pass silently; these tests fail instead.
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const eslint = new ESLint({ cwd: ROOT });

const workflow = (jsCode: string) =>
  JSON.stringify({ nodes: [{ name: "Probe", type: "n8n-nodes-base.code", typeVersion: 2, parameters: { jsCode } }] });
const lint = async (jsCode: string) => (await eslint.lintText(workflow(jsCode), { filePath: `${ROOT}n8n/workflows/probe.json` }))[0].messages;

describe("ESLint reaches n8n Code nodes", { timeout: 60_000 }, () => {
  it("a loose == or != in a Code node fails eqeqeq, naming the node", async () => {
    const messages = await lint("const a = $input.first().json.x;\nif (a == 1) return [];\nreturn [{ json: { ok: a != null } }];");
    expect(messages.map((m) => [m.ruleId, m.line, m.message])).toEqual([
      ["eqeqeq", 2, `Code node "Probe": Expected '===' and instead saw '=='.`],
      ["eqeqeq", 3, `Code node "Probe": Expected '!==' and instead saw '!='.`],
    ]);
  });

  it("control: the same code with === and !== passes", async () => {
    expect(await lint("const a = $input.first().json.x;\nif (a === 1) return [];\nreturn [{ json: { ok: a !== null } }];")).toEqual([]);
  });

  it("the three workflow exports are linted, not ignored, and have no errors", async () => {
    const results = await eslint.lintFiles(["n8n/workflows/*.json"]);
    expect(results.map((r) => r.filePath.slice(ROOT.length)).sort()).toEqual([
      "n8n/workflows/lendloop-errors.json",
      "n8n/workflows/lendloop-notify.json",
      "n8n/workflows/lendloop-overdue.json",
    ]);
    expect(results.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${r.filePath}: ${m.message}`))).toEqual([]);
  });
});
