import { useState } from "react";
import { ApiError, api, type AuditEvent, type CostCenter, type OrgUnit, type ProjectDetail, type RoleBinding } from "../api.js";
import { GrantDialog } from "../access/GrantDialog.js";
import { RevokeDialog, SubjectCell } from "../access/AccessPage.js";
import { formatDate, formatDateTime, ROLE_LABELS, scopeLabel, unitPath, unitsManagedBy } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { EnvironmentCards } from "./EnvironmentCards.js";
import { ReleasesPanel } from "./ReleasesPanel.js";
import { RunsTable } from "../deployments/DeploymentRuns.js";
import { LifecyclePanel } from "../lifecycle/LifecyclePanel.js";
import { ProjectSpendPanel } from "../spend/ProjectSpendPanel.js";
import { UpgradePolicyPanel } from "./UpgradePolicyPanel.js";
import { SecretsPanel } from "../secrets/SecretsPanel.js";
import { ContextPanel } from "../context/ContextPanel.js";
import { repoLabel } from "./ProjectsPage.js";
import { RepoAccessPanel } from "./RepoAccessPanel.js";
import { repoAccessNeedsAttention } from "./repoAccess.js";

interface DetailData {
  project: ProjectDetail;
  units: OrgUnit[];
  costCenters: CostCenter[];
  access: RoleBinding[];
  /** Undefined when the user cannot read the audit log. */
  activity: AuditEvent[] | undefined;
}

const ACTION_TEXT: Record<string, string> = {
  "project.create": "created the project",
  "role_binding.create": "granted a role",
  "role_binding.delete": "revoked a role",
  "project.renew": "confirmed the project is still in use",
  "environment.deploy": "deployed",
  "environment.teardown_warning": "warned that an environment will be hibernated",
  "environment.hibernate": "hibernated an idle environment",
  "environment.wake": "woke a hibernated environment",
  "project.repo_check": "checked the source repository",
  "project.repo_change": "changed the source repository",
};

function describeEvent(event: AuditEvent): string {
  const base = ACTION_TEXT[event.action] ?? event.action;
  const detail = event.detail as { role?: string; subject?: string };
  if (event.action.startsWith("role_binding.") && detail.subject) {
    const role = detail.role ? ROLE_LABELS[detail.role as keyof typeof ROLE_LABELS] ?? detail.role : "a role";
    return `${event.action.endsWith("create") ? "granted" : "revoked"} ${role} for ${detail.subject}`;
  }
  return event.decision === "deny" ? `was denied ${event.action}` : base;
}

export function ProjectDetailPage({ id }: { id: string }) {
  const session = useSession();
  const [granting, setGranting] = useState(false);
  const [revoking, setRevoking] = useState<RoleBinding | undefined>();
  const [load, reload] = useLoad(async (): Promise<DetailData> => {
    const [project, units, costCenters, access] = await Promise.all([
      api.project(id),
      api.orgUnits(),
      api.costCenters(),
      api.projectAccess(id),
    ]);
    const activity = await api.audit("project", id).then(
      (r) => r.items,
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 403) return undefined;
        throw error;
      },
    );
    return { project, units: units.items, costCenters: costCenters.items, access: access.items, activity };
  }, [id]);

  const breadcrumb = (name: string) => (
    <nav className="breadcrumb" aria-label="Breadcrumb">
      <Link to="/projects">Projects</Link>
      <span aria-hidden="true">/</span>
      <span aria-current="page">{name}</span>
    </nav>
  );

  if (load.state === "loading") {
    return (
      <main className="shell-main">
        {breadcrumb("Project")}
        <Loading what="the project" />
      </main>
    );
  }
  if (load.state === "error") {
    const missing = load.error instanceof ApiError && (load.error.status === 404 || load.error.status === 403);
    return (
      <main className="shell-main">
        {breadcrumb("Project")}
        <LoadError what={missing ? "This project" : "The project"} error={load.error} onRetry={missing ? undefined : reload} />
      </main>
    );
  }

  const { project, units, costCenters } = load.data;
  const costCenter = costCenters.find((c) => c.id === project.costCenterId);
  const managed = unitsManagedBy(session.bindings, units);
  const canManageAccess = managed === "all" || managed.has(project.teamId);
  const done = () => {
    setGranting(false);
    setRevoking(undefined);
    reload();
  };

  return (
    <main className="shell-main">
      {breadcrumb(project.name)}
      <PageHeader
        title={project.name}
        lead={
          <span className="meta-row">
            <span className="mono">{project.slug}</span>
            <span>{unitPath(units, project.teamId)}</span>
            {costCenter && (
              <span>
                <span className="mono">{costCenter.code}</span> {costCenter.name}
              </span>
            )}
            <a href={project.repoUrl} target="_blank" rel="noreferrer" className="mono">
              {repoLabel(project.repoUrl)}
            </a>
            <span>Created {formatDate(project.createdAt)}</span>
          </span>
        }
      />

      {repoAccessNeedsAttention(project.repoAccess) && <RepoAccessPanel project={project} onChanged={reload} />}
      <LifecyclePanel projectId={project.id} onChanged={reload} />

      <EnvironmentCards project={project} canPlace={session.isPlatformAdmin} onChanged={reload} />

      <section className="panel flush" aria-labelledby="runs-title">
        <div className="section-head padded">
          <div>
            <h2 id="runs-title">Deployments</h2>
            <p className="hint">The latest deploys of this project with their steps. Abort, retry or roll back from here.</p>
          </div>
          <Link to="/deployments">All deployments</Link>
        </div>
        <RunsTable projectId={project.id} limit={10} emptyText="Nothing has been deployed from this project yet." />
      </section>

      <ReleasesPanel projectId={project.id} environments={project.environments} />

      <ProjectSpendPanel projectId={project.id} />

      {!repoAccessNeedsAttention(project.repoAccess) && <RepoAccessPanel project={project} onChanged={reload} />}
      <SecretsPanel projectId={project.id} />
      <ContextPanel projectId={project.id} />
      <UpgradePolicyPanel projectId={project.id} />

      <div className="split split-wide">
        <section className="panel flush" aria-labelledby="access-title">
          <div className="section-head padded">
            <div>
              <h2 id="access-title">Who has access</h2>
              <p className="hint">Includes roles granted on the team, department, company and globally.</p>
            </div>
            {canManageAccess && (
              <button type="button" className="button button-small button-primary" onClick={() => setGranting(true)}>
                Grant access
              </button>
            )}
          </div>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Granted to</th>
                  <th>Role</th>
                  <th>Through</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {load.data.access.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <SubjectCell binding={b} />
                    </td>
                    <td className="nowrap">{ROLE_LABELS[b.role]}</td>
                    <td className="muted">{b.scopeType === "project" ? "This project" : scopeLabel(b, units, [project])}</td>
                    <td className="actions">
                      {b.scopeType === "project" && canManageAccess && (
                        <button type="button" className="button button-small" onClick={() => setRevoking(b)}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel stack-tight" aria-labelledby="activity-title">
          <h2 id="activity-title">Activity</h2>
          {load.data.activity === undefined ? (
            <p className="hint">Reading activity needs the viewer, security admin or platform admin role.</p>
          ) : load.data.activity.length === 0 ? (
            <p className="hint">No activity yet.</p>
          ) : (
            <ol className="activity">
              {[...load.data.activity].reverse().slice(0, 20).map((event) => (
                <li key={event.id}>
                  <span>
                    <strong>{event.actor}</strong> {describeEvent(event)}
                  </span>
                  <span className="hint">{formatDateTime(event.at)}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      {granting && (
        <GrantDialog
          units={units}
          projects={[project]}
          fixedProject={project}
          allowGlobal={false}
          onClose={() => setGranting(false)}
          onDone={done}
        />
      )}
      {revoking && <RevokeDialog binding={revoking} scope={project.name} onClose={() => setRevoking(undefined)} onDone={done} />}
    </main>
  );
}
