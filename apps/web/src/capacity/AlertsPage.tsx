import { useEffect, useState } from "react";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, describeError, useLoad } from "../lib/ui.js";
import { type AlertView, SEVERITY_TONE, STATE_LABEL, capacityApi, metricLabel, metricUnit } from "./capacity.js";

function value(a: AlertView): string {
  const unit = metricUnit(a.metric);
  const v = Number.isInteger(a.value) ? a.value : Math.round(a.value * 10) / 10;
  return `${v}${unit === "%" ? "%" : unit ? ` ${unit}` : ""}${a.threshold !== null ? ` (threshold ${a.threshold})` : ""}`;
}

function SilenceDialog({ alert, onClose, onDone }: { alert: AlertView; onClose: () => void; onDone: () => void }) {
  const [hours, setHours] = useState("4");
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title="Silence this alert"
      description="No notifications go out while it is silenced. It still shows here. Silences are audited and end on their own."
      submitLabel="Silence"
      onClose={onClose}
      onSubmit={async () => {
        await capacityApi.silence({ alertId: alert.id, reason: reason.trim(), hours: Number(hours) });
        onDone();
      }}
    >
      <Field label="For" htmlFor="silence-hours">
        <select id="silence-hours" className="input" value={hours} onChange={(e) => setHours(e.target.value)}>
          <option value="1">1 hour</option>
          <option value="4">4 hours</option>
          <option value="24">1 day</option>
          <option value="168">7 days</option>
          <option value="720">30 days</option>
        </select>
      </Field>
      <Field label="Reason" htmlFor="silence-reason" hint="For example: nodes are being added on Monday.">
        <input id="silence-reason" className="input" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

/** Alerts with acknowledge and silence actions. Used on the alerts page and the cluster page. */
export function AlertTable({ items, onChanged }: { items: AlertView[]; onChanged: () => void }) {
  const [silencing, setSilencing] = useState<AlertView | undefined>();
  const [error, setError] = useState<string | undefined>();
  return (
    <section className="panel flush">
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Severity</th>
              <th>Alert</th>
              <th>Where</th>
              <th>Value</th>
              <th>Since</th>
              <th>
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id}>
                <td>
                  <Badge tone={SEVERITY_TONE[a.severity]}>{a.severity}</Badge>
                  <div className="hint">
                    {STATE_LABEL[a.state]}
                    {a.silenced && ", silenced"}
                  </div>
                </td>
                <td>
                  <Link to={`/alerts/${a.id}`} className="strong-link">
                    {metricLabel(a.metric)}
                  </Link>
                  <div className="hint">{a.message}</div>
                </td>
                <td className="mono hint">
                  {a.cluster ?? "n/a"}
                  {a.namespace && <div>{a.namespace}</div>}
                </td>
                <td className="nowrap">{value(a)}</td>
                <td className="hint nowrap">{formatDateTime(a.firstSeenAt)}</td>
                <td className="actions nowrap">
                  {a.state === "firing" && (
                    <button
                      type="button"
                      className="button button-small"
                      onClick={() =>
                        void capacityApi.ack(a.id).then(onChanged, (e: unknown) => setError(describeError(e)))
                      }
                    >
                      Acknowledge
                    </button>
                  )}{" "}
                  {a.state !== "resolved" && !a.silenced && (
                    <button type="button" className="button button-small" onClick={() => setSilencing(a)}>
                      Silence
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {silencing && (
        <SilenceDialog
          alert={silencing}
          onClose={() => setSilencing(undefined)}
          onDone={() => {
            setSilencing(undefined);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

export function AlertsPage() {
  const [state, setState] = useState("firing,acknowledged");
  const [load, reload] = useLoad(() => capacityApi.alerts({ state }), [state]);
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Operate"
        title="Alerts"
        lead="Capacity, cluster agent, platform component and environment alerts you can see. Thresholds and where notifications go are set under Admin."
      />
      <div className="segmented-links" role="group" aria-label="Show">
        {[
          ["firing,acknowledged", "Open"],
          ["pending", "Pending"],
          ["resolved", "Resolved"],
        ].map(([value, label]) => (
          <button key={value} type="button" className="button button-small" aria-current={state === value ? "page" : undefined} onClick={() => setState(value!)}>
            {label}
          </button>
        ))}
      </div>
      {load.state === "loading" && <Loading what="alerts" />}
      {load.state === "error" && <LoadError what="Alerts" error={load.error} onRetry={reload} />}
      {load.state === "ready" &&
        (load.data.items.length === 0 ? (
          <section className="panel">
            <EmptyState title={state === "resolved" ? "No resolved alerts" : "Nothing needs attention"} />
          </section>
        ) : (
          <AlertTable items={load.data.items} onChanged={reload} />
        ))}
    </main>
  );
}

/** One alert. Links in Slack and Teams messages land here, with ?action=ack or ?action=silence. */
export function AlertDetailPage({ id }: { id: string }) {
  const [load, reload] = useLoad(() => capacityApi.alert(id), [id]);
  const [action] = useState(() => new URLSearchParams(window.location.search).get("action"));
  const [silencing, setSilencing] = useState(false);
  const [note, setNote] = useState<string | undefined>();

  useEffect(() => {
    if (load.state !== "ready") return;
    if (action === "ack" && load.data.state === "firing") {
      void capacityApi.ack(id).then(
        () => {
          setNote("Acknowledged.");
          reload();
        },
        (e: unknown) => setNote(describeError(e)),
      );
    }
    if (action === "silence" && load.data.state !== "resolved") setSilencing(true);
    // Only once, on arrival.
  }, [load.state]);

  if (load.state === "loading") return <main className="shell-main"><Loading what="the alert" /></main>;
  if (load.state === "error") return <main className="shell-main"><LoadError what="The alert" error={load.error} onRetry={reload} /></main>;
  const a = load.data;
  return (
    <main className="shell-main">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/alerts">Alerts</Link>
      </nav>
      <PageHeader
        eyebrow={`${a.category} alert`}
        title={metricLabel(a.metric)}
        lead={a.message}
        actions={
          <>
            <Badge tone={SEVERITY_TONE[a.severity]}>{a.severity}</Badge> <Badge tone="neutral">{STATE_LABEL[a.state]}</Badge>
          </>
        }
      />
      {note && <p className="hint" role="status">{note}</p>}
      <section className="panel">
        <dl className="definitions">
          <div>
            <dt>Value</dt>
            <dd>{value(a)}</dd>
          </div>
          {a.cluster && (
            <div>
              <dt>Cluster</dt>
              <dd>
                <Link to={`/admin/clusters/${encodeURIComponent(a.cluster)}`}>{a.cluster}</Link>
              </dd>
            </div>
          )}
          {a.projectId && (
            <div>
              <dt>Project</dt>
              <dd>
                <Link to={`/projects/${a.projectId}`}>{a.namespace ?? "Open project"}</Link>
              </dd>
            </div>
          )}
          <div>
            <dt>Subject</dt>
            <dd className="mono">{a.subject}</dd>
          </div>
          {a.action && (
            <div>
              <dt>Suggested action</dt>
              <dd>{a.action}</dd>
            </div>
          )}
          <div>
            <dt>First seen</dt>
            <dd>{formatDateTime(a.firstSeenAt)}</dd>
          </div>
          <div>
            <dt>Last seen</dt>
            <dd>{formatDateTime(a.lastSeenAt)}</dd>
          </div>
          {a.acknowledgedAt && (
            <div>
              <dt>Acknowledged</dt>
              <dd>
                {formatDateTime(a.acknowledgedAt)} by {a.acknowledgedBy}
              </dd>
            </div>
          )}
          {a.resolvedAt && (
            <div>
              <dt>Resolved</dt>
              <dd>{formatDateTime(a.resolvedAt)}</dd>
            </div>
          )}
        </dl>
        <div className="row" style={{ marginTop: "var(--lp-space-4)" }}>
          {a.state === "firing" && (
            <button type="button" className="button button-primary" onClick={() => void capacityApi.ack(a.id).then(reload, (e: unknown) => setNote(describeError(e)))}>
              Acknowledge
            </button>
          )}
          {a.state !== "resolved" && (
            <button type="button" className="button" onClick={() => setSilencing(true)}>
              Silence
            </button>
          )}
        </div>
      </section>
      {silencing && (
        <SilenceDialog
          alert={a}
          onClose={() => setSilencing(false)}
          onDone={() => {
            setSilencing(false);
            setNote("Silenced.");
            reload();
          }}
        />
      )}
    </main>
  );
}

/** Count of open alerts in the top bar, refreshed every minute. */
export function AlertBell() {
  const [count, setCount] = useState<{ critical: number; total: number } | undefined>();
  useEffect(() => {
    let live = true;
    const tick = () =>
      capacityApi.alerts({ state: "firing" }).then(
        (r) => live && setCount({ critical: r.items.filter((a) => a.severity === "critical").length, total: r.items.length }),
        () => live && setCount(undefined),
      );
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, []);
  const label = count?.total ? `Alerts, ${count.total} firing${count.critical ? `, ${count.critical} critical` : ""}` : "Alerts, none firing";
  return (
    <Link to="/alerts" className="button button-small bell">
      <span aria-label={label}>
        Alerts
        {count && count.total > 0 && (
          <span className="bell-count" aria-hidden="true">
            {count.total}
          </span>
        )}
      </span>
    </Link>
  );
}
