import { useState } from "react";
import { api, type ChainVerification } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, describeError, EmptyState, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

const PROBLEM_TEXT = {
  hash_mismatch: "changed after it was written",
  prev_mismatch: "does not follow the event before it",
  gap: "an event before it is missing",
} as const;

/** Govern > Audit log: recent events, chain verification and export. */
export function AuditPage() {
  const [load, reload] = useLoad(() => api.audit());
  const [verify, setVerify] = useState<ChainVerification | undefined>();
  const [verifyError, setVerifyError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState("");

  async function runVerify() {
    setBusy(true);
    setVerifyError(undefined);
    try {
      setVerify(await api.verifyAudit());
    } catch (error) {
      setVerifyError(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  const range = from ? `&from=${encodeURIComponent(new Date(`${from}T00:00:00Z`).toISOString())}` : "";

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Govern"
        title="Audit log"
        lead="Every change, refusal, sign-in and agent call. Events cannot be edited or removed, and each one carries the hash of the one before it."
      />
      <div className="stack">
        <div className="audit-tools">
          <section className="panel stack-tight" aria-labelledby="verify-title">
            <h2 id="verify-title">Check the chain</h2>
            <p className="hint">Recomputes every hash and reports any event that was changed, removed or reordered.</p>
            <div>
              <button type="button" className="button" disabled={busy} onClick={() => void runVerify()}>
                {busy ? "Checking" : "Verify chain"}
              </button>
            </div>
            {verifyError && <p className="error-text">{verifyError}</p>}
            {verify && (
              <div role="status" className="stack-tight">
                <div>{verify.ok ? <Badge tone="ok">Intact</Badge> : <Badge tone="error">Problems found</Badge>}</div>
                <p className="hint">
                  Checked {verify.checked.toLocaleString()} events
                  {verify.unchained ? `; ${verify.unchained.toLocaleString()} older events predate the chain` : ""}.
                </p>
                {verify.problems.length > 0 && (
                  <ul className="plain-list">
                    {verify.problems.map((p) => (
                      <li key={`${p.chainSeq}-${p.problem}`} className="hint">
                        Event {p.id} (#{p.chainSeq}) {PROBLEM_TEXT[p.problem]}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
          <section className="panel stack-tight" aria-labelledby="export-title">
            <h2 id="export-title">Export</h2>
            <p className="hint">For your SIEM or an auditor. Exports are recorded in the log too.</p>
            <label className="label" htmlFor="export-from">
              From (optional)
            </label>
            <input id="export-from" type="date" className="input narrow" value={from} onChange={(e) => setFrom(e.target.value)} />
            <div className="row">
              <a className="button" href={`/api/v1/audit/export?format=csv${range}`} download>
                Download CSV
              </a>
              <a className="button" href={`/api/v1/audit/export?format=jsonl${range}`} download>
                Download JSON lines
              </a>
            </div>
          </section>
        </div>
        <section className="panel flush" aria-label="Recent events">
          {load.state === "loading" && <Loading what="audit events" />}
          {load.state === "error" && <LoadError what="The audit log" error={load.error} onRetry={reload} />}
          {load.state === "ready" &&
            (load.data.items.length === 0 ? (
              <EmptyState title="No events yet." />
            ) : (
              <div className="table-scroll">
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Who</th>
                      <th>Action</th>
                      <th>On</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.items.map((e) => (
                      <tr key={e.id}>
                        <td className="nowrap">{formatDateTime(e.at)}</td>
                        <td>
                          {e.actorType === "agent" && <Badge tone="accent">Agent</Badge>} {e.actor}
                        </td>
                        <td className="mono">{e.action}</td>
                        <td className="mono">
                          {e.resourceType}
                          {e.resourceId ? ` ${/^[0-9a-f-]{36}$/.test(e.resourceId) ? e.resourceId.slice(0, 8) : e.resourceId}` : ""}
                        </td>
                        <td>{e.decision === "deny" ? <Badge tone="error">Refused</Badge> : <Badge tone="ok">Allowed</Badge>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
        </section>

      </div>
    </main>
  );
}
