import { ENVIRONMENT_TIERS, type EnvironmentTier } from "@launchpad/core";
import { type FormEvent, useState } from "react";
import { api, type CostCenter, type EnvironmentDefinition, type OrgUnit } from "../api.js";
import { slugify, unitPath, unitsManagedBy } from "../lib/model.js";
import { Link, navigate } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { describeError, EmptyState, Field, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { ErrorMessage } from "../StatusMessage.js";

interface FormData {
  units: OrgUnit[];
  costCenters: CostCenter[];
  environments: EnvironmentDefinition[];
}

/** The company default for each level, the starting choice for a new project. */
export function defaultChoice(defs: EnvironmentDefinition[]): Partial<Record<EnvironmentTier, string>> {
  const out: Partial<Record<EnvironmentTier, string>> = {};
  for (const def of defs) if (def.default && !out[def.tier]) out[def.tier] = def.name;
  return out;
}

/** Picks the cost center owned closest to the team: the team itself, then its department, then the company. */
export function defaultCostCenter(units: OrgUnit[], costCenters: CostCenter[], teamId: string): string {
  const byId = new Map(units.map((u) => [u.id, u]));
  let current = byId.get(teamId);
  while (current) {
    const owned = costCenters.find((c) => c.ownerUnitId === current!.id);
    if (owned) return owned.code;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return costCenters[0]?.code ?? "";
}

function NewProjectForm({ data }: { data: FormData }) {
  const session = useSession();
  const managed = unitsManagedBy(session.bindings, data.units);
  const teams = data.units
    .filter((u) => u.kind === "team" && (managed === "all" || managed.has(u.id)))
    .map((u) => ({ unit: u, path: unitPath(data.units, u.id) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [teamId, setTeamId] = useState(teams[0]?.unit.id ?? "");
  const [costCenter, setCostCenter] = useState(() => (teamId ? defaultCostCenter(data.units, data.costCenters, teamId) : ""));
  const [costCenterEdited, setCostCenterEdited] = useState(false);
  const [repoUrl, setRepoUrl] = useState("");
  const [choice, setChoice] = useState(() => defaultChoice(data.environments));
  const chosen = ENVIRONMENT_TIERS.flatMap((tier) => (choice[tier] ? [choice[tier]!] : []));
  const levels = ENVIRONMENT_TIERS.filter((tier) => data.environments.some((d) => d.tier === tier));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const effectiveSlug = slugEdited ? slug : slugify(name);

  if (teams.length === 0) {
    return (
      <section className="panel">
        <EmptyState title="You cannot create projects in any team">
          Creating a project needs the org unit admin role on its team or department.
        </EmptyState>
      </section>
    );
  }
  if (data.costCenters.length === 0) {
    return (
      <section className="panel">
        <EmptyState title="Add a cost center first" action={<Link to="/organization" className="button">Open organization</Link>}>
          Every project charges its usage to a cost center.
        </EmptyState>
      </section>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const project = await api.createProject({ name, slug: effectiveSlug, teamId, costCenter, repoUrl, environments: chosen });
      navigate(`/projects/${project.id}`);
    } catch (failure) {
      setError(describeError(failure));
      setBusy(false);
    }
  }

  return (
    <form className="form-layout" onSubmit={(event) => void submit(event)}>
      <section className="panel form">
        <Field label="Name" htmlFor="p-name">
          <input id="p-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Slug" htmlFor="p-slug" hint="Used in namespaces and URLs. Lowercase letters, digits and hyphens.">
          <input
            id="p-slug"
            className="mono"
            required
            minLength={2}
            maxLength={63}
            pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?"
            value={effectiveSlug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value);
            }}
          />
        </Field>
        <Field label="Team" htmlFor="p-team" hint="The team that owns the project. Team roles apply to it.">
          <select
            id="p-team"
            value={teamId}
            onChange={(e) => {
              setTeamId(e.target.value);
              if (!costCenterEdited) setCostCenter(defaultCostCenter(data.units, data.costCenters, e.target.value));
            }}
          >
            {teams.map((t) => (
              <option key={t.unit.id} value={t.unit.id}>
                {t.path}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Cost center" htmlFor="p-cc">
          <select
            id="p-cc"
            value={costCenter}
            onChange={(e) => {
              setCostCenterEdited(true);
              setCostCenter(e.target.value);
            }}
          >
            {data.costCenters.map((c) => (
              <option key={c.id} value={c.code}>
                {c.code} {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Repository URL" htmlFor="p-repo" hint="GitHub, GitLab or Bitbucket.">
          <input
            id="p-repo"
            type="url"
            required
            placeholder="https://github.com/example-org/service"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
          />
        </Field>
        {error && <ErrorMessage title={error} />}
        <div className="row">
          <button type="submit" className="button button-primary" disabled={busy || chosen.length === 0}>
            {busy ? "Creating project" : "Create project"}
          </button>
          <Link to="/projects" className="button">
            Cancel
          </Link>
        </div>
      </section>
      <aside className="panel stack-tight" aria-labelledby="env-preview">
        <h2 id="env-preview">Environments</h2>
        <p className="hint">
          Images promote through these in order, skipping levels left empty. Each one gets its own namespace. You can add or remove one later.
        </p>
        <table className="table compact">
          <thead>
            <tr>
              <th scope="col">Level</th>
              <th scope="col">Environment</th>
              <th scope="col">Namespace</th>
            </tr>
          </thead>
          <tbody>
            {levels.map((tier) => {
              const options = data.environments.filter((d) => d.tier === tier);
              const picked = choice[tier];
              return (
                <tr key={tier}>
                  <td>{tier}</td>
                  <td>
                    <select
                      className="input"
                      aria-label={`Environment on the ${tier} level`}
                      value={picked ?? ""}
                      onChange={(e) => setChoice({ ...choice, [tier]: e.target.value || undefined })}
                    >
                      <option value="">None</option>
                      {options.map((d) => (
                        <option key={d.name} value={d.name}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="mono muted">{picked ? `${effectiveSlug || "<slug>"}-${picked}` : ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {chosen.length === 0 && <p className="error-text">Choose at least one environment.</p>}
      </aside>
    </form>
  );
}

export function NewProjectPage() {
  const [load, reload] = useLoad(async (): Promise<FormData> => {
    const [units, costCenters, catalog] = await Promise.all([api.orgUnits(), api.costCenters(), api.environmentCatalog()]);
    return { units: units.items, costCenters: costCenters.items, environments: catalog.environments };
  });
  return (
    <main className="shell-main">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/projects">Projects</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">New project</span>
      </nav>
      <PageHeader title="New project" lead="Register a service so agents and pipelines can build, deploy and promote it." />
      {load.state === "loading" && <Loading what="teams and cost centers" />}
      {load.state === "error" && <LoadError what="Teams and cost centers" error={load.error} onRetry={reload} />}
      {load.state === "ready" && <NewProjectForm data={load.data} />}
    </main>
  );
}
