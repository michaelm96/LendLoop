// R57: the integration suites' leak check (expectOnlyRecipient, ASVS 14.2.6) parses the raw message as a mail client
// would: headers unfolded and RFC 2047 encoded-words decoded, Message-ID left out by name, the body decoded by its
// Content-Transfer-Encoding. Pure, so it runs here without Mailpit.
import { describe, expect, it } from "vitest";
import { addressesInRaw } from "../integration/raw-mail";

const crlf = (lines: string[]) => lines.join("\r\n");
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const TO = "lender@example.test";
const NOREPLY = "noreply@lendloop.test";

// The shape of a real request email n8n sent on the 70ffcc8 deploy (sample-request.eml, recipient redacted there).
const SAMPLE = crlf([
  `Return-Path: <${NOREPLY}>`,
  "Received: from [127.0.0.1] (moonjelly-n8n-1.moonjelly_default. [172.21.0.5])",
  "        by b0399f54b372 (Mailpit) with SMTP",
  `        for <${TO}>; Wed, 2 Dec 2026 17:37:48 +0000 (UTC)`,
  `From: LendLoop <${NOREPLY}>`,
  `To: <${TO}>`,
  "Subject: =?UTF-8?Q?New_request_for_=22Notify_Decline_Sander?=",
  " =?UTF-8?Q?_mx6emnqu=22?=",
  "Message-ID: <939d262f-7db0-3593-3898-4b7c8bf096ff@lendloop.test>",
  "Content-Transfer-Encoding: quoted-printable",
  "Date: Wed, 02 Dec 2026 17:37:48 +0000",
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi Notifylendermx6emnqu,",
  "",
  'A LendLoop member, "Notifyborrowermx6emnqu", =',
  'would like to borrow your tool "Notify Decline Sander mx6emnqu" from =',
  "2026-12-03 to 2026-12-04.",
  "",
  "Sign in to LendLoop to approve or decline the =",
  "request.",
  "",
  "LendLoop",
  "",
]);

// A text/plain message with these extra headers and this body.
const mail = (headers: string[], body: string, cte = "7bit") =>
  crlf([`From: LendLoop <${NOREPLY}>`, `To: <${TO}>`, ...headers, `Content-Transfer-Encoding: ${cte}`, "Content-Type: text/plain; charset=utf-8", "", body]);

describe("addressesInRaw (R57)", () => {
  it("1. the sample: the sender and the recipient only; the Message-ID after a folded encoded Subject is no address", () => {
    expect(addressesInRaw(SAMPLE)).toEqual([TO, NOREPLY].sort());
  });

  it("2. a base64 body is decoded: an address in it is found", () => {
    const body = b64(`Hi,\n\nWrite to leak@evil.test about your ${"long ".repeat(30)}request.\n`).replace(/(.{76})/g, "$1\r\n");
    expect(addressesInRaw(mail([], body, "base64"))).toEqual(["leak@evil.test", TO, NOREPLY].sort());
  });

  it("3. an address inside an encoded-word Subject is found, Q or B, split across adjacent words or not", () => {
    expect(addressesInRaw(mail(["Subject: =?UTF-8?Q?Mail_spy=40evil.test_now?="], "Hi"))).toContain("spy@evil.test");
    expect(addressesInRaw(mail(["Subject: =?UTF-8?Q?spy=40?=", " =?UTF-8?Q?evil.test?="], "Hi"))).toContain("spy@evil.test");
    expect(addressesInRaw(mail([`Subject: =?utf-8?B?${b64("from b64@evil.test")}?=`], "Hi"))).toContain("b64@evil.test");
  });

  it("4. a folded Message-ID header is left out whole; other headers are still scanned", () => {
    const raw = mail(["message-id:", " <0f1e2d3c@lendloop.test>", "Reply-To: <reply@evil.test>", "Cc: cc@evil.test", "Bcc: bcc@evil.test"], "Hi");
    expect(addressesInRaw(raw)).toEqual(["bcc@evil.test", "cc@evil.test", "reply@evil.test", TO, NOREPLY].sort());
  });

  it("5. a quoted-printable body: an address split by a soft break, or written with =40, is found joined", () => {
    const body = ["Write to split@exa=", "mple.test or to hex=40evil.test or to jos=C3=A9@utf8.test."].join("\r\n");
    expect(addressesInRaw(mail([], body, "quoted-printable"))).toEqual(["hex@evil.test", "josé@utf8.test", "split@example.test", TO, NOREPLY].sort());
  });

  it("LF-only line ends parse the same as CRLF", () => {
    expect(addressesInRaw(SAMPLE.replace(/\r\n/g, "\n"))).toEqual([TO, NOREPLY].sort());
  });

  it("fails closed on a body it can't decode: multipart, or an unknown transfer encoding", () => {
    const multipart = crlf([`From: <${NOREPLY}>`, 'Content-Type: multipart/alternative; boundary="b"', "", "--b", "", "x", "--b--"]);
    expect(() => addressesInRaw(multipart)).toThrow(/multipart/);
    expect(() => addressesInRaw(mail([], "x", "x-uuencode"))).toThrow(/transfer encoding/);
  });
});
