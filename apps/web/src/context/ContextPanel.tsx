import { CONTEXT_CATEGORY_LABELS } from "@launchpad/core";
import { ApiError, contextApi } from "../api.js";
import { Link } from "../lib/router.js";
import { LoadError, Loading, useLoad } from "../lib/ui.js";
import { PriorityBadge } from "./ContextPage.js";

/** The company context documents agents follow in this project, broadest first. */
export function ContextPanel({ projectId }: { projectId: string }) {
  const [load, reload] = useLoad(
    () =>
      contextApi.forProject(projectId).catch((error: unknown) => {
        // Servers without company context get no panel.
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    [projectId],
  );
  if (load.state === "loading") return <Loading what="company context" />;
  if (load.state === "error") return <LoadError what="Company context" error={load.error} onRetry={reload} />;
  if (!load.data) return null;
  const { documents } = load.data;

  return (
    <section className="panel stack-tight" aria-labelledby="context-title">
      <div className="section-head">
        <div>
          <h2 id="context-title">Company context</h2>
          <p className="hint">Agents working on this project read these before they change it: required ones every time, the rest when the work touches their subject.</p>
        </div>
        <Link to="/context" className="button button-small">
          All documents
        </Link>
      </div>
      {documents.length === 0 ? (
        <p className="muted">No documents apply to this project yet. Admins and maintainers add them under Govern, Company context.</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Category</th>
                <th>Priority</th>
                <th>From</th>
              </tr>
            </thead>
            <tbody>
              {documents.map((d) => (
                <tr key={d.id}>
                  <td>
                    <Link to={`/context/${d.id}?projectId=${projectId}`} className="strong">
                      {d.title}
                    </Link>
                    <div className="hint">{d.summary}</div>
                  </td>
                  <td>{CONTEXT_CATEGORY_LABELS[d.category]}</td>
                  <td>
                    <PriorityBadge priority={d.priority} />
                  </td>
                  <td>{d.scopeName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
