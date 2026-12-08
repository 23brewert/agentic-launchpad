import { useState } from "react";
import { ApiError, api, type Cluster } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, type Tone, useLoad } from "../lib/ui.js";

const STALE_AFTER_MS = 5 * 60 * 1000;

/** Connected when the agent reported in the last five minutes. */
export function clusterState(cluster: Pick<Cluster, "lastReportAt">, now = Date.now()): { label: string; tone: Tone } {
  if (!cluster.lastReportAt) return { label: "Waiting for agent", tone: "neutral" };
  if (now - new Date(cluster.lastReportAt).getTime() > STALE_AFTER_MS) return { label: "Agent silent", tone: "warn" };
  return { label: "Connected", tone: "ok" };
}

function TokenNotice({ cluster, token, onClose }: { cluster: string; token: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <FormDialog
      title={`Agent token for ${cluster}`}
      description="Copy it now. Launchpad keeps only a hash, so it cannot be shown again. Rotating issues a new one and the old one stops working."
      submitLabel="Done"
      onClose={onClose}
      onSubmit={async () => onClose()}
    >
      <pre className="secret mono token">{token}</pre>
      <div className="row">
        <button type="button" className="button button-small" onClick={() => void navigator.clipboard.writeText(token).then(() => setCopied(true))}>
          {copied ? "Copied" : "Copy token"}
        </button>
      </div>
      <p className="hint">
        Store it as the cluster agent's token secret, as described in docs/deploy.md. The agent then reports every environment's
        status here.
      </p>
    </FormDialog>
  );
}

function AddClusterDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (name: string, token: string) => void }) {
  const [name, setName] = useState("");
  const [baseDomain, setBaseDomain] = useState("");
  const [ingressClassName, setIngressClassName] = useState("");
  return (
    <FormDialog
      title="Register cluster"
      description="Adds a cluster that projects can be placed on. You get a token for its cluster agent next."
      submitLabel="Register cluster"
      onClose={onClose}
      onSubmit={async () => {
        const result = await api.createCluster({
          name: name.trim(),
          baseDomain: baseDomain.trim(),
          ...(ingressClassName.trim() ? { ingressClassName: ingressClassName.trim() } : {}),
        });
        onCreated(result.cluster.name, result.token);
      }}
    >
      <Field label="Name" htmlFor="c-name" hint="The name in Rancher and Fleet, for example rke2-dev.">
        <input id="c-name" className="mono" required pattern="[a-z0-9]([\-a-z0-9]{0,61}[a-z0-9])?" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Base domain" htmlFor="c-domain" hint="Apps get URLs under it, such as web-checkout-api-dev.apps.example.com.">
        <input id="c-domain" className="mono" required placeholder="apps.example.com" value={baseDomain} onChange={(e) => setBaseDomain(e.target.value)} />
      </Field>
      <Field label="Ingress class" htmlFor="c-ingress" hint="Optional. Leave empty to use the cluster default.">
        <input id="c-ingress" className="mono" maxLength={63} value={ingressClassName} onChange={(e) => setIngressClassName(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

type Dialog = { kind: "add" } | { kind: "token"; cluster: string; token: string } | { kind: "rotate"; cluster: string };

export function ClustersPage() {
  const [load, reload] = useLoad(() =>
    api.clusters().then(
      (r) => r.items,
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return "unavailable" as const;
        throw error;
      },
    ),
  );
  const [dialog, setDialog] = useState<Dialog | undefined>();

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Clusters"
        lead="Kubernetes clusters that run project environments. Each one runs the Launchpad cluster agent, which reports what is deployed and whether it is healthy."
        actions={
          load.state === "ready" &&
          load.data !== "unavailable" && (
            <button type="button" className="button button-primary" onClick={() => setDialog({ kind: "add" })}>
              Register cluster
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="clusters" />}
      {load.state === "error" && <LoadError what="Clusters" error={load.error} onRetry={reload} />}
      {load.state === "ready" && load.data === "unavailable" && (
        <section className="panel">
          <EmptyState title="Cluster registration is not available on this server yet">It arrives with the cluster status update.</EmptyState>
        </section>
      )}
      {load.state === "ready" && load.data !== "unavailable" && (
        <section className="panel flush">
          {load.data.length === 0 ? (
            <EmptyState
              title="No clusters yet"
              action={
                <button type="button" className="button" onClick={() => setDialog({ kind: "add" })}>
                  Register cluster
                </button>
              }
            >
              Register your RKE2 cluster, install the agent with its token, then place project environments on it from each project page.
            </EmptyState>
          ) : (
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Cluster</th>
                    <th>Base domain</th>
                    <th>Agent</th>
                    <th>Last report</th>
                    <th>Status</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {load.data.map((c) => {
                    const state = clusterState(c);
                    return (
                      <tr key={c.name}>
                        <td>
                          <span className="mono strong">{c.name}</span>
                          {c.ingressClassName && <div className="hint">Ingress class {c.ingressClassName}</div>}
                        </td>
                        <td className="mono muted">{c.baseDomain}</td>
                        <td className="mono muted">{c.agentVersion ?? "None yet"}</td>
                        <td className="muted nowrap">{c.lastReportAt ? formatDateTime(c.lastReportAt) : "Never"}</td>
                        <td>
                          <Badge tone={state.tone}>{state.label}</Badge>
                        </td>
                        <td className="actions">
                          <button type="button" className="button button-small" onClick={() => setDialog({ kind: "rotate", cluster: c.name })}>
                            Rotate token
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {dialog?.kind === "add" && (
        <AddClusterDialog
          onClose={() => setDialog(undefined)}
          onCreated={(cluster, token) => {
            setDialog({ kind: "token", cluster, token });
            reload();
          }}
        />
      )}
      {dialog?.kind === "rotate" && (
        <FormDialog
          title={`Rotate the agent token for ${dialog.cluster}`}
          description="The current token stops working at once. The agent reports nothing until you give it the new token."
          submitLabel="Rotate token"
          danger
          onClose={() => setDialog(undefined)}
          onSubmit={async () => {
            const { token } = await api.rotateClusterToken(dialog.cluster);
            setDialog({ kind: "token", cluster: dialog.cluster, token });
          }}
        >
          {null}
        </FormDialog>
      )}
      {dialog?.kind === "token" && <TokenNotice cluster={dialog.cluster} token={dialog.token} onClose={() => setDialog(undefined)} />}
    </main>
  );
}
