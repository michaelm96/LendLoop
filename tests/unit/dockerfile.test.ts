// ASVS 13.4.1: the optional app image (Dockerfile, compose profile "app") holds only Next's build output, so no .git
// and no sources. Its final stage may only copy the build output from an earlier stage, never run a command or add a
// file of its own, and it runs as a non-root user. Every base image is pinned by digest, and no build argument is a
// secret (a build argument's value is kept in the build's history).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const DOCKERFILE = readFileSync(new URL("Dockerfile", ROOT), "utf8");
const DOCKERIGNORE = readFileSync(new URL(".dockerignore", ROOT), "utf8").split("\n").map((l) => l.trim());
const COMPOSE = readFileSync(new URL("docker-compose.yml", ROOT), "utf8");
const PKG = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as { scripts: Record<string, string> };

// What .dockerignore must hold. `.env*` matches at the context root only, hence `**/.env*`; backups/ holds n8n's dumps
// and hand-made .env copies (scripts/migrate-c6.sh), which COPY . . would put in the build stage's layer.
const IGNORED = [".git", ".env*", "**/.env*", "backups", "node_modules", ".next", ".superpowers", ".claude", "playwright", "test-results", "tests", "secrets"];
const unignored = (lines: string[]) => IGNORED.filter((p) => !lines.includes(p));

// What the final stage may copy, from the build stage's WORKDIR (/app). public/ only when the repo has one.
const OUTPUT = ["/app/.next/standalone", "/app/.next/static", "/app/public"];
// Instructions that can't bring a file into the image: COPY is checked by source, and RUN and ADD are refused.
const FINAL_OPS = ["WORKDIR", "ENV", "COPY", "USER", "EXPOSE", "CMD"];
const PINNED = /@sha256:[0-9a-f]{64}$/;

type Instr = { op: string; args: string[] };

function parse(text: string): { args: Instr[]; stages: Instr[][] } {
  // Comment lines go first: Docker allows them inside a continued instruction.
  const joined = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n").replace(/\\\n/g, " ");
  const all = joined.split("\n").map((l) => l.trim()).filter((l) => l !== "").map((l): Instr => {
    const [op, ...rest] = l.split(/\s+/);
    const tail = rest.join(" ");
    return { op: op.toUpperCase(), args: tail.startsWith("[") ? JSON.parse(tail) : rest };
  });
  const stages: Instr[][] = [];
  for (const i of all) {
    if (i.op === "FROM") stages.push([]);
    stages.at(-1)?.push(i);
  }
  return { args: all.filter((i) => i.op === "ARG"), stages };
}

// Every problem with a Dockerfile, as a list; empty means it passes.
function problems(text: string): string[] {
  const { args, stages } = parse(text);
  const out: string[] = [];
  const names: string[] = []; // earlier stages' names; the final stage's own name is never added
  stages.forEach(([from], n) => {
    const [image, as, name] = from.args.filter((a) => !a.startsWith("--"));
    if (!PINNED.test(image) && !names.includes(image.toLowerCase())) out.push(`FROM ${image} is not pinned by digest`);
    if (n < stages.length - 1 && as?.toUpperCase() === "AS" && name) names.push(name.toLowerCase());
  });
  for (const a of args) {
    const key = a.args[0]?.split("=")[0] ?? "";
    if (!/^NEXT_PUBLIC_\w+$/.test(key)) out.push(`ARG ${key} is not a public value`);
  }
  const final = stages.at(-1) ?? [];
  for (const i of final.slice(1)) {
    if (!FINAL_OPS.includes(i.op)) {
      out.push(`final stage runs ${i.op}`);
      continue;
    }
    if (i.op !== "COPY") continue;
    const from = i.args.find((a) => a.startsWith("--from="))?.slice("--from=".length).toLowerCase();
    if (!from || !names.includes(from)) out.push(`final stage copies from ${from ?? "the build context"}`);
    const sources = i.args.filter((a) => !a.startsWith("--")).slice(0, -1);
    for (const s of sources) if (!OUTPUT.includes(s.replace(/\/+$/, ""))) out.push(`final stage copies ${s}`);
  }
  const user = final.filter((i) => i.op === "USER").at(-1)?.args[0]?.split(":")[0];
  if (!user || user === "root" || user === "0") out.push("final stage runs as root");
  return out;
}

const finalCopies = (text: string) =>
  (parse(text).stages.at(-1) ?? []).filter((i) => i.op === "COPY").flatMap((i) => i.args.filter((a) => !a.startsWith("--")).slice(0, -1));

describe("the app image's Dockerfile (13.4.1)", () => {
  it("passes every check: pinned bases, public build arguments only, final stage of build output, non-root", () => {
    expect(problems(DOCKERFILE)).toEqual([]);
  });

  it("has a build stage and a final stage, and the final stage copies the standalone server and its static files", () => {
    expect(parse(DOCKERFILE).stages).toHaveLength(2);
    expect(finalCopies(DOCKERFILE)).toEqual(expect.arrayContaining(["/app/.next/standalone", "/app/.next/static"]));
  });

  it("copies public/ exactly when the repo has one", () => {
    expect(finalCopies(DOCKERFILE).includes("/app/public")).toBe(existsSync(new URL("public", ROOT)));
  });

  // A plain `docker compose up` never starts it, and env_file would also hand it .env.local's Convex admin key.
  it("compose builds it only under the app profile and passes it no secret but CLERK_SECRET_KEY, at run time", () => {
    const app = /^ {2}app:\n([\s\S]*?)(?=^ {2}\S|^\S)/m.exec(COMPOSE)?.[1] ?? "";
    expect(app).toMatch(/^ {4}profiles: \["app"\]$/m);
    expect(app).not.toMatch(/env_file/);
    expect(app).toMatch(/^ {4}environment:\n {6}- CLERK_SECRET_KEY\n(?! {6})/m);
  });

  it(".dockerignore keeps .git, env files at any depth, compose secret files, n8n backups, dependencies, build output, agent files and tests out of the build context", () => {
    expect(unignored(DOCKERIGNORE)).toEqual([]);
  });

  // Controls: the real file with one entry dropped.
  it.each(["backups", "**/.env*"])("control: a .dockerignore without %s fails", (entry) => {
    expect(unignored(DOCKERIGNORE.filter((l) => l !== entry))).toEqual([entry]);
  });

  // next build copies the root .env, compose's file with every infrastructure secret, into .next/standalone (final
  // review A-I1). The image never gets one (.dockerignore), but a standalone output shipped another way would.
  it("npm run build deletes the .env copies next build puts in the standalone output", () => {
    expect(PKG.scripts.build).toBe('next build && rm -f "${NEXT_DIST_DIR:-.next}"/standalone/.env*');
  });

  // Controls: each fixture is the real Dockerfile with one change, so a check that passes is not vacuous.
  it.each([
    ["copies .git from the build context", `${DOCKERFILE}COPY .git ./.git\n`, ["final stage copies from the build context", "final stage copies .git"]],
    ["copies .git from the build stage", `${DOCKERFILE}COPY --from=build /app/.git ./.git\n`, ["final stage copies /app/.git"]],
    ["copies the sources", `${DOCKERFILE}COPY --from=build /app/app ./app\n`, ["final stage copies /app/app"]],
    ["copies from another image", `${DOCKERFILE}COPY --from=alpine/git /usr/bin/git /usr/bin/git\n`, ["final stage copies from alpine/git", "final stage copies /usr/bin/git"]],
    ["runs a command", `${DOCKERFILE}RUN git clone https://example.com/x.git\n`, ["final stage runs RUN"]],
    ["adds a file", `${DOCKERFILE}ADD https://example.com/x.tgz /x\n`, ["final stage runs ADD"]],
    ["runs as root", DOCKERFILE.replace("USER node", "USER root"), ["final stage runs as root"]],
    ["runs as uid 0", DOCKERFILE.replace("USER node", "USER 0:0"), ["final stage runs as root"]],
    ["has no USER", DOCKERFILE.replace("USER node\n", ""), ["final stage runs as root"]],
    ["takes a secret build argument", DOCKERFILE.replace("ARG NEXT_PUBLIC_CONVEX_URL", "ARG CLERK_SECRET_KEY"), ["ARG CLERK_SECRET_KEY is not a public value"]],
    ["uses a tag, not a digest", DOCKERFILE.replace(/@sha256:[0-9a-f]{64} AS build/, " AS build"), ["FROM node:22.23.4-alpine is not pinned by digest"]],
    // The first digest followed by a newline is the final FROM's; the build stage's line goes on with " AS build".
    ["copies from its own stage", `${DOCKERFILE.replace(/(@sha256:[0-9a-f]{64})\n/, "$1 AS app\n")}COPY --from=app /app/.next/static ./x\n`, ["final stage copies from app"]],
  ])("control: a Dockerfile that %s fails", (_what, fixture, expected) => {
    expect(fixture).not.toBe(DOCKERFILE);
    expect(problems(fixture)).toEqual(expected);
  });
});
