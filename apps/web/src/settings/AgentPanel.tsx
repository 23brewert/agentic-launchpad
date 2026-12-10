import { useEffect, useState } from "react";
import { type AgentUpgrade, type AgentUpgradeState, agentUpgradeApi } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { formatDateTime } from "../lib/model.js";
import { useSession } from "../lib/session.js";
import { Badge, describeError, FormDialog, LoadError, Loading, type Tone, useLoad } from "../lib/ui.js";

const STATE: Record<AgentUpgradeState, { label: string; tone: Tone; hint: string }> = {
  verifying: { label: "Checking the signature", tone: "accent", hint: "The gate worker is checking that Launchpad's release workflow signed this image." },
  waiting_for_agent: { label: "Waiting for the agent", tone: "accent", hint: "The signature verified. The agent picks the upgrade up on its next poll." },
  upgrading: { label: "Upgrading", tone: "accent", hint: "The agent is updating its own Deployment." },
  done: { label: "Rolled out", tone: "ok", hint: "" },
  failed: { label: "Failed", tone: "error", hint: "" },
  expired: { label: "Timed out", tone: "error", hint: "" },
};

const ACTIVE: AgentUpgradeState[] = ["verifying", "waiting_for_agent", "upgrading"];

/** What a finished upgrade still waits for, in words. */
export function upgradeNote(u: Pick<AgentUpgrade, "state" | "running" | "version" | "error">): string {
  if (u.state === "done") return u.running ? `The agent reports ${u.version}.` : `Kubernetes is starting the new pod. It reports ${u.version} once it is ready.`;
  if (u.state === "failed" || u.state === "expired") return u.error ?? "";
  return STATE[u.state].hint;
}

/** Cluster > Agent: the agent's version, and upgrading it to the control plane's. */
export function AgentPanel({ cluster, onChanged }: { cluster: string; onChanged?: () => void }) {
  const admin = useSession().isPlatformAdmin;
  const [load, reload] = useLoad(() => agentUpgradeApi.status(cluster), [cluster]);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const active = load.state === "ready" && load.data.upgrades.some((u) => ACTIVE.includes(u.state) || (u.state === "done" && !u.running));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(reload, 4000);
    return () => clearInterval(timer);
  }, [active, reload]);

  if (load.state === "loading") return <Loading what="the agent" />;
  if (load.state === "error") return <LoadError what="The agent" error={load.error} onRetry={reload} />;
  const d = load.data;
  const latest = d.upgrades[0];
  const busy = latest && ACTIVE.includes(latest.state);

  return (
    <div className="stack">
      <section className="panel stack-tight">
        <h2>Cluster agent</h2>
        <dl className="policy-facts">
          <div>
            <dt>Running</dt>
            <dd className="mono">{d.agentVersion ?? "Not reporting"}</dd>
          </div>
          <div>
            <dt>Launchpad</dt>
            <dd className="mono">{d.controlPlaneVersion}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              {d.compatibility === "supported" && <Badge tone="ok">Supported</Badge>}
              {d.compatibility === "outdated" && <Badge tone="warn">Too old: upgrade it</Badge>}
              {d.compatibility === "ahead" && <Badge tone="warn">Newer than Launchpad: upgrade Launchpad first</Badge>}
              {d.compatibility === "unknown" && <Badge tone="neutral">Development build</Badge>}
            </dd>
          </div>
          <div>
            <dt>Images from</dt>
            <dd className="mono break">{d.repository}</dd>
          </div>
        </dl>
        {d.available ? (
          <div className="section-head">
            <p className="hint">
              Upgrade to <span className="mono">{d.available.version}</span>, the version Launchpad runs. The gate worker checks the image signature
              first and pins its digest; the agent then updates its own Deployment. Agents never run ahead of Launchpad.
            </p>
            {admin && (
              <button type="button" className="button button-primary" disabled={busy} onClick={() => setConfirm(true)}>
                Upgrade to {d.available.version}
              </button>
            )}
          </div>
        ) : (
          <p className="hint">{d.unavailableReason ?? "The agent runs the latest version Launchpad allows."}</p>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </section>

      {d.upgrades.length > 0 && (
        <section className="panel flush" aria-labelledby="upgrades-title">
          <div className="section-head padded">
            <h2 id="upgrades-title">Upgrades</h2>
          </div>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>State</th>
                  <th>Details</th>
                  <th>Requested</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.upgrades.map((u) => (
                  <tr key={u.id}>
                    <td className="mono">{u.version}</td>
                    <td>
                      <Badge tone={u.state === "done" && !u.running ? "accent" : STATE[u.state].tone}>
                        {u.state === "done" && !u.running ? "Starting" : STATE[u.state].label}
                      </Badge>
                    </td>
                    <td>
                      <span className={u.state === "failed" || u.state === "expired" ? "error-text" : undefined}>{upgradeNote(u)}</span>
                      {u.pinned && <div className="hint mono break">{u.pinned}</div>}
                    </td>
                    <td className="nowrap">
                      {formatDateTime(u.createdAt)}
                      <div className="hint">{u.requestedBy}</div>
                    </td>
                    <td className="actions">
                      {admin && (u.state === "verifying" || u.state === "waiting_for_agent") && (
                        <button
                          type="button"
                          className="button button-small"
                          onClick={() =>
                            void agentUpgradeApi.cancel(cluster, u.id).then(
                              () => reload(),
                              (e: unknown) => setError(describeError(e)),
                            )
                          }
                        >
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="panel stack-tight">
        <h2>Upgrade by hand</h2>
        <p className="hint">
          Agents older than this feature, or without the upgrade permission in deploy/cluster-agent/rbac.yaml, cannot upgrade themselves. Run this
          on the cluster instead, then re-apply rbac.yaml from this Launchpad version.
        </p>
        <figure className="code-block">
          <figcaption>
            <span>kubectl</span>
            <CopyButton text={d.manualCommand} />
          </figcaption>
          <pre className="mono">{d.manualCommand}</pre>
        </figure>
      </section>

      {confirm && d.available && (
        <FormDialog
          title={`Upgrade the agent on ${cluster} to ${d.available.version}`}
          description="The agent restarts on the new version. Reports pause for a few seconds; deployed apps are not touched."
          submitLabel="Upgrade"
          onClose={() => setConfirm(false)}
          onSubmit={async () => {
            await agentUpgradeApi.start(cluster);
            setConfirm(false);
            setError(undefined);
            reload();
            onChanged?.();
          }}
        >
          {null}
        </FormDialog>
      )}
    </div>
  );
}
