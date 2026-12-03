// One recipient rule, n8n's own (R36). users.ensure stores only an address this accepts, and deliverability() skips a
// stored one it refuses as no_email, so n8n is never handed an address its Verify node would answer with a 401 (which
// reads as a key fault). tests/unit/workflow-exports.test.ts pins both n8n nodes' SINGLE_ADDRESS to this one.
import { text } from "./signing";

// One mailbox only: Send Email's To accepts lists and display names, so none of their syntax gets through.
export const SINGLE_ADDRESS = /^[^\s@<>()[\]\\,;:"\p{Cc}\p{Cf}]+@[^\s@<>()[\]\\,;:"\p{Cc}\p{Cf}]+$/u;
// Verify's recipientEmail check (3-254 code points, no forbidden or lone-surrogate characters), and at most 254 UTF-16
// units because the overdue Compose node counts `.length`: an address passes only if both n8n nodes would pass it.
const verifyLength = text(3, 254);

export function isRecipientAddress(v: unknown): v is string {
  return typeof v === "string" && v.length <= 254 && verifyLength(v) && SINGLE_ADDRESS.test(v);
}
