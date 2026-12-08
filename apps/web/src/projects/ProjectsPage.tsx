import { useState } from "react";
import { api, type CostCenter, type OrgUnit, type Project } from "../api.js";
import { costCenterCode, formatDate, unitPath, unitsManagedBy } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { EmptyState, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

/** "github.com/org/repo" from a repository URL, for compact display. */
export function repoLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\.git$/, "").replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

interface ProjectsData {
  projects: Project[];
  units: OrgUnit[];
  costCenters: CostCenter[];
}

/** True when the user can create a project in at least one team. */
export function canCreateProjects(managed: Set<string> | "all", units: OrgUnit[]): boolean {
  return units.some((u) => u.kind === "team" && (managed === "all" || managed.has(u.id)));
}

export function ProjectsPage() {
  const session = useSession();
  const [filter, setFilter] = useState("");
  const [load, reload] = useLoad(async (): Promise<ProjectsData> => {
    const [projects, units, costCenters] = await Promise.all([api.projects(), api.orgUnits(), api.costCenters()]);
    return { projects: projects.items, units: units.items, costCenters: costCenters.items };
  });

  const canCreate =
    load.state === "ready" && canCreateProjects(unitsManagedBy(session.bindings, load.data.units), load.data.units);
  const actions = canCreate ? (
    <Link to="/projects/new" className="button button-primary">
      New project
    </Link>
  ) : undefined;

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Build and run"
        title="Projects"
        lead="Every project has dev, test, stage and prod environments. You see the projects your roles cover."
        actions={actions}
      />
      {load.state === "loading" && <Loading what="projects" />}
      {load.state === "error" && <LoadError what="Projects" error={load.error} onRetry={reload} />}
      {load.state === "ready" && load.data.projects.length === 0 && (
        <section className="panel">
          <EmptyState title="No projects yet" action={actions}>
            {canCreate
              ? "Create the first project. Launchpad sets up its four environments for you."
              : "When someone grants you a role on a team or project, its projects show here."}
          </EmptyState>
        </section>
      )}
      {load.state === "ready" && load.data.projects.length > 0 && (
        <section className="panel flush">
          <div className="section-head padded">
            <label className="visually-hidden" htmlFor="project-filter">
              Filter projects
            </label>
            <input
              id="project-filter"
              className="input filter"
              placeholder="Filter by name, slug or team"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <span className="hint">
              {load.data.projects.length} {load.data.projects.length === 1 ? "project" : "projects"}
            </span>
          </div>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Team</th>
                  <th>Cost center</th>
                  <th>Repository</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {load.data.projects
                  .map((p) => ({ p, team: unitPath(load.data.units, p.teamId) }))
                  .filter(({ p, team }) => {
                    const q = filter.trim().toLowerCase();
                    return !q || [p.name, p.slug, team].some((v) => v.toLowerCase().includes(q));
                  })
                  .map(({ p, team }) => (
                    <tr key={p.id}>
                      <td>
                        <Link to={`/projects/${p.id}`} className="strong-link">
                          {p.name}
                        </Link>
                        <div className="mono hint">{p.slug}</div>
                      </td>
                      <td className="muted">{team}</td>
                      <td className="mono">{costCenterCode(load.data.costCenters, p.costCenterId)}</td>
                      <td className="mono muted truncate">{repoLabel(p.repoUrl)}</td>
                      <td className="muted">{formatDate(p.createdAt)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
