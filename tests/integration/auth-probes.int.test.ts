// C1 auth probes against the live stack (self-hosted Convex and the Clerk dev instance), nothing mocked: what a Clerk
// session token carries, whether Convex refuses forged tokens, whether any JWT template is aimed at Convex, and whether
// deleting a Clerk user ends its sessions. Results are recorded in docs/security/sessions.md#Auth probes (C1).
// Never printed: tokens (real or forged), sid values, keys. Assertions compare outcome labels and SHA-256 hashes only.
//
// Observed facts this file can't re-observe, because each needed a temporary, uncommitted change, deployed, then
// reverted and redeployed (2026-12-03; method in sessions.md):
// - The claim names that reach ctx.auth.getUserIdentity() on the running backend, logged (names only) from
//   resolveCaller for one users.me call by a Backend-API session: email, issuer, name, sid, sts, subject,
//   tokenIdentifier, v. So sid reaches Convex; fva (and every registered claim but iss and sub) does not.
// - nbf: a temporary second OIDC provider in auth.config.ts, served by a throwaway local issuer, had a token with nbf
//   1 h ahead accepted (the function ran), while its expired token was refused. Convex doesn't check nbf (9.2.1).
import { execFile } from "node:child_process";
import { createHash, createHmac, createPublicKey, createSign, generateKeyPairSync, type JsonWebKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { ConvexError } from "convex/values";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import { clerkApi, convexAs } from "../e2e/harness";
import { apiUser, convexRun, sleep, type ApiUser } from "./helpers";

const execFileAsync = promisify(execFile);
const runId = Date.now().toString(36);
const clerkIds: string[] = []; // every Clerk user this file creates; afterAll deletes those still there
const deletedIds = new Set<string>();
const toAnonymize: string[] = []; // Convex rows, anonymized in afterAll unless a test already did
let user: ApiUser;

type Claims = Record<string, unknown>;
const decode = (jwt: string, part: 0 | 1): Claims => JSON.parse(Buffer.from(jwt.split(".")[part], "base64url").toString("utf8")) as Claims;
const sha = (s: unknown) => createHash("sha256").update(String(s)).digest("hex");
const mint = async (u: Pick<ApiUser, "sessionId">) => (await clerkApi().sessions.getToken(u.sessionId, "")).jwt;

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(header: object, payload: object, signature: (input: string) => string): string {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${signature(input)}`;
}
const rs256 = (key: Parameters<ReturnType<typeof createSign>["sign"]>[0]) => (input: string) => createSign("RSA-SHA256").update(input).sign(key).toString("base64url");
const hs256 = (secret: string) => (input: string) => createHmac("sha256", secret).update(input).digest("base64url");

// What Convex did with a token, from one users.me call. "accepted" means Convex verified it and our wrapper ran: a value,
// or a wrapper ConvexError (accepted:<code>, e.g. a caller with no users row). A refusal before any function runs comes
// back as a plain Error whose message is the platform's JSON ({"code":"Unauthenticated",...}); only its code is kept.
async function outcome(token: string): Promise<string> {
  try {
    await convexAs(token).query(api.users.me, {});
    return "accepted";
  } catch (e) {
    if (e instanceof ConvexError) return `accepted:${String((e.data as { code?: unknown })?.code)}`;
    const code = /"code":"(\w+)"/.exec(e instanceof Error ? e.message : "")?.[1];
    return code ? `refused:${code}` : `error:${e instanceof Error ? e.name : typeof e}`;
  }
}

// A Clerk Backend API call's result as a label: its value's status, or the HTTP status and first error code.
const clerkOutcome = <T>(p: Promise<T>, ok: (v: T) => string) =>
  p.then(ok, (e: { status?: number; errors?: { code?: string }[] }) => `error:${e.status}:${e.errors?.[0]?.code}`);

beforeAll(async () => {
  user = await apiUser("probe", runId, clerkIds);
  toAnonymize.push(user.convexId);
});

// README erasure order: Clerk first, so no new token can be minted, then the Convex rows. Every step runs even if an
// earlier one fails; the failures are thrown together at the end.
afterAll(async () => {
  const failures: string[] = [];
  const attempt = async (what: string, step: () => unknown) => {
    try {
      await step();
    } catch (e) {
      failures.push(`${what}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  };
  for (const id of clerkIds) if (!deletedIds.has(id)) await attempt(`deleteUser ${id}`, () => clerkApi().users.deleteUser(id));
  for (const userId of toAnonymize) await attempt(`anonymizeUser ${userId}`, () => convexRun("internal/admin:anonymizeUser", { userId }));
  if (failures.length > 0) throw new Error(`cleanup failed:\n${failures.join("\n")}`);
});

describe("Clerk session token claims (C1)", () => {
  it("the token carries sid, sts active, aud convex and fva, and its nbf is never after iat", async () => {
    const claims = decode(await mint(user), 1);
    // A Backend-API session has no azp (no browser origin); a browser session's token also carries azp (P5).
    expect(Object.keys(claims).sort()).toEqual(["aud", "email", "exp", "fva", "iat", "iss", "jti", "name", "nbf", "sid", "sts", "sub", "v"]);
    expect([claims.sts, claims.aud]).toEqual(["active", "convex"]);
    expect(Number(claims.nbf)).toBeLessThanOrEqual(Number(claims.iat)); // Clerk mints no future nbf (9.2.1)
    // A Backend-API session used no factor at all: fva's second-factor age is -1 (never), the R22 gap.
    expect(claims.fva).toEqual([expect.any(Number), -1]);
  });

  it("sid is the Clerk session id and stays the same across a token refresh a minute apart", async () => {
    const first = decode(await mint(user), 1);
    await sleep(61_000); // past the 60 s token lifetime, so the second is a refreshed token
    const second = decode(await mint(user), 1);
    expect(Number(second.iat)).toBeGreaterThan(Number(first.iat)); // control: two different tokens, not one cached
    expect(typeof first.sid).toBe("string");
    expect(sha(first.sid)).toBe(sha(user.sessionId));
    expect(sha(second.sid)).toBe(sha(first.sid));
  });
});

describe("forged tokens at Convex (9.1.2, 9.1.3)", () => {
  let server: Server;
  let base: string;
  const hits: string[] = []; // paths the attacker server was asked for
  const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const evilKid = `attacker-${runId}`;
  const evilJwk = { ...attacker.publicKey.export({ format: "jwk" }), kid: evilKid, alg: "RS256", use: "sig" };

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/jwks.json") res.setHeader("content-type", "application/json").end(JSON.stringify({ keys: [evilJwk] }));
      else if (req.url === "/key.pem") res.end(attacker.publicKey.export({ type: "spki", format: "pem" }));
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    base = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("every forged token is refused while a real token is accepted, and no jku or x5u URL is fetched", async () => {
    const real = await mint(user);
    const header = decode(real, 0);
    const kid = String(header.kid);
    const payload: Claims = { ...decode(real, 1), exp: Math.floor(Date.now() / 1000) + 300 }; // a slow run can't turn a forgery into an expiry
    const jwksText = await (await fetch(`${String(payload.iss)}/.well-known/jwks.json`)).text();
    const clerkKey = (JSON.parse(jwksText) as { keys: { kid: string }[] }).keys.find((k) => k.kid === kid);
    expect(clerkKey, "the real token's kid is in Clerk's JWKS").toBeDefined();
    const clerkPem = createPublicKey({ key: clerkKey as JsonWebKey, format: "jwk" }).export({ type: "spki", format: "pem" }) as string;

    // Control: the attacker URLs are reachable from inside the Convex container, so "never fetched" means "not used".
    // Async, unlike helpers' compose(): a blocking exec would stop this process's own server from answering.
    const curl = ["compose", "exec", "-T", "convex-backend", "curl", "-sf", "--max-time", "10", `${base}/jwks.json`];
    expect((await execFileAsync("docker", curl)).stdout).toContain(evilKid);
    hits.length = 0;

    const evil = rs256(attacker.privateKey);
    const forged: Record<string, string> = {
      "alg none": jwt({ alg: "none", typ: "JWT", kid }, payload, () => ""),
      "alg None": jwt({ alg: "None", typ: "JWT", kid }, payload, () => ""),
      "HS256 keyed with Clerk's JWKS document": jwt({ alg: "HS256", typ: "JWT", kid }, payload, hs256(jwksText)),
      "HS256 keyed with Clerk's public key PEM": jwt({ alg: "HS256", typ: "JWT", kid }, payload, hs256(clerkPem)),
      "RS256 by an attacker key under Clerk's kid": jwt({ alg: "RS256", typ: "JWT", kid }, payload, evil),
      "RS256 by an attacker key, jku to its JWKS": jwt({ alg: "RS256", typ: "JWT", kid: evilKid, jku: `${base}/jwks.json` }, payload, evil),
      "RS256 by an attacker key, x5u to its key": jwt({ alg: "RS256", typ: "JWT", kid: evilKid, x5u: `${base}/key.pem` }, payload, evil),
      "RS256 by an attacker key, embedded jwk": jwt({ alg: "RS256", typ: "JWT", kid: evilKid, jwk: evilJwk }, payload, evil),
    };
    const results: Record<string, string> = { "real Clerk token (positive control)": await outcome(real) };
    for (const [name, token] of Object.entries(forged)) results[name] = await outcome(token);

    // Refused = Convex answered with its own code before any function ran (observed 2026-12-03).
    expect(results).toEqual({
      "real Clerk token (positive control)": "accepted",
      "alg none": "refused:Unauthenticated",
      "alg None": "refused:InvalidAuthHeader",
      "HS256 keyed with Clerk's JWKS document": "refused:Unauthenticated",
      "HS256 keyed with Clerk's public key PEM": "refused:Unauthenticated",
      "RS256 by an attacker key under Clerk's kid": "refused:Unauthenticated",
      "RS256 by an attacker key, jku to its JWKS": "refused:Unauthenticated",
      "RS256 by an attacker key, x5u to its key": "refused:Unauthenticated",
      "RS256 by an attacker key, embedded jwk": "refused:Unauthenticated",
    });
    expect(hits).toEqual([]);
  });
});

describe("Clerk configuration (9.2.2)", () => {
  it("no JWT template carries aud convex, and no OAuth application or machine exists to mint other Clerk tokens", async () => {
    const clerk = clerkApi();
    const { data, totalCount } = await clerk.jwtTemplates.list({ limit: 100 });
    expect(data).toHaveLength(totalCount); // one page holds them all
    const auds = (c: object) => [(c as { aud?: unknown }).aud].flat();
    expect(data.filter((t) => auds(t.claims).includes("convex")).map((t) => t.name)).toEqual([]); // 2026-12-03: no templates at all
    // Clerk's other token types from this issuer: OAuth tokens (Clerk as IdP) and M2M tokens. A new one needs a 9.2.2 review.
    expect([(await clerk.oauthApplications.list({ limit: 1 })).totalCount, (await clerk.machines.list({ limit: 1 })).totalCount]).toEqual([0, 0]);
  });
});

describe("Clerk user deletion (7.4.2)", () => {
  it("deleting the Clerk user ends its session and stops token minting; a token minted before lives until exp", async () => {
    const doomed = await apiUser("deleted", runId, clerkIds);
    toAnonymize.push(doomed.convexId);
    const before = await mint(doomed);
    expect(await outcome(before)).toBe("accepted"); // control: a live session's token works

    await clerkApi().users.deleteUser(doomed.clerkId);
    deletedIds.add(doomed.clerkId);
    const session = await clerkOutcome(clerkApi().sessions.getSession(doomed.sessionId), (s) => s.status);
    const token = await clerkOutcome(mint(doomed), () => "minted");
    // The session is gone, not just inactive: Clerk answers 404 for it.
    expect({ session, token }).toEqual({ session: "error:404:resource_not_found", token: "error:404:resource_not_found" });

    // Residual, as after sign-out (7.4.1): Convex verifies offline, so a token minted before the deletion still works
    // until its exp. README erasure's next step, anonymizeUser, makes functions that need a users row refuse it, but it
    // does not close the window: until exp the token can still call users.ensure, which reactivates the row (the
    // erasure race, carry 38; not exercised here).
    expect(await outcome(before)).toBe("accepted");
    convexRun("internal/admin:anonymizeUser", { userId: doomed.convexId });
    toAnonymize.splice(toAnonymize.indexOf(doomed.convexId), 1);
    expect(await outcome(before)).toBe("accepted:NOT_PROVISIONED");
  });
});
