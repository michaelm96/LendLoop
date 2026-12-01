// The ONLY importer of query/mutation/internalMutation from _generated/server (tests/convex/no-raw-exports.test.ts
// enforces it). Every function is built here, so authorization, audit and logging can't be forgotten (spec §6.3).
import type { RegisteredMutation, RegisteredQuery, Scheduler, UserIdentity } from "convex/server";
import { ConvexError, type ObjectType, type PropertyValidators } from "convex/values";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { writeAudit } from "./audit";
import { PendingSessionError, SuspendedCallerError, assertAdmin, getCaller, isActiveSession } from "./authz";
import { todayUtc } from "./dates";
import { AppError, type Result } from "./errors";
import { log } from "./log";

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
const subjectOf = (e: AppError) => (e instanceof PendingSessionError ? e.subject : undefined);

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

type PublicCtx = { db: DatabaseReader; now: number; today: string };

// Queries can't write, so every decision goes to a log line (spec §6.3, ASVS 16.3.2). A deny throws
// ConvexError({code}) and nothing else: the reason stays server-side. publicQuery makes no access
// decision, so it logs denies (handler AppErrors) but not allows.
function decidedQuery<A extends PropertyValidators, R>(
  kind: string,
  access: "public" | "user" | "admin",
  action: string | undefined,
  args: A,
  handler: (ctx: PublicCtx, user: Doc<"users"> | undefined, args: ObjectType<A>) => Promise<R>,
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
  handler: (ctx: PublicCtx, args: ObjectType<A>) => Promise<R>;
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

// check (reader-only) decides; run (writer) acts. A deny commits only its audit row, because check
// had nothing it could write with. Non-AppError throws propagate (foreign ConvexErrors masked):
// rollback, generic client error.
function auditedMutation<A extends PropertyValidators, P extends Plan, O>(
  kind: string,
  admin: boolean,
  def: MutationDef<A, P, O>,
): RegisteredMutation<"public", ObjectType<A>, Promise<Result<O>>> {
  const m = mutation({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<Result<O>> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const today = todayUtc(now);
      const db = readOnly(ctx.db);
      let user: Doc<"users"> | undefined;
      let plan: P;
      // Only getCaller, assertAdmin and check may deny. An AppError from run is a bug and must roll back.
      try {
        user = await getCaller({ auth: ctx.auth, db });
        if (admin) assertAdmin(user);
        plan = await def.check({ db, user, now, today }, args);
      } catch (e) {
        if (!(e instanceof AppError)) throw masked(e, requestId, def.action);
        const actorId = actorOf(e, user);
        log("warn", "authz.deny", { requestId, fn: def.action, actorId, subject: subjectOf(e), decision: "deny", code: e.code, reason: e.reason });
        // Audit rows only for callers with a users row. UNAUTHENTICATED and NOT_PROVISIONED are log-only,
        // which bounds audit-table growth until rate limits exist (spec §6.3).
        if (actorId !== undefined) {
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

export function adminMutation<A extends PropertyValidators, P extends Plan, O>(def: MutationDef<A, P, O>) {
  return auditedMutation("adminMutation", true, def);
}

// Only users.ensure uses this: identity required, users row not required.
export function identityMutation<A extends PropertyValidators, R>(def: {
  action: string;
  args: A;
  handler: (
    ctx: { db: DatabaseWriter; identity: UserIdentity; now: number; requestId: string },
    args: ObjectType<A>,
  ) => Promise<R>;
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
      if (!isActiveSession(identity)) {
        log("warn", "authz.deny", { requestId, fn: def.action, subject: identity.subject, decision: "deny", code: "UNAUTHENTICATED", reason: "session_pending" });
        return { ok: false, code: "UNAUTHENTICATED" };
      }
      let data: R;
      try {
        data = await def.handler({ db: ctx.db, identity, now: Date.now(), requestId }, args);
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
