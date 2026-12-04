# Automation: reliability and failure modes

How the Convex ↔ n8n automation delivers email, what it guarantees, how each failure shows up, and which risks remain. It covers three flows:
- request notifications (Convex → n8n);
- the daily overdue reminders (n8n → Convex);
- the error reporter.

Evidence is cited as `path#needle`: the file, plus text that occurs in it. `Rn` is a Layer 2 ruling in `tasks/todo.md`. Facts read from n8n's installed source in the running container are listed in the last section, because they can't be cited from this repo. Claims no test or source read covers are marked **inferred**.

## 1. Delivery model

**Notifications go through a transactional outbox.**
- Every loan transition writes its outbox rows in the same mutation (`convex/lib/notify.ts#Every loan transition goes through here`). If the transition commits, the row exists. If it rolls back, no row does.
- A row's key is the loan version plus the recipient. An enqueue that finds the key writes nothing (`convex/lib/notify.ts#const eventKey`).
- The escalation has its own key, `<loanId>:escalation`, plus an `escalatedAt` marker on the loan. So a loan is escalated once, even after retention deletes the row (R64, `convex/lib/notify.ts#enqueueEscalation`).
- A row holds ids only. The email's fields are read when it is delivered (`convex/outbox.ts#export const payload`).

**One notification attempt:**
1. The sweep runs every minute (`convex/crons.ts#outbox-sweep`) and takes at most 25 due rows (`convex/lib/outbox.ts#SWEEP_BATCH`).
2. For each due `pending` row it adds 1 to `attempts`, holds the row with a 120 s attempt lease (`convex/lib/outbox.ts#LEASE_MS`), and schedules `outbox.deliver` (`convex/outbox.ts#nextAttemptAt: now + LEASE_MS`).
3. `deliver` reads the row again. If the row is no longer `pending` on that attempt, it does nothing. If the row can no longer be emailed, it settles `skipped` with the reason (`convex/lib/outbox.ts#export async function deliverability`).
4. `deliver` signs a fresh body with a new nonce and POSTs it once to n8n's `lendloop-notify` webhook. The POST is cut off at 60 s (`convex/lib/outbox.ts#FETCH_TIMEOUT_MS`). The 120 s attempt lease outlasts it, so the sweep never starts the next attempt while this one is still waiting. That assumes `deliver` starts within 60 s of the sweep, because the lease starts at the sweep (`tests/convex/outbox.test.ts#the fetch bound is 60 s and the Convex attempt lease 120 s, longer than the fetch`).
5. n8n verifies the signature, then claims the row from Convex (`convex/n8n.ts#notificationStep`). A claim is granted only when all of these hold:
   - the row is `pending` on that attempt;
   - no earlier claim of that attempt was granted (`claimedAttempt`, R26);
   - the row can still be emailed, re-checked in the same transaction that grants the claim (R35).

   A grant moves the row to `sending`, with a 600 s send lease (`convex/lib/outbox.ts#SEND_LEASE_MS`).
6. n8n sends the email, then confirms with `sent` (the row becomes `delivered`) or `failed` (the row goes back to `pending` with `send_failed` and backoff).
7. n8n's reply to `deliver` settles the Convex side:
   - **2xx:** `delivered`, whatever the attempt (`convex/outbox.ts#A 2xx proves the email went out`).
   - **502:** n8n already recorded its own `failed`, so `deliver` leaves the row alone (R3, `tests/convex/outbox.test.ts#a 502 reply leaves the row unchanged`).
   - **409:** the claim was refused or could not be made. `deliver` checks the row again. If it can no longer be emailed, the row is `skipped`; otherwise it is an `http_409` failure (R38).
   - **Any other status, a timeout or a network error:** `failed`, with that category (`convex/lib/outbox.ts#export type LastError`).
   - **While n8n holds the row (`sending`):** a Convex-side failure is ignored. n8n's `sent` or `failed`, or the send lease, decides (`convex/outbox.ts#While n8n holds the claim`).

**Leases.**
- If `deliver` never settles, the 120 s attempt lease runs out and the next sweep claims the row as the next attempt (`tests/convex/outbox.test.ts#a deliver that never settles`).
- If n8n never confirms, the 600 s send lease runs out. The sweep then puts the row back to `pending` with `send_unconfirmed` and backoff (`convex/outbox.ts#Expired n8n send leases first`).
- Expired send leases are handled first and share the 25-row cap (`tests/convex/outbox.test.ts#expired send leases go first and share the 25-row cap`).

**Backoff.**
- After failed attempts 1 to 5 the row waits 1 m, 5 m, 30 m, 2 h, then 6 h (`convex/lib/outbox.ts#BACKOFF_MS`).
- Each wait gets ±10 % jitter, so rows that failed together don't retry together (`convex/lib/outbox.ts#retryDelay`).
- The five waits add up to 516 minutes (8 h 36 m) before jitter.
- A row that falls due waits for the next sweep, up to a minute more.

**Dead.**
- The 6th failed attempt makes the row `dead` (`convex/lib/outbox.ts#MAX_ATTEMPTS`).
- It writes a `notification_dead` event, with detail `attempts=6 lastError=<category>`, and an error log line `outbox.attempt_failed` (`convex/lib/outbox.ts#export async function markFailed`).
- An attempt count that is not a whole number from 0 to 5 also goes `dead` instead of being claimed forever (`convex/outbox.ts#malformed value (not an integer 0-5)`).
- Dead rows are kept 90 days (`convex/lib/retention.ts#outboxDeadMs`).

**Reminders, one daily run:**
1. n8n's schedule fires daily at 08:00 UTC and POSTs a signed request to `/n8n/overdue` (`n8n/workflows/lendloop-overdue.json#triggerAtHour`).
2. Convex lists approved loans 1 to 7 days past their end date, oldest first, at most 200 (`convex/n8n.ts#OVERDUE_MAX`). It leaves out:
   - loans already reminded today (`sent`, or `sending` for under 600 s);
   - loans whose borrower is erased or has no usable address;
   - loans whose tool row is gone.
3. For each listed loan, n8n claims the `(loanId, forDate)` reminder (`convex/n8n.ts#reminderStep`).
   - A claim is granted when there is no row, the row is `failed`, or the row is `sending` and at least 600 s old (`convex/n8n.ts#REMINDER_LEASE_MS`).
   - The claim re-checks the loan (approved, 1 to 7 days late) and the borrower.
4. n8n sends, then records `sent` or `failed`. `sent` is recorded even with no row or a closed loan, because the email may already be out.
5. `forDate` is Convex's UTC date at the list call. A run that started before midnight may write back after it, with yesterday's date (`convex/n8n.ts#forDate may be`).

**Escalation.** `jobs.daily` runs at 00:15 UTC (`convex/crons.ts#loan-jobs`).
- It enqueues one escalation, to the lender, once a loan's end date is 8 or more days ago (`convex/jobs.ts#Reminders cover days 1-7, so escalation starts at day 8`).
- A suspended or anonymized lender gets a `skipped` row and an `escalation_skipped` event (`lender_inactive`) instead of an email.
- The escalation is then delivered like any other notification. Before sending it is re-checked: the loan must still be approved and the lender must not be suspended.

## 2. What is guaranteed

- **No notification is lost once its transition commits.** The row is written in the same transaction as the transition.
- **At most one email per attempt.**
  - Only a granted claim leads to Send Email.
  - A claim is granted once per attempt (`tests/convex/n8n-routes.test.ts#claim(1) → failed(1) → claim(1) is refused and changes nothing`).
  - No Send Email node retries (R29, `tests/unit/workflow-exports.test.ts#no Send Email in any workflow retries`).
  - So one outbox row can send at most 6 emails, one per attempt. More than one happens only in the windows below.
- **Every row ends in a recorded state:**
  - `delivered`;
  - `skipped`, with its reason and a skip event (`notification_skipped`, or `escalation_skipped` for an escalation skipped when it was enqueued);
  - `dead`, with a `notification_dead` event.
  - Until then it is `pending` or `sending`.
- **Nothing is sent that could no longer be emailed when it was claimed.**
  - The claim re-checks the row in the transaction that grants it (R35, `tests/convex/n8n-routes.test.ts#a claim re-checks deliverability (R35)`).
  - So a change made before the claim stops the email: an escalation's loan leaving `approved`, its lender being suspended, or the recipient being erased.
  - The claim is also the last check: a change made after it does not stop the email (case 6 below).
- **A reminder goes out once per loan per UTC day.** A `sent` reminder is never claimed again, and a second run the same day lists only loans not yet reminded (`tests/integration/automation.int.test.ts#one email and one sent row per overdue loan however often it runs`). The exception is a manual run the same day after a claim has lapsed: window 4 below.
- **A replayed request has no effect.** Every n8n → Convex request carries a nonce. The nonce is used up in the same transaction as the request's effect, so a replay is refused with 401 and changes nothing (`convex/lib/functions.ts#The nonce is consumed first`).

**Duplicate windows (carry 9).** Decision 2 chose a possible duplicate over a possibly missing email (`docs/superpowers/plans/2026-12-02-lendloop-layer2.md#The owner chose a possible duplicate (B) over a possibly missing email (A).`). Cases 1 to 4 can send a second copy. Cases 5 and 6 are not duplicates: they are what the claim's re-check leaves open.

1. **n8n stops between the SMTP accept and its `sent` call.**
   - The row stays `sending`.
   - After 600 s the sweep puts it back to `pending` as `send_unconfirmed` (`tests/convex/outbox.test.ts#the sweep leaves a sending row alone until 600 s have passed`).
   - The next attempt sends again.
   - A reminder works the same way: its claim lapses after 600 s, and a same-day manual run sends again.
2. **Convex is unreachable after the SMTP accept.**
   - n8n's `sent` call makes 5 tries, 5 s apart. That is four waits: about 20 s, plus the time each try takes.
   - In the notify workflow a failed `sent` still replies 200 to `deliver`, and that also settles the row `delivered`.
   - So a duplicate needs both confirmations lost: Convex unreachable for longer than the tries, and the 200 not landing.
   - The 200 doesn't land when Convex was down (the waiting `deliver` died with it; inferred), or when `deliver`'s 60 s fetch had already ended. The row then waits out the send lease, as in case 1.
   - `tasks/todo.md` records this window as "over 25 s". n8n waits only between tries, so the waits come to 20 s.
3. **A hung SMTP server.**
   - n8n 3.4.1's Send Email passes no timeout to its mail library (`docs/superpowers/plans/2026-12-02-lendloop-layer2.md#Send Email node passes no timeouts to nodemailer`).
   - No workflow sets `executionTimeout`, on purpose. n8n can't cancel a send in progress, so a timeout would only add unconfirmed sends (R70, `tests/unit/workflow-exports.test.ts#no workflow sets an executionTimeout (R70)`).
   - A send still running 600 s after its claim loses the lease. The next attempt sends, and the first may still finish.
4. **A slow overdue run, plus a manual re-run the same day (R70).**
   - n8n runs each node over every item before the next node starts. So the overdue workflow claims every listed loan, then sends every email, then records every `sent` (`tasks/todo.md#Today every claim runs before the first email`).
   - If the sends take more than 600 s after the claims, or the write-backs fail, the claims lapse.
   - One failed `sent` call is enough. Only the first item's failure makes the node retry (section 4), so a blip on any later loan's `sent` gives that call one try. Its reminder, already mailed, stays `sending` and lapses after 600 s.
   - A manual run the same UTC day then lists those loans again, claims them and mails them a second time.
   - The schedule fires once a day, so only a hand-started run can collide with a scheduled one.
   - **Inferred:** a long batch can also outlast the 300 s signature window. Each Sign node signs every item before its HTTP node sends the first one, so late write-backs would be refused as stale (401), and those claims lapse too.
   - Layer 4 moves the workflow to one loan at a time (`tasks/todo.md#loop one loan at a time (R70)`).
5. **The payload-to-claim race (R38) is not a duplicate.**
   - The row can stop being emailable during `deliver`'s fetch, which takes up to 60 s.
   - The claim's re-check refuses it, so nothing goes out that `payload` would now skip.
   - On the 409, `deliver` checks again and settles the row `skipped`, instead of counting a failure toward `dead` (`tests/convex/n8n-routes.test.ts#a claim refused while deliver waits (R38)`).
   - That second check runs in a query and `settle` applies it. A row that changes between the two gets no email (`convex/outbox.ts#fails closed (no email)`).
   - What remains is the address. n8n mails the address that `payload` read, up to 60 s before the claim. A recipient whose stored address changes in that window gets this one email at the old address (R78).
   - The overdue list has the same gap between the list and the claim.
   - Layer 4: the claim reply carries the address (`tasks/todo.md#the claim reply carries the address n8n mails`).
6. **The claim-to-send gap.**
   - The claim is the only gate (`convex/n8n.ts#notificationStep` and `convex/n8n.ts#reminderStep`). Nothing re-checks the recipient or the loan between the claim and Send Email.
   - In the notify workflow the gap is milliseconds: Compose, then Send Email.
   - In the overdue workflow every listed loan is claimed before the first email (case 4), so the gap can span the whole Send Email batch.
   - So an `anonymizeUser`, or a loan closed, after a loan's claim but before its email still mails that borrower. **Inferred** from the node order; no test covers it.
   - The Layer 4 one-loan-at-a-time loop (R70) shrinks the gap to one loan.

## 3. How failures become visible

| What failed | Where it shows |
|---|---|
| A notification attempt | A warn line `outbox.attempt_failed` with the category; the row's `lastError`; the **Pending notifications** count |
| A notification, 6 times | The row is `dead`, with a `notification_dead` event and an error line `outbox.attempt_failed` |
| A notification that can no longer be emailed | The row is `skipped`, with a `notification_skipped` event that holds the reason |
| An escalation for a suspended or anonymized lender | An `escalation_skipped` event (`lender_inactive`). Close the loan with `closeLoan` (README §5) |
| A reminder's send | The reminder row is `failed`, with a `reminder_failed` event |
| An n8n run that stops (a failed list call, a failed reminder claim or write-back, a failed notification claim) | An `n8n_error` event: workflow, node, error class and execution id |
| The error report itself | An email to `ops@lendloop.test` in Mailpit, with the same four fields |
| An overdue list that reaches 200 loans | One `overdue_capped` event per day |
| A burst of oversize or bad-signature requests to `/n8n/*` | One `n8n_auth_failures` event per minute window |

- **The error workflow.**
  - The notify and overdue workflows both name it as their error workflow (`tests/unit/workflow-exports.test.ts#notify and overdue report to the error workflow`).
  - It sends Convex a signed report with four fields and never the error's message, which may hold personal data (`tests/unit/workflow-exports.test.ts#never sends the error message or stack (they may hold PII)`).
  - If that report fails after 3 tries, it emails the operator mailbox instead (`n8n/workflows/lendloop-errors.json#ops@lendloop.test`, `tests/integration/automation.int.test.ts#Convex down: a failed run can't be reported, so the operator gets the four-field email instead`).
- **No failure report from a harmless race.**
  - A loan can be returned or closed (`notReturned`) between the list and its claim. That claim is answered `send: false`, audited with `skip=loan_state`, as a claim refused for the borrower is (R76). It is never a 400, so no `n8n_error` is written (`convex/n8n.ts#A loan returned or closed between the list and the claim`, `tests/convex/n8n-routes.test.ts#the race: a loan listed, then returned before its claim`).
  - The per-loan path sends only when `send` is true (`tests/unit/workflow-exports.test.ts#$json.send === true`).
  - A claim outside the loan's 1-7 day window, or on a loan that is `requested`, `declined` or `cancelled`, is still a `CONFLICT` (`convex/n8n.ts#loan_not_overdue_1_to_7_days`), so it fails into Report claim failure. No race leads there: the claim's `forDate` comes from the list, and an approved, overdue loan can only become `returned` or `notReturned`.
- **The bad-signature alarm (R47).**
  - Requests refused before their signature verifies (an oversize body or a bad signature) are counted in one global bucket of 10 a minute.
  - The 11th in a window writes one `n8n_auth_failures` event (`convex/lib/limits.ts#n8nAuthProbe`, `convex/n8n.ts#export const authProbe`).
  - It never blocks a request.
  - README §8 explains it for operators.
- **The admin view.** **Automation health** on `/admin` shows (`convex/admin.ts#automationHealth`, `app/(signed-in)/admin/page.tsx#AutomationHealthSection`):
  - the number of `pending` outbox rows;
  - the number of `dead` outbox rows;
  - the 20 newest events of the seven failure and ops kinds (`convex/lib/dto.ts#HEALTH_KINDS`);
  - each count reads at most 1,001 rows and shows "1000+" past 1,000 (`convex/lib/dto.ts#HEALTH_COUNT_CAP`);
  - rows are counted, never listed, so no `lastError` is shown (R37).

**What is visible only in logs, or not at all:**
- **Rows in `sending`** are in neither count. A row n8n holds is invisible on the admin page for up to 600 s.
- **A notification send failure never starts the error workflow.**
  - The notify workflow's failed branch ends at its 502 reply (R13).
  - Such a failure shows only on the row: `send_failed`, and later `dead`.
  - Only a failed claim call fails the run into the error workflow.
- **A reminder skipped for its borrower or the loan's state leaves no automation event.**
  - A loan left off the list, or a claim answered `send: false`, writes no event.
  - A refused claim leaves only its audit reason, `skip=<reason>` (R76).
- **Some refused requests reach only the log.** Replays, stale requests and unknown key IDs write an `n8n.reject` line but don't feed the alarm (Layer 4, `tasks/todo.md#signing v2 with key rotation`).
- **A failed `jobs.daily` or retention run leaves only a log line.** A health event when either hasn't completed in 48 hours is Layer 4 (`tasks/todo.md#a health event when retention or`).
- **If the report to Convex and the operator email both fail,** the only record is the error workflow's own failed run, which n8n keeps for up to about 169 hours (section 8). The Email operator node has no retry and no error branch.
- **A failed hand-started run** (section 5) reports nothing. Its exit code is the only signal.

## 4. Which calls retry

Spec §6.6 as amended by R29 and R23. Each row below is read from the three exports in `n8n/workflows/` and pinned by `tests/unit/workflow-exports.test.ts#retries and error handling`. "Tries" counts every try, the first one included.

**Notify (`lendloop-notify`)**

| Node | Tries | On failure |
|---|---|---|
| HMAC request, Verify | 1 | Respond 401 |
| Sign claim, HMAC claim | 1 | Respond 409, then the Report claim failure stop (error workflow) |
| Claim (POST `/n8n/notifications`) | 3, 5 s apart | Respond 409, then the Report claim failure stop (error workflow) |
| Compose | 1 | the failed branch |
| Send Email | 1 (R29) | the failed branch |
| Sign sent, HMAC sent, Sent | 1, 1, then 5 tries 5 s apart | continue to Respond 200 |
| Sign failed, HMAC failed, Failed | 1, 1, then 5 tries 5 s apart | continue to Respond 502 |

**Overdue (`lendloop-overdue`)**

| Node | Tries | On failure |
|---|---|---|
| Sign list, HMAC list, Split loans, Sign claim, HMAC claim | 1 | the run stops (error workflow) |
| List overdue (POST `/n8n/overdue`) | 3, 5 s apart | the run stops (error workflow) |
| Claim, per loan (POST `/n8n/reminders`) | 1 | Report claim failure stop (error workflow), after every other loan: inferred, because it depends on n8n's v1 branch order and the stop node's canvas position |
| Compose | 1 | the failed branch |
| Send Email | 1 (R23) | the failed branch |
| Sign sent, HMAC sent, Sign failed, HMAC failed | 1 | continue; the write-back call after them then fails |
| Sent, Failed | Up to 5, 5 s apart. Only a failure of the first item triggers a retry, and that retry re-runs every item. A failure of a later item alone gets no retry | Report write-back failure stop (error workflow), R30 |

**Error reporter (`lendloop-errors`)**

| Node | Tries | On failure |
|---|---|---|
| Sign report | 1 | the run fails; n8n keeps it as a failed run (section 8) |
| HMAC report | 1 | Email operator |
| Report (POST `/n8n/automation-errors`) | 3, 5 s apart | Email operator |
| Email operator | 1 | the run fails; n8n keeps it as a failed run (section 8) |

**Convex.** `deliver` POSTs once per attempt. The outbox backoff is the retry for notifications (`convex/outbox.ts#One POST bounded by an AbortController`).

**How n8n retries.** These rules are read from n8n's source (last section):
- A node retries when it throws, or when its first output item is an error. In a node that handles many items under an error branch (the overdue Sent and Failed), a failure on any later item gets one try and goes to the error branch.
- A retry re-runs the whole node, every item, with the same input. So it sends the same signed bodies, with the same nonces (`tests/unit/workflow-exports.test.ts#re-runs a node whose first item came out as an error`).

That has these effects:
- **A per-loan step can't retry.** A retry would re-run every loan. That is why the overdue Claim and every Send Email have no retry.
  - A failed notification send waits for the outbox backoff instead (R29).
  - A failed reminder send is recorded `failed`. The schedule doesn't run again that day (R23).
  - Spec §6.6 says such a reminder "is not retried that day". That holds for the schedule only. A `failed` reminder is listed again, so a manual run the same day would claim it and send it.
- **The notify Claim can stall (carry 11; inferred from n8n's retry loop, untested).**
  - Suppose Convex granted the first try but its reply was lost. The later tries are replays: 401.
  - n8n then answers `deliver` 409 and fails the run into the error workflow, which writes an `n8n_error`. No email goes out.
  - `deliver`'s second check finds the row `sending`, so the row waits out the 600 s send lease before its next attempt.
  - When the lease runs out, the row records `send_unconfirmed` although nothing was sent, then waits the normal backoff.
- **Overdue Sent and Failed retries replay accepted write-backs (carry 11; inferred from n8n's retry loop, untested).**
  - When the first item's call fails, the node re-runs for every item.
  - Bodies Convex already accepted come back as replays. Each one adds a 401 `n8n.reject` line to the Convex log.
  - Once the node stops retrying, those replays sit on the error branch and fail the run through Report write-back failure. That happens even when the first item succeeds on a retry.
  - The run is reported as an `n8n_error`, although every accepted write-back is recorded.
- **Replays elsewhere (inferred).** A List overdue or Report try whose reply was lost has the same effect:
  - the list run fails with no email sent;
  - the report is recorded and also emailed to the operator.
- **A try that times out isn't followed by a useful retry (inferred).**
  - No HTTP Request node sets a timeout, so each try waits up to n8n's default (300 s, last section).
  - The next try then sends a body signed more than 300 s earlier, which Convex refuses as stale (`convex/lib/signing.ts#WINDOW_MS`).
  - So the node retries help against fast failures only: a refused connection or a quick 5xx.

## 5. Scheduling

| Job | When (UTC) | Where |
|---|---|---|
| Outbox sweep | every minute | `convex/crons.ts#outbox-sweep` |
| Escalation and request expiry (`jobs.daily`) | daily 00:15 | `convex/crons.ts#loan-jobs` |
| Retention | daily 03:00 | `convex/crons.ts#retention` |
| Nonce purge | hourly at minute 30 | `convex/crons.ts#nonce-purge` |
| Overdue reminders | daily 08:00 | `n8n/workflows/lendloop-overdue.json#Daily 08:00 UTC` |

- **Everything runs on UTC:**
  - the workflows' timezone setting (`tests/unit/workflow-exports.test.ts#are exactly: UTC, v1 order`);
  - n8n's `GENERIC_TIMEZONE` (`docker-compose.yml#GENERIC_TIMEZONE: UTC`);
  - Convex's `today`.
- **Missed scheduled runs (carry 10).**
  - The Schedule Trigger sets `misfirePolicy: coalesce_owner` (`n8n/workflows/lendloop-overdue.json#coalesce_owner`, `tests/unit/workflow-exports.test.ts#misfirePolicy coalesce_owner`). In n8n's editor that is "Run the Most Recent Missed Execution": if n8n was down at 08:00, one run should start when it comes back.
  - This rests on source evidence only. Spike P16 found the option in n8n 3.4.1's source, where it defaults to `skip` (`docs/spike/layer0-results.md#P16 Schedule catch-up`).
  - No test stops n8n across 08:00 and watches for the catch-up run.
  - If it doesn't fire, that day's reminders are skipped, and nothing raises an alarm. The only trace is a day with no `reminder_sent` events.
- **Hand-started runs (carry 26).**
  - The overdue workflow has a Manual Trigger so the operator can run it with `n8n execute` (R15). README §7 has the command.
  - If such a run fails, the CLI exits with code 1 before the error workflow it started has finished (R19). Nothing reaches Convex or the operator mailbox.
  - That error-workflow run is left `running` in n8n, and only n8n's next restart marks it `crashed` (`tests/integration/helpers.ts#The CLI exits as soon as the run ends`).
  - The exit code is the only signal. The scheduled run is not affected.

## 6. Limits and scans

| What | Cap | Past the cap |
|---|---|---|
| Outbox sweep | 25 rows a minute; expired send leases first (`convex/lib/outbox.ts#SWEEP_BATCH`) | The rest wait for the next minute and show in the Pending count |
| Overdue list | 200 loans, oldest end date first (`convex/n8n.ts#OVERDUE_MAX`) | A list that reaches 200 writes one `overdue_capped` event per day |
| Escalations | 200 a run, queued and skipped together (`convex/jobs.ts#const CAP = 200`) | The rest go in the next daily run |
| Overdue scan | 1,000 loans read a list, skipped ones included (`convex/n8n.ts#OVERDUE_SCAN_LIMIT`) | The list stops early, with a warn line `n8n.overdue_scan_capped` |
| Escalation scan | 1,000 loans read a run (`convex/jobs.ts#ESCALATION_SCAN_LIMIT`) | A warn line `jobs.escalation_scan_capped` |
| Request expiry | 200 a run (`convex/jobs.ts#const CAP = 200`) | The rest go in the next daily run |
| A signed request body | 16,384 bytes at Convex (`convex/lib/signing.ts#MAX_BODY_BYTES`); 0.0625 MiB (65,536 bytes) at n8n (`docker-compose.yml#N8N_PAYLOAD_SIZE_MAX`) | 400 at Convex |
| Signature freshness | ±300 s from `issuedAt` (`convex/lib/signing.ts#WINDOW_MS`) | 401, logged as `stale` |

- **Everything resource-heavy**, the user-facing functions included, is listed with its defence in `docs/security/connections.md#Resource-heavy functionality` (ASVS 15.1.3), and the numbers above are pinned there.
- **Throughput (inferred).** The sweep starts at most 25 attempts a minute, 1,500 an hour. If more than that keep arriving, the Pending count grows.
- **The overdue cap.** It counts listed loans, so loans already reminded don't use it up (`tests/convex/n8n-routes.test.ts#the 200 cap counts listed loans, not scanned ones`). A full list repeats the same oldest 200 every day, so newer overdue loans get no reminder until older ones leave the 7-day window (`convex/n8n.ts#A full list repeats the same oldest 200 every day`).
- **The overdue scan is bounded (carry 28).**
  - It reads approved loans in the 7-day window, oldest first, about 3 reads each, until it has listed 200 or scanned 1,000 (`convex/n8n.ts#export const OVERDUE_SCAN_LIMIT`).
  - Loans it skips (reminded today, no usable address, no tool) don't count toward the 200, but they count toward the 1,000.
  - Without that ceiling, roughly 1,350 loans scanned in one list would pass Convex's limit and fail the list with a 500. The figure is **inferred**: Convex's limit of 4,096 index ranges per transaction (R61, `tasks/todo.md#4,096 index-range limit`), divided by about 3 reads per loan.
  - Reaching 1,000 takes many skipped loans ahead of the 200th listable one, for example a second run on the same day with a long reminded backlog.
  - Past the ceiling the list stops with what it has and logs `n8n.overdue_scan_capped`, and the run succeeds (`tests/convex/n8n-routes.test.ts#the scan stops at OVERDUE_SCAN_LIMIT loans read`).
  - The loans behind get no reminder from that list, as with the 200 cap. Unlike the cap, it writes no event: the warn line is its only record (`convex/n8n.ts#shortcut: the scan stops at 1,000 loans scanned per list`).

## 7. Recipient rules

- **One address rule (R36).**
  - Convex and the two n8n nodes that check a recipient before Send Email (notify's Verify, overdue's Compose) use the same `SINGLE_ADDRESS` pattern (`convex/lib/email.ts#SINGLE_ADDRESS`, `tests/unit/workflow-exports.test.ts#one recipient rule, shared with convex/lib/email.ts (R36)`).
  - It accepts exactly one plain mailbox (`README.md#accepts exactly one plain mailbox`): one `@` with text on both sides, and no spaces, control or invisible formatting characters, or any of `<>()[]\,;:"`.
  - The length must be 3 to 254 code points and at most 254 UTF-16 units, because overdue's Compose counts `.length` (R40, `convex/lib/email.ts#isRecipientAddress`).
  - `users.ensure` stores only an address that passes.
  - A stored address that fails the rule counts as no address:
    - a notification is skipped as `no_email`;
    - the overdue list leaves the loan out (R41);
    - a reminder claim answers `send: false`.
  - So n8n is never handed an address its Verify node would refuse with a 401, which would read as a key fault.
- **Suspended recipients still get mail** (carry 14, R24, owner decision D4 of 2026-12-03).
  - Only an escalation checks suspension (`recipient_suspended`, Decision 4). Its email asks the lender to sign in and act, which a suspended lender can't do (`convex/lib/outbox.ts#Other kinds still go (R24)`).
  - Every other notification kind, and every reminder, still goes to a suspended user (`tests/convex/outbox.test.ts#a suspended lender still gets the request_created email (R24)`, `tests/convex/n8n-routes.test.ts#a suspended borrower (the rule never checks suspension)`).
  - D4's reason: a suspended borrower may still hold a tool, and the reminder is what asks for it back. README §8 tells operators the same (`README.md#Suspended users still get notifications and reminders.`).
  - A `recipient_suspended` skip for reminders would be a Layer 4 change.
- **Erased recipients.**
  - An anonymized recipient is skipped as `recipient_anonymized`, and an anonymized borrower is left off the overdue list.
  - Both are checked again when the claim is granted (`tests/convex/n8n-routes.test.ts#the claim re-checks the borrower with the overdue list's rule (M5)`).
  - An erasure before that loan's claim stops the email; one after it does not (section 2, case 6).
  - The address window in section 2, case 5, also applies.
- **A delivered row can keep a stale `lastError` (carry 29, R37).**
  - Marking a row `delivered` doesn't clear the `lastError` of an earlier failed attempt (`convex/lib/outbox.ts#export async function markDelivered`).
  - The admin view counts rows and never shows `lastError` (`convex/lib/dto.ts#a delivered row keeps a stale lastError (R37)`).
  - Anyone reading the outbox table directly should read `status` first. On a `delivered` row, `lastError` is history. On a `skipped` row it is the skip reason.

## 8. n8n configuration traps and pruning

- **The `DEFAULT` settings trap (carry 26).** In n8n 3.4.1, a workflow's own settings override the compose environment.
  - A `saveData*` setting of `DEFAULT` keeps successful runs even under `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`. n8n reads the environment string "none" as true (`tests/unit/workflow-exports.test.ts#even keeps successful runs under SAVE_ON_SUCCESS=none`). Recipient addresses would then stay in n8n's database.
  - A `binaryMode` of `combined` moves the webhook's raw body out of line. Verify then refuses every request with 401, and every notification goes `dead`.
  - Three things guard against it:
    - the exports pin each workflow's settings exactly (`tests/unit/workflow-exports.test.ts#nothing overrides retention or binary mode`);
    - `scripts/setup-automation.sh` re-imports them over whatever is in n8n (`scripts/setup-automation.sh#import:workflow`);
    - the live end-to-end test asserts that n8n keeps no run holding the recipient's address (`tests/integration/automation.int.test.ts#n8n keeps neither run`).
  - **Residual:** a settings change made in n8n's editor takes effect at once, and nothing alerts on it. It lasts until setup runs again; the integration suite would catch it.
  - How a `DEFAULT` value would get into a workflow's settings was not checked.
- **Re-importing unpublishes the workflows for a few seconds.** A notification in that window gets an error reply and is retried with backoff (README §3).
- **No owner, no setup.** `scripts/setup-automation.sh` refuses to change anything until n8n has an owner account (R31, `scripts/setup-automation.sh#showSetupOnFirstLoad`).
- **Pinned key IDs.** The workflows pin key IDs `c2n-1` and `n2c-1`, so setup refuses any other value (`scripts/setup-automation.sh#The workflows pin these IDs`).
- **Pruning (carry 27)** (`docker-compose.yml#EXECUTIONS_DATA_SAVE_ON_SUCCESS: none`, pinned by `tests/unit/compose-retention.test.ts#retention outside Convex (R16, R19)`):
  - **Successful runs** are not saved. n8n soft-deletes each one as it ends, with `deletedAt` back-dated by its hard-delete buffer, so the next hard-delete tick removes its data within about a minute (R71, `docker-compose.yml#EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL`).
  - **Editor runs** are not saved as kept runs (R72).
    - **Inferred** from source: with a buffer above 0, n8n soft-deletes an editor run with its full data, so the editor can still show it, and hard-deletes it once the buffer has passed.
    - The buffer is 0 (below), so an editor run's data goes like a successful run's, within about a minute. Not observed live.
  - **Failed runs** are kept for debugging (accepted, R16; owner decision D14).
    - A prune pass, every 60 minutes, soft-deletes runs that stopped more than 168 hours ago (`docker-compose.yml#EXECUTIONS_DATA_MAX_AGE`).
    - With no buffer, the next 1-minute hard-delete tick removes the data.
    - So a failed run keeps the recipient's address and names for up to about 169 hours: 168, plus up to 1 to the next prune pass, plus a minute. `anonymizeUser` doesn't reach it.
  - **The buffer** is 0 hours (`docker-compose.yml#EXECUTIONS_DATA_HARD_DELETE_BUFFER: "0"`, pinned by `tests/unit/compose-retention.test.ts#retention outside Convex (R16, R19)`), down from n8n's default of 1 hour (D14).
  - **Annotated runs.** A run someone annotates or votes on in the editor is never pruned: n8n's prune query skips every run with an annotation (`tasks/todo.md#annotated or voted runs are never pruned`; the source is in the last section).
  - **Running runs.** The prune query also skips runs still marked `running`. So an error-workflow run cut off by a failed hand-started run keeps its data until n8n's next restart marks it `crashed`, and is pruned like a failed run after that (section 5).
- **Mailpit** keeps at most 500 messages and none older than 7 days (`docker-compose.yml#MP_MAX_MESSAGES`). It is the dev mail catcher, so a real deployment needs its own SMTP provider.

## 9. Accepted residuals

- **A failed settle can be applied twice (carry 15, R32).**
  - `outbox.settle` with `failed` is gated on a `pending` row on the same attempt (`convex/outbox.ts#Only the attempt holding a pending row may fail or skip it`).
  - After a first failed settle the row is still `pending` on the same attempt. So a second one passes the gate and re-applies `markFailed`, which draws the backoff again from the later time.
  - Cost: one backoff re-roll. No extra attempt is used and no email is sent.
  - `deliver` makes one settle call per attempt, so this mostly takes a hand-run internal call.
  - One narrow case is **inferred**:
    - n8n's own `failed` lands, so the row is `pending` again on the same attempt;
    - then its 502 reply is lost (`network`) or lands just after `deliver`'s 60 s cut-off (`timeout`);
    - so `deliver`'s single settle passes the gate as a second `markFailed`.
  - In that case the cost is the same re-roll, but `lastError` changes from `send_failed` to `timeout` or `network`.
  - n8n's own `failed` step is gated on `sending` and can't apply twice (`tests/convex/n8n-routes.test.ts#failed twice backs off once`).
- **The loan link in `recordError` is dead code (carry 17).**
  - `recordError` links an `n8n_error` event to a loan when the report's `eventId` starts with a loan id (`convex/n8n.ts#recordError`).
  - The error workflow always sends `err-<executionId>` (`n8n/workflows/lendloop-errors.json#err-${report.executionId}`), so no real `n8n_error` event carries a loan. Its Loan column in the admin view is always "—".
  - Only tests send an `eventId` that starts with a loan id (`tests/convex/n8n-routes.test.ts#an eventId whose prefix is a real loan`).
- **The duplicate windows** in section 2.
- **The visibility gaps** in section 3.
- **The overdue scan ceiling** in section 6: loans past it wait, with only a log line.
- **No same-day reminder retry from the schedule** (R23), in section 4.

## 10. What the tests cover

`npm test` runs the unit and convex-test layers. The integration and E2E layers need the live stack (README §7).

- **Unit (`tests/unit`):**
  - The workflow exports, node by node: retries and error branches; every Send Email without a retry; the settings pins; the misfire policy; no execution timeout (`tests/unit/workflow-exports.test.ts#retries and error handling`).
  - The backoff schedule and its jitter bounds (`tests/unit/outbox-backoff.test.ts#pins the schedule: 1 m, 5 m, 30 m, 2 h, 6 h`).
  - The compose pruning pins (`tests/unit/compose-retention.test.ts#retention outside Convex (R16, R19)`).
  - The n8n payload cap (`tests/unit/n8n-payload-cap.test.ts#N8N_PAYLOAD_SIZE_MAX (R46, R55)`).
  - The setup owner gate (`tests/unit/setup-automation.test.ts#refuses to change anything while n8n has no owner`).
- **convex-test** (Convex functions against an in-memory backend, with a fake clock):
  - The outbox (`tests/convex/outbox.test.ts`): the full chain; backoff to `dead`; the 60 s fetch bound; both leases; `sending` rows; malformed attempts; the batch cap; idempotent settles; no personal data in logs.
  - The n8n routes (`tests/convex/n8n-routes.test.ts`): one claim per attempt; the claim-time re-checks; the R38 race; `sent` and `failed`; the overdue list, its cap event and its scan ceiling; reminder steps and the loan-state race; `recordError`; the alarm.
  - The daily jobs (`tests/convex/jobs.test.ts`): escalation once per loan; the caps; the scan ceiling; request expiry.
- **Integration** against the live compose stack (`tests/integration/automation.int.test.ts`):
  - both signed directions;
  - one notification end to end, with n8n keeping no run;
  - the overdue workflow run twice for one email;
  - the escalation marker;
  - Mailpit stopped, n8n stopped, and n8n paused (the 60 s bound settles the attempt as `timeout`), each ending in exactly one email;
  - Convex stopped, ending in the operator email.
- **E2E** in the browser (`tests/e2e/automation.spec.ts`):
  - request, approve, cancel and decline emails;
  - a double-click making one loan;
  - n8n stopped during a request, with exactly one email once it is back (`tests/e2e/automation.spec.ts#n8n stopped when the request is made`).
- **`dead` on the real stack is covered by convex-test only (carry 16).**
  - Spec §8 asks the integration tests to stop n8n and assert that the outbox "retries, ends up `dead` and is visible".
  - The live tests prove the retry and the single delivery after it, not `dead`. Reaching `dead` takes six failed attempts and 516 minutes of backoff.
  - `dead`, its `notification_dead` event and the admin view's listing are proven with a fake clock only (`tests/convex/outbox.test.ts#the 6th failure is dead with notification_dead`, `tests/convex/admin.test.ts#admin.automationHealth (F-13)`).
  - In the browser, a seeded `n8n_error` row appears in the admin view's table (`tests/e2e/flows.spec.ts#Recent automation failures, newest first`).
- **Not covered by any test:**
  - the misfire catch-up (P16);
  - duplicate windows 1 to 4, end to end (convex-test covers only the lease mechanics);
  - the claim-to-send gap (case 6);
  - a hung SMTP server;
  - the replay effects in section 4, which are inferred from n8n's retry loop;
  - a settings change made in n8n's editor between setup runs.

## Observed on the running stack (2026-12-03)

Read-only reads of n8n 3.4.1's installed source, in the container compose runs (`docker-compose.yml#n8nio/n8n@sha256`). These are not in this repo, so they are cited by file name only.

- **Retries** (n8n-core, workflow-execute.js, `getRetryParams` and the run loop):
  - a node with `retryOnFail` makes `maxTries` tries in all, clamped to 2 to 5;
  - it waits `waitBetweenTries` between tries, clamped to 0 to 5,000 ms, and never after the last one;
  - it retries when the node throws, or when its first output item carries an error;
  - each retry runs the node again with the same input.
- **HTTP timeout** (n8n-nodes-base, HttpRequestV3.node.js): with no timeout option, a request times out after 300,000 ms (5 minutes). No LendLoop HTTP Request node sets one.
- **Pruning** (@n8n/db execution.repository.js; @n8n/config executions.config.js; n8n's execution-persistence.js, unsaved-manual-execution.service.js and execution-lifecycle-hooks.js):
  - The soft-delete pass runs every 60 minutes by default. Compose doesn't set `EXECUTIONS_DATA_PRUNE_SOFT_DELETE_INTERVAL`.
  - The pass, `softDeletePrunableExecutions`, marks runs whose `stoppedAt` is older than the maximum age.
  - It skips runs whose status is `new`, `running` or `waiting`.
  - It also skips every run with an annotation, through an `id NOT IN` subquery on the annotation table.
  - The hard delete, `findSoftDeletedExecutions`, takes only rows whose `deletedAt` is at least `pruneDataHardDeleteBuffer` hours old.
  - That buffer defaults to 1 hour. Compose did not set `EXECUTIONS_DATA_HARD_DELETE_BUFFER` then; it sets 0 since closure task C6.
  - An unsaved successful run is soft-deleted as it ends, with `deletedAt` back-dated by the buffer (`deleteInFlightExecution`), so the next tick removes it.
  - An editor run, with manual saving off, is soft-deleted with its full run data kept. This happens when pruning is on and the buffer is above 0 (`keep()`), so it waits out the buffer.
  - The editor-run path was read in source and not observed live.
- **The `DEFAULT` trap** (n8n, to-save-settings.js): a workflow setting of `DEFAULT` is replaced by the environment value, which for `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` is the string "none", and so counts as "save".
