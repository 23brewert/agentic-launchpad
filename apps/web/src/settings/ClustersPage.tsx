import { compareReleaseVersions } from "@launchpad/core";
import { useState } from "react";
import { ApiError, api, type Cluster, costApi } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link, navigate } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { storageUsage } from "../capacity/capacity.js";
import { PercentBadge, UsageMeter } from "../capacity/UsageMeter.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, type Tone, useLoad } from "../lib/ui.js";

import { CommandBlock } from "./ClusterWizard.js";
import { rotateCommands } from "./clusterInstall.js";
import { parseTraits, priceText } from "./placement.js";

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
  | { kind: "opencost"; cluster: string; url: string }
  | { kind: "placement"; cluster: Cluster };

/** This cluster's prices and traits, for cost-aware placement and placement.requires. */
function PlacementDialog(props: { cluster: Cluster; onClose: () => void; onDone: () => void }) {
  const rates = props.cluster.costRates;
  const [own, setOwn] = useState(!!rates);
  const [cpu, setCpu] = useState(priceText(rates?.cpuCoreHour));
  const [memory, setMemory] = useState(priceText(rates?.memoryGiBHour));
  const [storage, setStorage] = useState(priceText(rates?.storageGiBMonth));
  const [traitText, setTraitText] = useState((props.cluster.traits ?? []).join(", "));
  const { traits, invalid } = parseTraits(traitText);
  const prices = [cpu, memory, storage].map((v) => Number(v));
  const pricesValid = !own || prices.every((n, i) => [cpu, memory, storage][i]!.trim() !== "" && Number.isFinite(n) && n >= 0);
  return (
    <FormDialog
      title={`Prices and traits for ${props.cluster.name}`}
      description="Placement checks price every cluster and recommend the cheapest one with room. Apps that set placement.requires in launchpad.yaml only deploy to clusters with all of those traits."
      submitLabel="Save"
      onClose={props.onClose}
      onSubmit={async () => {
        if (invalid.length) throw new Error(`Traits use lower-case letters, digits and dashes: ${invalid.join(", ")}`);
        if (!pricesValid) throw new Error("Enter all three prices as numbers, or use the company's estimate rates.");
        await costApi.setClusterPlacement(props.cluster.name, {
          costRates: own ? { cpuCoreHour: prices[0]!, memoryGiBHour: prices[1]!, storageGiBMonth: prices[2]! } : null,
          traits: traits.length ? traits : null,
        });
        props.onDone();
      }}
    >
      <Field label="Traits" htmlFor="cluster-traits" hint="Comma separated, for example region-eu, gpu, pci. Lower case.">
        <input id="cluster-traits" className="mono" value={traitText} onChange={(e) => setTraitText(e.target.value)} aria-invalid={invalid.length > 0} />
      </Field>
      {invalid.length > 0 && <p className="hint error-text">Not valid: {invalid.join(", ")}</p>}
      <label className="check">
        <input type="checkbox" checked={own} onChange={(e) => setOwn(e.target.checked)} /> This cluster has its own prices
      </label>
      {!own && <p className="hint">Uses the company's estimate rates (Spend &gt; Estimate rates).</p>}
      {own && (
        <div className="row">
          <Field label="CPU core per hour" htmlFor="rate-cpu">
            <input id="rate-cpu" inputMode="decimal" className="mono" value={cpu} onChange={(e) => setCpu(e.target.value)} />
          </Field>
          <Field label="Memory GiB per hour" htmlFor="rate-memory">
            <input id="rate-memory" inputMode="decimal" className="mono" value={memory} onChange={(e) => setMemory(e.target.value)} />
          </Field>
          <Field label="Storage GiB per month" htmlFor="rate-storage">
            <input id="rate-storage" inputMode="decimal" className="mono" value={storage} onChange={(e) => setStorage(e.target.value)} />
          </Field>
        </div>
      )}
    </FormDialog>
  );
}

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
  const admin = useSession().isPlatformAdmin;

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Clusters"
        lead={`Kubernetes clusters that run project environments. Each one runs the Launchpad cluster agent, which reports what is deployed and whether it is healthy.${version ? ` This is Launchpad ${version}; agents should run the same minor version or one behind.` : ""}`}
        actions={
          admin &&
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
                    <th>Agent</th>
                    <th>Status</th>
                    <th>CPU</th>
                    <th>Memory</th>
                    <th>Storage</th>
                    <th>Components</th>
                    <th>Alerts</th>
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
                          <Link to={`/admin/clusters/${encodeURIComponent(c.name)}`} className="mono strong-link">
                            {c.name}
                          </Link>
                          <div className="hint mono">{c.baseDomain}</div>
                          {c.ingressClassName && <div className="hint">Ingress class {c.ingressClassName}</div>}
                        </td>
                        <td>
                          <span className="mono muted">{c.agentVersion ?? "None yet"}</span>
                          {c.agentCompatibility === "outdated" && (
                            <div>
                              <Badge tone="warn">Upgrade the agent</Badge>
                            </div>
                          )}
                          {admin && version && compareReleaseVersions(c.agentVersion, version) === -1 && (
                            <div>
                              <Link to={`/admin/clusters/${encodeURIComponent(c.name)}?tab=agent`}>Upgrade to {version}</Link>
                            </div>
                          )}
                          {c.agentCompatibility === "ahead" && (
                            <div>
                              <Badge tone="warn">Newer than Launchpad</Badge>
                            </div>
                          )}
                        </td>
                        <td>
                          <Badge tone={state.tone}>{state.label}</Badge>
                          <div className="hint nowrap">{c.lastReportAt ? formatDateTime(c.lastReportAt) : "Never reported"}</div>
                        </td>
                        <td>{c.capacity ? <UsageMeter resource="cpu" figures={c.capacity.totals.cpu} compact /> : <span className="muted">No data</span>}</td>
                        <td>{c.capacity ? <UsageMeter resource="memory" figures={c.capacity.totals.memory} compact /> : <span className="muted">No data</span>}</td>
                        <td>
                          {c.capacity?.storageClasses.length ? (
                            <ul className="plain-list">
                              {c.capacity.storageClasses.slice(0, 3).map((sc) => (
                                <li key={sc.name} className="nowrap">
                                  <span className="mono hint">{sc.name}</span> <PercentBadge pct={storageUsage(sc).pct} warning={75} />
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <span className="muted">No data</span>
                          )}
                        </td>
                        <td>
                          {c.components ? (
                            <>
                              {c.components.notReady > 0 ? (
                                <Badge tone="error">{c.components.notReady} not ready</Badge>
                              ) : (
                                <Badge tone="ok">{c.components.installed} ready</Badge>
                              )}
                              {c.components.missingOperators && c.components.missingOperators.length > 0 && (
                                <div>
                                  <Link to={`/admin/clusters/${encodeURIComponent(c.name)}?tab=components`}>
                                    <Badge tone="warn">
                                      {c.components.missingOperators.length} operator{c.components.missingOperators.length === 1 ? "" : "s"} missing
                                    </Badge>
                                  </Link>
                                </div>
                              )}
                              {c.components.kubernetesVersion && <div className="hint mono">{c.components.kubernetesVersion}</div>}
                            </>
                          ) : (
                            <span className="muted">No data</span>
                          )}
                        </td>
                        <td>
                          {c.alerts && (c.alerts.critical > 0 || c.alerts.warning > 0) ? (
                            <Link to={`/admin/clusters/${encodeURIComponent(c.name)}?tab=alerts`}>
                              {c.alerts.critical > 0 && <Badge tone="error">{c.alerts.critical} critical</Badge>}{" "}
                              {c.alerts.warning > 0 && <Badge tone="warn">{c.alerts.warning} warning</Badge>}
                            </Link>
                          ) : (
                            <span className="muted">None</span>
                          )}
                        </td>
                        <td className="muted">
                          {c.opencostUrl ? <span className="mono">{c.opencostUrl}</span> : "Not collected"}
                          <div className="hint">{c.costRates ? "Own prices" : "Company prices"}</div>
                          {(c.traits ?? []).length > 0 && (
                            <div className="row">
                              {(c.traits ?? []).map((t) => (
                                <Badge key={t} tone="neutral">
                                  {t}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="actions">
                          {admin && (
                          <>
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() => setDialog({ kind: "opencost", cluster: c.name, url: c.opencostUrl ?? "" })}
                          >
                            OpenCost
                          </button>{" "}
                          <button type="button" className="button button-small" onClick={() => setDialog({ kind: "placement", cluster: c })}>
                            Prices and traits
                          </button>{" "}
                          <button type="button" className="button button-small" onClick={() => setDialog({ kind: "rotate", cluster: c.name })}>
                            Rotate token
                          </button>
                          </>
                          )}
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
      {dialog?.kind === "placement" && (
        <PlacementDialog
          cluster={dialog.cluster}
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
