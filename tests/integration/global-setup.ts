// The integration suite starts only when the test stack answers, and logs the URLs it uses (never a key).
import { assertTestStackUp } from "../test-stack";

export default async function setup(): Promise<void> {
  await assertTestStackUp("integration");
}
