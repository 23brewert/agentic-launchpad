import { Role, type Role as RoleValue } from "@launchpad/core";
import { useState } from "react";
import { api, type OrgUnit, type Project, type RoleBinding } from "../api.js";
import { formatDate, ROLE_DESCRIPTIONS, ROLE_LABELS, scopeLabel } from "../lib/model.js";
import { useSession } from "../lib/session.js";
import { Badge, EmptyState, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { GrantDialog } from "./GrantDialog.js";

interface AccessData {
  bindings: RoleBinding[];
  units: OrgUnit[];
  projects: Project[];
}

export function SubjectCell({ binding }: { binding: RoleBinding }) {
  const { me } = useSession();
  const isGroup = binding.subjectType === "group";
  const self = !isGroup && binding.subject === me.userId;
  return (
    <div className="subject">
      <Badge tone={isGroup ? "accent" : "neutral"}>{isGroup ? "Group" : "User"}</Badge>
      {self ? (
        <span>
          You <span className="hint">{me.email}</span>
        </span>
      ) : (
        <span className="mono" title={binding.subject}>
          {isGroup ? binding.subject : `${binding.subject.slice(0, 8)}…`}
        </span>
      )}
    </div>
  );
}

export function RevokeDialog(props: { binding: RoleBinding; scope: string; onClose: () => void; onDone: () => void }) {
  return (
    <FormDialog
      title="Revoke role"
      description={
        <>
          <span className="mono">{props.binding.subject}</span> loses {ROLE_LABELS[props.binding.role]} on {props.scope}. Sessions
          pick this up on their next request.
        </>
      }
      submitLabel="Revoke"
      danger
      onClose={props.onClose}
      onSubmit={async () => {
        await api.deleteRoleBinding(props.binding.id);
        props.onDone();
      }}
    >
      {null}
    </FormDialog>
  );
}

export function AccessPage() {
  const session = useSession();
  const [load, reload] = useLoad(async (): Promise<AccessData> => {
    const [bindings, units, projects] = await Promise.all([api.roleBindings(), api.orgUnits(), api.projects()]);
    return { bindings: bindings.items, units: units.items, projects: projects.items };
  });
  const [granting, setGranting] = useState(false);
  const [revoking, setRevoking] = useState<RoleBinding | undefined>();
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleValue | "">("");

  const done = () => {
    setGranting(false);
    setRevoking(undefined);
    reload();
  };

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Govern"
        title="Access"
        lead="Grant roles to IdP groups or single users. A role on a unit applies to every team and project below it. Every grant and revoke is in the audit log."
        actions={
          load.state === "ready" && (
            <button type="button" className="button button-primary" onClick={() => setGranting(true)}>
              Grant access
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="role bindings" />}
      {load.state === "error" && <LoadError what="Role bindings" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <div className="split split-wide">
          <section className="panel flush" aria-labelledby="bindings-title">
            <div className="section-head padded">
              <h2 id="bindings-title" className="visually-hidden">
                Role bindings
              </h2>
              <label className="visually-hidden" htmlFor="binding-filter">
                Filter by group or user
              </label>
              <input
                id="binding-filter"
                className="input filter"
                placeholder="Filter by group or user"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <label className="visually-hidden" htmlFor="role-filter">
                Role
              </label>
              <select
                id="role-filter"
                className="input"
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value as RoleValue | "")}
              >
                <option value="">All roles</option>
                {Role.options.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
            </div>
            {load.data.bindings.length === 0 ? (
              <EmptyState title="No role bindings">Grant a role to an IdP group to get started.</EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Granted to</th>
                      <th>Role</th>
                      <th>Applies to</th>
                      <th>Granted</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.bindings
                      .filter((b) => (!roleFilter || b.role === roleFilter) && b.subject.toLowerCase().includes(query.trim().toLowerCase()))
                      .map((b) => {
                        const bootstrap = b.createdBy === "system";
                        const self = b.subjectType === "user" && b.subject === session.me.userId;
                        return (
                          <tr key={b.id}>
                            <td>
                              <SubjectCell binding={b} />
                            </td>
                            <td className="nowrap">{ROLE_LABELS[b.role]}</td>
                            <td className="muted">{scopeLabel(b, load.data.units, load.data.projects)}</td>
                            <td className="muted nowrap">
                              {formatDate(b.createdAt)}
                              <div className="hint">{bootstrap ? "Startup setting" : b.createdBy === "demo-seed" ? "Demo data" : b.createdBy}</div>
                            </td>
                            <td className="actions">
                              {bootstrap ? (
                                <span className="hint" title="Set by LAUNCHPAD_ADMIN_GROUP or LAUNCHPAD_ADMIN_EMAIL. Change it there.">
                                  Managed by config
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="button button-small"
                                  disabled={self && b.role === "platform_admin"}
                                  onClick={() => setRevoking(b)}
                                >
                                  Revoke
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <aside className="panel stack-tight" aria-labelledby="roles-title">
            <h2 id="roles-title">Roles</h2>
            <dl className="definitions">
              {Role.options.map((r) => (
                <div key={r}>
                  <dt>{ROLE_LABELS[r]}</dt>
                  <dd>{ROLE_DESCRIPTIONS[r]}</dd>
                </div>
              ))}
            </dl>
          </aside>
        </div>
      )}
      {granting && load.state === "ready" && (
        <GrantDialog
          units={load.data.units}
          projects={load.data.projects}
          allowGlobal={session.isPlatformAdmin}
          onClose={() => setGranting(false)}
          onDone={done}
        />
      )}
      {revoking && load.state === "ready" && (
        <RevokeDialog
          binding={revoking}
          scope={scopeLabel(revoking, load.data.units, load.data.projects)}
          onClose={() => setRevoking(undefined)}
          onDone={done}
        />
      )}
    </main>
  );
}
