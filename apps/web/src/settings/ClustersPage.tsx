import { useState } from "react";
import { ApiError, api, type Cluster, costApi } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { navigate } from "../lib/router.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, type Tone, useLoad } from "../lib/ui.js";

import { CommandBlock } from "./ClusterWizard.js";
import { rotateCommands } from "./clusterInstall.js";

const STALE_AFTER_MS = 5 * 60 * 1000;

/** Connected when the agent reported in the last five minutes. */
export function clusterState(cluster: Pick<Cluster, "lastReportAt">, now = Date.now()): { label: string; tone: Tone } {
  if (!cluster.lastReportAt) return { label: "Waiting for agent", tone: "neutral" };
  if (now - new Date(cluster.lastReportAt).getTime() > STALE_AFTER_MS) return { label: "Agent silent", tone: "warn" };
  return { label: "Connected", tone: "ok" };
}

function TokenNotice({ cluster, token, onClose }: { cluster: string; token: string; onClose: () => void }) {
  return (
    <FormDialog
      title={`New agent token for ${cluster}`}
      description="Copy it now. Launchpad keeps only a hash, so it cannot be shown again. The old token has stopped working."
      submitLabel="Done"
      onClose={onClose}
      onSubmit={async () => onClose()}
    >
      <CommandBlock command={rotateCommands(token)} />
      <p className="hint">Run this with kubectl pointed at {cluster}. The agent restarts with the new token and reports again within a minute.</p>
    </FormDialog>
  );
}

type Dialog =
  | { kind: "token"; cluster: string; token: string }
  | { kind: "rotate"; cluster: string }
  | { kind: "opencost"; cluster: string; url: string };

/** Where the API reads this cluster's costs. Empty clears it. */
function OpencostDialog(props: { cluster: string; url: string; onClose: () => void; onDone: () => void }) {
  const [url, setUrl] = useState(props.url);
  return (
    <FormDialog
      title={`OpenCost for ${props.cluster}`}
      description="The API reads daily cost per namespace from this OpenCost API and attributes it to project environments placed on this cluster. See docs/costs.md for installing OpenCost."
      submitLabel="Save"
      onClose={props.onClose}
      onSubmit={async () => {
        await costApi.setOpencostUrl(props.cluster, url.trim() || null);
        props.onDone();
      }}
    >
      <Field label="OpenCost API URL" htmlFor="opencost-url" hint="Reachable from the Launchpad API, for example http://opencost.example.internal:9003. Leave empty to stop collecting.">
        <input id="opencost-url" type="url" className="mono" value={url} onChange={(e) => setUrl(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

export function ClustersPage() {
  const [version, setVersion] = useState<string | undefined>();
  const [load, reload] = useLoad(() =>
    api.clusters().then(
      (r) => {
        setVersion(r.controlPlaneVersion);
        return r.items;
      },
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
        lead={`Kubernetes clusters that run project environments. Each one runs the Launchpad cluster agent, which reports what is deployed and whether it is healthy.${version ? ` This is Launchpad ${version}; agents should run the same minor version or one behind.` : ""}`}
        actions={
          load.state === "ready" &&
          load.data !== "unavailable" && (
            <button type="button" className="button button-primary" onClick={() => navigate("/admin/clusters/new")}>
              Add a cluster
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
                <button type="button" className="button" onClick={() => navigate("/admin/clusters/new")}>
                  Add a cluster
                </button>
              }
            >
              Add a GKE, EKS, AKS, RKE2 or other Kubernetes cluster. A guide walks you through installing the agent, then you place project environments on it from each project page.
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
                    <th>Costs</th>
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
                        <td>
                          <span className="mono muted">{c.agentVersion ?? "None yet"}</span>
                          {c.agentCompatibility === "outdated" && (
                            <div>
                              <Badge tone="warn">Upgrade the agent</Badge>
                            </div>
                          )}
                          {c.agentCompatibility === "ahead" && (
                            <div>
                              <Badge tone="warn">Newer than Launchpad</Badge>
                            </div>
                          )}
                        </td>
                        <td className="muted nowrap">{c.lastReportAt ? formatDateTime(c.lastReportAt) : "Never"}</td>
                        <td>
                          <Badge tone={state.tone}>{state.label}</Badge>
                        </td>
                        <td className="muted">{c.opencostUrl ? <span className="mono">{c.opencostUrl}</span> : "Not collected"}</td>
                        <td className="actions">
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() => setDialog({ kind: "opencost", cluster: c.name, url: c.opencostUrl ?? "" })}
                          >
                            OpenCost
                          </button>{" "}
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
      {dialog?.kind === "opencost" && (
        <OpencostDialog
          cluster={dialog.cluster}
          url={dialog.url}
          onClose={() => setDialog(undefined)}
          onDone={() => {
            setDialog(undefined);
            reload();
          }}
        />
      )}
      {dialog?.kind === "token" && <TokenNotice cluster={dialog.cluster} token={dialog.token} onClose={() => setDialog(undefined)} />}
    </main>
  );
}
