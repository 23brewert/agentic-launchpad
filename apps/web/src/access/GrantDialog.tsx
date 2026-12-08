import { Role, type Role as RoleValue } from "@launchpad/core";
import { useState } from "react";
import { api, type OrgUnit, type Project, type ScopeType } from "../api.js";
import { buildOrgTree, type OrgNode, ROLE_DESCRIPTIONS, ROLE_LABELS } from "../lib/model.js";
import { Field, FormDialog } from "../lib/ui.js";

const ROLES = Role.options;

function flatten(node: OrgNode | undefined, depth = 0): { unit: OrgUnit; depth: number }[] {
  if (!node) return [];
  return [{ unit: node.unit, depth }, ...node.children.flatMap((child) => flatten(child, depth + 1))];
}

/**
 * Grants a role to an IdP group or a user. With `fixedProject` the scope is
 * locked to that project (used on the project page).
 */
export function GrantDialog(props: {
  units: OrgUnit[];
  projects: Project[];
  fixedProject?: Project;
  allowGlobal: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [subjectType, setSubjectType] = useState<"group" | "user">("group");
  const [subject, setSubject] = useState("");
  const [role, setRole] = useState<RoleValue>(props.fixedProject ? "developer" : "viewer");
  const [scopeType, setScopeType] = useState<ScopeType>(props.fixedProject ? "project" : "org_unit");
  const unitOptions = flatten(buildOrgTree(props.units));
  const [unitId, setUnitId] = useState(unitOptions[0]?.unit.id ?? "");
  const [projectId, setProjectId] = useState(props.fixedProject?.id ?? props.projects[0]?.id ?? "");

  // platform_admin only exists at global scope.
  const roles = ROLES.filter((r) => r !== "platform_admin" || (props.allowGlobal && !props.fixedProject));
  const effectiveScope: ScopeType = role === "platform_admin" ? "global" : scopeType;

  return (
    <FormDialog
      title={props.fixedProject ? `Grant access to ${props.fixedProject.name}` : "Grant access"}
      description="Roles are checked on every API call and every agent tool call. Group names must match the IdP groups claim exactly, including case."
      submitLabel="Grant role"
      onClose={props.onClose}
      onSubmit={async () => {
        await api.createRoleBinding({
          subjectType,
          subject: subject.trim(),
          role,
          scopeType: effectiveScope,
          ...(effectiveScope === "org_unit" ? { scopeId: unitId } : {}),
          ...(effectiveScope === "project" ? { scopeId: projectId } : {}),
        });
        props.onDone();
      }}
    >
      <fieldset className="segmented">
        <legend>Grant to</legend>
        <label>
          <input type="radio" name="subject-type" checked={subjectType === "group"} onChange={() => setSubjectType("group")} />
          IdP group
        </label>
        <label>
          <input type="radio" name="subject-type" checked={subjectType === "user"} onChange={() => setSubjectType("user")} />
          Single user
        </label>
      </fieldset>
      <Field
        label={subjectType === "group" ? "Group name" : "User id"}
        htmlFor="grant-subject"
        hint={
          subjectType === "group"
            ? "For example launchpad-payments-devs. Prefer groups: access then follows your IdP."
            : "The user's Launchpad id. They can find it under their name in the sidebar."
        }
      >
        <input
          id="grant-subject"
          className="mono"
          required
          maxLength={256}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
        />
      </Field>
      <Field label="Role" htmlFor="grant-role" hint={ROLE_DESCRIPTIONS[role]}>
        <select id="grant-role" value={role} onChange={(e) => setRole(e.target.value as RoleValue)}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </select>
      </Field>
      {!props.fixedProject && role !== "platform_admin" && (
        <Field label="Applies to" htmlFor="grant-scope" hint="A role on a unit covers every team and project below it.">
          <select id="grant-scope" value={scopeType} onChange={(e) => setScopeType(e.target.value as ScopeType)}>
            {props.allowGlobal && <option value="global">Everything</option>}
            <option value="org_unit">An org unit</option>
            <option value="project">One project</option>
          </select>
        </Field>
      )}
      {!props.fixedProject && effectiveScope === "org_unit" && (
        <Field label="Org unit" htmlFor="grant-unit">
          <select id="grant-unit" value={unitId} onChange={(e) => setUnitId(e.target.value)} required>
            {unitOptions.map(({ unit, depth }) => (
              <option key={unit.id} value={unit.id}>
                {`${"   ".repeat(depth)}${unit.name}`}
              </option>
            ))}
          </select>
        </Field>
      )}
      {!props.fixedProject && effectiveScope === "project" && (
        <Field label="Project" htmlFor="grant-project">
          <select id="grant-project" value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
            {props.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
      )}
    </FormDialog>
  );
}
