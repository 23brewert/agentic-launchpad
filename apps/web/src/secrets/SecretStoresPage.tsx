import { ENVIRONMENT_TIERS, type SecretProviderSpec } from "@launchpad/core";
import { useState } from "react";
import { api, ApiError, type OrgUnit, type Project, type RegistryCredentialView, secretsApi, type SecretStoreView } from "../api.js";
import { CommandBlock } from "../settings/ClusterWizard.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { RegistryCredentialsPanel } from "./RegistryCredentials.js";
import { draftFrom, draftToInput, emptyDraft, preview, type StoreDraft, switchProvider } from "./secretStores.js";

interface PageData {
  providers: SecretProviderSpec[];
  namespace: string;
  chartVersion: string;
  stores: SecretStoreView[];
  /** Undefined when the server has no registry credentials. */
  registries?: RegistryCredentialView[];
  units: OrgUnit[];
  projects: Project[];
}

function scopeLabel(store: SecretStoreView, data: PageData): string {
  if (store.scope.type === "global") return "Whole organization";
  const id = store.scope.id;
  if (store.scope.type === "org_unit") return data.units.find((u) => u.id === id)?.name ?? "Org unit";
  return data.projects.find((p) => p.id === id)?.name ?? "Project";
}

function Setting(props: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: readonly string[];
  fallback?: string;
}) {
  const hint = [props.help, props.fallback ? `Default ${props.fallback}.` : undefined].filter(Boolean).join(" ");
  return (
    <Field label={props.required ? props.label : `${props.label} (optional)`} htmlFor={props.id} hint={hint || undefined}>
      {props.options ? (
        <select id={props.id} value={props.value || props.fallback || ""} onChange={(e) => props.onChange(e.target.value)}>
          {props.options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={props.id}
          className="mono"
          value={props.value}
          placeholder={props.placeholder ?? props.fallback ?? ""}
          required={props.required && !props.fallback}
          onChange={(e) => props.onChange(e.target.value)}
        />
      )}
    </Field>
  );
}

function StoreDialog(props: { data: PageData; store?: SecretStoreView; onClose: () => void; onSaved: () => void }) {
  const { data } = props;
  const [draft, setDraft] = useState<StoreDraft>(() => (props.store ? draftFrom(props.store) : emptyDraft(data.providers[0]!)));
  const provider = data.providers.find((p) => p.id === draft.provider)!;
  const method = provider.auth.find((a) => a.id === draft.method) ?? provider.auth[0]!;
  const set = (patch: Partial<StoreDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const shown = preview(draft, provider, data.namespace);
  const teams = data.units.filter((u) => u.kind !== "company");

  return (
    <FormDialog
      title={props.store ? `Edit ${props.store.name}` : "Connect a secret store"}
      description="Launchpad keeps only where the store is and how clusters sign in. Credentials stay in a Kubernetes Secret you create on each cluster, and secret values never pass through Launchpad or agents."
      submitLabel={props.store ? "Save" : "Connect store"}
      onClose={props.onClose}
      onSubmit={async () => {
        const input = draftToInput(draft, provider);
        if (props.store) await secretsApi.update(props.store.id, input);
        else await secretsApi.create(input);
        props.onSaved();
      }}
    >
      <div className="form-grid">
        <Field label="Name" htmlFor="store-name" hint="Agents name it in launchpad.yaml. Lowercase letters, digits and hyphens.">
          <input id="store-name" className="mono" required maxLength={30} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Provider" htmlFor="store-provider">
          <select id="store-provider" value={draft.provider} onChange={(e) => setDraft((d) => switchProvider(d, data.providers.find((p) => p.id === e.target.value)!))}>
            {data.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Description (optional)" htmlFor="store-description">
        <input id="store-description" value={draft.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>

      <fieldset className="form-section">
        <legend>{provider.label} settings</legend>
        <p className="hint">
          {"{project}"} and {"{tier}"} are replaced for each environment.{" "}
          <a href={provider.docsUrl} target="_blank" rel="noreferrer">
            Provider reference
          </a>
        </p>
        <div className="form-grid">
          {provider.fields.map((f) => (
            <Setting
              key={f.key}
              id={`cfg-${f.key}`}
              label={f.label}
              value={draft.config[f.key] ?? ""}
              onChange={(v) => set({ config: { ...draft.config, [f.key]: v } })}
              {...(f.required ? { required: true } : {})}
              {...(f.placeholder ? { placeholder: f.placeholder } : {})}
              {...(f.help ? { help: f.help } : {})}
              {...(f.options ? { options: f.options } : {})}
              {...(f.default ? { fallback: f.default } : {})}
            />
          ))}
        </div>
      </fieldset>

      <fieldset className="form-section">
        <legend>How clusters sign in</legend>
        <Field label="Method" htmlFor="store-method" hint={method.help}>
          <select id="store-method" value={method.id} onChange={(e) => set({ method: e.target.value, params: {} })}>
            {provider.auth.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="form-grid">
          {method.secretKeys.length > 0 && (
            <Setting
              id="store-secret"
              label="Credentials Secret"
              required
              value={draft.secretName}
              placeholder={`${draft.name || "store"}-credentials`}
              help={`In the ${data.namespace} namespace, with keys ${method.secretKeys.join(", ")}.`}
              onChange={(v) => set({ secretName: v })}
            />
          )}
          {method.serviceAccount && (
            <Setting
              id="store-sa"
              label="ServiceAccount"
              {...(method.serviceAccount === "required" ? { required: true } : {})}
              value={draft.serviceAccount}
              help={`In the ${data.namespace} namespace.`}
              onChange={(v) => set({ serviceAccount: v })}
            />
          )}
          {method.params.map((p) => (
            <Setting
              key={p.key}
              id={`param-${p.key}`}
              label={p.label}
              value={draft.params[p.key] ?? ""}
              onChange={(v) => set({ params: { ...draft.params, [p.key]: v } })}
              {...(p.required ? { required: true } : {})}
              {...(p.placeholder ? { placeholder: p.placeholder } : {})}
              {...(p.help ? { help: p.help } : {})}
              {...(p.default ? { fallback: p.default } : {})}
            />
          ))}
        </div>
      </fieldset>

      <fieldset className="form-section">
        <legend>Who can use it</legend>
        <div className="form-grid">
          <Field label="Available to" htmlFor="store-scope">
            <select id="store-scope" value={draft.scopeType} onChange={(e) => set({ scopeType: e.target.value as StoreDraft["scopeType"], scopeId: "" })}>
              <option value="global">Whole organization</option>
              <option value="org_unit">A department or team</option>
              <option value="project">One project</option>
            </select>
          </Field>
          {draft.scopeType !== "global" && (
            <Field label={draft.scopeType === "org_unit" ? "Department or team" : "Project"} htmlFor="store-scope-id">
              <select id="store-scope-id" required value={draft.scopeId} onChange={(e) => set({ scopeId: e.target.value })}>
                <option value="">Choose</option>
                {(draft.scopeType === "org_unit" ? teams : data.projects).map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Field
          label="Key prefix"
          htmlFor="store-prefix"
          hint="Every key a project reads sits under this prefix, so a shared store only reaches each project's own secrets. Leave it empty only when the store itself is limited to one project."
        >
          <input id="store-prefix" className="mono" value={draft.keyPrefix} onChange={(e) => set({ keyPrefix: e.target.value })} />
        </Field>
        <fieldset className="check-group">
          <legend>Environments</legend>
          <div className="row">
            {ENVIRONMENT_TIERS.map((tier) => (
              <label key={tier} className="check">
                <input
                  type="checkbox"
                  checked={draft.tiers.includes(tier)}
                  onChange={(e) =>
                    set({ tiers: e.target.checked ? ENVIRONMENT_TIERS.filter((t) => t === tier || draft.tiers.includes(t)) : draft.tiers.filter((t) => t !== tier) })
                  }
                />
                {tier}
              </label>
            ))}
          </div>
          <span className="field-hint">For example, keep a production vault to prod only.</span>
        </fieldset>
        <Field label="Refresh interval" htmlFor="store-refresh" hint="How often clusters sync changed values, for example 15m or 1h.">
          <input id="store-refresh" className="mono narrow" value={draft.refreshInterval} onChange={(e) => set({ refreshInterval: e.target.value })} />
        </Field>
      </fieldset>

      <fieldset className="form-section">
        <legend>On each cluster</legend>
        {shown.ok ? (
          <>
            {shown.credentials && <CommandBlock command={{ label: "Create the credentials (type the real values on your machine)", code: shown.credentials }} />}
            <p className="hint">
              For project example in dev, keys are read under <span className="mono">{shown.keyPrefix || "(no prefix)"}</span>. Launchpad renders this store into each environment it serves:
            </p>
            <CommandBlock command={{ label: "ClusterSecretStore", code: shown.yaml }} />
          </>
        ) : (
          <ul className="hint">
            {shown.issues.slice(0, 4).map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        )}
      </fieldset>
    </FormDialog>
  );
}

export function SecretStoresPage() {
  const [load, reload] = useLoad<PageData>(async () => {
    const [providers, stores, units, projects, registries] = await Promise.all([
      secretsApi.providers(),
      secretsApi.stores(),
      api.orgUnits(),
      api.projects(),
      secretsApi.registries().catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    ]);
    return { ...providers, stores: stores.stores, units: units.items, projects: projects.items, ...(registries ? { registries: registries.credentials } : {}) };
  });
  const [editing, setEditing] = useState<{ store?: SecretStoreView } | undefined>();
  const [removing, setRemoving] = useState<SecretStoreView | undefined>();

  const done = () => {
    setEditing(undefined);
    setRemoving(undefined);
    reload();
  };

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Secret stores"
        lead="Connect the organization's secret managers. Apps declare which secrets they need in launchpad.yaml, and the External Secrets Operator syncs the values into each environment. Agents and Launchpad never see a value."
        actions={
          load.state === "ready" && (
            <button type="button" className="button button-primary" onClick={() => setEditing({})}>
              Connect a store
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="secret stores" />}
      {load.state === "error" && <LoadError what="Secret stores" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <>
          <section className="panel flush">
            {load.data.stores.length === 0 ? (
              <EmptyState
                title="No secret stores you manage"
                action={
                  <button type="button" className="button" onClick={() => setEditing({})}>
                    Connect a store
                  </button>
                }
              >
                Connect HashiCorp Vault, OpenBao, Akeyless, Infisical, Azure Key Vault, AWS, Google Cloud, CyberArk Conjur, 1Password, Doppler, Bitwarden or Kubernetes Secrets. Stores you can see but not manage do not appear here.
              </EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Store</th>
                      <th>Provider</th>
                      <th>Available to</th>
                      <th>Environments</th>
                      <th>Key prefix</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.stores.map((s) => {
                      const provider = load.data.providers.find((p) => p.id === s.provider);
                      const method = provider?.auth.find((a) => a.id === s.auth.method);
                      return (
                        <tr key={s.id}>
                          <td>
                            <span className="mono strong">{s.name}</span>
                            {s.description && <div className="hint">{s.description}</div>}
                          </td>
                          <td>
                            {provider?.label ?? s.provider}
                            {method && <div className="hint">{method.label}</div>}
                          </td>
                          <td>{scopeLabel(s, load.data)}</td>
                          <td>
                            <span className="row">
                              {s.tiers.map((t) => (
                                <Badge key={t} tone={t === "prod" ? "accent" : "neutral"}>
                                  {t}
                                </Badge>
                              ))}
                            </span>
                          </td>
                          <td className="mono muted break">{s.keyPrefix ?? provider?.defaultKeyPrefix ?? ""}</td>
                          <td className="actions">
                            <button type="button" className="button button-small" onClick={() => setEditing({ store: s })}>
                              Edit
                            </button>{" "}
                            <button type="button" className="button button-small" onClick={() => setRemoving(s)}>
                              Remove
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
          {load.data.registries && <RegistryCredentialsPanel ctx={load.data} credentials={load.data.registries} onChanged={reload} />}
          <section className="panel">
            <h2>Before the first store</h2>
            <p className="hint">
              Every cluster needs the External Secrets Operator in the <span className="mono">{load.data.namespace}</span> namespace. Add the cluster's credentials Secret or ServiceAccount there for each store.
            </p>
            <CommandBlock
              command={{
                label: "Install the External Secrets Operator",
                code: `helm repo add external-secrets https://charts.external-secrets.io\nhelm upgrade --install external-secrets external-secrets/external-secrets \\\n  --namespace ${load.data.namespace} --create-namespace --version ${load.data.chartVersion}`,
              }}
            />
          </section>
        </>
      )}
      {editing && load.state === "ready" && (
        <StoreDialog data={load.data} {...(editing.store ? { store: editing.store } : {})} onClose={() => setEditing(undefined)} onSaved={done} />
      )}
      {removing && (
        <FormDialog
          title={`Remove ${removing.name}`}
          description="Projects that declare secrets from this store fail to deploy until they move to another store. Environments already running keep their synced values until the next deploy."
          submitLabel="Remove store"
          danger
          onClose={() => setRemoving(undefined)}
          onSubmit={async () => {
            await secretsApi.remove(removing.id);
            done();
          }}
        >
          {null}
        </FormDialog>
      )}
    </main>
  );
}
