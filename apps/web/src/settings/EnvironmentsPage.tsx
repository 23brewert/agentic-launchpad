import { ENVIRONMENT_TIERS, type EnvironmentTier } from "@launchpad/core";
import { useState } from "react";
import { api, type EnvironmentCatalogView, type EnvironmentDefinition } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, describeError, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { ErrorMessage } from "../StatusMessage.js";

const LEVEL_LABELS: Record<EnvironmentTier, string> = { dev: "Dev", test: "Test", stage: "Stage", prod: "Prod" };

const LEVEL_HINTS: Record<EnvironmentTier, string> = {
  dev: "Single replicas, the lightest gates, may sleep when idle.",
  test: "Test gates and quotas.",
  stage: "Stage gates; prod runtime soaks are observed here.",
  prod: "Prod gates, approvals and protections.",
};

/** Sorts definitions by level, then name, the order the table and projects show them in. */
export function sortDefinitions(defs: EnvironmentDefinition[]): EnvironmentDefinition[] {
  return [...defs].sort(
    (a, b) => ENVIRONMENT_TIERS.indexOf(a.tier) - ENVIRONMENT_TIERS.indexOf(b.tier) || a.name.localeCompare(b.name),
  );
}

/** What is wrong with a draft catalog before it is sent, or undefined. */
export function draftProblem(defs: EnvironmentDefinition[]): string | undefined {
  if (defs.length === 0) return "Keep at least one environment.";
  const defaults = defs.filter((d) => d.default);
  if (defaults.length === 0) return "Mark at least one environment as a default for new projects.";
  for (const tier of ENVIRONMENT_TIERS) {
    const onLevel = defaults.filter((d) => d.tier === tier);
    if (onLevel.length > 1) {
      return `${onLevel.map((d) => d.name).join(" and ")} are both defaults on the ${tier} level. A project has one environment per level.`;
    }
  }
  return undefined;
}

type Editing = { index: number | null; def: EnvironmentDefinition };

function EnvironmentDialog(props: {
  editing: Editing;
  existing: EnvironmentDefinition[];
  locked: boolean;
  onClose: () => void;
  onSave: (def: EnvironmentDefinition) => void;
}) {
  const [def, setDef] = useState(props.editing.def);
  const isNew = props.editing.index === null;
  return (
    <FormDialog
      title={isNew ? "Add environment" : `Edit ${props.editing.def.name}`}
      description="The level decides how the environment is treated: gates, quotas, placement, replicas and protections all follow it."
      submitLabel={isNew ? "Add" : "Done"}
      onClose={props.onClose}
      onSubmit={async () => {
        const name = def.name.trim();
        if (!/^[a-z][a-z0-9-]{0,19}$/.test(name)) throw new Error("Use 1 to 20 lower case letters, digits or dashes, starting with a letter.");
        if (props.existing.some((d, i) => d.name === name && i !== props.editing.index)) throw new Error(`${name} already exists.`);
        if ((ENVIRONMENT_TIERS as readonly string[]).includes(name) && name !== def.tier) {
          throw new Error(`The name ${name} is kept for the ${name} level.`);
        }
        props.onSave({ ...def, name, label: def.label.trim() || name, description: def.description?.trim() || undefined });
      }}
    >
      <Field label="Name" htmlFor="env-name" hint="Used in namespaces, GitOps paths and tool calls. It cannot change once projects use it.">
        <input
          id="env-name"
          className="mono"
          required
          maxLength={20}
          disabled={props.locked}
          value={def.name}
          onChange={(e) => setDef({ ...def, name: e.target.value })}
        />
      </Field>
      <Field label="Label" htmlFor="env-label" hint="Shown in the portal, for example UAT.">
        <input id="env-label" required maxLength={40} value={def.label} onChange={(e) => setDef({ ...def, label: e.target.value })} />
      </Field>
      <Field label="Level" htmlFor="env-level" hint={LEVEL_HINTS[def.tier]}>
        <select
          id="env-level"
          value={def.tier}
          disabled={props.locked}
          onChange={(e) => setDef({ ...def, tier: e.target.value as EnvironmentTier })}
        >
          {ENVIRONMENT_TIERS.map((t) => (
            <option key={t} value={t}>
              {LEVEL_LABELS[t]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Description" htmlFor="env-desc">
        <input id="env-desc" maxLength={200} value={def.description ?? ""} onChange={(e) => setDef({ ...def, description: e.target.value })} />
      </Field>
      <label className="check">
        <input type="checkbox" checked={def.default} onChange={(e) => setDef({ ...def, default: e.target.checked })} />
        New projects get it by default
      </label>
    </FormDialog>
  );
}

function CatalogEditor({ data, onSaved }: { data: EnvironmentCatalogView; onSaved: () => void }) {
  const [draft, setDraft] = useState(() => sortDefinitions(data.environments));
  const [editing, setEditing] = useState<Editing | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const usage = new Map(data.inUse.map((u) => [u.name, u.projects]));
  const dirty = JSON.stringify(draft) !== JSON.stringify(sortDefinitions(data.environments));
  const problem = draftProblem(draft);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onSaved();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel stack-tight" aria-labelledby="env-catalog-title">
      <div className="section-head">
        <div>
          <h2 id="env-catalog-title">Company environments</h2>
          <p className="hint">
            Projects choose from these when they are created, and can add or remove them later. A project has at most one environment per
            level, and images promote through its environments in level order, skipping levels it does not have.
          </p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => setEditing({ index: null, def: { name: "", label: "", tier: "test", default: false } })}
        >
          Add environment
        </button>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Label</th>
            <th scope="col">Level</th>
            <th scope="col">New projects</th>
            <th scope="col">Used by</th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {draft.map((def, index) => {
            const used = usage.get(def.name) ?? 0;
            return (
              <tr key={def.name}>
                <td className="mono">{def.name}</td>
                <td>
                  {def.label}
                  {def.description && <div className="hint">{def.description}</div>}
                </td>
                <td>{LEVEL_LABELS[def.tier]}</td>
                <td>{def.default ? <Badge tone="accent">Default</Badge> : <span className="muted">Optional</span>}</td>
                <td>{used ? `${used} project${used === 1 ? "" : "s"}` : <span className="muted">None</span>}</td>
                <td className="actions">
                  <button type="button" className="link-button" onClick={() => setEditing({ index, def })}>
                    Edit
                  </button>
                  {" "}
                  <button
                    type="button"
                    className="link-button"
                    disabled={used > 0}
                    title={used > 0 ? "Remove it from its projects first, or turn off its default" : undefined}
                    onClick={() => setDraft(draft.filter((_, i) => i !== index))}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {problem && dirty && <ErrorMessage title={problem} />}
      {error && <ErrorMessage title={error} />}
      <div className="row">
        <button
          type="button"
          className="button button-primary"
          disabled={busy || !dirty || Boolean(problem)}
          onClick={() => void run(() => api.saveEnvironmentCatalog({ environments: draft }))}
        >
          {busy ? "Saving" : "Save environments"}
        </button>
        {dirty && (
          <button type="button" className="button" disabled={busy} onClick={() => setDraft(sortDefinitions(data.environments))}>
            Discard changes
          </button>
        )}
        {!data.isDefault && !dirty && (
          <button type="button" className="button" disabled={busy} onClick={() => void run(() => api.resetEnvironmentCatalog())}>
            Reset to dev, test, stage and prod
          </button>
        )}
        <span className="hint">
          {data.isDefault
            ? "Using the built-in dev, test, stage and prod."
            : data.updatedBy && data.updatedAt
              ? `Saved ${formatDateTime(data.updatedAt)}.`
              : null}
        </span>
      </div>
      {editing && (
        <EnvironmentDialog
          editing={editing}
          existing={draft}
          locked={editing.index !== null && (usage.get(editing.def.name) ?? 0) > 0}
          onClose={() => setEditing(undefined)}
          onSave={(def) => {
            const next = editing.index === null ? [...draft, def] : draft.map((d, i) => (i === editing.index ? def : d));
            setDraft(sortDefinitions(next));
            setEditing(undefined);
          }}
        />
      )}
    </section>
  );
}

export function EnvironmentsPage() {
  const [load, reload] = useLoad(() => api.environmentCatalog());
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Environments"
        lead="The environments projects can have. Name them the way your company does; each one sits on a level that sets its gates and protections."
      />
      {load.state === "loading" && <Loading what="environments" />}
      {load.state === "error" && <LoadError what="Environments" error={load.error} onRetry={reload} />}
      {load.state === "ready" && <CatalogEditor key={load.data.updatedAt ?? "default"} data={load.data} onSaved={reload} />}
    </main>
  );
}
