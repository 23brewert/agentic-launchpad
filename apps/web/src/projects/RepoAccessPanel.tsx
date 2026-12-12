import { type Role, roleAllows } from "@launchpad/core";
import { useState } from "react";
import { api, type ProjectDetail } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { useSession } from "../lib/session.js";
import { Badge, describeError, Field, FormDialog } from "../lib/ui.js";
import { repoAccessBadge, repoAccessNeedsAttention, repoAccessVia } from "./repoAccess.js";

/**
 * The project's source repository and whether Launchpad can read it. Changing
 * the URL is for people only: it decides which builds pass the provenance gate.
 */
export function RepoAccessPanel({ project, onChanged }: { project: ProjectDetail; onChanged: () => void }) {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [changing, setChanging] = useState(false);
  const [repoUrl, setRepoUrl] = useState(project.repoUrl);
  const access = project.repoAccess ?? null;
  const badge = repoAccessBadge(access);
  const canChange = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "project.repository"));
  const via = access ? repoAccessVia(access) : undefined;

  async function recheck() {
    setBusy(true);
    setError(undefined);
    try {
      await api.recheckRepository(project.id);
      onChanged();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`panel stack-tight${repoAccessNeedsAttention(access) ? " panel-attention" : ""}`} aria-labelledby="repo-title">
      <div className="section-head">
        <div>
          <h2 id="repo-title">Source repository</h2>
          <p className="hint">
            Launchpad reads the repository's metadata, never its code, to confirm it exists and who can see it. Images must be built from this repository to pass
            the provenance gate.
          </p>
        </div>
        <span className="row">
          <button type="button" className="button button-small" disabled={busy} onClick={() => void recheck()}>
            {busy ? "Checking" : "Check again"}
          </button>
          {canChange && (
            <button type="button" className="button button-small" onClick={() => setChanging(true)}>
              Change repository
            </button>
          )}
        </span>
      </div>
      <div className="meta-row">
        <a href={project.repoUrl} target="_blank" rel="noreferrer" className="mono">
          {access?.fullName ?? project.repoUrl}
        </a>
        <Badge tone={badge.tone}>{badge.label}</Badge>
        {access && <span className="muted">Checked {formatDateTime(access.checkedAt)}</span>}
      </div>
      {access && access.status !== "accessible" && <p>{access.message}</p>}
      {via && access?.status === "accessible" && <p className="hint">Read {via}.</p>}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {changing && (
        <FormDialog
          title="Change the source repository"
          description="Launchpad checks the new repository before saving. Images registered from now on must be built from it to pass the provenance gate. The change is audited."
          submitLabel="Change repository"
          onClose={() => setChanging(false)}
          onSubmit={async () => {
            await api.changeRepository(project.id, repoUrl);
            setChanging(false);
            onChanged();
          }}
        >
          <Field label="Repository URL" htmlFor="repo-url" hint="HTTPS, or an SSH remote such as git@github.com:owner/repo.git.">
            <input id="repo-url" className="mono" required value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} />
          </Field>
        </FormDialog>
      )}
    </section>
  );
}
