import { ENVIRONMENT_TIERS } from "@launchpad/core";
import { type FormEvent, useEffect, useState } from "react";
import { type AgentPolicy, api } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, describeError, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

/** Admin > Agents: kill switch, limits, approval tiers, and revoking every agent token. */
export function AgentPolicyPage() {
  const [load, reload] = useLoad(() => api.agentPolicy());
  const [policy, setPolicy] = useState<AgentPolicy | undefined>();
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"pause" | "revoke" | undefined>();
  const [pauseReason, setPauseReason] = useState("");

  useEffect(() => {
    if (load.state === "ready") setPolicy(load.data.policy);
  }, [load]);

  if (load.state !== "ready" || !policy) {
    return (
      <main className="shell-main">
        <PageHeader eyebrow="Admin" title="AI agents" />
        {load.state === "error" ? <LoadError what="The agent policy" error={load.error} onRetry={reload} /> : <Loading what="the agent policy" />}
      </main>
    );
  }

  async function save(update: Partial<AgentPolicy>, done: string) {
    setBusy(true);
    setStatus(undefined);
    try {
      const saved = await api.saveAgentPolicy(update);
      setPolicy(saved.policy);
      setStatus({ tone: "ok", text: done });
      reload();
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!policy) return;
    const { requireApprovalTiers, separateApprover, approvalTtlHours, ratePerMinute, deploysPerHour } = policy;
    void save(
      { requireApprovalTiers, separateApprover, approvalTtlHours, ratePerMinute, deploysPerHour },
      "Saved. Agents get the new limits within a few seconds.",
    );
  }

  const set = (patch: Partial<AgentPolicy>) => setPolicy({ ...policy, ...patch });

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="AI agents"
        lead="Agents act as the person who connected them, with that person's roles. These rules apply on top, to agents only."
      />
      <form className="form-layout" onSubmit={submit}>
        <div className="stack">
          <section className="panel stack-tight" aria-labelledby="state-title">
            <div className="row">
              <h2 id="state-title">Agent access</h2>
              {policy.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="error">Paused</Badge>}
            </div>
            {policy.enabled ? (
              <p className="hint">Pausing refuses every agent request until you turn agents back on. Nobody has to reconnect afterwards.</p>
            ) : (
              <p>
                All agents are paused{policy.pausedReason ? `: ${policy.pausedReason}` : ""}.
                {load.data.updatedBy && <span className="hint"> Set by {load.data.updatedBy}{load.data.updatedAt ? ` on ${formatDateTime(load.data.updatedAt)}` : ""}.</span>}
              </p>
            )}
            <div className="row">
              {policy.enabled ? (
                <button type="button" className="button button-danger" disabled={busy} onClick={() => setDialog("pause")}>
                  Pause all agents
                </button>
              ) : (
                <button type="button" className="button button-primary" disabled={busy} onClick={() => void save({ enabled: true }, "Agents are back on.")}>
                  Turn agents back on
                </button>
              )}
              <button type="button" className="button" disabled={busy} onClick={() => setDialog("revoke")}>
                Revoke all agent tokens
              </button>
            </div>
          </section>

          <section className="panel stack" aria-labelledby="approval-title">
            <div>
              <h2 id="approval-title">Approval before deploying</h2>
              <p className="hint">An agent's deploy to these tiers waits on the Approvals page until a person approves it.</p>
            </div>
            <fieldset className="check-group">
              <legend>Tiers that need approval</legend>
              <div className="row">
                {ENVIRONMENT_TIERS.map((t) => (
                  <label key={t} className="check">
                    <input
                      type="checkbox"
                      checked={policy.requireApprovalTiers.includes(t)}
                      onChange={(e) =>
                        set({ requireApprovalTiers: e.target.checked ? [...policy.requireApprovalTiers, t] : policy.requireApprovalTiers.filter((x) => x !== t) })
                      }
                    />
                    {t}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="check">
              <input type="checkbox" checked={policy.separateApprover} onChange={(e) => set({ separateApprover: e.target.checked })} />
              Someone other than the agent's user must approve
            </label>
            <p className="hint">Turn this off only when one person runs Launchpad.</p>
            <Field label="Requests expire after (hours)" htmlFor="ttl">
              <input id="ttl" type="number" className="input narrow" min={1} max={168} value={policy.approvalTtlHours} onChange={(e) => set({ approvalTtlHours: Number(e.target.value) })} />
            </Field>
          </section>

          <section className="panel stack" aria-labelledby="limits-title">
            <h2 id="limits-title">Limits per agent</h2>
            <p className="hint">Counted for each agent client and the person it acts for. Requests over the limit wait and are told how long.</p>
            <Field label="Requests per minute" htmlFor="rpm" hint="Per API replica.">
              <input id="rpm" type="number" className="input narrow" min={1} max={10000} value={policy.ratePerMinute} onChange={(e) => set({ ratePerMinute: Number(e.target.value) })} />
            </Field>
            <Field label="Deploys per hour" htmlFor="dph">
              <input id="dph" type="number" className="input narrow" min={1} max={1000} value={policy.deploysPerHour} onChange={(e) => set({ deploysPerHour: Number(e.target.value) })} />
            </Field>
          </section>

          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy}>
              Save
            </button>
            {status && (
              <span className={status.tone === "ok" ? "ok-text" : "error-text"} role="status">
                {status.text}
              </span>
            )}
          </div>
        </div>

        <aside className="panel stack-tight">
          <h2>Always a person</h2>
          <p className="hint">
            Agents can never approve prod promotions or waivers, change roles, thresholds, alerts, budgets, secret stores, base images or clusters,
            set environment inputs, override capacity, or change this page. They are told to ask the user.
          </p>
          <h2>Audit</h2>
          <p className="hint">Every agent call is in the audit log with the tool it came from.</p>
        </aside>
      </form>

      {dialog === "pause" && (
        <FormDialog
          title="Pause all agents"
          description="Every agent request is refused with your reason until you turn agents back on."
          submitLabel="Pause agents"
          danger
          onClose={() => setDialog(undefined)}
          onSubmit={async () => {
            await api.saveAgentPolicy({ enabled: false, ...(pauseReason.trim() ? { pausedReason: pauseReason.trim() } : {}) });
            setDialog(undefined);
            setStatus({ tone: "ok", text: "All agents are paused." });
            reload();
          }}
        >
          <Field label="Reason" htmlFor="pause-reason" hint="Agents show it to their users.">
            <input id="pause-reason" className="input" maxLength={500} value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} />
          </Field>
        </FormDialog>
      )}
      {dialog === "revoke" && (
        <FormDialog
          title="Revoke all agent tokens"
          description="Every connected agent loses access now. Each person must connect their agents again. This cannot be undone."
          submitLabel="Revoke all"
          danger
          onClose={() => setDialog(undefined)}
          onSubmit={async () => {
            const { revoked } = await api.revokeAllAgentTokens();
            setDialog(undefined);
            setStatus({ tone: "ok", text: `Revoked ${revoked} agent connection${revoked === 1 ? "" : "s"}.` });
          }}
        >
          {null}
        </FormDialog>
      )}
    </main>
  );
}
