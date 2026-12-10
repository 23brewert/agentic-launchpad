import { ENVIRONMENT_TIERS, type MapEdge, type MapNode } from "@launchpad/core";
import { useMemo, useState } from "react";
import { api, connectionsApi, type EnvironmentConnectionsView } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { Badge, EmptyState, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { edgeLabel, edgeTone, formatCount, layoutMap, NODE_H, NODE_W, nodeDetail } from "./layout.js";

type Ready = Extract<EnvironmentConnectionsView, { available: true }>;

const CATEGORY_LABELS: Record<MapEdge["traffic"]["category"], string> = {
  web: "Web and APIs",
  database: "Databases and storage",
  messaging: "Messaging",
  infrastructure: "Infrastructure (DNS, NTP, Kubernetes)",
  remote_admin: "Remote administration",
  mail: "Mail",
  directory: "Directory",
  other: "Other",
};

function peerText(n: MapNode | undefined): string {
  if (!n) return "";
  return n.zone === "inside" || n.kind !== "workload" ? n.name : `${n.namespace}/${n.name}`;
}

function Unavailable({ view }: { view: Extract<EnvironmentConnectionsView, { available: false }> }) {
  return (
    <section className="panel">
      {view.reason === "not_reporting" ? (
        <EmptyState title="No report from this environment yet">
          Place the environment on a cluster and deploy it. The cluster agent reports within a minute.
        </EmptyState>
      ) : (
        <EmptyState title="This cluster does not report connections">
          Turn on Hubble Relay in Cilium and set LAUNCHPAD_FLOW_SOURCE=hubble-relay on the cluster agent. See Connection map in docs/runtime.md.
        </EmptyState>
      )}
    </section>
  );
}

function MapView(props: { data: Ready; edges: MapEdge[]; selected?: string; onSelect: (id?: string) => void }) {
  const { data, edges, selected } = props;
  const layout = useMemo(() => {
    const used = new Set(edges.flatMap((e) => [e.from, e.to]));
    return layoutMap(
      data.nodes.filter((n) => used.has(n.id)),
      edges,
    );
  }, [data, edges]);
  const showLabels = edges.length <= 40;
  const touches = (e: MapEdge) => !selected || e.from === selected || e.to === selected;

  return (
    <div className="table-scroll">
      <svg
        className="conn-map"
        width="100%"
        style={{ maxWidth: layout.width, minWidth: Math.min(layout.width, 720) }}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="group"
        aria-label={`Connection map of ${data.namespace}`}
        onClick={() => props.onSelect(undefined)}
      >
        <defs>
          {(["ok", "warn", "error"] as const).map((tone) => (
            <marker key={tone} id={`arrow-${tone}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" className={`conn-arrow conn-${tone}`} />
            </marker>
          ))}
        </defs>
        {layout.columns.map((c) => (
          <text key={c.title} x={c.x} y={22} className="conn-col" textAnchor="middle">
            {c.title}
          </text>
        ))}
        {layout.edges.map((e) => {
          const tone = edgeTone(e);
          return (
            <g key={e.id} className={`conn-edge conn-${tone}${touches(e) ? "" : " conn-dim"}`}>
              <path d={e.path} markerEnd={`url(#arrow-${tone})`} strokeWidth={Math.min(1.5 + Math.log10(1 + e.flows + e.dropped), 4)} strokeDasharray={e.dropped > 0 && e.flows === 0 ? "5 4" : undefined}>
                <title>{`${edgeLabel(e)}: ${formatCount(e.flows)} flows${e.dropped ? `, ${formatCount(e.dropped)} dropped` : ""}`}</title>
              </path>
              {((showLabels && e.labelAlways) || (selected && touches(e))) && (
                <text x={e.labelX} y={e.labelY - 4} textAnchor="middle" className="conn-label">
                  {edgeLabel(e)}
                </text>
              )}
            </g>
          );
        })}
        {layout.nodes.map((n) => {
          const active = selected === n.id;
          const related = !selected || active || layout.edges.some((e) => touches(e) && (e.from === n.id || e.to === n.id));
          return (
            <g
              key={n.id}
              className={`conn-node conn-${n.zone}${active ? " conn-active" : ""}${related ? "" : " conn-dim"}`}
              transform={`translate(${n.x} ${n.y})`}
              role="button"
              tabIndex={0}
              aria-pressed={active}
              aria-label={`${peerText(n)}, ${nodeDetail(n)}${n.flagged ? ", flagged" : ""}`}
              onClick={(ev) => {
                ev.stopPropagation();
                props.onSelect(active ? undefined : n.id);
              }}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  props.onSelect(active ? undefined : n.id);
                }
              }}
            >
              <rect width={NODE_W} height={NODE_H} rx={8} />
              {n.flagged && <circle cx={NODE_W - 12} cy={12} r={4} className="conn-flag-dot" />}
              <text x={12} y={21} className="conn-name">
                {peerText(n).length > 26 ? `${peerText(n).slice(0, 25)}…` : peerText(n)}
              </text>
              <text x={12} y={39} className="conn-detail">
                {nodeDetail(n)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function ConnectionTable({ data, edges }: { data: Ready; edges: MapEdge[] }) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  if (edges.length === 0) return <p className="muted">No connections match.</p>;
  return (
    <div className="table-scroll">
      <table className="table">
        <thead>
          <tr>
            <th>From</th>
            <th className="conn-to">To</th>
            <th>Port</th>
            <th>Traffic</th>
            <th className="num">Flows 24h</th>
            <th className="num">Dropped</th>
            <th>Last seen</th>
            <th className="conn-flags">Flags</th>
          </tr>
        </thead>
        <tbody>
          {edges.map((e) => {
            const to = byId.get(e.to);
            return (
              <tr key={e.id}>
                <td className="mono">{peerText(byId.get(e.from))}</td>
                <td>
                  <span className="mono">{peerText(to)}</span>
                  {to?.kind === "external" && (
                    <div className="hint mono break">{[to.ip, ...(to.names ?? []).filter((x) => x !== to.name)].filter(Boolean).join(", ")}</div>
                  )}
                  {e.dnsQueries && <div className="hint mono break">{e.dnsQueries.join(", ")}</div>}
                </td>
                <td className="mono nowrap">
                  {e.protocol} {e.port || ""}
                </td>
                <td>
                  {e.traffic.label}
                  {e.traffic.guessed && <div className="hint">From the port number</div>}
                  {e.http && (
                    <div className="hint">
                      {formatCount(e.http.requests)} requests{e.http.errors5xx ? `, ${formatCount(e.http.errors5xx)} 5xx` : ""}
                      {e.http.methods?.length ? ` (${e.http.methods.join(", ")})` : ""}
                    </div>
                  )}
                </td>
                <td className="num">{formatCount(e.flows)}</td>
                <td className="num">
                  {!e.dropped ? (
                    "0"
                  ) : e.dropsResolved ? (
                    <span className="muted" title={e.lastDroppedAt ? `Last dropped ${formatDateTime(e.lastDroppedAt)}` : undefined}>
                      {formatCount(e.dropped)}
                      <div className="hint">Allowed since {e.lastDroppedAt ? formatDateTime(e.lastDroppedAt) : "the last drop"}</div>
                    </span>
                  ) : (
                    <span className="error-text" title={e.lastDroppedAt ? `Last dropped ${formatDateTime(e.lastDroppedAt)}` : undefined}>
                      {formatCount(e.dropped)}
                    </span>
                  )}
                </td>
                <td className="muted nowrap">{formatDateTime(e.lastSeenAt)}</td>
                <td>
                  {e.flags.length === 0 ? (
                    <span className="muted">None</span>
                  ) : (
                    <ul className="flag-list">
                      {e.flags.map((f) => (
                        <li key={f.code}>
                          <Badge tone={f.severity === "high" ? "error" : "warn"}>{f.code.replace(/_/g, " ")}</Badge> <span className="hint">{f.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ConnectionMapPage({ projectId, tier }: { projectId: string; /** Environment name, or its level. */ tier: string }) {
  const [load, reload] = useLoad(() => Promise.all([api.project(projectId), connectionsApi.get(projectId, tier)]), [projectId, tier]);
  const [selected, setSelected] = useState<string | undefined>();
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [category, setCategory] = useState<string>("all");

  const project = load.state === "ready" ? load.data[0] : undefined;
  const view = load.state === "ready" ? load.data[1] : undefined;
  const ready = view?.available ? view : undefined;
  const edges = useMemo(
    () => (ready?.edges ?? []).filter((e) => (!flaggedOnly || e.flags.length > 0) && (category === "all" || e.traffic.category === category)),
    [ready, flaggedOnly, category],
  );
  const shown = selected ? edges.filter((e) => e.from === selected || e.to === selected) : edges;
  const selectedNode = ready?.nodes.find((n) => n.id === selected);
  const categories = [...new Set((ready?.edges ?? []).map((e) => e.traffic.category))];

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow={project ? project.name : "Project"}
        title="Connection map"
        lead="What this environment's workloads connect to over the last 24 hours, from Hubble network flows: callers, destinations, ports, traffic types and what network policy dropped."
        actions={
          <Link to={`/projects/${projectId}`} className="button">
            Back to project
          </Link>
        }
      />
      <nav className="segmented-links" aria-label="Environment">
        {(project?.environments.map((e) => ({ name: e.name ?? e.tier, label: e.label ?? e.tier })) ?? ENVIRONMENT_TIERS.map((t) => ({ name: t, label: t }))).map((e) => (
          <Link
            key={e.name}
            to={`/projects/${projectId}/connections/${e.name}`}
            className="button button-small"
            aria-current={e.name === tier ? "page" : undefined}
          >
            {e.label}
          </Link>
        ))}
      </nav>
      {load.state === "loading" && <Loading what="the connection map" />}
      {load.state === "error" && <LoadError what="The connection map" error={load.error} onRetry={reload} />}
      {view && !view.available && <Unavailable view={view} />}
      {ready && (
        <>
          <section className="panel stack-tight">
            <div className="row">
              <Badge tone={ready.live && !ready.stale ? "ok" : "warn"}>{ready.live && !ready.stale ? "Live" : "Stale"}</Badge>
              <span className="muted">
                {ready.summary.connections} connections with {ready.summary.peers} peers ({ready.summary.external} outside the cluster). Covers{" "}
                {ready.coverageHours} of 24 hours. Reported {formatDateTime(ready.observedAt)}.
              </span>
              {ready.summary.dropped > 0 && <Badge tone="error">{ready.summary.dropped} with dropped flows</Badge>}
              {ready.summary.flagged > 0 && <Badge tone="warn">{ready.summary.flagged} flagged</Badge>}
            </div>
            {ready.truncated && <p className="hint">Only the busiest connections and every dropped one are shown; the cluster reported more.</p>}
            <div className="row">
              <label className="check">
                <input type="checkbox" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} />
                Flagged only
              </label>
              <label className="row" htmlFor="conn-category">
                <span>Traffic</span>
                <select id="conn-category" value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="all">All</option>
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY_LABELS[c]}
                    </option>
                  ))}
                </select>
              </label>
              <span className="hint">Select a box to see only its connections.</span>
            </div>
            {edges.length === 0 ? (
              <EmptyState title={ready.edges.length === 0 ? "No connections in the last 24 hours" : "No connections match the filters"} />
            ) : (
              <MapView data={ready} edges={edges} {...(selected ? { selected } : {})} onSelect={setSelected} />
            )}
            <div className="row hint" aria-hidden="true">
              <span className="legend legend-ok">Allowed</span>
              <span className="legend legend-warn">Flagged</span>
              <span className="legend legend-error">Dropped by policy</span>
            </div>
          </section>
          <section className="panel stack-tight" aria-labelledby="conn-table-title">
            <div className="section-head">
              <h2 id="conn-table-title">
                {selectedNode ? `Connections of ${peerText(selectedNode)}` : "All connections"}
              </h2>
              {selectedNode && (
                <button type="button" className="button button-small" onClick={() => setSelected(undefined)}>
                  Show all
                </button>
              )}
            </div>
            {selectedNode?.kind === "external" && (
              <p className="hint">
                {selectedNode.ip && <>Address <span className="mono">{selectedNode.ip}</span>. </>}
                {selectedNode.names?.length ? <>DNS names seen: <span className="mono">{selectedNode.names.join(", ")}</span>.</> : "No DNS name was seen for it."}
              </p>
            )}
            <ConnectionTable data={ready} edges={shown} />
          </section>
        </>
      )}
    </main>
  );
}
