import { roleAllows, type Role } from "@launchpad/core";
import { useEffect, useState } from "react";
import { type DeploymentRun, type DeploymentRunState, type DeploymentStep, deploymentsApi } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { Badge, describeError, FormDialog, type Tone } from "../lib/ui.js";

const STATE: Record<DeploymentRunState, { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "accent" },
  waiting_approval: { label: "Waiting for approval", tone: "warn" },
  rolling_out: { label: "Rolling out", tone: "accent" },
  succeeded: { label: "Succeeded", tone: "ok" },
  failed: { label: "Failed", tone: "error" },
  aborted: { label: "Aborted", tone: "neutral" },
  superseded: { label: "Replaced", tone: "neutral" },
};

const STEP_LABEL: Record<string, string> = {
  validate: "Check launchpad.yaml",
  inputs: "Environment inputs",
  approval: "Approval",
  images: "Admitted images",
  render: "Render manifests",
  capacity: "Capacity",
  commit: "Commit to GitOps",
  sync: "Fleet applies it",
  rollout: "Services ready",
};

export const ACTIVE: DeploymentRunState[] = ["running", "waiting_approval", "rolling_out"];

export function RunStateBadge({ state }: { state: DeploymentRunState }) {
  return <Badge tone={STATE[state].tone}>{STATE[state].label}</Badge>;
}

/** "1m 20s" between two times, or since `from` while running. */
export function duration(from?: string, to?: string, now = Date.now()): string {
  if (!from) return "";
  const ms = Math.max(0, (to ? Date.parse(to) : now) - Date.parse(from));
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The actions a run offers in its state. */
export function runActions(run: Pick<DeploymentRun, "state" | "images">): ("abort" | "retry" | "rollback")[] {
  if (run.state === "waiting_approval" || run.state === "rolling_out") return ["abort"];
  if (run.state === "failed" || run.state === "aborted" || run.state === "superseded") return ["retry"];
  if (run.state === "succeeded") return ["rollback"];
  return [];
}

const STEP_MARK: Record<DeploymentStep["state"], string> = { pending: "", running: "In progress", done: "Done", failed: "Failed", skipped: "Skipped" };

function Steps({ steps }: { steps: DeploymentStep[] }) {
  return (
    <ol className="run-steps">
      {steps.map((s) => (
        <li key={s.name} data-state={s.state}>
          <span className="run-step-name">{STEP_LABEL[s.name] ?? s.name}</span>
          <span className="run-step-state">{STEP_MARK[s.state]}</span>
          <span className="hint run-step-time">{s.startedAt ? duration(s.startedAt, s.finishedAt) : ""}</span>
          {s.message && <span className={`run-step-message${s.state === "failed" ? " error-text" : ""}`}>{s.message}</span>}
        </li>
      ))}
    </ol>
  );
}

function AbortDialog({ run, onClose, onDone }: { run: DeploymentRun; onClose: () => void; onDone: (message: string) => void }) {
  const [reason, setReason] = useState("");
  const [rollback, setRollback] = useState(true);
  return (
    <FormDialog
      title={`Abort the deploy of ${run.project.slug ?? "the project"} to ${run.environment}`}
      description={
        run.state === "waiting_approval"
          ? "The approval request is withdrawn and nothing is deployed."
          : "The run stops here. What it committed is replaced by the environment's last successful run, unless you keep it."
      }
      submitLabel="Abort"
      danger
      onClose={onClose}
      onSubmit={async () => {
        const result = await deploymentsApi.abort(run.id, { ...(reason.trim() ? { reason: reason.trim() } : {}), rollback });
        onDone(result.runId ? "Aborted and rolling back to the last successful run." : (result.message ?? "Aborted."));
      }}
    >
      <label className="field">
        <span className="label">Reason</span>
        <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For the audit log" />
      </label>
      {run.state === "rolling_out" && (
        <label className="check">
          <input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} />
          Roll back to the last successful run
        </label>
      )}
    </FormDialog>
  );
}

/** One run: summary row, and its steps when open. */
function RunRow({ run, showProject, canDeploy, onChanged }: { run: DeploymentRun; showProject: boolean; canDeploy: boolean; onChanged: (message?: string) => void }) {
  const [open, setOpen] = useState(ACTIVE.includes(run.state));
  const [aborting, setAborting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const current = run.steps.find((s) => s.state === "running" || s.state === "failed");
  const act = async (fn: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      onChanged(message);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <tr aria-expanded={open}>
        <td>
          <button type="button" className="link-button" onClick={() => setOpen(!open)} aria-label={open ? "Hide steps" : "Show steps"}>
            {open ? "Hide" : "Steps"}
          </button>
        </td>
        {showProject && (
          <td>
            <Link to={`/projects/${run.project.id}`}>{run.project.name ?? run.project.slug ?? run.project.id.slice(0, 8)}</Link>
          </td>
        )}
        <td>
          <span className="mono">{run.environment}</span>
          {run.cluster && <div className="hint">{run.cluster}</div>}
        </td>
        <td>
          <RunStateBadge state={run.state} />
          {run.kind !== "deploy" && <div className="hint">{run.kind === "rollback" ? "Rollback" : "Retry"}</div>}
        </td>
        <td className="run-current">
          {current ? (
            <>
              {STEP_LABEL[current.name] ?? current.name}
              {current.message && <div className="hint truncate" title={current.message}>{current.message}</div>}
            </>
          ) : run.error ? (
            <span className="hint truncate" title={run.error}>
              {run.error}
            </span>
          ) : (
            <span className="muted">{run.commit ? `Commit ${run.commit.sha.slice(0, 7)}` : ""}</span>
          )}
        </td>
        <td>
          {run.requestedBy}
          {run.actorType === "agent" && <div className="hint">AI agent</div>}
        </td>
        <td className="nowrap">
          {formatDateTime(run.createdAt)}
          <div className="hint">{duration(run.createdAt, run.finishedAt ?? undefined)}</div>
        </td>
        <td className="actions">
          {canDeploy &&
            runActions(run).map((a) =>
              a === "abort" ? (
                <button key={a} type="button" className="button button-small button-danger" disabled={busy} onClick={() => setAborting(true)}>
                  Abort
                </button>
              ) : a === "retry" ? (
                <button key={a} type="button" className="button button-small" disabled={busy} onClick={() => void act(() => deploymentsApi.retry(run.id), "Retrying.")}>
                  Retry
                </button>
              ) : (
                <button
                  key={a}
                  type="button"
                  className="button button-small"
                  disabled={busy}
                  onClick={() => void act(() => deploymentsApi.rollback(run.id), `Rolling ${run.environment} back to this run.`)}
                >
                  Roll back to this
                </button>
              ),
            )}
        </td>
      </tr>
      {(open || error) && (
        <tr className="run-detail">
          <td colSpan={showProject ? 8 : 7}>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            {open && (
              <div className="run-detail-body">
                <Steps steps={run.steps} />
                {run.images && (
                  <ul className="plain-list run-images">
                    {Object.entries(run.images).map(([svc, ref]) => (
                      <li key={svc}>
                        <span className="mono">{svc}</span> <span className="mono hint break">{ref}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </td>
        </tr>
      )}
      {aborting && (
        <AbortDialog
          run={run}
          onClose={() => setAborting(false)}
          onDone={(message) => {
            setAborting(false);
            onChanged(message);
          }}
        />
      )}
    </>
  );
}

/** A table of runs that refreshes itself while any is in progress. */
export function RunsTable(props: { projectId?: string; active?: boolean; limit?: number; emptyText: string }) {
  const session = useSession();
  const [runs, setRuns] = useState<DeploymentRun[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [tick, setTick] = useState(0);
  const { projectId, active, limit } = props;

  useEffect(() => {
    let stopped = false;
    deploymentsApi
      .list({ ...(projectId ? { projectId } : {}), ...(active ? { active: true } : {}), limit: limit ?? 50 })
      .then((r) => {
        if (!stopped) {
          setRuns(r.items);
          setError(undefined);
        }
      })
      .catch((e: unknown) => !stopped && setError(describeError(e)));
    return () => {
      stopped = true;
    };
  }, [projectId, active, limit, tick]);

  const live = runs?.some((r) => ACTIVE.includes(r.state)) ?? false;
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), live ? 4000 : 30000);
    return () => clearInterval(timer);
  }, [live]);

  // Deploy rights are per project; the API checks again on every action.
  const canDeploy = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "project.deploy"));
  if (error)
    return (
      <div className="empty">
        <p className="error-text">{error}</p>
      </div>
    );
  if (!runs)
    return (
      <div className="empty">
        <p className="loading">Loading deployments</p>
      </div>
    );
  return (
    <div>
      {notice && (
        <p className="ok-text run-notice" role="status">
          {notice}
        </p>
      )}
      {runs.length === 0 ? (
        <div className="empty">
          <p className="muted">{props.emptyText}</p>
        </div>
      ) : (
        <div className="table-scroll">
          <table className="table runs-table">
            <thead>
              <tr>
                <th>
                  <span className="visually-hidden">Steps</span>
                </th>
                {!projectId && <th>Project</th>}
                <th>Environment</th>
                <th>State</th>
                <th>Now</th>
                <th>Requested by</th>
                <th>Started</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <RunRow
                  key={run.id}
                  run={run}
                  showProject={!projectId}
                  canDeploy={canDeploy}
                  onChanged={(message) => {
                    setNotice(message);
                    setTick((t) => t + 1);
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
