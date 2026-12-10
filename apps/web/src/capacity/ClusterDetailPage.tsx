import { useState } from "react";
import { CopyButton } from "../connect/CopyButton.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { Badge, EmptyState, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { AlertTable } from "./AlertsPage.js";
import {
  type CapacityView,
  type ClusterCapacityDetail,
  type ComponentsView,
  type OperatorStatus,
  capacityApi,
  formatAmount,
  formatBytes,
  percent,
  storageUsage,
} from "./capacity.js";
import { TrendChart } from "./TrendChart.js";
import { FleetPanel } from "../settings/FleetPanel.js";
import { AgentPanel } from "../settings/AgentPanel.js";
import { NetworkPanel } from "../settings/NetworkPanel.js";
import { TlsPanel } from "../settings/TlsPanel.js";
import { PercentBadge, UsageMeter } from "./UsageMeter.js";

const TABS = [
  ["overview", "Overview"],
  ["pools", "Node pools"],
  ["storage", "Storage"],
  ["trends", "Trends"],
  ["components", "Components"],
  ["alerts", "Alerts"],
  ["fleet", "Fleet"],
  ["network", "Network"],
  ["agent", "Agent"],
] as const;
type Tab = (typeof TABS)[number][0];

const REASONS: Record<string, string> = {
  "insufficient-cpu": "Not enough CPU",
  "insufficient-memory": "Not enough memory",
  "insufficient-pods": "Pod limit reached",
  "pvc-unbound": "Volume not bound",
  "node-affinity": "No node matches affinity",
  taints: "Node taints",
  other: "Other",
};

function level(d: ClusterCapacityDetail, metric: string) {
  const t = d.thresholds[metric];
  return { warning: t?.warning ?? 80, critical: t?.critical ?? 90 };
}

function Overview({ d, cap }: { d: ClusterCapacityDetail; cap: CapacityView }) {
  const cpu = level(d, "capacity.cpu_requested_pct");
  const mem = level(d, "capacity.memory_requested_pct");
  const extended = Object.keys(cap.totals).filter((r) => !["cpu", "memory", "pods", "ephemeral-storage"].includes(r));
  return (
    <div className="stack">
      <section className="panel">
        <div className="spend-stats">
          <div>
            <span className="label">CPU</span>
            <UsageMeter resource="cpu" figures={cap.totals.cpu} warning={cpu.warning} critical={cpu.critical} />
          </div>
          <div>
            <span className="label">Memory</span>
            <UsageMeter resource="memory" figures={cap.totals.memory} warning={mem.warning} critical={mem.critical} />
          </div>
          <div>
            <span className="label">Pods</span>
            <UsageMeter resource="pods" figures={cap.totals.pods} warning={85} critical={95} />
          </div>
          {extended.map((r) => (
            <div key={r}>
              <span className="label mono">{r}</span>
              <UsageMeter resource={r} figures={cap.totals[r]} warning={90} critical={100} />
            </div>
          ))}
        </div>
      </section>
      <section className="panel">
        <h2>Pending pods</h2>
        {cap.pending.total === 0 ? (
          <p className="muted">Nothing is waiting to be scheduled.</p>
        ) : (
          <div className="two-col">
            <dl className="definitions">
              {Object.entries(cap.pending.byReason).map(([reason, n]) => (
                <div key={reason}>
                  <dt>{REASONS[reason] ?? reason}</dt>
                  <dd>{n}</dd>
                </div>
              ))}
            </dl>
            <dl className="definitions">
              {Object.entries(cap.pending.byNamespace).map(([ns, n]) => (
                <div key={ns}>
                  <dt className="mono">{ns}</dt>
                  <dd>{n}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </section>
      {cap.quota.length > 0 && (
        <section className="panel flush">
          <div className="table-scroll">
            <table className="table">
              <caption className="visually-hidden">Environment quotas by tier</caption>
              <thead>
                <tr>
                  <th>Tier</th>
                  <th>Environments</th>
                  <th>Asleep</th>
                  <th>CPU quota</th>
                  <th>Memory quota</th>
                  <th>Share of allocatable CPU</th>
                </tr>
              </thead>
              <tbody>
                {cap.quota.map((q) => (
                  <tr key={q.tier}>
                    <td>{q.tier}</td>
                    <td>{q.environments}</td>
                    <td>{q.asleep}</td>
                    <td>{formatAmount("cpu", q.hard.cpu ?? 0)}</td>
                    <td>{formatBytes(q.hard.memory ?? 0)}</td>
                    <td>
                      <PercentBadge pct={percent(q.hard.cpu, cap.totals.cpu?.allocatable ?? 0)} warning={150} critical={200} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {cap.warnings?.length ? (
        <section className="panel panel-attention">
          <h2>Collection notes</h2>
          <ul className="issue-list">
            {cap.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Pools({ d, cap }: { d: ClusterCapacityDetail; cap: CapacityView }) {
  const cpu = level(d, "capacity.cpu_requested_pct");
  const mem = level(d, "capacity.memory_requested_pct");
  return (
    <div className="stack">
      <section className="panel flush">
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Pool</th>
                <th>Nodes</th>
                <th>CPU</th>
                <th>Memory</th>
                <th>Largest node</th>
              </tr>
            </thead>
            <tbody>
              {cap.pools.map((p) => (
                <tr key={p.name}>
                  <td className="mono strong">{p.name}</td>
                  <td>
                    {p.readyNodes} of {p.nodes} ready
                    {p.cordonedNodes > 0 && <div className="hint">{p.cordonedNodes} cordoned</div>}
                  </td>
                  <td>
                    <UsageMeter resource="cpu" figures={p.resources.cpu} warning={cpu.warning} critical={cpu.critical} />
                  </td>
                  <td>
                    <UsageMeter resource="memory" figures={p.resources.memory} warning={mem.warning} critical={mem.critical} />
                  </td>
                  <td className="hint nowrap">
                    {formatAmount("cpu", p.largestNode.cpu ?? 0)}, {formatBytes(p.largestNode.memory ?? 0)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <p className="hint">Nodes are grouped by the {cap.poolLabel} label. Only ready, schedulable nodes count toward allocatable.</p>
      {cap.nodes.length > 0 && (
        <section className="panel flush">
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Node</th>
                  <th>Pool</th>
                  <th>State</th>
                  <th>CPU</th>
                  <th>Memory</th>
                  <th>Pods</th>
                  <th>Kubelet</th>
                </tr>
              </thead>
              <tbody>
                {cap.nodes.map((n) => (
                  <tr key={n.name}>
                    <td className="mono">{n.name}</td>
                    <td className="mono muted">{n.pool}</td>
                    <td>
                      {!n.ready ? <Badge tone="error">Not ready</Badge> : !n.schedulable ? <Badge tone="warn">Cordoned</Badge> : <Badge tone="ok">Ready</Badge>}
                      {n.pressure.length > 0 && <div className="hint">{n.pressure.join(", ")}</div>}
                    </td>
                    <td>
                      <UsageMeter resource="cpu" figures={n.resources.cpu} compact />
                    </td>
                    <td>
                      <UsageMeter resource="memory" figures={n.resources.memory} compact />
                    </td>
                    <td>{n.pods}</td>
                    <td className="mono hint">{n.kubeletVersion}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {cap.nodesTruncated && <p className="hint">Showing the first {cap.nodes.length} nodes.</p>}
        </section>
      )}
    </div>
  );
}

function Storage({ cap }: { cap: CapacityView }) {
  if (cap.storageClasses.length === 0) return <EmptyState title="No storage classes reported" />;
  return (
    <section className="panel flush">
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Storage class</th>
              <th>Claims</th>
              <th>Requested</th>
              <th>Capacity</th>
              <th>Used</th>
            </tr>
          </thead>
          <tbody>
            {cap.storageClasses.map((sc) => {
              const u = storageUsage(sc);
              return (
                <tr key={sc.name}>
                  <td>
                    <span className="mono strong">{sc.name}</span> {sc.default && <Badge tone="accent">Default</Badge>}
                    <div className="hint mono">{sc.provisioner}</div>
                  </td>
                  <td>
                    {sc.claims}
                    {sc.pendingClaims > 0 && <div className="hint">{sc.pendingClaims} pending</div>}
                  </td>
                  <td>
                    {formatBytes(sc.requested)} <PercentBadge pct={u.pct} warning={75} critical={90} />
                  </td>
                  <td>
                    {u.total !== undefined ? formatBytes(u.total) : <span className="muted">Unknown</span>}
                    {sc.backendSource && <div className="hint">from {sc.backendSource}</div>}
                  </td>
                  <td>{sc.used !== undefined ? formatBytes(sc.used) : <span className="muted">n/a</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Capacity comes from the storage backend (Longhorn) or CSIStorageCapacity. Classes that report neither show requests only. Volume use needs
        Prometheus kubelet volume stats.
      </p>
    </section>
  );
}

function Trends({ cluster }: { cluster: string }) {
  const [days, setDays] = useState(30);
  const [load, reload] = useLoad(() => capacityApi.history(cluster, days), [cluster, days]);
  return (
    <div className="stack">
      <div className="segmented-links" role="group" aria-label="Range">
        {[7, 30, 90].map((n) => (
          <button key={n} type="button" className="button button-small" aria-current={days === n ? "page" : undefined} onClick={() => setDays(n)}>
            {n} days
          </button>
        ))}
      </div>
      {load.state === "loading" && <Loading what="trends" />}
      {load.state === "error" && <LoadError what="Trends" error={load.error} onRetry={reload} />}
      {load.state === "ready" &&
        (load.data.series.length === 0 ? (
          <EmptyState title="No trend data yet">Samples are kept hourly for 14 days and daily for 13 months.</EmptyState>
        ) : (
          load.data.series
            .filter((s) => s.resource === "cpu" || s.resource === "memory" || s.resource === "storage")
            .map((s) => {
              const title = `${s.subject === "cluster" ? "Cluster" : s.subject.replace(/^pool:/, "Pool ").replace(/^storage:/, "Storage class ")} ${s.resource}`;
              return (
                <section className="panel" key={`${s.subject}|${s.resource}`}>
                  <h2>{title}</h2>
                  <TrendChart series={s} title={title} />
                </section>
              );
            })
        ))}
    </div>
  );
}

function Operators({ operators }: { operators: OperatorStatus[] | null | undefined }) {
  if (!operators) return null;
  const missing = operators.filter((o) => !o.installed);
  return (
    <section className={`panel stack-tight${missing.length ? " panel-attention" : ""}`} aria-labelledby="operators-title">
      <h2 id="operators-title">Operators for the service catalog</h2>
      <p className="hint">
        Deploys that need a missing operator are refused with these commands, so nothing is committed that cannot start.
        {missing.length ? "" : " Every catalog operator is installed."}
      </p>
      <ul className="plain-list operator-list">
        {operators.map((o) => (
          <li key={o.apiVersion}>
            <div className="section-head">
              <span>
                <strong>{o.name}</strong> <span className="hint">for {o.usedFor}</span>
                <div className="hint mono">{o.apiVersion}</div>
              </span>
              {o.installed ? <Badge tone="ok">Installed</Badge> : <Badge tone="warn">Not installed</Badge>}
            </div>
            {!o.installed && (
              <figure className="code-block">
                <figcaption>
                  <span>Install with Helm</span>
                  <CopyButton text={o.install} />
                </figcaption>
                <pre className="mono">{o.install}</pre>
              </figure>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Components({ comps, operators }: { comps: ComponentsView | null; operators?: OperatorStatus[] | null | undefined }) {
  if (!comps) return <EmptyState title="No component report yet">Agents from this release report platform components.</EmptyState>;
  return (
    <div className="stack">
      <Operators operators={operators} />
      <section className="panel flush">
        <p className="hint" style={{ padding: "var(--lp-space-3) var(--lp-space-4) 0" }}>
          Kubernetes <span className="mono">{comps.kubernetesVersion}</span>
          {comps.distribution && ` on ${comps.distribution}`}, reported {formatDateTime(comps.observedAt)}.
        </p>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Component</th>
                <th>State</th>
                <th>Version</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {comps.components.map((c) => (
                <tr key={c.name}>
                  <td>
                    <span className="mono strong">{c.name}</span>
                    {c.namespace && <div className="hint mono">{c.namespace}</div>}
                  </td>
                  <td>{!c.installed ? <Badge tone="neutral">Not installed</Badge> : c.ready ? <Badge tone="ok">Ready</Badge> : <Badge tone="error">Not ready</Badge>}</td>
                  <td className="mono">{c.version ?? <span className="muted">n/a</span>}</td>
                  <td className="hint">{c.message ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

export function ClusterDetailPage({ name }: { name: string }) {
  const initial = new URLSearchParams(window.location.search).get("tab");
  const [tab, setTab] = useState<Tab>(TABS.some(([k]) => k === initial) ? (initial as Tab) : "overview");
  const [load, reload] = useLoad(() => capacityApi.detail(name), [name]);

  return (
    <main className="shell-main">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/admin/clusters">Clusters</Link>
      </nav>
      <PageHeader
        eyebrow="Cluster"
        title={name}
        lead={
          load.state === "ready"
            ? `Agent ${load.data.agent.version ?? "not reporting"}${load.data.agent.lastReportAt ? `, last report ${formatDateTime(load.data.agent.lastReportAt)}` : ""}. Capacity ${load.data.capacityObservedAt ? `from ${formatDateTime(load.data.capacityObservedAt)}` : "not reported yet"}.`
            : undefined
        }
        actions={
          load.state === "ready" && (
            <>
              {load.data.agent.silent && <Badge tone="warn">Agent silent: data may be stale</Badge>}{" "}
              {load.data.agent.compatibility === "outdated" && (
                <button type="button" className="button button-small" onClick={() => setTab("agent")}>
                  Upgrade the agent
                </button>
              )}
            </>
          )
        }
      />
      <div className="tabs" role="tablist" aria-label="Cluster views">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" className="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
            {label}
            {key === "alerts" && load.state === "ready" && load.data.openAlerts.length > 0 && ` (${load.data.openAlerts.length})`}
          </button>
        ))}
      </div>
      {load.state === "loading" && <Loading what="cluster capacity" />}
      {load.state === "error" && <LoadError what="Cluster capacity" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <div role="tabpanel">
          {tab === "trends" && <Trends cluster={name} />}
          {tab === "fleet" && <FleetPanel cluster={name} />}
          {tab === "network" && (
            <div className="stack">
              <NetworkPanel cluster={name} />
              <TlsPanel cluster={name} />
            </div>
          )}
          {tab === "agent" && <AgentPanel cluster={name} onChanged={reload} />}
          {tab === "components" && <Components comps={load.data.components} operators={load.data.operators} />}
          {tab === "alerts" &&
            (load.data.openAlerts.length ? <AlertTable items={load.data.openAlerts} onChanged={reload} /> : <EmptyState title="No open alerts on this cluster" />)}
          {(tab === "overview" || tab === "pools" || tab === "storage") &&
            (load.data.capacity ? (
              tab === "overview" ? (
                <Overview d={load.data} cap={load.data.capacity} />
              ) : tab === "pools" ? (
                <Pools d={load.data} cap={load.data.capacity} />
              ) : (
                <Storage cap={load.data.capacity} />
              )
            ) : (
              <EmptyState title="No capacity report yet">
                The cluster agent sends capacity every five minutes. Agents older than this release need upgrading, and the agent needs the read
                permissions in deploy/cluster-agent/rbac.yaml.
              </EmptyState>
            ))}
        </div>
      )}
    </main>
  );
}
