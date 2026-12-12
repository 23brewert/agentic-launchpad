import { ENVIRONMENT_TIERS } from "@launchpad/core";
import { useState } from "react";
import { type OrgUnit, type Project, type RegistryCredentialView, secretsApi, type SecretStoreView } from "../api.js";
import { Badge, EmptyState, Field, FormDialog } from "../lib/ui.js";
import { checkRegistryDraft, emptyRegistryDraft, type RegistryDraft, registryDraftFrom, registryDraftToInput } from "./registryCredentials.js";

interface Context {
  stores: SecretStoreView[];
  units: OrgUnit[];
  projects: Project[];
}

function scopeLabel(c: RegistryCredentialView, ctx: Context): string {
  if (c.scope.type === "global") return "Whole organization";
  const id = c.scope.id;
  if (c.scope.type === "org_unit") return ctx.units.find((u) => u.id === id)?.name ?? "Org unit";
  return ctx.projects.find((p) => p.id === id)?.name ?? "Project";
}

function CredentialDialog(props: { ctx: Context; credential?: RegistryCredentialView; onClose: () => void; onSaved: () => void }) {
  const { ctx } = props;
  const [draft, setDraft] = useState<RegistryDraft>(() => (props.credential ? registryDraftFrom(props.credential) : emptyRegistryDraft(ctx.stores[0]?.name ?? "")));
  const [example, setExample] = useState("");
  const set = (patch: Partial<RegistryDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const check = checkRegistryDraft(draft, example);
  const teams = ctx.units.filter((u) => u.kind !== "company");

  return (
    <FormDialog
      title={props.credential ? `Edit ${props.credential.name}` : "Add a registry credential"}
      description="Point at a username and read-only token kept in a secret store. Each environment syncs them into an image pull secret; Launchpad and agents never see the token."
      submitLabel={props.credential ? "Save" : "Add credential"}
      onClose={props.onClose}
      onSubmit={async () => {
        const input = registryDraftToInput(draft);
        if (props.credential) await secretsApi.updateRegistry(props.credential.id, input);
        else await secretsApi.createRegistry(input);
        props.onSaved();
      }}
    >
      <div className="form-grid">
        <Field label="Name" htmlFor="reg-name" hint="Lowercase letters, digits and hyphens.">
          <input id="reg-name" className="mono" required maxLength={40} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Registry" htmlFor="reg-registry" hint="Host with an optional path. ghcr.io/example-org covers every image under it.">
          <input id="reg-registry" className="mono" required placeholder="ghcr.io/example-org" value={draft.registry} onChange={(e) => set({ registry: e.target.value })} />
        </Field>
      </div>
      <Field label="Description (optional)" htmlFor="reg-description">
        <input id="reg-description" value={draft.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>

      <fieldset className="form-section">
        <legend>Where the token lives</legend>
        <div className="form-grid">
          <Field label="Secret store" htmlFor="reg-store">
            <select id="reg-store" required value={draft.store} onChange={(e) => set({ store: e.target.value })}>
              {ctx.stores.map((s) => (
                <option key={s.id} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Key" htmlFor="reg-key" hint="The full key in the store. It is not under a project's prefix.">
            <input id="reg-key" className="mono" required placeholder="registries/ghcr" value={draft.key} onChange={(e) => set({ key: e.target.value })} />
          </Field>
          <Field label="Username property" htmlFor="reg-user">
            <input id="reg-user" className="mono" value={draft.usernameProperty} onChange={(e) => set({ usernameProperty: e.target.value })} />
          </Field>
          <Field label="Token property" htmlFor="reg-pass" hint="For ghcr.io, a token with read:packages only.">
            <input id="reg-pass" className="mono" value={draft.passwordProperty} onChange={(e) => set({ passwordProperty: e.target.value })} />
          </Field>
        </div>
      </fieldset>

      <fieldset className="form-section">
        <legend>Who can use it</legend>
        <div className="form-grid">
          <Field label="Available to" htmlFor="reg-scope">
            <select id="reg-scope" value={draft.scopeType} onChange={(e) => set({ scopeType: e.target.value as RegistryDraft["scopeType"], scopeId: "" })}>
              <option value="global">Whole organization</option>
              <option value="org_unit">A department or team</option>
              <option value="project">One project</option>
            </select>
          </Field>
          {draft.scopeType !== "global" && (
            <Field label={draft.scopeType === "org_unit" ? "Department or team" : "Project"} htmlFor="reg-scope-id">
              <select id="reg-scope-id" required value={draft.scopeId} onChange={(e) => set({ scopeId: e.target.value })}>
                <option value="">Choose</option>
                {(draft.scopeType === "org_unit" ? teams : ctx.projects).map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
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
          <span className="field-hint">The secret store must also be enabled for these environments.</span>
        </fieldset>
      </fieldset>

      <fieldset className="form-section">
        <legend>Check an image</legend>
        <Field label="Image (optional)" htmlFor="reg-example" hint="Paste an image reference to see whether this credential covers it.">
          <input id="reg-example" className="mono" placeholder="ghcr.io/example-org/web:1.4.0" value={example} onChange={(e) => setExample(e.target.value)} />
        </Field>
        {check.ok ? (
          <p className="hint">
            Environments get the pull secret <span className="mono">{check.secretName}</span>.{" "}
            {check.example.trim() !== "" && (check.covers ? "This image pulls with it." : "This image is not covered by the registry prefix.")}
          </p>
        ) : (
          <ul className="hint">
            {check.issues.slice(0, 3).map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        )}
      </fieldset>
    </FormDialog>
  );
}

/** Admin panel on the Secret stores page: private registry credentials. */
export function RegistryCredentialsPanel(props: { ctx: Context; credentials: RegistryCredentialView[]; onChanged: () => void }) {
  const { ctx, credentials } = props;
  const [editing, setEditing] = useState<{ credential?: RegistryCredentialView } | undefined>();
  const [removing, setRemoving] = useState<RegistryCredentialView | undefined>();
  const done = () => {
    setEditing(undefined);
    setRemoving(undefined);
    props.onChanged();
  };
  const canAdd = ctx.stores.length > 0;

  return (
    <section className="panel flush" aria-labelledby="registries-title">
      <div className="section-head padded">
        <div>
          <h2 id="registries-title">Private registries</h2>
          <p className="hint">
            Hosted apps pull images from these registries with a token kept in a secret store. Services whose image a credential covers get its pull secret in
            every environment it serves.
          </p>
        </div>
        <button type="button" className="button button-small" disabled={!canAdd} title={canAdd ? undefined : "Connect a secret store first"} onClick={() => setEditing({})}>
          Add credential
        </button>
      </div>
      {credentials.length === 0 ? (
        <EmptyState title="No registry credentials">
          Public images need none. For a private registry such as ghcr.io, put a read-only token in a secret store and add it here.
        </EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Credential</th>
                <th>Registry</th>
                <th>Token in</th>
                <th>Available to</th>
                <th>Environments</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {credentials.map((c) => (
                <tr key={c.id}>
                  <td>
                    <span className="mono strong">{c.name}</span>
                    {c.description && <div className="hint">{c.description}</div>}
                  </td>
                  <td className="mono break">{c.registry}</td>
                  <td>
                    <span className="mono">{c.store}</span>
                    <div className="hint mono break">{c.key}</div>
                  </td>
                  <td>{scopeLabel(c, ctx)}</td>
                  <td>
                    <span className="row">
                      {c.tiers.map((t) => (
                        <Badge key={t} tone={t === "prod" ? "accent" : "neutral"}>
                          {t}
                        </Badge>
                      ))}
                    </span>
                  </td>
                  <td className="actions">
                    <button type="button" className="button button-small" onClick={() => setEditing({ credential: c })}>
                      Edit
                    </button>{" "}
                    <button type="button" className="button button-small" onClick={() => setRemoving(c)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <CredentialDialog ctx={ctx} {...(editing.credential ? { credential: editing.credential } : {})} onClose={() => setEditing(undefined)} onSaved={done} />}
      {removing && (
        <FormDialog
          title={`Remove ${removing.name}`}
          description="The next deploy of each environment drops the pull secret. Pods already running keep their images, but new pods cannot pull from this registry."
          submitLabel="Remove credential"
          danger
          onClose={() => setRemoving(undefined)}
          onSubmit={async () => {
            await secretsApi.removeRegistry(removing.id);
            done();
          }}
        >
          {null}
        </FormDialog>
      )}
    </section>
  );
}
