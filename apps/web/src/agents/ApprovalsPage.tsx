import { useState } from "react";
import { type AgentApproval, type ApprovalState, api } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { Badge, describeError, EmptyState, Field, LoadError, Loading, PageHeader, type Tone, useLoad } from "../lib/ui.js";

const STATE_LABEL: Record<ApprovalState, { text: string; tone: Tone }> = {
  pending: { text: "Waiting", tone: "warn" },
  approved: { text: "Approved", tone: "accent" },
  rejected: { text: "Rejected", tone: "neutral" },
  expired: { text: "Expired", tone: "neutral" },
  executed: { text: "Deployed", tone: "ok" },
  failed: { text: "Failed", tone: "error" },
};

export function StateBadge({ state }: { state: ApprovalState }) {
  const s = STATE_LABEL[state];
  return <Badge tone={s.tone}>{s.text}</Badge>;
}

/** Requests from AI agents that wait for a person, such as prod deploys. */
export function ApprovalsPage() {
  const [filter, setFilter] = useState<ApprovalState | "all">("pending");
  const [load, reload] = useLoad(() => api.approvals(filter === "all" ? undefined : filter), [filter]);
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Build and run"
        title="Approvals"
        lead="Deploys AI agents asked for in tiers that need a person. Approving runs the deploy right away, as you."
        actions={
          <select className="input" aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value as ApprovalState | "all")}>
            <option value="pending">Waiting</option>
            <option value="all">All</option>
            <option value="executed">Deployed</option>
            <option value="rejected">Rejected</option>
            <option value="expired">Expired</option>
            <option value="failed">Failed</option>
          </select>
        }
      />
      {load.state === "loading" && <Loading what="approvals" />}
      {load.state === "error" && <LoadError what="Approvals" error={load.error} onRetry={reload} />}
      {load.state === "ready" &&
        (load.data.items.length === 0 ? (
          <EmptyState title={filter === "pending" ? "Nothing is waiting for you." : "No requests here."}>
            Agents ask here when the agent policy holds a deploy for a person.
          </EmptyState>
        ) : (
          <section className="panel flush">
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Request</th>
                    <th>Project</th>
                    <th>Asked by</th>
                    <th>Asked</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {load.data.items.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <Link to={`/approvals/${a.id}`}>{a.summary}</Link>
                      </td>
                      <td>
                        {a.project?.name ?? a.projectId.slice(0, 8)} <Badge tone={a.tier === "prod" ? "accent" : "neutral"}>{a.tier}</Badge>
                      </td>
                      <td>
                        {a.requestedBy}
                        {a.clientId && <div className="hint">via {a.clientId}</div>}
                      </td>
                      <td>{formatDateTime(a.createdAt)}</td>
                      <td>
                        <StateBadge state={a.state} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))}
    </main>
  );
}

/** One request with the full launchpad.yaml, and approve or reject. */
export function ApprovalDetailPage({ id }: { id: string }) {
  const session = useSession();
  const [load, reload] = useLoad(() => api.approval(id), [id]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

  if (load.state !== "ready") {
    return (
      <main className="shell-main">
        <PageHeader eyebrow="Approvals" title="Agent request" />
        {load.state === "error" ? <LoadError what="This request" error={load.error} onRetry={reload} /> : <Loading what="the request" />}
      </main>
    );
  }
  const a: AgentApproval = load.data;
  const own = a.requestedBy === session.me.email;

  async function decide(verb: "approve" | "reject") {
    setBusy(true);
    setStatus(undefined);
    try {
      await api.decideApproval(a.id, verb, reason.trim() || undefined);
      setStatus({ tone: "ok", text: verb === "approve" ? "Approved. The deploy ran; see the result below." : "Rejected. The agent sees your reason." });
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
      reload();
    }
  }

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Approvals"
        title={a.summary}
        lead={
          <>
            Asked by {a.requestedBy}
            {a.clientId ? ` through ${a.clientId}` : ""} on {formatDateTime(a.createdAt)}. <StateBadge state={a.state} />
          </>
        }
      />
      <div className="form-layout">
        <div className="stack">
          <section className="panel stack-tight" aria-labelledby="spec-title">
            <h2 id="spec-title">What will run</h2>
            <p className="hint">
              This launchpad.yaml deploys to <span className="mono">{a.tier}</span> of{" "}
              <Link to={`/projects/${a.projectId}`}>{a.project?.name ?? "the project"}</Link>. Each service runs the newest image admitted to that
              tier when you approve.
            </p>
            <pre className="mono spec-input">{a.request.spec ?? "(no spec)"}</pre>
          </section>
        </div>
        <aside className="panel stack-tight">
          {a.state === "pending" ? (
            <>
              <h2>Decide</h2>
              <p className="hint">Expires {formatDateTime(a.expiresAt)}.</p>
              <Field label="Reason (optional)" htmlFor="reason" hint="Shown to the agent and kept in the audit log.">
                <textarea id="reason" className="input" rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              {own && <p className="hint">The agent acted for you. If the agent policy requires a separate approver, someone else must approve it.</p>}
              <div className="row">
                <button type="button" className="button button-primary" disabled={busy} onClick={() => void decide("approve")}>
                  Approve and deploy
                </button>
                <button type="button" className="button" disabled={busy} onClick={() => void decide("reject")}>
                  Reject
                </button>
              </div>
            </>
          ) : (
            <>
              <h2>Decision</h2>
              <p>
                {a.decidedBy ? `${STATE_LABEL[a.state].text} after ${a.decidedBy} decided on ${a.decidedAt ? formatDateTime(a.decidedAt) : "an unknown date"}.` : STATE_LABEL[a.state].text}
              </p>
              {a.reason && <p className="hint">Reason: {a.reason}</p>}
              {a.result && typeof a.result.status === "number" && <p className="hint">The deploy answered {a.result.status}.</p>}
              {a.result && typeof a.result.error === "string" && <p className="error-text">{a.result.error}</p>}
            </>
          )}
          {status && (
            <p className={status.tone === "ok" ? "ok-text" : "error-text"} role="status">
              {status.text}
            </p>
          )}
        </aside>
      </div>
    </main>
  );
}
