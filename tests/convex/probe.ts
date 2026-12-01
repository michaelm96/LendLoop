// Test-only harness: mounted into convexTest's module map by wrappers.test.ts under the fake path
// "convex/testProbe". It lives under tests/ so it is never deployed (no-raw-exports.test.ts pins that).
import { ConvexError, v } from "convex/values";
import type { DatabaseWriter } from "../../convex/_generated/server";
import type { Id } from "../../convex/_generated/dataModel";
import { adminMutation, adminQuery, identityMutation, publicQuery, userMutation, userQuery } from "../../convex/lib/functions";
import { AppError, type ErrorCode } from "../../convex/lib/errors";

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
