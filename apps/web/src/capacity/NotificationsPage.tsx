import { useState } from "react";
import { api } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, describeError, useLoad } from "../lib/ui.js";
import { type ChannelKind, type ChannelView, type RouteView, capacityApi } from "./capacity.js";

const KIND_LABEL: Record<ChannelKind, string> = {
  slack: "Slack",
  teams: "Microsoft Teams",
  email: "Email",
  webhook: "Webhook",
  alertmanager: "Alertmanager",
};

const CATEGORIES = ["capacity", "forecast", "agent", "component", "environment", "placement"] as const;

function ChannelDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<ChannelKind>("slack");
  const [name, setName] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [signingKey, setSigningKey] = useState("");
  const [url, setUrl] = useState("");
  const [email, setEmail] = useState({ to: "", from: "", host: "", port: "587", username: "" });

  function config(): Record<string, unknown> {
    if (kind === "webhook") return { format: "launchpad", ...(signingKey ? { signingSecretKey: signingKey } : {}) };
    if (kind === "alertmanager") return { url };
    if (kind === "email")
      return {
        to: email.to.split(",").map((s) => s.trim()).filter(Boolean),
        from: email.from,
        host: email.host,
        port: Number(email.port),
        secure: Number(email.port) === 465,
        ...(email.username ? { username: email.username } : {}),
      };
    return {};
  }

  const needsSecret = kind !== "alertmanager";
  return (
    <FormDialog
      title="Add a notification channel"
      description="URLs and passwords stay out of Launchpad's database: put them in the channel-secrets Secret and enter its key here."
      submitLabel="Add channel"
      onClose={onClose}
      onSubmit={async () => {
        await capacityApi.createChannel({
          name: name.trim(),
          kind,
          config: config(),
          ...(secretKey ? { secretKey } : {}),
          scopeType: "global",
        });
        onDone();
      }}
    >
      <Field label="Kind" htmlFor="ch-kind">
        <select id="ch-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as ChannelKind)}>
          {Object.entries(KIND_LABEL).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Name" htmlFor="ch-name">
        <input id="ch-name" className="input" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      {needsSecret && (
        <Field
          label={kind === "email" ? "Key name of the SMTP password" : "Key name of the URL"}
          htmlFor="ch-secret"
          hint={
            kind === "email"
              ? "The name of a key in the channel secrets Kubernetes Secret, such as smtp-password. Not the password itself: that goes in the Secret. Leave empty for SMTP without a password."
              : "The name of a key in the channel secrets Kubernetes Secret, such as slack-platform. Not the URL itself: that goes in the Secret."
          }
        >
          <input id="ch-secret" className="input mono" placeholder={kind === "email" ? "smtp-password" : "slack-platform"} required={kind !== "email"} pattern="[A-Za-z0-9._\-]{1,128}" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} />
        </Field>
      )}
      {kind === "webhook" && (
        <Field
          label="Key name of the signing secret (optional)"
          htmlFor="ch-signing"
          hint="The name of a key in the channel secrets Secret. Signs each request with HMAC-SHA256 in x-launchpad-signature."
        >
          <input id="ch-signing" className="input mono" pattern="[A-Za-z0-9._\-]{1,128}" value={signingKey} onChange={(e) => setSigningKey(e.target.value)} />
        </Field>
      )}
      {kind === "alertmanager" && (
        <Field label="Alertmanager URL" htmlFor="ch-url" hint="Alerts are posted to /api/v2/alerts.">
          <input id="ch-url" type="url" className="input mono" required value={url} onChange={(e) => setUrl(e.target.value)} />
        </Field>
      )}
      {kind === "email" && (
        <>
          <Field label="To" htmlFor="ch-to" hint="Comma separated.">
            <input id="ch-to" className="input" required value={email.to} onChange={(e) => setEmail({ ...email, to: e.target.value })} />
          </Field>
          <Field label="From" htmlFor="ch-from">
            <input id="ch-from" type="email" className="input" required value={email.from} onChange={(e) => setEmail({ ...email, from: e.target.value })} />
          </Field>
          <div className="form-grid">
            <Field label="SMTP host" htmlFor="ch-host">
              <input id="ch-host" className="input mono" required value={email.host} onChange={(e) => setEmail({ ...email, host: e.target.value })} />
            </Field>
            <Field label="Port" htmlFor="ch-port">
              <input id="ch-port" type="number" className="input" required value={email.port} onChange={(e) => setEmail({ ...email, port: e.target.value })} />
            </Field>
          </div>
          <Field label="SMTP user (optional)" htmlFor="ch-user">
            <input id="ch-user" className="input" value={email.username} onChange={(e) => setEmail({ ...email, username: e.target.value })} />
          </Field>
        </>
      )}
    </FormDialog>
  );
}

function RouteDialog({ channels, onClose, onDone }: { channels: ChannelView[]; onClose: () => void; onDone: () => void }) {
  const [units] = useLoad(() => api.orgUnits());
  const [channelId, setChannelId] = useState(channels[0]?.id ?? "");
  const [scope, setScope] = useState("global");
  const [minSeverity, setMinSeverity] = useState<"warning" | "critical">("warning");
  const [categories, setCategories] = useState<string[]>([]);
  return (
    <FormDialog
      title="Add a route"
      description="Alerts go to the routes nearest their scope: the project, then its team and departments, then company-wide routes."
      submitLabel="Add route"
      onClose={onClose}
      onSubmit={async () => {
        await capacityApi.createRoute({
          channelId,
          ...(scope === "global" ? { scopeType: "global" } : { scopeType: "org_unit", orgUnitId: scope }),
          minSeverity,
          categories,
        });
        onDone();
      }}
    >
      <Field label="Channel" htmlFor="rt-channel">
        <select id="rt-channel" className="input" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({KIND_LABEL[c.kind]})
            </option>
          ))}
        </select>
      </Field>
      <Field label="For alerts in" htmlFor="rt-scope">
        <select id="rt-scope" className="input" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="global">The whole company</option>
          {units.state === "ready" &&
            units.data.items.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
        </select>
      </Field>
      <Field label="Lowest severity" htmlFor="rt-sev">
        <select id="rt-sev" className="input" value={minSeverity} onChange={(e) => setMinSeverity(e.target.value as "warning" | "critical")}>
          <option value="warning">Warning and critical</option>
          <option value="critical">Critical only</option>
        </select>
      </Field>
      <fieldset className="check-group">
        <legend className="label">Categories (none means all)</legend>
        {CATEGORIES.map((c) => (
          <label key={c} className="check">
            <input
              type="checkbox"
              checked={categories.includes(c)}
              onChange={(e) => setCategories(e.target.checked ? [...categories, c] : categories.filter((x) => x !== c))}
            />
            {c}
          </label>
        ))}
      </fieldset>
    </FormDialog>
  );
}

export function NotificationsPage() {
  const [load, reload] = useLoad(() => Promise.all([capacityApi.channels(), capacityApi.routes()]));
  const [dialog, setDialog] = useState<"channel" | "route" | undefined>();
  const [msg, setMsg] = useState<string | undefined>();

  const channels: ChannelView[] = load.state === "ready" ? load.data[0].items : [];
  const routes: RouteView[] = load.state === "ready" ? load.data[1].items : [];

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Notifications"
        lead="Where alerts are sent. Team and org unit admins can add channels and routes for their own scope."
        actions={
          <button type="button" className="button button-primary" onClick={() => setDialog("channel")}>
            Add a channel
          </button>
        }
      />
      {msg && <p className="hint" role="status">{msg}</p>}
      {load.state === "loading" && <Loading what="channels" />}
      {load.state === "error" && <LoadError what="Channels" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <div className="stack">
          <section className="panel flush">
            {channels.length === 0 ? (
              <EmptyState title="No channels yet">
                Without channels, alerts still show in the portal, and the legacy notify webhook (LAUNCHPAD_NOTIFY_WEBHOOK_URL) gets company-wide
                alerts if it is set.
              </EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Channel</th>
                      <th>Kind</th>
                      <th>Scope</th>
                      <th>Last delivery</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {channels.map((c) => (
                      <tr key={c.id}>
                        <td className="strong">{c.name}</td>
                        <td>{KIND_LABEL[c.kind]}</td>
                        <td className="hint">{c.scopeType === "global" ? "Company" : c.scopeType}</td>
                        <td>
                          {c.lastError ? (
                            <Badge tone="error">Failed: {c.lastError}</Badge>
                          ) : c.lastDeliveryAt ? (
                            <span className="hint">{formatDateTime(c.lastDeliveryAt)}</span>
                          ) : (
                            <span className="muted">Never</span>
                          )}
                        </td>
                        <td className="actions nowrap">
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() =>
                              void capacityApi.testChannel(c.id).then(
                                () => {
                                  setMsg(`Test message sent to ${c.name}.`);
                                  reload();
                                },
                                (e: unknown) => {
                                  setMsg(`Test to ${c.name} failed. ${describeError(e)}`);
                                  reload();
                                },
                              )
                            }
                          >
                            Send test
                          </button>{" "}
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() => void capacityApi.deleteChannel(c.id).then(reload, (e: unknown) => setMsg(describeError(e)))}
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section className="panel flush">
            <div className="section-head" style={{ padding: "var(--lp-space-3) var(--lp-space-4)" }}>
              <h2>Routes</h2>
              <button type="button" className="button button-small" disabled={channels.length === 0} onClick={() => setDialog("route")}>
                Add a route
              </button>
            </div>
            {routes.length === 0 ? (
              <EmptyState title="No routes">A route sends alerts of a scope and severity to a channel.</EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Channel</th>
                      <th>Scope</th>
                      <th>Severity</th>
                      <th>Categories</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {routes.map((r) => (
                      <tr key={r.id}>
                        <td>{channels.find((c) => c.id === r.channelId)?.name ?? r.channelId}</td>
                        <td className="hint">{r.scopeType === "global" ? "Company" : r.scopeType}</td>
                        <td>{r.minSeverity === "critical" ? "Critical only" : "Warning and critical"}</td>
                        <td className="hint">{r.categories.length ? r.categories.join(", ") : "All"}</td>
                        <td className="actions">
                          <button type="button" className="button button-small" onClick={() => void capacityApi.deleteRoute(r.id).then(reload, (e: unknown) => setMsg(describeError(e)))}>
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
      {dialog === "channel" && (
        <ChannelDialog
          onClose={() => setDialog(undefined)}
          onDone={() => {
            setDialog(undefined);
            reload();
          }}
        />
      )}
      {dialog === "route" && (
        <RouteDialog
          channels={channels}
          onClose={() => setDialog(undefined)}
          onDone={() => {
            setDialog(undefined);
            reload();
          }}
        />
      )}
    </main>
  );
}
