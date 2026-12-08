import type { OrgUnitKind } from "@launchpad/core";
import { useState } from "react";
import { api, type CostCenter, type OrgUnit, type Project } from "../api.js";
import { buildOrgTree, KIND_LABELS, type OrgNode, slugify, unitPath, unitsManagedBy } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

const CHILD_KIND: Record<OrgUnitKind, OrgUnitKind | undefined> = {
  company: "department",
  department: "team",
  team: undefined,
};

type DialogState =
  | { kind: "create-unit"; unitKind: OrgUnitKind; parent?: OrgUnit }
  | { kind: "rename"; unit: OrgUnit }
  | { kind: "cost-center"; owner: OrgUnit };

interface OrgData {
  units: OrgUnit[];
  costCenters: CostCenter[];
  projects: Project[];
}

function TreeNode(props: { node: OrgNode; selected: string; onSelect: (id: string) => void; projectCounts: Map<string, number> }) {
  const { node, selected } = props;
  const count = props.projectCounts.get(node.unit.id) ?? 0;
  return (
    <li role="treeitem" aria-selected={selected === node.unit.id} aria-expanded={node.children.length ? true : undefined}>
      <button
        type="button"
        className="tree-row"
        aria-current={selected === node.unit.id ? "true" : undefined}
        onClick={() => props.onSelect(node.unit.id)}
      >
        <span className="tree-name">{node.unit.name}</span>
        <span className="tree-meta">{node.unit.kind === "team" ? `${count} ${count === 1 ? "project" : "projects"}` : KIND_LABELS[node.unit.kind]}</span>
      </button>
      {node.children.length > 0 && (
        <ul role="group">
          {node.children.map((child) => (
            <TreeNode key={child.unit.id} {...props} node={child} />
          ))}
        </ul>
      )}
    </li>
  );
}

function UnitDialog({ state, onClose, onDone }: { state: DialogState; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(state.kind === "rename" ? state.unit.name : "");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [code, setCode] = useState("");
  const effectiveSlug = slugEdited ? slug : slugify(name);

  if (state.kind === "rename") {
    return (
      <FormDialog
        title={`Rename ${state.unit.name}`}
        description="The slug stays the same, so namespaces and bindings keep working."
        submitLabel="Save name"
        onClose={onClose}
        onSubmit={async () => {
          await api.renameOrgUnit(state.unit.id, name);
          onDone();
        }}
      >
        <Field label="Name" htmlFor="unit-name">
          <input id="unit-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      </FormDialog>
    );
  }

  if (state.kind === "cost-center") {
    return (
      <FormDialog
        title="Add cost center"
        description={`Owned by ${state.owner.name}. Projects charge their usage to a cost center.`}
        submitLabel="Add cost center"
        onClose={onClose}
        onSubmit={async () => {
          await api.createCostCenter({ code, name, ownerUnitId: state.owner.id });
          onDone();
        }}
      >
        <Field label="Code" htmlFor="cc-code" hint="As it appears in your finance system, for example CC-4120.">
          <input
            id="cc-code"
            className="mono"
            required
            maxLength={64}
            pattern="[A-Za-z0-9._\-]+"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
        <Field label="Name" htmlFor="cc-name">
          <input id="cc-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      </FormDialog>
    );
  }

  const label = KIND_LABELS[state.unitKind].toLowerCase();
  return (
    <FormDialog
      title={`Add ${label}`}
      description={state.parent ? `Inside ${state.parent.name}.` : "The top of your organization. There is one company per install."}
      submitLabel={`Add ${label}`}
      onClose={onClose}
      onSubmit={async () => {
        await api.createOrgUnit({
          kind: state.unitKind,
          name,
          slug: effectiveSlug,
          ...(state.parent ? { parentId: state.parent.id } : {}),
        });
        onDone();
      }}
    >
      <Field label="Name" htmlFor="unit-name">
        <input id="unit-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Slug" htmlFor="unit-slug" hint="Lowercase letters, digits and hyphens. Cannot be changed later.">
        <input
          id="unit-slug"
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
    </FormDialog>
  );
}

function UnitDetail(props: {
  unit: OrgUnit;
  data: OrgData;
  canManage: boolean;
  onDialog: (state: DialogState) => void;
  onSelect: (id: string) => void;
}) {
  const { unit, data } = props;
  const children = data.units.filter((u) => u.parentId === unit.id).sort((a, b) => a.name.localeCompare(b.name));
  const childKind = CHILD_KIND[unit.kind];
  const ownedCostCenters = data.costCenters.filter((c) => c.ownerUnitId === unit.id);
  const projects = data.projects.filter((p) => p.teamId === unit.id);

  return (
    <section className="panel stack" aria-labelledby="unit-title">
      <div className="section-head">
        <div>
          <span className="eyebrow">{KIND_LABELS[unit.kind]}</span>
          <h2 id="unit-title">{unit.name}</h2>
          <p className="hint">
            <span className="mono">{unit.slug}</span>
            {unit.parentId && <> in {unitPath(data.units, unit.parentId)}</>}
          </p>
        </div>
        {props.canManage && (
          <div className="row">
            <button type="button" className="button button-small" onClick={() => props.onDialog({ kind: "rename", unit })}>
              Rename
            </button>
            {childKind && (
              <button
                type="button"
                className="button button-small button-primary"
                onClick={() => props.onDialog({ kind: "create-unit", unitKind: childKind, parent: unit })}
              >
                Add {KIND_LABELS[childKind].toLowerCase()}
              </button>
            )}
          </div>
        )}
      </div>

      {childKind && (
        <div className="stack-tight">
          <h3>{childKind === "department" ? "Departments" : "Teams"}</h3>
          {children.length === 0 ? (
            <p className="hint">No {childKind === "department" ? "departments" : "teams"} yet.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Slug</th>
                  <th className="num">{childKind === "department" ? "Teams" : "Projects"}</th>
                </tr>
              </thead>
              <tbody>
                {children.map((child) => (
                  <tr key={child.id}>
                    <td>
                      <button type="button" className="link-button" onClick={() => props.onSelect(child.id)}>
                        {child.name}
                      </button>
                    </td>
                    <td className="mono muted">{child.slug}</td>
                    <td className="num">
                      {child.kind === "team"
                        ? data.projects.filter((p) => p.teamId === child.id).length
                        : data.units.filter((u) => u.parentId === child.id).length}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {unit.kind === "team" && (
        <div className="stack-tight">
          <h3>Projects</h3>
          {projects.length === 0 ? (
            <p className="hint">No projects you can see in this team.</p>
          ) : (
            <ul className="plain-list">
              {projects.map((p) => (
                <li key={p.id}>
                  <Link to={`/projects/${p.id}`}>{p.name}</Link> <span className="mono muted">{p.slug}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="stack-tight">
        <div className="section-head">
          <h3>Cost centers owned here</h3>
          {props.canManage && (
            <button type="button" className="button button-small" onClick={() => props.onDialog({ kind: "cost-center", owner: unit })}>
              Add cost center
            </button>
          )}
        </div>
        {ownedCostCenters.length === 0 ? (
          <p className="hint">None.</p>
        ) : (
          <ul className="plain-list">
            {ownedCostCenters.map((c) => (
              <li key={c.id}>
                <span className="mono">{c.code}</span> <span className="muted">{c.name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function OrgPage() {
  const session = useSession();
  const [load, reload] = useLoad(async (): Promise<OrgData> => {
    const [units, costCenters, projects] = await Promise.all([api.orgUnits(), api.costCenters(), api.projects()]);
    return { units: units.items, costCenters: costCenters.items, projects: projects.items };
  });
  const [selected, setSelected] = useState<string | undefined>();
  const [dialog, setDialog] = useState<DialogState | undefined>();

  if (load.state === "loading") {
    return (
      <main className="shell-main">
        <PageHeader eyebrow="Govern" title="Organization" />
        <Loading what="the organization" />
      </main>
    );
  }
  if (load.state === "error") {
    return (
      <main className="shell-main">
        <PageHeader eyebrow="Govern" title="Organization" />
        <LoadError what="The organization" error={load.error} onRetry={reload} />
      </main>
    );
  }

  const data = load.data;
  const tree = buildOrgTree(data.units);
  const managed = unitsManagedBy(session.bindings, data.units);
  const canManage = (id: string) => managed === "all" || managed.has(id);
  const selectedUnit = data.units.find((u) => u.id === selected) ?? tree?.unit;
  const projectCounts = new Map<string, number>();
  for (const p of data.projects) projectCounts.set(p.teamId, (projectCounts.get(p.teamId) ?? 0) + 1);

  const done = () => {
    setDialog(undefined);
    reload();
  };

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Govern"
        title="Organization"
        lead="Company, departments and teams. Projects belong to a team, roles granted on a unit apply to everything below it, and spend rolls up through cost centers."
      />

      {!tree ? (
        <section className="panel">
          <EmptyState
            title="Set up your company first"
            action={
              session.isPlatformAdmin ? (
                <button type="button" className="button button-primary" onClick={() => setDialog({ kind: "create-unit", unitKind: "company" })}>
                  Add company
                </button>
              ) : undefined
            }
          >
            {session.isPlatformAdmin
              ? "Add the company, then its departments and teams. Teams own projects."
              : "A platform admin has not set up the organization yet."}
          </EmptyState>
        </section>
      ) : (
        <div className="split">
          <nav className="panel tree-panel" aria-label="Organization tree">
            <ul role="tree" className="tree">
              <TreeNode node={tree} selected={selectedUnit?.id ?? ""} onSelect={setSelected} projectCounts={projectCounts} />
            </ul>
          </nav>
          {selectedUnit && (
            <UnitDetail
              unit={selectedUnit}
              data={data}
              canManage={canManage(selectedUnit.id)}
              onDialog={setDialog}
              onSelect={setSelected}
            />
          )}
        </div>
      )}

      {data.costCenters.length > 0 && (
        <section className="panel flush" aria-labelledby="cc-title">
          <div className="section-head padded">
            <h2 id="cc-title">Cost centers</h2>
            <Badge tone="neutral">{data.costCenters.length}</Badge>
          </div>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Owner</th>
                  <th className="num">Projects</th>
                </tr>
              </thead>
              <tbody>
                {data.costCenters.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code}</td>
                    <td>{c.name}</td>
                    <td className="muted">{unitPath(data.units, c.ownerUnitId)}</td>
                    <td className="num">{data.projects.filter((p) => p.costCenterId === c.id).length}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {dialog && <UnitDialog state={dialog} onClose={() => setDialog(undefined)} onDone={done} />}
    </main>
  );
}
