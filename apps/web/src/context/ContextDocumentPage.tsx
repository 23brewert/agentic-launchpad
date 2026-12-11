import { CONTEXT_CATEGORY_LABELS } from "@launchpad/core";
import { useState } from "react";
import { api, contextApi, type ContextDocumentView, type ContextVersionView, type OrgUnit, type Project } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link, navigate } from "../lib/router.js";
import { FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { ContextDialog, PriorityBadge } from "./ContextPage.js";
import { approxTokens } from "./contextDraft.js";

interface PageData {
  doc: ContextDocumentView;
  versions: ContextVersionView[];
  units: OrgUnit[];
  projects: Project[];
}

/** One context document, any of its versions, and its history. */
export function ContextDocumentPage({ id }: { id: string }) {
  // Opened from a project page: team documents reach the reader through the project.
  const projectId = new URLSearchParams(window.location.search).get("projectId") ?? undefined;
  const [version, setVersion] = useState<number | undefined>();
  const [load, reload] = useLoad<PageData>(async () => {
    const opts = { ...(version ? { version } : {}), ...(projectId ? { projectId } : {}) };
    const [doc, history] = await Promise.all([contextApi.get(id, opts), contextApi.versions(id, projectId)]);
    const [units, projects] = doc.canManage ? await Promise.all([api.orgUnits(), api.projects()]) : [{ items: [] }, { items: [] }];
    return { doc, versions: history.versions, units: units.items, projects: projects.items };
  }, [id, version, projectId]);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);

  if (load.state === "loading") return <main className="shell-main"><Loading what="document" /></main>;
  if (load.state === "error") return <main className="shell-main"><LoadError what="Document" error={load.error} onRetry={reload} /></main>;
  const { doc, versions } = load.data;
  const old = doc.version !== doc.latestVersion;

  return (
    <main className="shell-main">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/context">Company context</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{doc.title}</span>
      </nav>
      <PageHeader
        title={doc.title}
        lead={doc.summary}
        actions={
          doc.canManage &&
          !old && (
            <>
              <button type="button" className="button" onClick={() => setRemoving(true)}>
                Remove
              </button>
              <button type="button" className="button button-primary" onClick={() => setEditing(true)}>
                Edit
              </button>
            </>
          )
        }
      />
      <div className="context-layout">
        <section className="panel stack-tight" aria-label="Document">
          <div className="row">
            <PriorityBadge priority={doc.priority} />
            <span className="hint">
              {CONTEXT_CATEGORY_LABELS[doc.category]}, {doc.scopeName}, version {doc.version}
              {old ? ` of ${doc.latestVersion}` : ""}, about {approxTokens(doc.body).toLocaleString()} tokens
            </span>
          </div>
          {old && (
            <p className="hint">
              This is an earlier version.{" "}
              <button type="button" className="link-button" onClick={() => setVersion(undefined)}>
                Show the latest
              </button>
            </p>
          )}
          <pre className="context-body">{doc.body}</pre>
        </section>
        <aside className="panel stack-tight" aria-labelledby="history-title">
          <h2 id="history-title">History</h2>
          <ol className="context-history">
            {versions.map((v) => (
              <li key={v.version} aria-current={v.version === doc.version ? "true" : undefined}>
                <button type="button" className="link-button" onClick={() => setVersion(v.version === doc.latestVersion ? undefined : v.version)}>
                  Version {v.version}
                </button>
                {v.changeNote && <div>{v.changeNote}</div>}
                <div className="hint">
                  {v.createdBy}, {formatDateTime(v.createdAt)}
                </div>
              </li>
            ))}
          </ol>
          <p className="hint">Agents read it with get_context_document; the id is <span className="mono">{doc.id}</span>.</p>
        </aside>
      </div>
      {editing && (
        <ContextDialog
          units={load.data.units}
          projects={load.data.projects}
          doc={doc}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            reload();
          }}
        />
      )}
      {removing && (
        <FormDialog
          title={`Remove ${doc.title}`}
          description="Agents stop seeing it at once. Its versions are removed too; the audit log keeps who removed it and when."
          submitLabel="Remove document"
          danger
          onClose={() => setRemoving(false)}
          onSubmit={async () => {
            await contextApi.remove(doc.id);
            navigate("/context");
          }}
        >
          {null}
        </FormDialog>
      )}
    </main>
  );
}
