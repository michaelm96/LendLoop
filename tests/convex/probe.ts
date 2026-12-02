// Test-only harness: mounted into convexTest's module map by wrappers.test.ts under the fake path
// "convex/testProbe" (and probeHttp as "convex/http"). It lives under tests/ so it is never deployed
// (no-raw-exports.test.ts pins that).
import { anyApi, httpRouter, type FunctionReference, type RegisteredMutation } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { DatabaseWriter } from "../../convex/_generated/server";
import type { Id } from "../../convex/_generated/dataModel";
import {
  adminMutation,
  adminQuery,
  identityMutation,
  n8nRoute,
  publicQuery,
  serviceMutation,
  systemAction,
  systemMutation,
  systemQuery,
  userMutation,
  userQuery,
} from "../../convex/lib/functions";
import { AppError, type ErrorCode } from "../../convex/lib/errors";
import { oneOf, text } from "../../convex/lib/signing";

export const WRITER_METHODS = ["insert", "patch", "replace", "delete"] as const;

const probeTool = (ownerId: Id<"users">, now: number) => ({
  ownerId,
  name: "probe tool",
  category: "other" as const,
  condition: "good" as const,
  description: "probe",
  createdAt: now,
  updatedAt: now,
});

export const allow = userMutation({
  action: "probe.allow",
  args: { targetId: v.string() },
  check: async (ctx, args) => {
    await ctx.db.get(ctx.user._id);
    return {
      audit: { targetType: "tools", targetId: args.targetId },
      writerMethodsOnCheckDb: WRITER_METHODS.filter((m) => typeof (ctx.db as unknown as Record<string, unknown>)[m] === "function"),
    };
  },
  run: async (ctx, _args, plan) => {
    const id = await ctx.db.insert("tools", probeTool(ctx.user._id, ctx.now));
    return { id, writerMethodsOnCheckDb: plan.writerMethodsOnCheckDb, today: ctx.today, requestId: ctx.requestId };
  },
});

// A create: the new id only exists after run, so auditTarget supplies it to the allow row.
export const create = userMutation({
  action: "probe.create",
  args: { failAudit: v.optional(v.union(v.literal("error"), v.literal("appError"), v.literal("convexError"))) },
  check: async (_ctx, args) => ({ audit: { targetType: "tools" }, failAudit: args.failAudit }),
  run: async (ctx) => ({ id: await ctx.db.insert("tools", probeTool(ctx.user._id, ctx.now)) }),
  auditTarget: (out, plan) => {
    if (plan.failAudit === "error") throw new Error("probe bug in auditTarget");
    if (plan.failAudit === "appError") throw new AppError("CONFLICT", "auditTarget must not deny");
    if (plan.failAudit === "convexError") throw new ConvexError({ secret: "S3CRET-auditTarget" });
    return { targetType: "tools", targetId: out.id };
  },
});

export const checkWrites = userMutation({
  action: "probe.checkWrites",
  args: {},
  check: async (ctx) => {
    await (ctx.db as unknown as DatabaseWriter).insert("tools", probeTool(ctx.user._id, ctx.now));
    return { audit: { targetType: "tools" } };
  },
  run: async () => null,
});

export const checkDenies = userMutation({
  action: "probe.checkDenies",
  args: { code: v.string(), reason: v.string() },
  check: async (ctx, args): Promise<{ audit: { targetType: string } }> => {
    await ctx.db.query("users").collect();
    throw new AppError(args.code as ErrorCode, args.reason);
  },
  run: async () => null,
});

export const checkCrashes = userMutation({
  action: "probe.checkCrashes",
  args: {},
  check: async (): Promise<{ audit: { targetType: string } }> => {
    throw new TypeError("probe bug in check");
  },
  run: async () => null,
});

// A thrown non-Error value: the unexpected-error log line must still name it without its contents.
export const checkThrowsValue = userMutation({
  action: "probe.checkThrowsValue",
  args: {},
  check: async (): Promise<{ audit: { targetType: string } }> => {
    throw "S3CRET-value";
  },
  run: async () => null,
});

export const runThrows = userMutation({
  action: "probe.runThrows",
  args: { appError: v.boolean() },
  check: async () => ({ audit: { targetType: "tools" } }),
  run: async (ctx, args) => {
    await ctx.db.insert("tools", probeTool(ctx.user._id, ctx.now));
    throw args.appError ? new AppError("CONFLICT", "run must not deny") : new Error("probe bug in run");
  },
});

export const adminOnly = adminMutation({
  action: "probe.adminOnly",
  args: { conflict: v.boolean() },
  check: async (_ctx, args) => {
    if (args.conflict) throw new AppError("CONFLICT", "probe conflict");
    return { audit: { targetType: "users", targetId: "probe-target" } };
  },
  run: async (ctx) => ({ role: ctx.user.role }),
});

export const adminRead = adminQuery({
  action: "probe.adminRead",
  args: {},
  handler: async (ctx) => ({ role: ctx.user.role, today: ctx.today }),
});

export const userReadDenies = userQuery({
  args: {},
  handler: async (): Promise<null> => {
    throw new AppError("NOT_FOUND", "secret detail tool 123 owned by someone else");
  },
});

// Foreign ConvexErrors (not made by a wrapper) must never reach the client: Convex does not redact their data.
export const checkForeign = userMutation({
  action: "probe.checkForeign",
  args: {},
  check: async (): Promise<{ audit: { targetType: string } }> => {
    throw new ConvexError({ secret: "S3CRET-check" });
  },
  run: async () => null,
});

export const runForeign = userMutation({
  action: "probe.runForeign",
  args: {},
  check: async () => ({ audit: { targetType: "tools" } }),
  run: async (ctx) => {
    await ctx.db.insert("tools", probeTool(ctx.user._id, ctx.now));
    throw new ConvexError("S3CRET-run");
  },
});

export const queryForeign = userQuery({
  args: {},
  handler: async (): Promise<null> => {
    throw new ConvexError({ secret: "S3CRET-query" });
  },
});

export const identityForeign = identityMutation({
  action: "probe.identityForeign",
  args: {},
  handler: async (ctx) => {
    await ctx.db.insert("usedNonces", { nonce: "probe", expiresAt: ctx.now });
    throw new ConvexError({ secret: "S3CRET-identity" });
  },
});

export const publicRead = publicQuery({
  args: {},
  handler: async (ctx) => ({ today: ctx.today, users: (await ctx.db.query("users").collect()).length }),
});

export const publicDenies = publicQuery({
  args: {},
  handler: async (): Promise<null> => {
    throw new AppError("INVALID_INPUT", "S3CRET public reason");
  },
});

export const publicForeign = publicQuery({
  args: {},
  handler: async (): Promise<null> => {
    throw new ConvexError({ secret: "S3CRET-public" });
  },
});

// Layer 2 wrappers: no caller identity. `mode` / `fail` picks the outcome, so one probe covers allow, deny and every throw.
export const service = serviceMutation({
  action: "probe.service",
  args: { mode: v.string(), note: v.optional(v.string()) },
  check: async (ctx, args, { eventId }) => {
    await ctx.db.query("automationEvents").first();
    if (args.mode === "deny") throw new AppError("CONFLICT", "probe service deny");
    if (args.mode === "checkCrash") throw new TypeError("probe bug in service check");
    if (args.mode === "checkForeign") throw new ConvexError({ secret: "S3CRET-service-check" });
    return {
      audit: { targetType: "automationEvents", targetId: eventId, reason: "probe reason" },
      checkEventId: eventId,
      writerMethodsOnCheckDb: WRITER_METHODS.filter((m) => typeof (ctx.db as unknown as Record<string, unknown>)[m] === "function"),
    };
  },
  run: async (ctx, args, plan, { eventId }) => {
    await ctx.db.insert("automationEvents", { kind: "probe", source: "n8n", detail: eventId, at: ctx.now });
    if (args.mode === "runThrows") throw new Error("probe bug in service run");
    if (args.mode === "runAppError") throw new AppError("CONFLICT", "service run must not deny");
    if (args.mode === "runForeign") throw new ConvexError({ secret: "S3CRET-service-run" });
    const { checkEventId, writerMethodsOnCheckDb } = plan;
    return { now: ctx.now, today: ctx.today, requestId: ctx.requestId, eventId, checkEventId, writerMethodsOnCheckDb };
  },
});

function failWith(fail: string | undefined, where: string) {
  if (fail === "error") throw new Error(`probe bug in ${where}`);
  if (fail === "appError") throw new AppError("CONFLICT", `${where} has no caller to deny`);
  if (fail === "foreign") throw new ConvexError({ secret: `S3CRET-${where}` });
}

export const systemWrite = systemMutation({
  action: "probe.systemWrite",
  args: { fail: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.insert("automationEvents", { kind: "probe", source: "convex", detail: "systemWrite", at: ctx.now });
    failWith(args.fail, "systemWrite");
    return { requestId: ctx.requestId, now: ctx.now, today: ctx.today, scheduler: typeof ctx.scheduler.runAfter };
  },
});

// Flipped by systemRead's "metaDown" mode once its handler runs; wrappers.test.ts then fails the function-metadata
// syscall, so a wrapper that only asks for its name inside the catch loses the original error.
export const metaSwitch = { down: false };

export const systemRead = systemQuery({
  args: { fail: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (args.fail === "metaDown") {
      metaSwitch.down = true;
      throw new Error("probe bug in systemRead");
    }
    failWith(args.fail, "systemRead");
    return { now: ctx.now, today: ctx.today, events: (await ctx.db.query("automationEvents").collect()).length };
  },
});

export const systemRun = systemAction({
  action: "probe.systemRun",
  args: { fail: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const wrote = await ctx.runMutation(anyApi.testProbe.systemWrite, {});
    const read = await ctx.runQuery(anyApi.testProbe.systemRead, {});
    failWith(args.fail, "systemRun");
    return { requestId: ctx.requestId, now: ctx.now, wrote, read };
  },
});

// Mounted as convex/http by the n8nRoute tests. The ref is typed the way codegen types a real internal.* ref,
// so tsc checks n8nRoute's mutation parameter against a real serviceMutation now, not first in Task 5.
type InternalRef<F> = F extends RegisteredMutation<"internal", infer A, Promise<infer R>> ? FunctionReference<"mutation", "internal", A, R> : never;
export const serviceRef = anyApi.testProbe.service as InternalRef<typeof service>;

export const probeHttp = httpRouter();
probeHttp.route({
  path: "/probe",
  method: "POST",
  handler: n8nRoute({
    action: "probe.route",
    mutation: serviceRef,
    fields: { mode: oneOf("allow", "deny", "runThrows", "runForeign"), note: text(0, 20) },
    optional: ["note"],
  }),
});
