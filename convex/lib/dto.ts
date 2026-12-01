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
