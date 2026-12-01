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

export type LoanDto = {
  id: Id<"loans">;
  tool: { id: Id<"tools">; name: string };
  counterparty: { displayName: string; trustedLender: boolean };
  startDate: string;
  endDate: string;
  status: Doc<"loans">["status"];
  phase: "upcoming" | "on_loan" | "overdue" | null;
};

// Derived, never stored (spec §4.1): only an approved loan is upcoming, on loan or overdue.
export function loanPhase(l: Doc<"loans">, today: string): LoanDto["phase"] {
  if (l.status !== "approved") return null;
  if (l.endDate < today) return "overdue";
  return l.startDate <= today ? "on_loan" : "upcoming";
}

// The counterparty is whichever party the caller is not. Anonymization (spec §6.8) wins over any lingering name.
export async function toLoanDto(db: DatabaseReader, l: Doc<"loans">, caller: Doc<"users">, today: string): Promise<LoanDto> {
  const [tool, cp] = await Promise.all([db.get(l.toolId), db.get(l.lenderId === caller._id ? l.borrowerId : l.lenderId)]);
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
