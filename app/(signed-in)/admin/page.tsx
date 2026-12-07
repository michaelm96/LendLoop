"use client";
import { usePaginatedQuery, useQuery } from "convex/react";
import { useId, useState, type FormEvent } from "react";
import Paged, { PAGE_SIZE } from "../../../components/Paged";
import { ResultMessage, useSubmit } from "../../../components/ResultMessage";
import { api } from "../../../convex/_generated/api";
import { LIMITS, LOAN_STATUSES, type LoanStatus } from "../../../convex/lib/domain";
import type { AdminUserDto, ToolCardDto } from "../../../convex/lib/dto";
import { countLabel } from "../../../lib/activity";
import { errorMessage } from "../../../lib/errorMessages";
import { CATEGORY_LABEL, PHASE_LABEL, STATUS_LABEL } from "../../../lib/labels";
import { btn, field } from "../../../lib/ui";
// Every admin mutation goes through a server action, which adds the assertion Convex requires (7.4.2): never useMutation.
import { removeListingAction, retryClerkBanAction, setTrustedLenderAction, suspendUserAction, unsuspendUserAction, type AdminActionResult } from "./actions";

const BAN_FAILED = "User is locked out of LendLoop, but the sign-in ban failed —";
const UNBAN_FAILED = "User is unsuspended in LendLoop, but the sign-in ban could not be lifted. Lift it in the Clerk dashboard.";
const table = "w-full border-collapse text-left text-sm [&_td]:border-t [&_td]:border-neutral-300 [&_td]:p-2 [&_th]:p-2 dark:[&_td]:border-neutral-700";

// F-13. Counts only, never an outbox row (R37); every value is a React text node, never HTML.
function AutomationHealthSection() {
  const health = useQuery(api.admin.automationHealth);
  return (
    <section aria-labelledby="automation-health" className="space-y-3">
      <h2 id="automation-health" className="text-lg font-semibold">
        Automation health
      </h2>
      {health === undefined ? (
        <p role="status">Loading…</p>
      ) : (
        <>
          <dl className="flex flex-wrap gap-6 text-sm">
            <div>
              <dt className="font-medium">Pending notifications</dt>
              <dd>{countLabel(health.pending)}</dd>
            </div>
            <div>
              <dt className="font-medium">Dead notifications</dt>
              <dd>{countLabel(health.dead)}</dd>
            </div>
          </dl>
          {health.recent.length === 0 ? (
            <p>No recent automation failures.</p>
          ) : (
            <table className={table}>
              <caption className="sr-only">Recent automation failures, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">When (UTC)</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Loan</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {health.recent.map((e, i) => (
                  <tr key={i}>
                    <td>{new Date(e.at).toISOString().slice(0, 19).replace("T", " ")}</td>
                    <td>{e.kind}</td>
                    <td>{e.loanId ?? "—"}</td>
                    <td>{e.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

function LoansSection() {
  const [status, setStatus] = useState<LoanStatus | "">("");
  const { results, status: page, loadMore } = usePaginatedQuery(api.admin.listLoans, status ? { status } : {}, { initialNumItems: PAGE_SIZE });
  return (
    <section aria-labelledby="loans" className="space-y-3">
      <h2 id="loans" className="text-lg font-semibold">
        Loans
      </h2>
      <div className="max-w-xs">
        <label htmlFor="loan-status" className="block text-sm font-medium">
          Status
        </label>
        <select id="loan-status" value={status} onChange={(e) => setStatus(e.target.value as LoanStatus | "")} className={field}>
          <option value="">All statuses</option>
          {LOAN_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
      <Paged status={page} count={results.length} empty="No loans." loadMore={loadMore}>
        <table className={table}>
          <caption className="sr-only">All loans</caption>
          <thead>
            <tr>
              <th scope="col">Tool</th>
              <th scope="col">Lender</th>
              <th scope="col">Borrower</th>
              <th scope="col">Dates</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {results.map((l) => (
              <tr key={l.id}>
                <td>{l.toolName}</td>
                <td>{l.lenderDisplayName}</td>
                <td>{l.borrowerDisplayName}</td>
                <td>
                  {l.startDate} to {l.endDate}
                </td>
                <td>
                  {STATUS_LABEL[l.status]}
                  {l.phase && ` · ${PHASE_LABEL[l.phase]}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Paged>
    </section>
  );
}

function UserRow({ u }: { u: AdminUserDto }) {
  const { pending, outcome, submit } = useSubmit();
  const [reason, setReason] = useState("");
  const [banFailed, setBanFailed] = useState(false);
  const [optimistic, setOptimistic] = useState<boolean | null>(null); // shows the click until the server answers
  const id = useId();
  const sr = <span className="sr-only"> {u.displayName}</span>;

  // The server actions run Convex first, then Clerk (spec §4.8); a failed ban leaves the user locked out of LendLoop.
  async function suspension(op: "ban" | "unban", call: () => Promise<AdminActionResult>, done: string, action?: string) {
    const r = await submit(call, (res) => (res.clerk !== "failed" ? done : op === "ban" ? BAN_FAILED : UNBAN_FAILED), action);
    setBanFailed(op === "ban" && r?.ok === true && r.clerk === "failed");
    return r;
  }

  async function onSuspend(e: FormEvent) {
    e.preventDefault();
    if ((await suspension("ban", () => suspendUserAction(u.id, reason), "User suspended.", "admin.suspendUser"))?.ok) setReason("");
  }

  return (
    <tr>
      <th scope="row" className="font-normal">
        {u.displayName}
      </th>
      <td>{u.role === "admin" ? "Admin" : "User"}</td>
      <td>
        <input
          id={`${id}-trusted`}
          type="checkbox"
          checked={optimistic ?? u.trustedLender}
          disabled={pending || u.anonymized}
          onChange={async (e) => {
            const trusted = e.target.checked;
            setOptimistic(trusted);
            await submit(() => setTrustedLenderAction(u.id, trusted), trusted ? "Marked as Trusted Lender." : "Trusted Lender removed.");
            setOptimistic(null); // the query has the server's value by now, or within moments (the action wrote over HTTP); a failure snaps back
          }}
        />
        <label htmlFor={`${id}-trusted`} className="sr-only">
          Trusted Lender: {u.displayName}
        </label>
      </td>
      <td>{u.anonymized ? "Deleted" : u.suspendedByOperator ? "Suspended by operator" : u.suspended ? "Suspended" : "Active"}</td>
      <td className="space-y-2">
        {/* Only the operator acts on admins and lifts its own suspensions (spec §4.8), so those get no control. */}
        {u.role === "user" && !u.anonymized && u.suspended && !u.suspendedByOperator && (
          <button type="button" disabled={pending} className={btn} onClick={() => suspension("unban", () => unsuspendUserAction(u.id), "User unsuspended.")}>
            Unsuspend{sr}
          </button>
        )}
        {u.role === "user" && !u.anonymized && !u.suspended && (
          <form onSubmit={onSuspend} className="flex flex-wrap items-end gap-2">
            <div>
              <label htmlFor={`${id}-reason`} className="block text-xs">
                Reason<span className="sr-only"> for suspending {u.displayName}</span>
              </label>
              <input id={`${id}-reason`} required maxLength={LIMITS.reasonMax} value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={outcome?.ok === false && outcome.code === "INVALID_INPUT"} className={field} />
            </div>
            <button type="submit" disabled={pending} className={btn}>
              Suspend{sr}
            </button>
          </form>
        )}
        <ResultMessage outcome={outcome}>
          {banFailed && (
            <>
              {" "}
              <button type="button" disabled={pending} className={btn} onClick={() => suspension("ban", () => retryClerkBanAction(u.id), "Sign-in ban applied.")}>
                Retry<span className="sr-only"> sign-in ban for {u.displayName}</span>
              </button>
            </>
          )}
        </ResultMessage>
      </td>
    </tr>
  );
}

function UsersSection() {
  const { results, status, loadMore } = usePaginatedQuery(api.admin.listUsers, {}, { initialNumItems: PAGE_SIZE });
  return (
    <section aria-labelledby="users" className="space-y-3">
      <h2 id="users" className="text-lg font-semibold">
        Users
      </h2>
      <Paged status={status} count={results.length} empty="No users." loadMore={loadMore}>
        <table className={table}>
          <caption className="sr-only">All users</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Trusted Lender</th>
              <th scope="col">Account</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {results.map((u) => (
              <UserRow key={u.id} u={u} />
            ))}
          </tbody>
        </table>
      </Paged>
    </section>
  );
}

function ListingRow({ tool, pending, onRemove }: { tool: ToolCardDto; pending: boolean; onRemove: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  const id = useId();
  return (
    <tr>
      <th scope="row" className="font-normal">
        {tool.name}
      </th>
      <td>{CATEGORY_LABEL[tool.category]}</td>
      <td>{tool.owner.displayName}</td>
      <td>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onRemove(reason);
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <div>
            <label htmlFor={`${id}-reason`} className="block text-xs">
              Reason<span className="sr-only"> for removing {tool.name}</span>
            </label>
            <input id={`${id}-reason`} required maxLength={LIMITS.reasonMax} value={reason} onChange={(e) => setReason(e.target.value)} className={field} />
          </div>
          <button type="submit" disabled={pending} className={btn}>
            Remove listing<span className="sr-only"> {tool.name}</span>
          </button>
        </form>
      </td>
    </tr>
  );
}

// Lists what browse shows. A suspended owner's listings are hidden there too (spec §4.8).
function ListingsSection() {
  const { results, status, loadMore } = usePaginatedQuery(api.tools.browse, {}, { initialNumItems: PAGE_SIZE });
  // Page level: a removed listing's row unmounts, so its own live region couldn't announce the result.
  const { pending, outcome, submit } = useSubmit();
  return (
    <section aria-labelledby="listings" className="space-y-3">
      <h2 id="listings" className="text-lg font-semibold">
        Listings
      </h2>
      <ResultMessage outcome={outcome} />
      <Paged status={status} count={results.length} empty="No listings." loadMore={loadMore}>
        <table className={table}>
          <caption className="sr-only">All listings</caption>
          <thead>
            <tr>
              <th scope="col">Tool</th>
              <th scope="col">Category</th>
              <th scope="col">Lender</th>
              <th scope="col">Remove</th>
            </tr>
          </thead>
          <tbody>
            {results.map((t) => (
              <ListingRow key={t.id} tool={t} pending={pending} onRemove={(reason) => submit(() => removeListingAction(t.id, reason), `Removed ${t.name}.`)} />
            ))}
          </tbody>
        </table>
      </Paged>
    </section>
  );
}

export default function AdminPage() {
  const me = useQuery(api.users.me);
  return (
    <>
      <h1 className="text-2xl font-bold">Admin</h1>
      {/* The admin queries mount only for admins; Convex still checks the role on every call. */}
      {me === undefined ? (
        <p role="status">Loading…</p>
      ) : me.role !== "admin" ? (
        <p role="alert">{errorMessage("FORBIDDEN")}</p>
      ) : (
        <>
          <AutomationHealthSection />
          <LoansSection />
          <UsersSection />
          <ListingsSection />
        </>
      )}
    </>
  );
}
