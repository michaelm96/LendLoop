// Projections: every query returns one of these, never a raw document (ASVS 8.2.3). Email is in no DTO.
import type { DatabaseReader } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { getAvailability, type Availability } from "./availability";
import type { Category, Condition } from "./domain";

export type MeDto = { displayName: string; role: Doc<"users">["role"]; trustedLender: boolean; todayUtc: string };

export function toMe(u: Doc<"users">, today: string): MeDto {
  return { displayName: u.displayName ?? "Neighbor", role: u.role, trustedLender: u.trustedLender, todayUtc: today };
}

export type PublicToolDto = { name: string; category: Category };

export function toPublicTool(t: Doc<"tools">): PublicToolDto {
  return { name: t.name, category: t.category };
}

export type ToolCardDto = {
  id: Id<"tools">;
  name: string;
  category: Category;
  condition: Condition;
  description: string;
  availability: Availability;
  owner: { displayName: string; trustedLender: boolean };
  isMine: boolean;
};

export async function toToolCard(db: DatabaseReader, t: Doc<"tools">, caller: Doc<"users">, today: string): Promise<ToolCardDto> {
  const owner = await db.get(t.ownerId);
  return {
    id: t._id,
    name: t.name,
    category: t.category,
    condition: t.condition,
    description: t.description,
    availability: await getAvailability(db, t._id, today),
    owner: { displayName: owner?.displayName ?? "Neighbor", trustedLender: owner?.trustedLender ?? false },
    isMine: t.ownerId === caller._id,
  };
}

// The automation kinds a party may see (F-12). An allow-list: automationEvents.kind is a free string, so a failure, ops
// or future kind never reaches a party by default.
export const ACTIVITY_KINDS = ["lender_notified", "borrower_notified", "reminder_sent"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export const ACTIVITY_MAX = 5;
export const ACTIVITY_SCAN = 50;

export type LoanDto = {
  id: Id<"loans">;
  tool: { id: Id<"tools">; name: string };
  counterparty: { displayName: string; trustedLender: boolean };
  startDate: string;
  endDate: string;
  status: Doc<"loans">["status"];
  phase: "upcoming" | "on_loan" | "overdue" | null;
  activity: { kind: ActivityKind; at: number }[]; // newest first; never an event's detail
};

const isActivity = (kind: string): kind is ActivityKind => (ACTIVITY_KINDS as readonly string[]).includes(kind);

// The kind filter runs before the limit, so failure events can't crowd activity out.
// shortcut: reads only the loan's ACTIVITY_SCAN newest events, so a party-safe event behind that many newer events (failures and errors) is not shown; add a (loanId, kind) index if a loan ever gets near that many.
async function loanActivity(db: DatabaseReader, loanId: Id<"loans">): Promise<LoanDto["activity"]> {
  const events = await db.query("automationEvents").withIndex("by_loan", (q) => q.eq("loanId", loanId)).order("desc").take(ACTIVITY_SCAN);
  return events.flatMap((e) => (isActivity(e.kind) ? [{ kind: e.kind, at: e.at }] : [])).slice(0, ACTIVITY_MAX);
}

// Derived, never stored (spec §4.1): only an approved loan is upcoming, on loan or overdue.
export function loanPhase(l: Doc<"loans">, today: string): LoanDto["phase"] {
  if (l.status !== "approved") return null;
  if (l.endDate < today) return "overdue";
  return l.startDate <= today ? "on_loan" : "upcoming";
}

// The counterparty is whichever party the caller is not. Anonymization (spec §6.8) wins over any lingering name.
export async function toLoanDto(db: DatabaseReader, l: Doc<"loans">, caller: Doc<"users">, today: string): Promise<LoanDto> {
  const [tool, cp, activity] = await Promise.all([
    db.get(l.toolId),
    db.get(l.lenderId === caller._id ? l.borrowerId : l.lenderId),
    loanActivity(db, l._id),
  ]);
  return {
    id: l._id,
    tool: { id: l.toolId, name: tool?.name ?? "removed tool" },
    counterparty:
      cp === null || cp.anonymizedAt !== undefined
        ? { displayName: "deleted user", trustedLender: false }
        : { displayName: cp.displayName ?? "Neighbor", trustedLender: cp.trustedLender },
    startDate: l.startDate,
    endDate: l.endDate,
    status: l.status,
    phase: loanPhase(l, today),
    activity,
  };
}

// Admin views (spec §4 roles). Names only, never email: admins don't see it either.
export type AdminLoanDto = {
  id: Id<"loans">;
  toolName: string;
  lenderDisplayName: string;
  borrowerDisplayName: string;
  startDate: string;
  endDate: string;
  status: Doc<"loans">["status"];
  phase: LoanDto["phase"];
};

export type AdminUserDto = {
  id: Id<"users">;
  displayName: string;
  role: Doc<"users">["role"];
  trustedLender: boolean;
  anonymized: boolean;
  suspended: boolean;
  suspendedByOperator: boolean; // only the operator lifts it, so the admin UI offers no Unsuspend
};

// Anonymization wins over any lingering name (spec §6.8); a row never named shows as "Neighbor".
const partyName = (u: Doc<"users"> | null) => (u === null || u.anonymizedAt !== undefined ? "deleted user" : (u.displayName ?? "Neighbor"));

export async function toAdminLoan(db: DatabaseReader, l: Doc<"loans">, today: string): Promise<AdminLoanDto> {
  const [tool, lender, borrower] = await Promise.all([db.get(l.toolId), db.get(l.lenderId), db.get(l.borrowerId)]);
  return {
    id: l._id,
    toolName: tool?.name ?? "removed tool",
    lenderDisplayName: partyName(lender),
    borrowerDisplayName: partyName(borrower),
    startDate: l.startDate,
    endDate: l.endDate,
    status: l.status,
    phase: loanPhase(l, today),
  };
}

// Automation health (F-13): the failure and ops kinds an admin is shown; every other kind is party activity.
export const HEALTH_KINDS = ["notification_dead", "notification_skipped", "reminder_failed", "escalation_skipped", "n8n_error", "overdue_capped", "n8n_auth_failures"] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];
export const HEALTH_COUNT_CAP = 1000; // a count reads at most CAP + 1 rows, so CAP + 1 means "more than CAP"
export const HEALTH_RECENT = 20;

export type HealthEventDto = { kind: HealthKind; at: number; loanId?: Id<"loans">; detail: string };
// Outbox rows are counted, never listed: a delivered row keeps a stale lastError (R37).
export type AutomationHealthDto = { pending: number; dead: number; recent: HealthEventDto[] };

// kind is the HEALTH_KINDS value the event was read under (by_kind_at); detail is non-PII by the schema's contract.
// A loan-less event's undefined loanId is dropped on the wire, as Convex drops every undefined field.
export function toHealthEvent(kind: HealthKind, e: Doc<"automationEvents">): HealthEventDto {
  return { kind, at: e.at, loanId: e.loanId, detail: e.detail };
}

export function toAdminUser(u: Doc<"users">): AdminUserDto {
  return {
    id: u._id,
    displayName: partyName(u),
    role: u.role,
    trustedLender: u.trustedLender,
    anonymized: u.anonymizedAt !== undefined,
    suspended: u.suspendedAt !== undefined,
    suspendedByOperator: u.suspendedAt !== undefined && u.suspendedBy === "operator",
  };
}
