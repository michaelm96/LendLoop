// Projections: every query returns one of these, never a raw document (ASVS 8.2.3). Email is in no DTO.
import type { Doc } from "../_generated/dataModel";

export type MeDto = { displayName: string; role: Doc<"users">["role"]; trustedLender: boolean; todayUtc: string };

export function toMe(u: Doc<"users">, today: string): MeDto {
  return { displayName: u.displayName ?? "Neighbor", role: u.role, trustedLender: u.trustedLender, todayUtc: today };
}
