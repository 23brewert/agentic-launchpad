import { CONTEXT_BODY_MAX, CONTEXT_CATEGORIES, CONTEXT_CATEGORY_LABELS, type ContextDocumentSummary, type Role, roleAllows } from "@launchpad/core";
import { useState } from "react";
import { api, contextApi, type ContextDocumentView, type OrgUnit, type Project } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { approxTokens, type ContextForm, emptyForm, formFrom, formToDraft, withTitle } from "./contextDraft.js";

type Row = ContextDocumentSummary & { canManage: boolean };

interface PageData {
  documents: Row[];
  units: OrgUnit[];
  projects: Project[];
}

export function PriorityBadge({ priority }: { priority: ContextDocumentSummary["priority"] }) {
  return priority === "required" ? <Badge tone="accent">Required</Badge> : <Badge tone="neutral">Reference</Badge>;
}

/** Create or edit a document. Saving an edit adds a version. */
export function ContextDialog(props: { units: OrgUnit[]; projects: Project[]; doc?: ContextDocumentView; onClose: () => void; onSaved: (doc: ContextDocumentView) => void }) {
  const [form, setForm] = useState<ContextForm>(() => (props.doc ? formFrom(props.doc) : emptyForm()));
  const set = (patch: Partial<ContextForm>) => setForm((f) => ({ ...f, ...patch }));
  const units = props.units.filter((u) => u.kind !== "company");
  const tokens = approxTokens(form.body);

  return (
    <FormDialog
      title={props.doc ? `Edit ${props.doc.title}` : "Add a context document"}
      description="Agents read these documents over MCP before they write code, configuration or text. Required documents are read every time; reference documents when the work touches their subject. Every save keeps the previous version."
      submitLabel={props.doc ? "Save new version" : "Add document"}
      onClose={props.onClose}
      onSubmit={async () => {
        const draft = formToDraft(form);
        props.onSaved(props.doc ? await contextApi.update(props.doc.id, draft) : await contextApi.create(draft));
      }}
    >
      <div className="form-grid">
        <Field label="Title" htmlFor="ctx-title">
          <input id="ctx-title" required maxLength={120} value={form.title} onChange={(e) => setForm((f) => withTitle(f, e.target.value))} />
        </Field>
        <Field label="Slug" htmlFor="ctx-slug" hint="Short id agents can refer to. Lowercase letters, digits and hyphens.">
          <input id="ctx-slug" className="mono" required maxLength={64} value={form.slug} onChange={(e) => set({ slug: e.target.value, slugEdited: true })} />
        </Field>
        <Field label="Category" htmlFor="ctx-category">
          <select id="ctx-category" value={form.category} onChange={(e) => set({ category: e.target.value as ContextForm["category"] })}>
            {CONTEXT_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CONTEXT_CATEGORY_LABELS[c]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority" htmlFor="ctx-priority" hint="Required documents are read before any change. Keep them short.">
          <select id="ctx-priority" value={form.priority} onChange={(e) => set({ priority: e.target.value as ContextForm["priority"] })}>
            <option value="required">Required</option>
            <option value="reference">Reference</option>
          </select>
        </Field>
      </div>
      <Field label="Summary" htmlFor="ctx-summary" hint="One or two sentences: what it covers and when to read it. Agents see this in lists.">
        <input id="ctx-summary" required maxLength={300} value={form.summary} onChange={(e) => set({ summary: e.target.value })} />
      </Field>
      <Field label="Document (Markdown)" htmlFor="ctx-body" hint={`About ${tokens.toLocaleString()} tokens for an agent to read. Up to ${CONTEXT_BODY_MAX.toLocaleString()} characters.`}>
        <textarea id="ctx-body" className="mono context-editor" required rows={18} maxLength={CONTEXT_BODY_MAX} value={form.body} onChange={(e) => set({ body: e.target.value })} />
      </Field>
      <div className="form-grid">
        <Field label="Applies to" htmlFor="ctx-scope">
          <select id="ctx-scope" value={form.scopeType} onChange={(e) => set({ scopeType: e.target.value as ContextForm["scopeType"], scopeId: "" })}>
            <option value="global">Whole company</option>
            <option value="org_unit">A department or team</option>
            <option value="project">One project</option>
          </select>
        </Field>
        {form.scopeType !== "global" && (
          <Field label={form.scopeType === "org_unit" ? "Department or team" : "Project"} htmlFor="ctx-scope-id">
            <select id="ctx-scope-id" required value={form.scopeId} onChange={(e) => set({ scopeId: e.target.value })}>
              <option value="">Choose</option>
              {(form.scopeType === "org_unit" ? units : props.projects).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {props.doc && (
        <Field label="What changed (optional)" htmlFor="ctx-note" hint="Shown in the version history.">
          <input id="ctx-note" maxLength={200} value={form.changeNote} onChange={(e) => set({ changeNote: e.target.value })} />
        </Field>
      )}
    </FormDialog>
  );
}

export function ContextPage() {
  const [load, reload] = useLoad<PageData>(async () => {
    const [list, units, projects] = await Promise.all([contextApi.list(), api.orgUnits(), api.projects()]);
    return { documents: list.documents, units: units.items, projects: projects.items };
  });
  const [adding, setAdding] = useState(false);
  const session = useSession();
  const canAdd = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "context.manage"));

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Govern"
        title="Company context"
        lead="Design guidelines, security rules, engineering standards and writing style for AI agents to follow. Agents list the documents that apply to their project and read them over MCP. A team or project document adds detail to the company's and never relaxes it."
        actions={
          load.state === "ready" &&
          canAdd && (
            <button type="button" className="button button-primary" onClick={() => setAdding(true)}>
              Add a document
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="context documents" />}
      {load.state === "error" && <LoadError what="Context documents" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <section className="panel flush">
          {load.data.documents.length === 0 ? (
            <EmptyState
              title="No context documents yet"
              action={
                canAdd && (
                  <button type="button" className="button" onClick={() => setAdding(true)}>
                    Add a document
                  </button>
                )
              }
            >
              Start with the rules agents get wrong most often: security rules, your design system and the tone of user-facing text.
            </EmptyState>
          ) : (
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Category</th>
                    <th>Priority</th>
                    <th>Applies to</th>
                    <th className="num">Version</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {load.data.documents.map((d) => (
                    <tr key={d.id}>
                      <td>
                        <Link to={`/context/${d.id}`} className="strong">
                          {d.title}
                        </Link>
                        <div className="hint">{d.summary}</div>
                      </td>
                      <td>{CONTEXT_CATEGORY_LABELS[d.category]}</td>
                      <td>
                        <PriorityBadge priority={d.priority} />
                      </td>
                      <td>{d.scopeName}</td>
                      <td className="num">{d.version}</td>
                      <td className="muted nowrap">
                        {formatDateTime(d.updatedAt)}
                        <div className="hint">{d.updatedBy}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {adding && load.state === "ready" && (
        <ContextDialog
          units={load.data.units}
          projects={load.data.projects}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            reload();
          }}
        />
      )}
    </main>
  );
}
