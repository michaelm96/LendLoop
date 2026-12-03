import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { v } from "convex/values";
import { assertToolOwner, ownerActive } from "./lib/authz";
import { clampPage, vCategory, vCondition } from "./lib/domain";
import { toPublicTool, toToolCard, type PublicToolDto, type ToolCardDto } from "./lib/dto";
import { getAvailability } from "./lib/availability";
import { AppError } from "./lib/errors";
import { publicQuery, userMutation, userQuery } from "./lib/functions";
import { validateToolInput } from "./lib/validation";

const LIST_MAX = 100;
// Tools listPublic reads per call, qualifying or not: anyone may call it, and each tool costs about 2 reads (its owner,
// its approved loans), so a call reads at most about 1,000 index ranges, a quarter of Convex's 4,096 (inferred, R61).
export const PUBLIC_SCAN_LIMIT = 500;

const toolFields = { name: v.string(), category: vCategory, condition: vCondition, description: v.string() };

export const listPublic = publicQuery({
  args: {},
  handler: async ({ db, today }): Promise<PublicToolDto[]> => {
    const out: PublicToolDto[] = [];
    let scanned = 0;
    // shortcut: reads newest-first until 100 qualify or 500 are read, so with more than 400 unavailable or hidden tools among the newest 500 the page shows fewer than 100, silently; add an indexed availability flag if the catalogue grows that large.
    for await (const t of db.query("tools").withIndex("by_removed", (q) => q.eq("removedAt", undefined)).order("desc")) {
      if (scanned++ >= PUBLIC_SCAN_LIMIT) break;
      if (!(await ownerActive(db, t))) continue;
      if ((await getAvailability(db, t._id, today)).state !== "available") continue;
      out.push(toPublicTool(t));
      if (out.length >= LIST_MAX) break;
    }
    return out;
  },
});

export const browse = userQuery({
  args: { category: v.optional(vCategory), paginationOpts: paginationOptsValidator },
  handler: async ({ db, user, today }, { category, paginationOpts }): Promise<PaginationResult<ToolCardDto>> => {
    const base = db.query("tools");
    const q =
      category === undefined
        ? base.withIndex("by_removed", (x) => x.eq("removedAt", undefined))
        : base.withIndex("by_category", (x) => x.eq("category", category)).filter((x) => x.eq(x.field("removedAt"), undefined));
    const res = await q.order("desc").paginate(clampPage(paginationOpts));
    // Hidden (suspended-owner) rows shrink a page; the cursor still advances, so callers keep paging.
    const page: ToolCardDto[] = [];
    for (const t of res.page) if (await ownerActive(db, t)) page.push(await toToolCard(db, t, user, today));
    return { ...res, page };
  },
});

export const mine = userQuery({
  args: {},
  handler: async ({ db, user, today }): Promise<ToolCardDto[]> => {
    const tools = await db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", user._id))
      .order("desc")
      .filter((q) => q.eq(q.field("removedAt"), undefined))
      .take(LIST_MAX);
    return Promise.all(tools.map((t) => toToolCard(db, t, user, today)));
  },
});

export const create = userMutation({
  action: "tools.create",
  limit: "toolCreate",
  args: toolFields,
  check: async (_ctx, args) => ({ audit: { targetType: "tools" }, input: validateToolInput(args) }),
  run: async ({ db, user, now }, _args, { input }) => ({
    id: await db.insert("tools", { ...input, ownerId: user._id, createdAt: now, updatedAt: now }),
  }),
  auditTarget: (out) => ({ targetType: "tools", targetId: out.id }),
});

export const update = userMutation({
  action: "tools.update",
  limit: "toolWrite",
  args: { toolId: v.id("tools"), ...toolFields },
  check: async ({ db, user }, args) => {
    assertToolOwner(user, await db.get(args.toolId));
    return { audit: { targetType: "tools", targetId: args.toolId }, input: validateToolInput(args) };
  },
  run: async ({ db, now }, args, { input }) => {
    await db.patch(args.toolId, { ...input, updatedAt: now });
    return null;
  },
});

export const remove = userMutation({
  action: "tools.delete",
  limit: "toolWrite",
  args: { toolId: v.id("tools") },
  check: async ({ db, user }, args) => {
    assertToolOwner(user, await db.get(args.toolId));
    for (const status of ["requested", "approved"] as const) {
      const open = await db
        .query("loans")
        .withIndex("by_tool_status_end", (q) => q.eq("toolId", args.toolId).eq("status", status))
        .first();
      if (open !== null) throw new AppError("CONFLICT", `tool ${args.toolId} has a ${status} loan`);
    }
    return { audit: { targetType: "tools", targetId: args.toolId } };
  },
  run: async ({ db, user, now }, args) => {
    await db.patch(args.toolId, { removedAt: now, removedBy: user._id, removalReason: "owner_deleted" });
    return null;
  },
});
