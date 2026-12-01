// The ONLY importer of query/mutation from _generated/server (tests/convex/no-raw-exports.test.ts enforces it).
// Every public function is built here, so authorization, audit and logging can't be forgotten (spec §6.3).
import type { RegisteredMutation, RegisteredQuery, Scheduler, UserIdentity } from "convex/server";
import { ConvexError, type ObjectType, type PropertyValidators } from "convex/values";
import { mutation, query, type DatabaseReader, type DatabaseWriter } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { writeAudit } from "./audit";
import { SuspendedCallerError, assertAdmin, getCaller } from "./authz";
import { todayUtc } from "./dates";
import { AppError, type Result } from "./errors";
import { log } from "./log";

// Tags every wrapper-built function; the deny-by-default test fails on any public export without it.
export const WRAPPER = Symbol.for("lendloop.wrapper");

export type CheckCtx = { db: DatabaseReader; user: Doc<"users">; now: number; today: string };
export type RunCtx = { db: DatabaseWriter; user: Doc<"users">; now: number; today: string; scheduler: Scheduler };
// targetType names the table ("tools", "loans", "users").
export type Plan = { audit: { targetType: string; targetId?: string } };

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

export function publicQuery<A extends PropertyValidators, R>(def: {
  args: A;
  handler: (ctx: { db: DatabaseReader; now: number; today: string }, args: ObjectType<A>) => Promise<R>;
}): RegisteredQuery<"public", ObjectType<A>, Promise<R>> {
  const q = query({
    args: def.args,
    handler: (ctx, args: ObjectType<A>) => {
      const now = Date.now();
      return def.handler({ db: ctx.db, now, today: todayUtc(now) }, args);
    },
  });
  return tag(q as RegisteredQuery<"public", ObjectType<A>, Promise<R>>, "publicQuery");
}

// Queries can't write, so every decision goes to a log line (spec §6.3, ASVS 16.3.2). A deny throws
// ConvexError({code}): Convex redacts other errors' messages, and the reason must stay server-side.
function decidedQuery<A extends PropertyValidators, R>(
  kind: string,
  admin: boolean,
  action: string | undefined,
  def: QueryDef<A, R>,
): RegisteredQuery<"public", ObjectType<A>, Promise<R>> {
  const q = query({
    args: def.args,
    handler: async (ctx, args: ObjectType<A>): Promise<R> => {
      const requestId = crypto.randomUUID();
      const now = Date.now();
      const fn = action ?? (await ctx.meta.getFunctionMetadata()).name;
      let user: Doc<"users"> | undefined;
      try {
        user = await getCaller(ctx);
        if (admin) assertAdmin(user);
        const out = await def.handler({ db: ctx.db, user, now, today: todayUtc(now) }, args);
        log("info", "authz.allow", { requestId, fn, actorId: user._id, decision: "allow" });
        return out;
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        log("warn", "authz.deny", { requestId, fn, actorId: actorOf(e, user), decision: "deny", code: e.code, reason: e.reason });
        throw new ConvexError({ code: e.code });
      }
    },
  });
  return tag(q as RegisteredQuery<"public", ObjectType<A>, Promise<R>>, kind);
}

export function userQuery<A extends PropertyValidators, R>(def: QueryDef<A, R>) {
  return decidedQuery("userQuery", false, undefined, def);
}

export function adminQuery<A extends PropertyValidators, R>(def: QueryDef<A, R> & { action: string }) {
  return decidedQuery("adminQuery", true, def.action, def);
}

// check (reader-only) decides; run (writer) acts. A deny commits only its audit row, because check
// had nothing it could write with. Non-AppError throws propagate: rollback, generic client error.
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
        if (!(e instanceof AppError)) throw e;
        const actorId = actorOf(e, user);
        log("warn", "authz.deny", { requestId, fn: def.action, actorId, decision: "deny", code: e.code, reason: e.reason });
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
      const data = await def.run({ db: ctx.db, user, now, today, scheduler: ctx.scheduler }, args, plan);
      const target = def.auditTarget ? def.auditTarget(data, plan) : plan.audit;
      await writeAudit(ctx.db, {
        requestId,
        actorId: user._id,
        actor: "user",
        action: def.action,
        targetType: target.targetType,
        targetId: target.targetId,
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
      const data = await def.handler({ db: ctx.db, identity, now: Date.now(), requestId }, args);
      log("info", "authz.allow", { requestId, fn: def.action, subject: identity.subject, decision: "allow" });
      return { ok: true, data };
    },
  });
  return tag(m as RegisteredMutation<"public", ObjectType<A>, Promise<Result<R>>>, "identityMutation");
}
