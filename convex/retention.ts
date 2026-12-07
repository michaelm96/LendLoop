// Retention (spec §6.8; ASVS 14.2.7) and the nonce purge. A run is a chain of per-table steps, each pass its own
// transaction (R61): one transaction for every table could pass Convex's 4,096 index-range limit, since every db.delete
// and db.patch also reads its document by id (convex-backend transaction.rs get_inner). A delete step that fills its
// cap runs again as a new pass in the same run, up to RETENTION.maxPasses, so a backlog bigger than one pass still
// clears (R75); the users step runs once. A failing pass stops the chain: the earlier passes stay committed, the wrapper
// logs the failure, and no run audit row is written. Each pass logs its count, so a chain that breaks part-way shows in
// the logs. Every pass takes its cutoffs from the run's start time.
import { v, type Infer } from "convex/values";
import type { PaginationResult, Scheduler } from "convex/server";
import { internal } from "./_generated/api";
import type { DatabaseWriter } from "./_generated/server";
import type { Doc, Id, TableNames } from "./_generated/dataModel";
import { writeAudit } from "./lib/audit";
import { anonymizeAccount } from "./lib/cascade";
import { AppError } from "./lib/errors";
import { TERMINAL_STATUSES } from "./lib/domain";
import { systemMutation } from "./lib/functions";
import { log } from "./lib/log";
import { RETENTION as R } from "./lib/retention";

// `at` is the run's start time, which every cutoff is measured from; `now` is this step's own time, for what it writes.
type Ctx = { db: DatabaseWriter; at: number; now: number; today: string; requestId: string; resetLimit: ResetLimit };
type ResetLimit = (name: "endSession", key: string) => Promise<void>;

async function drop(db: DatabaseWriter, rows: { _id: Id<TableNames> }[]): Promise<number> {
  for (const r of rows) await db.delete(r._id);
  return rows.length;
}

// A scan that blocked rows could stall (R61): a fixed index range, read a page at a time from a stored cursor, so a
// removed tool a loan still references, or an inactive user with a live listing, can't starve the rows behind it. The
// cutoff is checked per row rather than in the range, because a cursor is valid only for the query that produced it
// (the backend's InvalidCursor): rename the cursor if a scan's range ever changes. Reaching the cutoff or the end of the
// range wraps to the start. When the cap stops a page early (`full`), the cursor stays where it was: the rows handled
// have left the range, and the rest are read again next run (only users' cap can stop a page early).
async function scan<D>(
  db: DatabaseWriter,
  name: Doc<"retentionCursors">["name"],
  requestId: string,
  read: (cursor: string | null) => Promise<PaginationResult<D>>,
  past: (d: D) => boolean,
  handle: (d: D) => Promise<boolean>,
  full: (handled: number) => boolean,
): Promise<number> {
  const saved = await db.query("retentionCursors").withIndex("by_name", (q) => q.eq("name", name)).unique();
  let from = saved?.cursor ?? null;
  let page: PaginationResult<D>;
  try {
    page = await read(from);
  } catch (e) {
    // A stored cursor the backend refuses (InvalidCursor: the scan's query changed, or the instance key that encrypts
    // cursors did) would stop the chain every day. The backend turns it into a catchable error before reading anything
    // (a BadRequest is a "deterministic user error"), so this scan starts over from the beginning (M1). The line names
    // the cursor only: never its value or the error text.
    if (from === null) throw e;
    log("warn", "retention.cursor_reset", { requestId, name });
    from = null;
    page = await read(null);
  }
  let next = page.isDone ? null : page.continueCursor;
  let n = 0;
  for (const d of page.page) {
    if (past(d)) {
      next = null;
      break;
    }
    if (full(n)) {
      next = from;
      break;
    }
    if (await handle(d)) n++;
  }
  if (saved === null) await db.insert("retentionCursors", { name, cursor: next });
  else if (saved.cursor !== next) await db.patch(saved._id, { cursor: next });
  return n;
}

// Spec §6.8: no live listing, and no requested or approved loan on either side. A suspended owner's listings are hidden,
// not live (R65), so they don't block: the anonymization soft-removes them. The listing goes first: it is the usual
// blocker of a long-inactive user and the cheapest read. anonymizeAccount re-reads the same ranges, so they cost no
// further index range.
async function noOpenActivity(db: DatabaseWriter, u: Doc<"users">): Promise<boolean> {
  if (u.suspendedAt === undefined) {
    const live = await db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", u._id))
      .filter((q) => q.eq(q.field("removedAt"), undefined))
      .first();
    if (live !== null) return false;
  }
  const open = (l: Doc<"loans">) => l.status === "requested" || l.status === "approved";
  if ((await db.query("loans").withIndex("by_borrower", (q) => q.eq("borrowerId", u._id)).collect()).some(open)) return false;
  return !(await db.query("loans").withIndex("by_lender", (q) => q.eq("lenderId", u._id)).collect()).some(open);
}

// The chain, in order. Worst case per pass in index ranges, as the backend counts them (one per db.query or paginate,
// one per db.get, db.patch or db.delete); each stays near 1,000 of the 4,096 limit, for headroom (R61). Every figure is
// one transaction: a re-run pass (R75) is a new one, so the table holds for each.
//   loans             4 scans + 500 deletes                                                       =   504
//   tools             cursor read and write 2 + 1 page + 500 × (loan check + delete)              = 1,003 (1,004 after a reset)
//   outbox            3 scans + 500 deletes                                                       =   503
//   reminders, automationEvents, auditEvents: 1 scan + 500 deletes each                           =   501
//   sessions          2 scans + 500 × (delete + the sid's endSession bucket: read and delete)    = 1,502 (above the
//                     ~1,000 target, well under 4,096; the bucket would otherwise outlive the row, review M-1)
//   users             cursor 2 + 1 page + 100 anonymized × (3 checks + patch) + 200 blocked × 3   = 1,003 (1,004 after a reset)
//                     + one per listing soft-removed: stops once 100 are, so at most 99 + one user's own count (R65)
// Tools run again only after a pass deleted a whole page (n === perTable, R75). A pass that meets a tool a loan still
// references skips it and handles the rest of its page, but deletes fewer than 500, so no further pass follows: the
// pages behind it wait for the next run, as before R75, and no backlog warning is raised (a full pass 200 still warns).
// Accepted for now: removed tools are low-volume in this app. The fix (treat a page read without reaching the cutoff or
// wrapping as full) is a Layer 4 item.
// Loans go before tools, so a removed tool whose last loan this run deletes goes in the same run. Users go last: the
// only step that rewrites rather than deletes, with the most reads, so a fault there can't hold back the deletions.
const STEPS = {
  // closedAt is unset only on loans closed before Layer 2: they sort first in the range and fall back to
  // _creationTime. A fixed set that only shrinks: transition() stamps closedAt on every close.
  loans: async ({ db, at }: Ctx) => {
    const cutoff = at - R.closedLoanMs;
    let n = 0;
    for (const status of TERMINAL_STATUSES) {
      if (n === R.perTable) break;
      const rows = await db.query("loans").withIndex("by_status_closed", (q) => q.eq("status", status).lt("closedAt", cutoff)).take(R.perTable - n);
      n += await drop(db, rows.filter((l) => (l.closedAt ?? l._creationTime) < cutoff));
    }
    return n;
  },
  // Only once no loan references the tool, so loan history never points at a deleted tool (Decision 6).
  tools: ({ db, at, requestId }: Ctx) =>
    scan(
      db,
      "tools",
      requestId,
      (cursor) => db.query("tools").withIndex("by_removed", (q) => q.gte("removedAt", 0)).paginate({ cursor, numItems: R.toolPage }),
      (t) => t.removedAt! >= at - R.removedToolMs,
      async (t) => {
        if ((await db.query("loans").withIndex("by_tool_status_end", (q) => q.eq("toolId", t._id)).first()) !== null) return false;
        await db.delete(t._id);
        return true;
      },
      (n) => n === R.perTable,
    ),
  // nextAttemptAt is the settle time on every final row (lib/outbox.ts, lib/notify.ts), so an orphan written after its
  // loan was deleted (a loan_missing skip, a dead row) ages out on its own clock (R62).
  outbox: async ({ db, at }: Ctx) => {
    let n = 0;
    const ages = [["delivered", R.outboxDoneMs], ["skipped", R.outboxDoneMs], ["dead", R.outboxDeadMs]] as const;
    for (const [status, age] of ages) {
      if (n === R.perTable) break;
      const rows = await db.query("outbox").withIndex("by_status_next", (q) => q.eq("status", status).lt("nextAttemptAt", at - age)).take(R.perTable - n);
      n += await drop(db, rows);
    }
    return n;
  },
  reminders: async ({ db, at }: Ctx) =>
    drop(db, await db.query("reminders").withIndex("by_recorded", (q) => q.lt("recordedAt", at - R.reminderMs)).take(R.perTable)),
  automationEvents: async ({ db, at }: Ctx) =>
    drop(db, await db.query("automationEvents").withIndex("by_at", (q) => q.lt("at", at - R.automationEventMs)).take(R.perTable)),
  auditEvents: async ({ db, at }: Ctx) =>
    drop(db, await db.query("auditEvents").withIndex("by_at", (q) => q.lt("at", at - R.auditMs)).take(R.perTable)),
  // Ended 8 days ago, or idle past Clerk's session lifetime. gte(endedAt, 0) keeps open rows (endedAt unset sorts first)
  // out of the ended range; a row in both ranges is gone from the second read, as this transaction deleted it. Each
  // row's endSession rate-limit bucket (keyed by sid) goes with it, from either range: a refused endSession leaves a
  // bucket on a row that then ages out idle.
  sessions: async ({ db, at, resetLimit }: Ctx) => {
    const dropSessions = async (rows: Doc<"sessions">[]) => {
      for (const r of rows) await resetLimit("endSession", r.sid);
      return drop(db, rows);
    };
    const ended = await db.query("sessions").withIndex("by_ended", (q) => q.gte("endedAt", 0).lt("endedAt", at - R.endedSessionMs)).take(R.perTable);
    const n = await dropSessions(ended);
    if (n === R.perTable) return n;
    return n + (await dropSessions(await db.query("sessions").withIndex("by_last_active", (q) => q.lt("lastActiveAt", at - R.idleSessionMs)).take(R.perTable - n)));
  },
  // Inactive users. The range holds no anonymized row (by_anon_last_seen), so none is touched again.
  users: ({ db, at, now, today, requestId }: Ctx) => {
    let listings = 0;
    return scan(
      db,
      "users",
      requestId,
      (cursor) => db.query("users").withIndex("by_anon_last_seen", (q) => q.eq("anonymizedAt", undefined)).paginate({ cursor, numItems: R.userPage }),
      (u) => u.lastSeenAt >= at - R.inactiveUserMs,
      async (u) => {
        if (!(await noOpenActivity(db, u))) return false;
        listings += (await anonymizeAccount(db, u._id, { now, today, requestId, actor: "system" })).removedTools;
        return true;
      },
      (n) => n === R.anonymizations || listings >= R.listingRemovals,
    );
  },
};
const ORDER = ["loans", "tools", "outbox", "reminders", "automationEvents", "auditEvents", "sessions", "users"] as const;
const vStep = v.union(
  v.literal("loans"),
  v.literal("tools"),
  v.literal("outbox"),
  v.literal("reminders"),
  v.literal("automationEvents"),
  v.literal("auditEvents"),
  v.literal("sessions"),
  v.literal("users"),
);
type Step = (typeof ORDER)[number];

// What follows a pass that handled n rows (R75). A delete step that filled its cap may have left rows behind, so it runs
// again, up to RETENTION.maxPasses; a full batch on the last pass is a backlog, and the chain moves on. Users run once a
// run: their caps are anonymizations and listing removals, and inactive-user inflow is tiny. step undefined: the end.
export function nextPass(step: Step, n: number, pass: number): { step: Step | undefined; pass: number; backlog: boolean } {
  const full = step !== "users" && n === R.perTable;
  if (full && pass < R.maxPasses) return { step, pass: pass + 1, backlog: false };
  return { step: ORDER[ORDER.indexOf(step) + 1], pass: 1, backlog: full };
}

const vCounts = v.object({
  loans: v.number(),
  tools: v.number(),
  outbox: v.number(),
  reminders: v.number(),
  automationEvents: v.number(),
  auditEvents: v.number(),
  sessions: v.optional(v.number()), // optional: a step scheduled before the sessions step existed still validates
  users: v.number(),
});
type Counts = Infer<typeof vCounts>;
type SysCtx = { db: DatabaseWriter; scheduler: Scheduler; now: number; today: string; requestId: string; resetLimit: ResetLimit };

async function advance(c: SysCtx, step: Step, counts: Counts, runId: string, at: number, pass: number): Promise<null> {
  // Never later than this step's own clock, so a hand-run step can't move a cutoff forward.
  let n: number;
  try {
    n = await STEPS[step]({ db: c.db, at: Math.min(at, c.now), now: c.now, today: c.today, requestId: runId, resetLimit: c.resetLimit });
  } catch (e) {
    // The wrapper logs the failure under this call's own requestId; this line also names the run (M4, ASVS 16.2.1).
    log("error", "retention.step_failed", { requestId: c.requestId, runId, step, errorName: e instanceof Error ? e.name : typeof e });
    throw e;
  }
  const done = { ...counts, [step]: (counts[step] ?? 0) + n }; // summed across passes
  log("info", "retention.step", { requestId: runId, step, count: n });
  const then = nextPass(step, n, pass);
  // Rows past the run's last pass outlive their retention period until a later run: say so, as a full count looks healthy.
  if (then.backlog) log("warn", "retention.backlog", { requestId: runId, step, passes: pass });
  if (then.step !== undefined) {
    await c.scheduler.runAfter(0, internal.retention.step, { step: then.step, counts: done, runId, at, pass: then.pass });
    return null;
  }
  await writeAudit(c.db, {
    requestId: runId,
    actor: "system",
    action: "retention.run",
    targetType: "retention",
    decision: "allow",
    reason: `loans=${done.loans} reminders=${done.reminders} automationEvents=${done.automationEvents} outbox=${done.outbox} tools=${done.tools} auditEvents=${done.auditEvents} sessions=${done.sessions ?? 0} anonymized=${done.users}`,
  });
  return null;
}

const ZERO: Counts = { loans: 0, tools: 0, outbox: 0, reminders: 0, automationEvents: 0, auditEvents: 0, sessions: 0, users: 0 };

// The daily cron's entry: runs the first step and starts the chain. Its requestId names the whole run.
export const run = systemMutation({
  action: "retention.run",
  args: {},
  handler: (c): Promise<null> => advance(c, ORDER[0], ZERO, c.requestId, c.now, 1),
});

export const step = systemMutation({
  action: "retention.step",
  // pass is optional so a step scheduled before R75 still validates; missing means the first. So does a hand-run pass
  // below 1, fractional or NaN, so a run still stops at maxPasses (m-5).
  args: { step: vStep, counts: vCounts, runId: v.string(), at: v.number(), pass: v.optional(v.number()) },
  handler: (c, a): Promise<null> => {
    // A NaN at makes every cutoff NaN (Math.min(NaN, now) is NaN), so every step but loans ignores age, audit events
    // included: Convex orders NaN above every number, so lt(field, NaN) matches every row (ASVS 2.2.1, 14.2.7).
    // counts, runId and a finite at are not checked further: only an operator with the deployment admin key can call
    // this, a far-future at is clamped to now, and an older at deletes only what a run at now would also delete; it can
    // reset a scan cursor, and the run row carries the caller's counts.
    if (!Number.isFinite(a.at)) throw new AppError("INVALID_INPUT", "at_not_finite");
    return advance(c, a.step, a.counts, a.runId, a.at, Math.max(1, Math.trunc(a.pass ?? 1) || 1));
  },
});

// A nonce lives exactly the freshness span (lib/functions.ts NONCE_TTL_MS = 2 × WINDOW_MS, with no margin), so an
// envelope can still be fresh at the very millisecond its nonce expires: only expiresAt < now is purged, as `<=` would
// let a replay through at that millisecond. Likewise an admin assertion still verifies at its exp (lib/assertion.ts), so
// only adminNonces with exp < now go. Each table has its own cap.
export const purgeNonces = systemMutation({
  action: "retention.purge_nonces",
  args: {},
  handler: async ({ db, now, requestId }) => {
    const n = await drop(db, await db.query("usedNonces").withIndex("by_expires", (q) => q.lt("expiresAt", now)).take(R.nonces));
    const a = await drop(db, await db.query("adminNonces").withIndex("by_exp", (q) => q.lt("exp", now)).take(R.nonces));
    log("info", "retention.purge_nonces", { requestId, count: n, adminCount: a });
  },
});
