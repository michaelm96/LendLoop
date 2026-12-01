// Deletes the Clerk test users this run created. Convex rows (and every audit row) are left in place: the per-run
// suffix keeps leftovers from colliding with the next run.
import { existsSync } from "node:fs";
import { AUTH_DIR, clerkApi, readRun } from "./harness";

export async function deleteRunUsers(): Promise<void> {
  if (!existsSync(`${AUTH_DIR}/run.json`)) return;
  const api = clerkApi();
  const failed: string[] = [];
  for (const [role, u] of Object.entries(readRun().users)) {
    try {
      await api.users.deleteUser(u.clerkId);
    } catch {
      failed.push(role);
    }
  }
  if (failed.length > 0) throw new Error(`could not delete Clerk test users: ${failed.join(", ")}`);
}

export default deleteRunUsers;
