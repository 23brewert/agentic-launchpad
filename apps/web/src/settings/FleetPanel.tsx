import { type FormEvent, useEffect, useState } from "react";
import { api, type FleetMode, type FleetSettings } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { useSession } from "../lib/session.js";
import { describeError, Field, LoadError, Loading, useLoad } from "../lib/ui.js";

export const FLEET_MODES: { id: FleetMode; title: string; text: string }[] = [
  {
    id: "central",
    title: "Managed by a central Rancher",
    text: "One Rancher imports many clusters and one Fleet deploys to all of them.",
  },
  {
    id: "standalone",
    title: "Runs its own Rancher",
    text: "The cluster has its own Rancher and Fleet, where it is called local. Its environments go to a folder only that Fleet reads.",
  },
];

/** The root GitRepo a Fleet manager needs, ready to apply. */
export function RootGitRepo({ yaml, mode, cluster }: { yaml: string; mode: FleetMode; cluster: string }) {
  return (
    <div className="stack-tight">
      <p className="hint">
        {mode === "standalone"
          ? `Apply this once on ${cluster}'s own Rancher cluster. It picks up only the environments placed on ${cluster}.`
          : "Apply this once on the central Rancher cluster. One copy serves every centrally managed cluster."}
      </p>
      <figure className="code-block">
        <figcaption>
          <span>root-gitrepo.yaml</span>
          <CopyButton text={yaml} />
        </figcaption>
        <pre className="mono">{yaml}</pre>
      </figure>
    </div>
  );
}

/** Cluster > Fleet: how Fleet reaches this cluster, and the root GitRepo to apply. */
export function FleetPanel({ cluster }: { cluster: string }) {
  const admin = useSession().isPlatformAdmin;
  const [load, reload] = useLoad(() => api.clusterFleet(cluster), [cluster]);
  const [form, setForm] = useState<FleetSettings | undefined>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

  useEffect(() => {
    if (load.state === "ready") setForm(load.data.settings);
  }, [load]);

  if (load.state === "loading" || !form) return load.state === "error" ? <LoadError what="Fleet settings" error={load.error} onRetry={reload} /> : <Loading what="Fleet settings" />;
  const data = load.state === "ready" ? load.data : undefined;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setStatus(undefined);
    try {
      const clean = (v: string | null) => (v && v.trim() ? v.trim() : null);
      await api.saveClusterFleet(cluster, { mode: form.mode, clusterName: clean(form.clusterName), workspace: clean(form.workspace), clientSecretName: clean(form.clientSecretName) });
      setStatus({ tone: "ok", text: "Saved. Each environment moves on its next deploy; apply the root GitRepo below if it changed." });
      reload();
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  }

  const set = (patch: Partial<FleetSettings>) => setForm({ ...form, ...patch });
  return (
    <div className="form-layout form-layout-wide">
      <form className="panel stack" onSubmit={(e) => void save(e)} aria-labelledby="fleet-title">
        <h2 id="fleet-title">How Fleet reaches {cluster}</h2>
        <fieldset className="radio-list stack-tight" disabled={!admin}>
          <legend className="label">Rancher</legend>
          {FLEET_MODES.map((m) => (
            <label key={m.id} className="radio-card">
              <input type="radio" name="fleet-mode" checked={form.mode === m.id} onChange={() => set({ mode: m.id })} />
              <span>
                <strong>{m.title}</strong>
                <span className="hint">{m.text}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <Field label="Fleet cluster name" htmlFor="fleet-name" hint={`Leave empty for ${form.mode === "standalone" ? "local" : cluster}. Set it when Rancher knows the cluster by another name.`}>
          <input id="fleet-name" className="mono" disabled={!admin} value={form.clusterName ?? ""} onChange={(e) => set({ clusterName: e.target.value })} />
        </Field>
        <Field label="Fleet workspace" htmlFor="fleet-ws" hint={form.mode === "standalone" ? "Leave empty for fleet-local." : "Leave empty for the install's setting (gitops.fleetWorkspace)."}>
          <input id="fleet-ws" className="mono" disabled={!admin} value={form.workspace ?? ""} onChange={(e) => set({ workspace: e.target.value })} />
        </Field>
        <Field label="Git credentials secret" htmlFor="fleet-secret" hint="Secret in that workspace Fleet uses to read the GitOps repository. Leave empty for the install's setting.">
          <input id="fleet-secret" className="mono" disabled={!admin} value={form.clientSecretName ?? ""} onChange={(e) => set({ clientSecretName: e.target.value })} />
        </Field>
        {admin && (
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
        )}
      </form>
      <aside className="panel stack-tight">
        <h2>Root GitRepo</h2>
        {data?.watch && data.watch.state !== "unknown" && (
          <p className={data.watch.state === "ok" ? "ok-text" : "fleet-warning"} role="status">
            {data.watch.state === "ok" ? "Fleet is watching. " : ""}
            {data.watch.message}
          </p>
        )}
        {data?.watch?.state === "unknown" && <p className="hint">{data.watch.message}</p>}
        {data?.configured && data.rootGitRepo && data.target ? (
          <>
            <p className="hint">
              Deploys target Fleet cluster <span className="mono">{data.target.clusterName}</span> in <span className="mono">{data.target.workspace}</span>.
            </p>
            <RootGitRepo yaml={data.rootGitRepo} mode={data.settings.mode} cluster={cluster} />
          </>
        ) : (
          <p className="hint">Deploys are not configured on this server yet (gitops.repository).</p>
        )}
      </aside>
    </div>
  );
}
