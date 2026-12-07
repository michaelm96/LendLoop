import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// n8n Code nodes are JavaScript held as strings in the workflow exports. This processor hands each one to ESLint as its
// own file, so the rules below reach them too (ASVS 15.3.5). A Code node may `return` at the top level, so each is
// wrapped in a function; postprocess moves the line back and names the node.
const nodeNames = new Map();
const n8nCodeNodes = {
  meta: { name: "n8n-code-nodes" },
  preprocess(text, filename) {
    const nodes = JSON.parse(text).nodes.filter((n) => typeof n.parameters?.jsCode === "string");
    nodeNames.set(filename, nodes.map((n) => n.name));
    return nodes.map((n, i) => ({ text: `(async function () {\n${n.parameters.jsCode}\n})();\n`, filename: `${i}.js` }));
  },
  postprocess(messages, filename) {
    const names = nodeNames.get(filename) ?? [];
    return messages.flatMap((block, i) =>
      block.map((m) => ({ ...m, message: `Code node "${names[i]}": ${m.message}`, line: Math.max(1, m.line - 1), endLine: m.endLine && Math.max(1, m.endLine - 1) })),
    );
  },
  supportsAutofix: false,
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      "no-eval": "error",
      "no-new-func": "error",
      eqeqeq: ["error", "always"], // ASVS 15.3.5: no == or != anywhere, null checks included
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: "dangerouslySetInnerHTML is banned (XSS).",
        },
      ],
    },
  },
  { files: ["n8n/workflows/*.json"], processor: n8nCodeNodes },
  {
    files: ["n8n/workflows/*.json/*.js"],
    languageOptions: { sourceType: "commonjs", ecmaVersion: "latest" },
    rules: {
      "@typescript-eslint/no-require-imports": "off", // Code nodes load the crypto builtin with require()
      "@typescript-eslint/no-unused-vars": ["warn", { caughtErrors: "none" }], // a Code node may leave a catch binding unused
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-e2e/**", // E2E's build (playwright.config.ts)
    "convex/_generated/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
