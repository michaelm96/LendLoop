// The ONLY importer of raw builders (query, mutation, internal*, httpAction) from _generated/server
// (tests/convex/no-raw-exports.test.ts enforces it). Every function is built here, so authorization, audit and
// logging can't be forgotten (spec §6.3).
import type {
  FunctionReference,
  PublicHttpAction,
  RegisteredAction,
  RegisteredMutation,
  RegisteredQuery,
  Scheduler,
  UserIdentity,
} from "convex/server";
import { ConvexError, v, type ObjectType, type PropertyValidators } from "convex/values";
import {
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
  type MutationCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { argsHash, verifyAssertion, withoutAssertion } from "./assertion";
import { writeAudit } from "./audit";
import { SessionError, SuspendedCallerError, assertAdmin, assertNotSuspended, checkSession, getCaller, resolveCaller } from "./authz";
import { todayUtc } from "./dates";
import { AppError, type ErrorCode, type Result } from "./errors";
import { rateLimiter, type LimitName } from "./limits";
import { log } from "./log";
import { MAX_BODY_BYTES, SIGNATURE_HEADER, WINDOW_MS, parseSigned, verifySignature, type FieldCheck } from "./signing";

// Tags every wrapper-built function; the deny-by-default test fails on any public export without it.
export const WRAPPER = Symbol.for("lendloop.wrapper");

export type CheckCtx = { db: DatabaseReader; user: Doc<"users">; now: number; today: string };
// requestId matches the allow audit row, so any extra audit rows run writes correlate with the call.
export type RunCtx = { db: DatabaseWriter; user: Doc<"users">; now: number; today: string; scheduler: Scheduler; requestId: string };
// targetType names the table ("tools", "loans", "users"). reason, if set, says what changed (e.g. the new role).
export type Plan = { audit: { targetType: string; targetId?: string; reason?: string } };

type MutationDef<A extends PropertyValidators, P extends Plan, O> = {
  action: string;
  args: A;
  // The function's own bucket (lib/limits.ts). humanTiming and, for admins, adminAction always apply on top.
  limit?: Exclude<LimitName, "humanTiming" | "adminAction" | "ensure" | "endSession" | "n8nAuthProbe">;
  check: (ctx: CheckCtx, args: ObjectType<A>) => Promise<P>; // read-only; throw AppError to deny
  run: (ctx: RunCtx, args: ObjectType<A>, plan: P) => Promise<O>; // writes only; must not throw AppError
  // For creates: the new id only exists after run. Any throw here rolls the whole mutation back.
  auditTarget?: (out: O, plan: P) => Plan["audit"];
};
type QueryDef<A extends PropertyValidators, R> = {
  args: A;
  handler: (ctx: CheckCtx, args: ObjectType<A>) => Promise<R>;
};

function tag<F extends object>(f: F, kind: string): F {
  return Object.assign(f, { [WRAPPER]: kind });
}

// A fresh object carrying only the reader methods, not the writer typed as a reader:
// check cannot write even through a cast.
function readOnly(db: DatabaseWriter): DatabaseReader {
  return Object.freeze({
    get: db.get.bind(db),
    query: db.query.bind(db),
    normalizeId: db.normalizeId.bind(db),
    system: db.system,
  });
}

const actorOf = (e: AppError, user: Doc<"users"> | undefined) =>
  user?._id ?? (e instanceof SuspendedCallerError ? e.actorId : undefined);
const subjectOf = (e: AppError) => (e instanceof SessionError ? e.subject : undefined);

// Only wrapper-made ConvexErrors may reach a client: Convex never redacts a ConvexError's data.
// Other errors pass through unchanged (Convex redacts their message). Callers always rethrow the
// result, so a mutation still rolls back. One log line per call, with names only: never a message or a data value.
function masked(e: unknown, requestId: string, fn: string): unknown {
  const errorName = e instanceof Error ? e.name : typeof e;
  if (!(e instanceof ConvexError)) {
    log("error", "wrapper.unexpected_error", { requestId, fn, errorName });
    return e;
  }
  const data: unknown = e.data;
  const dataKeys = data !== null && typeof data === "object" && !Array.isArray(data) ? Object.keys(data) : undefined;
  log("error", "wrapper.foreign_convex_error", { requestId, fn, errorName, dataKeys });
  return new Error("internal error");
}

type ReadCtx = { db: DatabaseReader; now: number; today: string };

// Queries can't write, so every decision goes to a log line (spec §6.3, ASVS 16.3.2). A deny throws
// ConvexError({code}) and nothing else: the reason stays server-side. publicQuery makes no access
// decision, so it logs denies (handler AppErrors) but not allows.
function decidedQuery<A extends PropertyValidators, R>(
  kind: string,
  access: "public" | "user" | "admin",
  action: string | undefined,
  args: A,
  handler: (ctx: ReadCtx, user: Doc<"users"> | undefined, args: ObjectType<A>) => Promise<R>,
): RegisteredQuery<"public", ObjectType<A>, Promise<R>> {
  const q = query({
    args,
    handler: async (ctx, a: ObjectType<A>): Promise<R> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const fn = action ?? (await ctx.meta.getFunctionMetadata()).name;
      let user: Doc<"users"> | undefined;
      try {
        if (access !== "public") {
          user = await getCaller(ctx);
          if (access === "admin") assertAdmin(user);
        }
        const out = await handler({ db: ctx.db, now, today: todayUtc(now) }, user, a);
        if (user) log("info", "authz.allow", { requestId, fn, actorId: user._id, decision: "allow" });
        return out;
      } catch (e) {
        if (!(e instanceof AppError)) throw masked(e, requestId, fn);
        log("warn", "authz.deny", { requestId, fn, actorId: actorOf(e, user), subject: subjectOf(e), decision: "deny", code: e.code, reason: e.reason });
        throw new ConvexError({ code: e.code });
      }
    },
  });
  return tag(q as RegisteredQuery<"public", ObjectType<A>, Promise<R>>, kind);
}

export function publicQuery<A extends PropertyValidators, R>(def: {
  args: A;
  handler: (ctx: ReadCtx, args: ObjectType<A>) => Promise<R>;
}) {
  return decidedQuery("publicQuery", "public", undefined, def.args, (ctx, _user, a) => def.handler(ctx, a));
}

// For "user" and "admin" access, decidedQuery has resolved the caller before the handler runs.
export function userQuery<A extends PropertyValidators, R>(def: QueryDef<A, R>) {
  return decidedQuery("userQuery", "user", undefined, def.args, (ctx, user, a) => def.handler({ ...ctx, user: user! }, a));
}

export function adminQuery<A extends PropertyValidators, R>(def: QueryDef<A, R> & { action: string }) {
  return decidedQuery("adminQuery", "admin", def.action, def.args, (ctx, user, a) => def.handler({ ...ctx, user: user! }, a));
}

// Takes one token from a bucket (ASVS 2.4.1, 2.4.2). Over the limit it denies with RATE_LIMITED; the reason holds
// only the bucket name and the retry delay in ms.
async function limit(ctx: MutationCtx, name: LimitName, key: string): Promise<void> {
  const { ok, retryAfter } = await rateLimiter.limit(ctx, name, { key });
  if (!ok) throw new AppError("RATE_LIMITED", `${name} retryAfter=${Math.ceil(retryAfter)}`);
}

// 7.4.2 part 2: an admin mutation carries an assertion the Next server minted (lib/assertion.ts) for this admin (by Clerk
// id), this action and exactly these args, within 60 s. Verified with ADMIN_ASSERTION_KEY (unset or empty fails closed),
// then its nonce is spent in adminNonces, in this transaction: a replay, even of a call that check then refused, is
// assertion_replayed; a call that rolls back gives the nonce back. Every refusal is FORBIDDEN, audited as any deny with
// reason assertion_<why>, which never holds the token or the key.
async function spendAssertion(ctx: MutationCtx, user: Doc<"users">, action: string, args: Record<string, unknown>, now: number, requestId: string) {
  const key = process.env.ADMIN_ASSERTION_KEY;
  if (!key) log("error", "admin.assertion_key_missing", { requestId, fn: action });
  const token = typeof args.assertion === "string" ? args.assertion : undefined;
  const r = await verifyAssertion(key, token, { action, argsHash: await argsHash(args), sub: user.clerkUserId }, now);
  if (!r.ok) throw new AppError("FORBIDDEN", `assertion_${r.reason}`);
  if (await ctx.db.query("adminNonces").withIndex("by_nonce", (q) => q.eq("nonce", r.nonce)).first()) throw new AppError("FORBIDDEN", "assertion_replayed");
  await ctx.db.insert("adminNonces", { nonce: r.nonce, exp: r.exp });
}

// check (reader-only) decides; run (writer) acts. A deny commits only its audit row, because check
// had nothing it could write with. Non-AppError throws propagate (foreign ConvexErrors masked):
// rollback, generic client error. humanTiming is taken as soon as the caller's users row is resolved, before the
// suspension and admin checks, so every deny that writes an audit row is bounded too (R50). The other limits follow
// the admin check; an admin's assertion is checked and spent after adminAction (so adminAction bounds a flood of bad
// ones) and before def.limit. All limits run before check, so a limited call reads no target; a call any later step denies has
// still spent its tokens, and a call that rolls back gets them back.
function auditedMutation<A extends PropertyValidators, P extends Plan, O>(
  kind: string,
  admin: boolean,
  def: MutationDef<A, P, O>,
): RegisteredMutation<"public", ObjectType<A>, Promise<Result<O>>> {
  const m = mutation({
    // optional, so a call without one is refused FORBIDDEN and audited, not dropped by the validator unaudited
    args: (admin ? { ...def.args, assertion: v.optional(v.string()) } : def.args) as A,
    handler: async (ctx, all: ObjectType<A>): Promise<Result<O>> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const today = todayUtc(now);
      const db = readOnly(ctx.db);
      const args = (admin ? withoutAssertion(all) : all) as ObjectType<A>; // check and run never see the assertion
      let user: Doc<"users"> | undefined;
      let plan: P;
      // Only the caller checks, the limits and check may deny. An AppError from run is a bug and must roll back.
      try {
        user = await resolveCaller({ auth: ctx.auth, db });
        await limit(ctx, "humanTiming", user._id);
        assertNotSuspended(user);
        if (admin) assertAdmin(user);
        if (admin) await limit(ctx, "adminAction", user._id);
        if (admin) await spendAssertion(ctx, user, def.action, all, now, requestId);
        if (def.limit) await limit(ctx, def.limit, user._id);
        plan = await def.check({ db, user, now, today }, args);
      } catch (e) {
        if (!(e instanceof AppError)) throw masked(e, requestId, def.action);
        const actorId = actorOf(e, user);
        log("warn", "authz.deny", { requestId, fn: def.action, actorId, subject: subjectOf(e), decision: "deny", code: e.code, reason: e.reason });
        // Audit rows only for callers with a users row. UNAUTHENTICATED and NOT_PROVISIONED are log-only (spec §6.3),
        // and so is RATE_LIMITED: an audit row per refused call would let a flood grow the audit table.
        if (actorId !== undefined && e.code !== "RATE_LIMITED") {
          await writeAudit(ctx.db, {
            requestId,
            actorId,
            actor: "user",
            action: def.action,
            targetType: "unresolved", // a denied request never resolved its target; the reason says what was tried
            decision: "deny",
            reason: e.reason,
          });
        }
        return { ok: false, code: e.code };
      }
      let data: O;
      let target: Plan["audit"];
      try {
        data = await def.run({ db: ctx.db, user, now, today, scheduler: ctx.scheduler, requestId }, args, plan);
        target = def.auditTarget ? def.auditTarget(data, plan) : plan.audit;
      } catch (e) {
        throw masked(e, requestId, def.action); // always rethrow: the transaction must roll back
      }
      await writeAudit(ctx.db, {
        requestId,
        actorId: user._id,
        actor: "user",
        action: def.action,
        targetType: target.targetType,
        targetId: target.targetId,
        reason: target.reason,
        decision: "allow",
      });
      return { ok: true, data };
    },
  });
  return tag(m as RegisteredMutation<"public", ObjectType<A>, Promise<Result<O>>>, kind);
}

export function userMutation<A extends PropertyValidators, P extends Plan, O>(def: MutationDef<A, P, O>) {
  return auditedMutation("userMutation", false, def);
}

// The public args gain `assertion` (see spendAssertion); check and run get def.args only.
export function adminMutation<A extends PropertyValidators, P extends Plan, O>(def: MutationDef<A, P, O>) {
  return auditedMutation("adminMutation", true, def) as unknown as RegisteredMutation<"public", ObjectType<A> & { assertion?: string }, Promise<Result<O>>>;
}

// users.ensure and users.endSession: identity required, users row not required. The session checks (checkSession) run
// first; endedOk lets users.endSession through on an ended sid, so it stays idempotent. Limited by `ensure`, keyed by
// identity.subject (there may be no users row yet), or by `endSession` when endedOk is set (a spent ensure bucket must
// not stop sign-out), keyed by the sid: a sid can only end itself, so another session of the same user (a stolen one)
// can't spend this one's sign-out. No humanTiming. Every deny is log-only.
// A handler returns this to refuse the call after writing its own audit row: the wrapper logs the deny and answers
// {ok:false}. Throwing would roll the audit row back. Return it before any other write: the transaction commits
// whatever the handler wrote (review M-9).
export class Denied {
  constructor(
    readonly code: Extract<AppError["code"], "NOT_PROVISIONED">,
    readonly reason: string,
  ) {}
}

export function identityMutation<A extends PropertyValidators, R>(def: {
  action: string;
  args: A;
  endedOk?: true;
  handler: (
    ctx: { db: DatabaseWriter; identity: UserIdentity; sid: string; now: number; requestId: string },
    args: ObjectType<A>,
  ) => Promise<R | Denied>;
}): RegisteredMutation<"public", ObjectType<A>, Promise<Result<R>>> {
  const m = mutation({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<Result<R>> => {
      const requestId = crypto.randomUUID();
      const identity = await ctx.auth.getUserIdentity();
      if (identity === null) {
        log("warn", "authz.deny", { requestId, fn: def.action, decision: "deny", code: "UNAUTHENTICATED", reason: "no identity" });
        return { ok: false, code: "UNAUTHENTICATED" };
      }
      let data: R;
      try {
        let sid: string;
        try {
          sid = await checkSession(ctx.db, identity, def.endedOk);
        } catch (e) {
          if (!(e instanceof SessionError)) throw e;
          log("warn", "authz.deny", { requestId, fn: def.action, subject: identity.subject, decision: "deny", code: e.code, reason: e.reason });
          return { ok: false, code: e.code };
        }
        const bucket = def.endedOk ? "endSession" : "ensure";
        const { ok, retryAfter } = await rateLimiter.limit(ctx, bucket, { key: def.endedOk ? sid : identity.subject });
        if (!ok) {
          const reason = `${bucket} retryAfter=${Math.ceil(retryAfter)}`;
          log("warn", "authz.deny", { requestId, fn: def.action, subject: identity.subject, decision: "deny", code: "RATE_LIMITED", reason });
          return { ok: false, code: "RATE_LIMITED" };
        }
        const out = await def.handler({ db: ctx.db, identity, sid, now: Date.now(), requestId }, args);
        if (out instanceof Denied) {
          log("warn", "authz.deny", { requestId, fn: def.action, subject: identity.subject, decision: "deny", code: out.code, reason: out.reason });
          return { ok: false, code: out.code };
        }
        data = out;
      } catch (e) {
        throw masked(e, requestId, def.action);
      }
      log("info", "authz.allow", { requestId, fn: def.action, subject: identity.subject, decision: "allow" });
      return { ok: true, data };
    },
  });
  return tag(m as RegisteredMutation<"public", ObjectType<A>, Promise<Result<R>>>, "identityMutation");
}

// Operator commands (spec §4.8, §4.9, §6.8): internal, so only `npx convex run` with the deployment admin key reaches
// them. No caller identity exists; audit rows say actor "operator" with no actorId. A deny throws ConvexError({code})
// so the CLI fails loudly, and the throw rolls the transaction back: an operator deny is a log line only.
export function operatorMutation<A extends PropertyValidators, P extends Plan, O>(def: {
  action: string;
  args: A;
  check: (ctx: { db: DatabaseReader; now: number; today: string }, args: ObjectType<A>) => Promise<P>; // read-only
  run: (ctx: { db: DatabaseWriter; now: number; today: string; requestId: string }, args: ObjectType<A>, plan: P) => Promise<O>;
}): RegisteredMutation<"internal", ObjectType<A>, Promise<O>> {
  const m = internalMutation({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<O> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const today = todayUtc(now);
      let plan: P;
      try {
        plan = await def.check({ db: readOnly(ctx.db), now, today }, args);
      } catch (e) {
        if (!(e instanceof AppError)) throw masked(e, requestId, def.action);
        log("warn", "authz.deny", { requestId, fn: def.action, actor: "operator", decision: "deny", code: e.code, reason: e.reason });
        throw new ConvexError({ code: e.code });
      }
      let data: O;
      try {
        data = await def.run({ db: ctx.db, now, today, requestId }, args, plan);
      } catch (e) {
        throw masked(e, requestId, def.action);
      }
      const { targetType, targetId, reason } = plan.audit;
      await writeAudit(ctx.db, { requestId, actor: "operator", action: def.action, targetType, targetId, reason, decision: "allow" });
      return data;
    },
  });
  return tag(m as RegisteredMutation<"internal", ObjectType<A>, Promise<O>>, "operatorMutation");
}

// Layer 2 functions with no caller: crons and the outbox. Internal, so only the scheduler or another function reaches
// them. They make no access decision and write no audit row by themselves: the function that uses one decides and
// audits what it changes. Every throw is masked and rethrown, so a mutation rolls back. `limit` takes one token from the
// global n8nAuthProbe bucket (no key) in this mutation's transaction, for n8n.authProbe. It names that bucket only: a
// per-user bucket called here would become one global row (R58 M6).
export function systemMutation<A extends PropertyValidators, R>(def: {
  action: string;
  args: A;
  handler: (
    ctx: { db: DatabaseWriter; scheduler: Scheduler; now: number; today: string; requestId: string; limit: (name: "n8nAuthProbe") => Promise<{ ok: boolean }>; resetLimit: (name: "endSession", key: string) => Promise<void> },
    args: ObjectType<A>,
  ) => Promise<R>;
}): RegisteredMutation<"internal", ObjectType<A>, Promise<R>> {
  const m = internalMutation({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<R> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const limit = (name: "n8nAuthProbe") => rateLimiter.limit(ctx, name);
      const resetLimit = (name: "endSession", key: string) => rateLimiter.reset(ctx, name, { key });
      try {
        return await def.handler({ db: ctx.db, scheduler: ctx.scheduler, now, today: todayUtc(now), requestId, limit, resetLimit }, args);
      } catch (e) {
        throw masked(e, requestId, def.action);
      }
    },
  });
  return tag(m as RegisteredMutation<"internal", ObjectType<A>, Promise<R>>, "systemMutation");
}

export function systemQuery<A extends PropertyValidators, R>(def: {
  args: A;
  handler: (ctx: ReadCtx, args: ObjectType<A>) => Promise<R>;
}): RegisteredQuery<"internal", ObjectType<A>, Promise<R>> {
  const q = internalQuery({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<R> => {
      const now = Date.now();
      // Resolved before the handler runs (as decidedQuery does), so a failing metadata call can't replace the handler's error.
      const fn = (await ctx.meta.getFunctionMetadata()).name;
      try {
        return await def.handler({ db: ctx.db, now, today: todayUtc(now) }, args);
      } catch (e) {
        throw masked(e, crypto.randomUUID(), fn);
      }
    },
  });
  return tag(q as RegisteredQuery<"internal", ObjectType<A>, Promise<R>>, "systemQuery");
}

export function systemAction<A extends PropertyValidators, R>(def: {
  action: string;
  args: A;
  handler: (
    ctx: { runQuery: ActionCtx["runQuery"]; runMutation: ActionCtx["runMutation"]; now: number; requestId: string },
    args: ObjectType<A>,
  ) => Promise<R>;
}): RegisteredAction<"internal", ObjectType<A>, Promise<R>> {
  const a = internalAction({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<R> => {
      const requestId = crypto.randomUUID();
      try {
        return await def.handler({ runQuery: ctx.runQuery, runMutation: ctx.runMutation, now: Date.now(), requestId }, args);
      } catch (e) {
        throw masked(e, requestId, def.action);
      }
    },
  });
  return tag(a as RegisteredAction<"internal", ObjectType<A>, Promise<R>>, "systemAction");
}

export type ServiceResult<O> = { ok: true; data: O } | { ok: false; code: ErrorCode | "REPLAY" };
// requestId is n8nRoute's, so the route's log lines, the mutation's log lines and the audit row share one id.
type ServiceArgs<P> = { nonce: string; eventId: string; requestId: string; payload: P };
// issuedAt is accepted up to WINDOW_MS either side of now, so a captured request stays fresh for at most two windows.
const NONCE_TTL_MS = 2 * WINDOW_MS;

// n8n's signed write-backs: in production reached through n8nRoute after the signature check (and, like every
// internal function, by `npx convex run` with the deployment admin key). n8n is a service subject
// (ASVS 8.3.3): it acts only through these narrow mutations, never on behalf of a user, and its audit rows say
// actor "n8n" with no actorId. The nonce is consumed first, in the same transaction as the effect (ASVS 15.4.2):
// a replay never reaches check; a deny commits the nonce, with the log line as its only record (no audit row);
// any throw rolls the nonce back with everything else, so n8n can retry the same request.
// `action` may be derived from the (already validated) payload, e.g. one name per step: every log line and the audit row
// of that call then carry it.
export function serviceMutation<A extends PropertyValidators, P extends Plan, O>(def: {
  action: string | ((args: ObjectType<A>) => string);
  args: A;
  check: (ctx: ReadCtx, args: ObjectType<A>, meta: { eventId: string }) => Promise<P>; // read-only; throw AppError to deny
  run: (
    ctx: { db: DatabaseWriter; now: number; today: string; requestId: string },
    args: ObjectType<A>,
    plan: P,
    meta: { eventId: string },
  ) => Promise<O>;
}): RegisteredMutation<"internal", ServiceArgs<ObjectType<A>>, Promise<ServiceResult<O>>> {
  const m = internalMutation({
    args: { nonce: v.string(), eventId: v.string(), requestId: v.string(), payload: v.object(def.args) },
    handler: async (ctx, { nonce, eventId, requestId, payload }: ServiceArgs<ObjectType<A>>): Promise<ServiceResult<O>> => {
      const now = Date.now();
      const today = todayUtc(now);
      const fn = typeof def.action === "string" ? def.action : def.action(payload);
      try {
        if (await ctx.db.query("usedNonces").withIndex("by_nonce", (q) => q.eq("nonce", nonce)).first()) {
          log("warn", "n8n.replay", { requestId, fn, eventId });
          return { ok: false, code: "REPLAY" };
        }
        await ctx.db.insert("usedNonces", { nonce, expiresAt: now + NONCE_TTL_MS });
        let plan: P;
        try {
          plan = await def.check({ db: readOnly(ctx.db), now, today }, payload, { eventId });
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          log("warn", "authz.deny", { requestId, fn, actor: "n8n", eventId, decision: "deny", code: e.code, reason: e.reason });
          return { ok: false, code: e.code };
        }
        const data = await def.run({ db: ctx.db, now, today, requestId }, payload, plan, { eventId });
        const { targetType, targetId, reason } = plan.audit;
        await writeAudit(ctx.db, { requestId, actor: "n8n", action: fn, targetType, targetId, reason, decision: "allow" });
        return { ok: true, data };
      } catch (e) {
        throw masked(e, requestId, fn); // always rethrow: the nonce and every write roll back
      }
    },
  });
  return tag(m as RegisteredMutation<"internal", ServiceArgs<ObjectType<A>>, Promise<ServiceResult<O>>>, "serviceMutation");
}

type OptionalKey<P> = { [K in keyof P]-?: object extends Pick<P, K> ? K : never }[keyof P] & string;

const GENERIC = { 400: "bad_request", 401: "unauthorized", 500: "server_error" } as const;
// Every reply the HTTP actions build, whatever its status (ASVS 3.2.1, 3.4.1, 3.4.4, 3.4.6): JSON that no browser may sniff, render
// as a document, frame, cache or read cross-origin. HSTS is a no-op over compose's plain http.
const SERVICE_HEADERS = {
  "content-type": "application/json",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
};
const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: SERVICE_HEADERS });

// The HTTP-actions catch-all (convex/http.ts): any other method or path gets this static 404 with the routes' headers,
// instead of Convex's bare one. It reads nothing from the request and is not a probe.
export function httpNotFound(): PublicHttpAction {
  return tag(
    httpAction(async () => respond(404, { error: "not_found" })),
    "httpNotFound",
  );
}

// The body, never read past MAX_BODY_BYTES (R46; ASVS 2.4.1), or null when it is larger. A declared content-length over
// the cap, or one that is not a plain non-negative integer, is refused unread. Then the stream is read only until it
// passes the cap and is cancelled there, so a missing or lying content-length can't make the route buffer the rest.
async function readCapped(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && !(/^\d+$/.test(declared) && Number(declared) <= MAX_BODY_BYTES)) return null;
  const buf = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      if (size + r.value.byteLength > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      buf.set(r.value, size);
      size += r.value.byteLength;
    }
  }
  return buf.slice(0, size);
}

// n8n -> Convex. convex/http.ts registers each one inline, POST only (ASVS 4.1.4); it is never exported. The steps
// run in order, and nothing touches the payload before the HMAC over the raw bytes is verified (ASVS 13.2.1): size,
// config, signature, UTF-8, envelope (key ID, +/-WINDOW_MS, nonce, eventId), the route's field allow-list (ASVS 2.2.1),
// then the service mutation. Callers only ever get a generic body (ASVS 16.5.1); every rejection logs a categorical
// reason, never a body, payload, key, signature or nonce (ASVS 16.3.2, 16.3.3). A rejection at the size or signature
// step is also a probe for the n8n_auth_failures alarm, detection on top of that log line; nothing is limited.
// P comes from `mutation` alone (NoInfer), so the compiler holds `fields` to exactly the mutation's payload keys and
// `optional` to its optional ones: whatever the allow-list passes, the args validator accepts (a 400, never a 500).
// An empty payload takes Record<string, never>: the mapped type would be `{}`, which skips excess-property checks.
export function n8nRoute<P, O>(def: {
  action: string;
  mutation: FunctionReference<"mutation", "internal", ServiceArgs<P>, ServiceResult<O>>;
  fields: NoInfer<[keyof P] extends [never] ? Record<string, never> : { [K in keyof P & string]-?: FieldCheck }>;
  optional?: NoInfer<OptionalKey<P>[]>;
}): PublicHttpAction {
  const h = httpAction(async (ctx, request) => {
    const requestId = crypto.randomUUID(); // one per request, passed to the mutation (ASVS 16.2.1)
    const reject = (status: keyof typeof GENERIC, reason: string) => {
      log(status === 500 ? "error" : "warn", "n8n.reject", { requestId, route: def.action, status, reason });
      return respond(status, { error: GENERIC[status] });
    };
    // Refused before the signature verified (an oversize body or a bad signature): a probe, counted by n8n.authProbe for
    // the n8n_auth_failures alarm (R47). Nothing from the request is passed. The alarm never changes the reply: a failed
    // count is logged under this requestId and the request is refused as it would have been.
    const probe = async (status: 400 | 401, reason: string) => {
      const res = reject(status, reason);
      try {
        await ctx.runMutation(internal.n8n.authProbe, {});
      } catch (e) {
        masked(e, requestId, def.action);
      }
      return res;
    };
    // One catch for every step, so no throw reaches Convex's default error response.
    try {
      const body = await readCapped(request);
      if (body === null) return await probe(400, "body_too_large");
      const key = process.env.LENDLOOP_N2C_KEY;
      const keyId = process.env.LENDLOOP_N2C_KEY_ID;
      if (!key || !keyId) {
        log("error", "n8n.config_missing", { requestId, route: def.action });
        return reject(500, "config_missing");
      }
      if (!(await verifySignature(key, body, request.headers.get(SIGNATURE_HEADER)))) return await probe(401, "bad_signature");
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      } catch {
        return reject(400, "bad_utf8");
      }
      const parsed = parseSigned(text, { now: Date.now(), keyId, fields: def.fields, optional: def.optional });
      if (!parsed.ok) {
        // An unknown field's name is signer-supplied text, so the reason drops it. missing_field:<k> and
        // bad_field:<k> name a key from the route's own allow-list and stay.
        const reason = parsed.reason.startsWith("unknown_field:") ? "unknown_field" : parsed.reason;
        return reject(parsed.layer === "envelope" ? 401 : 400, reason);
      }
      // The allow-list checked every field; the mutation's args validator checks them again.
      const { nonce, eventId } = parsed.env;
      const res = await ctx.runMutation(def.mutation, { nonce, eventId, requestId, payload: parsed.payload as P });
      if (!res.ok) return res.code === "REPLAY" ? reject(401, "replay") : reject(400, res.code);
      return respond(200, res.data);
    } catch (e) {
      masked(e, requestId, def.action);
      return reject(500, "unexpected_error");
    }
  });
  return tag(h, "n8nRoute");
}
