import { ALERT_METRICS, RECOMMENDED_ALERT_THRESHOLDS } from "@launchpad/core";
import { useEffect, useState } from "react";
import { api, type Cluster } from "../api.js";
import { useSession } from "../lib/session.js";
import { ErrorMessage } from "../StatusMessage.js";
import { Badge, LoadError, Loading, PageHeader, describeError, useLoad } from "../lib/ui.js";
import { type CapacityPolicy, type ThresholdView, capacityApi, metricLabel, metricUnit } from "./capacity.js";

type Row = ThresholdView & { key: string };

function PolicyPanel() {
  const admin = useSession().isPlatformAdmin;
  const [load, reload] = useLoad(() => capacityApi.policy());
  const [draft, setDraft] = useState<CapacityPolicy | undefined>();
  const [msg, setMsg] = useState<string | undefined>();
  useEffect(() => {
    if (load.state === "ready") setDraft(load.data);
  }, [load]);
  if (load.state === "loading") return <Loading what="placement policy" />;
  if (load.state === "error") return <LoadError what="Placement policy" error={load.error} onRetry={reload} />;
  if (!draft) return null;
  return (
    <section className="panel">
      <h2>Placement</h2>
      <p className="hint">
        Before an environment is placed or deployed, Launchpad checks that its requests fit the cluster below the critical level. Upgraded installs
        start in warn mode.
      </p>
      <fieldset className="segmented" disabled={!admin}>
        <legend>When an environment does not fit</legend>
        <label>
          <input type="radio" name="placement" checked={draft.placement === "refuse"} onChange={() => setDraft({ ...draft, placement: "refuse" })} />
          Refuse, unless a platform admin overrides with a reason
        </label>
        <label>
          <input type="radio" name="placement" checked={draft.placement === "warn"} onChange={() => setDraft({ ...draft, placement: "warn" })} />
          Warn and allow
        </label>
      </fieldset>
      <div className="check-group">
        <label className="check">
          <input type="checkbox" disabled={!admin} checked={draft.devSelfOverride} onChange={(e) => setDraft({ ...draft, devSelfOverride: e.target.checked })} />
          Project maintainers may override refusals in dev
        </label>
        <label className="check">
          <input type="checkbox" disabled={!admin} checked={draft.nPlusOne} onChange={(e) => setDraft({ ...draft, nPlusOne: e.target.checked })} />
          Keep room to lose the largest node in each pool (N+1)
        </label>
      </div>
      {admin && (
        <div className="row">
          <button
            type="button"
            className="button button-primary"
            onClick={() =>
              void capacityApi.setPolicy(draft).then(
                () => setMsg("Saved."),
                (e: unknown) => setMsg(describeError(e)),
              )
            }
          >
            Save placement policy
          </button>
          {msg && <span className="hint" role="status">{msg}</span>}
        </div>
      )}
    </section>
  );
}

function ThresholdsPanel({ clusters }: { clusters: Cluster[] }) {
  const [scope, setScope] = useState("company");
  const path = scope === "company" ? "/api/v1/alert-thresholds/company" : `/api/v1/clusters/${encodeURIComponent(scope)}/alert-thresholds`;
  const [load, reload] = useLoad(() => capacityApi.thresholds(path), [path]);
  const [rows, setRows] = useState<Row[]>([]);
  const [msg, setMsg] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (load.state !== "ready") return;
    const layer = load.data.layer ?? {};
    setRows(
      Object.values(ALERT_METRICS).map((m) => {
        const own = layer[m.key];
        const eff = load.data.effective[m.key] ?? RECOMMENDED_ALERT_THRESHOLDS[m.key];
        return { key: m.key, ...(own ?? eff!), setBy: own ? scope : ((eff as ThresholdView | undefined)?.setBy ?? "recommended") };
      }),
    );
    setMsg(undefined);
    setError(undefined);
  }, [load, scope]);

  function update(key: string, change: Partial<ThresholdView>) {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...change, setBy: scope } : r)));
  }

  async function save() {
    setError(undefined);
    const layer = Object.fromEntries(
      rows
        .filter((r) => r.setBy === scope)
        .map((r) => [r.key, { enabled: r.enabled, warning: r.warning, critical: r.critical, forMinutes: r.forMinutes, overridable: r.overridable }]),
    );
    try {
      await capacityApi.setThresholds(path, layer as Record<string, ThresholdView>);
      setMsg("Saved.");
      reload();
    } catch (e) {
      setError(describeError(e));
    }
  }

  const num = (v: string) => (v.trim() === "" ? null : Number(v));

  return (
    <section className="panel">
      <div className="section-head">
        <h2>Alert thresholds</h2>
        <select className="input" aria-label="Scope" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="company">Company default</option>
          {clusters.map((c) => (
            <option key={c.name} value={c.name}>
              Cluster {c.name}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">
        The company sets defaults; a cluster may adjust any of them. Teams and projects may only tighten values the company did not mark as fixed.
        An alert fires after the value stays past the level for the given minutes, and clears 5 points below it after 10 minutes.
      </p>
      {load.state === "loading" && <Loading what="thresholds" />}
      {load.state === "error" && <LoadError what="Thresholds" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <>
          <div className="table-scroll">
            <table className="table threshold-table">
              <thead>
                <tr>
                  <th>Metric</th>
                  <th>On</th>
                  <th>Warning</th>
                  <th>Critical</th>
                  <th>For (min)</th>
                  {scope === "company" && <th>Lower levels may loosen</th>}
                  <th>Set by</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const unit = metricUnit(r.key);
                  const label = metricLabel(r.key);
                  return (
                    <tr key={r.key}>
                      <td>
                        {label}
                        <div className="hint mono">{r.key}</div>
                      </td>
                      <td>
                        <input type="checkbox" aria-label={`${label} enabled`} checked={r.enabled} onChange={(e) => update(r.key, { enabled: e.target.checked })} />
                      </td>
                      <td>
                        <input className="input" type="number" aria-label={`${label} warning ${unit}`} value={r.warning ?? ""} onChange={(e) => update(r.key, { warning: num(e.target.value) })} />
                      </td>
                      <td>
                        <input className="input" type="number" aria-label={`${label} critical ${unit}`} value={r.critical ?? ""} onChange={(e) => update(r.key, { critical: num(e.target.value) })} />
                      </td>
                      <td>
                        <input className="input" type="number" min={0} aria-label={`${label} for minutes`} value={r.forMinutes} onChange={(e) => update(r.key, { forMinutes: Number(e.target.value) || 0 })} />
                      </td>
                      {scope === "company" && (
                        <td>
                          <input type="checkbox" aria-label={`${label} overridable`} checked={r.overridable} onChange={(e) => update(r.key, { overridable: e.target.checked })} />
                        </td>
                      )}
                      <td>
                        <Badge tone={r.setBy === scope ? "accent" : "neutral"}>{r.setBy}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {error && <ErrorMessage title={error} />}
          <div className="row">
            <button type="button" className="button button-primary" onClick={() => void save()}>
              Save thresholds
            </button>
            {load.data.layer && (
              <button type="button" className="button" onClick={() => void capacityApi.clearThresholds(path).then(reload, (e: unknown) => setError(describeError(e)))}>
                {scope === "company" ? "Reset to recommended" : "Use company defaults"}
              </button>
            )}
            {msg && <span className="hint" role="status">{msg}</span>}
          </div>
        </>
      )}
    </section>
  );
}

export function AlertSettingsPage() {
  const [load, reload] = useLoad(() => api.clusters());
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Capacity and alerts"
        lead="How full clusters may get, when Launchpad refuses a placement, and when it raises alerts. Where alerts are sent is under Notifications."
      />
      <div className="stack">
        <PolicyPanel />
        {load.state === "loading" && <Loading what="clusters" />}
        {load.state === "error" && <LoadError what="Clusters" error={load.error} onRetry={reload} />}
        {load.state === "ready" && <ThresholdsPanel clusters={load.data.items} />}
      </div>
    </main>
  );
}
