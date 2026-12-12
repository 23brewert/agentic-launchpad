import { roleAllows, type Role } from "@launchpad/core";
import { type FormEvent, useState } from "react";
import { ApiError, api, costRatesApi, type Cluster, type RolloutAction, type ServiceStatus, type EnvironmentDefinition, type EnvironmentRuntime, type EnvironmentView, type ProjectDetail } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { Badge, describeError, Field, FormDialog, type Tone, useLoad } from "../lib/ui.js";
import { LogsDialog } from "./LogsDialog.js";
import { DeployDialog } from "./DeployDialog.js";
import { type FitView, capacityApi } from "../capacity/capacity.js";
import { useSession } from "../lib/session.js";
import { rolloutSummary } from "./rollout.js";
import { formatMoney } from "../spend/spend.js";
import { coverageText, ruleLabel, runtimeBadge, trafficSummary } from "./runtime.js";

/** Badge for an environment: phase from the cluster agent, or why there is none. */
export function environmentBadge(env: EnvironmentView): { label: string; tone: Tone } {
  if (!env.cluster) return { label: "Not placed", tone: "neutral" };
  if (env.inputsMissing?.length) return { label: "Needs values", tone: "warn" };
  if (env.waitingForSecrets && env.status && !env.status.stale) return { label: "Waiting for secret values", tone: "warn" };
  if (!env.status) return { label: "No report yet", tone: "neutral" };
  if (env.status.stale) return { label: "Agent silent", tone: "warn" };
  if (env.status.phase === "ready") return { label: "Healthy", tone: "ok" };
  if (env.status.phase === "progressing") return { label: "Rolling out", tone: "accent" };
  return { label: "Degraded", tone: "error" };
}

function fallbackViews(project: ProjectDetail): EnvironmentView[] {
  return project.environments.map((env) => ({
    id: env.id,
    name: env.name,
    label: env.label,
    tier: env.tier,
    namespace: env.namespace,
    cluster: env.clusterId ? { name: env.clusterId, baseDomain: "" } : null,
    status: null,
  }));
}

function Placement(props: { project: ProjectDetail; env: EnvironmentView; clusters: Cluster[]; onPlaced: () => void }) {
  const admin = useSession().isPlatformAdmin;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [refused, setRefused] = useState<{ cluster: string; fit: FitView; alternatives: string[] } | undefined>();
  const [warning, setWarning] = useState<string | undefined>();
  const [reason, setReason] = useState("");
  const id = `place-${props.env.name ?? props.env.tier}`;
  // Each cluster's monthly price for this environment, and the cheapest one with room.
  const [pricing] = useLoad(async () => {
    const [check, rates] = await Promise.all([
      capacityApi.checkPlacement({ projectId: props.project.id, tier: props.env.name ?? props.env.tier }),
      costRatesApi.get().catch(() => undefined),
    ]);
    return { fits: check.fits ?? [], recommended: check.recommended, currency: rates?.currency ?? "USD" };
  }, [props.project.id, props.env.name, props.env.tier, props.clusters.length]);
  const priced = pricing.state === "ready" ? pricing.data : undefined;
  const costOf = (cluster: string) => priced?.fits.find((f) => f.cluster === cluster)?.monthlyCost;

  async function place(cluster: string | null, overrideReason?: string) {
    setBusy(true);
    setError(undefined);
    setWarning(undefined);
    try {
      if (cluster && !overrideReason) {
        // Check first, so a refusal explains itself before anything changes.
        const check = await capacityApi.checkPlacement({ projectId: props.project.id, tier: props.env.name ?? props.env.tier, cluster });
        if (check.fit?.result === "refuse" && check.policy.placement === "refuse") {
          setRefused({ cluster, fit: check.fit, alternatives: check.alternatives ?? [] });
          return;
        }
        if (check.fit && check.fit.result !== "fits") setWarning([...check.fit.shortfalls.map((x) => x.message), ...check.fit.warnings].join(". "));
      }
      await api.placeEnvironment(props.project.id, props.env.name ?? props.env.tier, cluster, overrideReason);
      setRefused(undefined);
      props.onPlaced();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field">
      <label htmlFor={id}>Cluster</label>
      <select id={id} value={props.env.cluster?.name ?? ""} disabled={busy} onChange={(e) => void place(e.target.value || null)}>
        <option value="">Not placed</option>
        {props.clusters.map((c) => {
          const cost = costOf(c.name);
          return (
            <option key={c.name} value={c.name}>
              {c.name}
              {cost !== undefined && priced ? `, about ${formatMoney(cost, priced.currency)} a month` : ""}
            </option>
          );
        })}
      </select>
      {priced?.recommended && priced.recommended !== props.env.cluster?.name && (
        <span className="field-hint">
          Cheapest with room: <span className="mono">{priced.recommended}</span>
          {costOf(priced.recommended) !== undefined && `, about ${formatMoney(costOf(priced.recommended)!, priced.currency)} a month for the ${props.env.tier} quota`}
        </span>
      )}
      {warning && <span className="field-hint">Placed with a warning: {warning}</span>}
      {refused && (
        <div className="field-hint error-text" role="alert">
          {props.env.label ?? props.env.tier} does not fit on {refused.cluster}: {refused.fit.shortfalls.map((x) => x.message).join("; ")}.
          {refused.alternatives.length > 0 && ` It fits on ${refused.alternatives.join(", ")}.`}
          {admin && (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void place(refused.cluster, reason.trim());
              }}
            >
              <input
                className="input"
                aria-label="Reason for overriding the capacity check"
                placeholder="Reason, for example: nodes arrive Monday"
                required
                minLength={10}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <button type="submit" className="button button-small button-danger" disabled={busy}>
                Place anyway
              </button>
            </form>
          )}
        </div>
      )}
      {error && (
        <span className="field-hint error-text" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/** Traffic and runtime findings, when the cluster agent reports them. */
function RuntimeFacts(props: { tier: string; traffic: NonNullable<EnvironmentView["status"]>["traffic"]; runtime: EnvironmentRuntime | undefined }) {
  const { traffic, runtime } = props;
  if (!traffic && !runtime) return null;
  const badge = runtimeBadge(runtime);
  const coverage = runtime && coverageText(runtime);
  const drops = runtime?.policyDrops;
  return (
    <ul className="env-list" aria-label={`${props.tier} traffic and runtime`}>
      {traffic && (
        <li title={`Source: ${traffic.source}`}>
          <span>Traffic</span>
          <span className="muted">{trafficSummary(traffic)}</span>
        </li>
      )}
      {runtime && (
        <li title={coverage ? `Tetragon findings, ${coverage}` : "Tetragon is not reporting for this cluster"}>
          <span>Runtime</span>
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </li>
      )}
      {runtime?.findings?.rules.slice(0, 3).map((rule) => (
        <li key={rule.policy} title={rule.lastSeenAt ? `Last seen ${formatDateTime(rule.lastSeenAt)}` : rule.policy}>
          <span className="hint">{ruleLabel(rule.policy)}</span>
          <span className={rule.severity === "critical" || rule.severity === "high" ? "error-text" : "muted"}>
            {rule.count} {rule.severity}
          </span>
        </li>
      ))}
      {drops && (drops.ingress > 0 || drops.egress > 0) && (
        <li title="Flows denied by network policy (Hubble)">
          <span className="hint">Policy drops</span>
          <span className="muted">
            {drops.ingress} in, {drops.egress} out
          </span>
        </li>
      )}
    </ul>
  );
}

/** Values a person must set before this environment deploys, such as a partner account id. */
function InputsForm(props: { projectId: string; env: EnvironmentView; onSaved: () => void }) {
  const [load] = useLoad(() => api.environmentInputs(props.projectId, props.env.name ?? props.env.tier), [props.projectId, props.env.name, props.env.tier]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const missing = new Set((props.env.inputsMissing ?? []).map((i) => i.name));

  async function save(event: FormEvent) {
    event.preventDefault();
    const changed = Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== "").map(([k, v]) => [k, v.trim()]));
    if (Object.keys(changed).length === 0) return setError("Fill in at least one value.");
    setBusy(true);
    setError(undefined);
    try {
      await api.setEnvironmentInputs(props.projectId, props.env.name ?? props.env.tier, changed);
      setValues({});
      props.onSaved();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  const items = load.state === "ready" ? load.data.items : (props.env.inputsMissing ?? []).map((i) => ({ ...i, value: null, set: false, setBy: null, setAt: null }));
  return (
    <form className="env-inputs stack-tight" onSubmit={(e) => void save(e)} aria-label={`${props.env.tier} inputs`}>
      <span className="label">Values needed before {props.env.label ?? props.env.tier} can deploy</span>
      {items.map((i) => (
        <div className="field" key={i.name}>
          <label htmlFor={`input-${props.env.name ?? props.env.tier}-${i.name}`}>
            <span className="mono">{i.name}</span> {missing.has(i.name) && <Badge tone="warn">Not set</Badge>}
          </label>
          <input
            id={`input-${props.env.name ?? props.env.tier}-${i.name}`}
            className="input"
            maxLength={4096}
            placeholder={i.value ?? i.example ?? ""}
            value={values[i.name] ?? ""}
            onChange={(e) => setValues({ ...values, [i.name]: e.target.value })}
          />
          <span className="field-hint">
            {i.description}
            {i.setBy && ` Set by ${i.setBy}.`}
          </span>
        </div>
      ))}
      <p className="hint">These are plain settings saved in Git with the manifests. Never enter a password or key here; those belong in a secret store.</p>
      {error && <span className="error-text">{error}</span>}
      <div>
        <button type="submit" className="button button-small" disabled={busy}>
          Save values
        </button>
      </div>
    </form>
  );
}

function SecretsWaiting({ env }: { env: EnvironmentView }) {
  const waiting = (env.status?.secrets ?? []).filter((s) => !s.ready);
  if (waiting.length === 0) return null;
  return (
    <div className="env-inputs" role="status">
      <span className="label">Waiting for secret values</span>
      <ul className="env-list" aria-label={`${env.tier} secrets`}>
        {waiting.map((s) => (
          <li key={s.name} title={s.message}>
            <span className="mono">{s.name}</span>
            <span className="muted">{s.reason ?? "Not synced"}</span>
          </li>
        ))}
      </ul>
      <span className="hint">Put the values in the secret store at the key shown under Secrets. The environment picks them up on the next sync.</span>
    </div>
  );
}

function Card(props: {
  project: ProjectDetail;
  env: EnvironmentView;
  clusters: Cluster[] | undefined;
  onPlaced: () => void;
  /** Offered when the person may change the project and it has more than one environment. */
  onRemove?: () => void;
  canReadLogs?: boolean;
  canDeploy?: boolean;
  canApprove?: boolean;
}) {
  const { env } = props;
  const [deploying, setDeploying] = useState(false);
  const [readingLogs, setReadingLogs] = useState(false);
  const badge = environmentBadge(env);
  const urls = Object.entries(env.status?.urls ?? {});
  return (
    <div className="env-card">
      <div className="env-card-head">
        <span className="env-name">
          {env.label ?? env.tier}
          {env.name && env.name !== env.tier && <span className="hint"> {env.tier} level</span>}
        </span>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      <dl className="env-facts">
        <div>
          <dt>Namespace</dt>
          <dd className="mono">{env.namespace}</dd>
        </div>
        {!props.clusters && (
          <div>
            <dt>Cluster</dt>
            <dd>{env.cluster ? <span className="mono">{env.cluster.name}</span> : <span className="muted">Not placed yet</span>}</dd>
          </div>
        )}
      </dl>
      {props.clusters && <Placement project={props.project} env={env} clusters={props.clusters} onPlaced={props.onPlaced} />}
      {(env.inputsMissing?.length ?? 0) > 0 && <InputsForm projectId={props.project.id} env={env} onSaved={props.onPlaced} />}
      <SecretsWaiting env={env} />
      {env.status && (
        <>
          {env.status.services.length > 0 && (
            <ul className="env-list" aria-label={`${env.tier} services`}>
              {env.status.services.map((s) => (
                <li key={s.name} title={s.message ?? s.image}>
                  <span className="mono">{s.name}</span>
                  <span className={s.failed ? "error-text" : s.ready ? "ok-text" : "muted"}>
                    {s.readyReplicas}/{s.desiredReplicas} ready
                  </span>
                </li>
              ))}
            </ul>
          )}
          {env.status.dependencies.length > 0 && (
            <ul className="env-list" aria-label={`${env.tier} dependencies`}>
              {env.status.dependencies.map((d) => (
                <li key={d.name} title={d.message}>
                  <span>
                    <span className="mono">{d.name}</span> <span className="hint">{d.kind}</span>
                  </span>
                  <span className={d.ready ? "ok-text" : "muted"}>{d.ready ? "Ready" : "Not ready"}</span>
                </li>
              ))}
            </ul>
          )}
          {env.status.services
            .filter((s) => s.rollout)
            .map((s) => (
              <RolloutRow key={`rollout-${s.name}`} project={props.project} env={env} service={s} canDeploy={props.canDeploy ?? false} canApprove={props.canApprove ?? false} onDone={props.onPlaced} />
            ))}
          <PodProblems items={[...env.status.services, ...env.status.dependencies]} />
          <RuntimeFacts tier={env.tier} traffic={env.status.traffic} runtime={env.status.runtime} />
          {urls.map(([service, url]) => (
            <a key={service} href={url} target="_blank" rel="noreferrer" className="env-url mono">
              {url.replace(/^https:\/\//, "").replace(/\/$/, "")}
            </a>
          ))}
          {env.status.connections && (
            <Link to={`/projects/${props.project.id}/connections/${env.name ?? env.tier}`} className="env-url">
              Connection map: {env.status.connections.count} connections
              {env.status.connections.dropped > 0 ? `, ${env.status.connections.dropped} with drops` : ""}
            </Link>
          )}
          <span className="hint">Reported {formatDateTime(env.status.receivedAt)}</span>
        </>
      )}
      {(env.cluster || props.onRemove) && (
        <div className="row">
          {env.cluster && (
            <button type="button" className="button button-small" onClick={() => setDeploying(true)}>
              Deploy {env.label ?? env.tier}
            </button>
          )}
          {env.cluster && props.canReadLogs && (
            <button type="button" className="button button-small" onClick={() => setReadingLogs(true)}>
              Logs
            </button>
          )}
          {props.onRemove && !env.status && (
            <button type="button" className="link-button hint" onClick={props.onRemove}>
              Remove environment
            </button>
          )}
        </div>
      )}
      {readingLogs && (
        <LogsDialog
          projectId={props.project.id}
          environment={env.name ?? env.tier}
          label={env.label ?? env.tier}
          sources={[...(env.status?.services ?? []).map((s) => s.name), ...(env.status?.dependencies ?? []).map((d) => d.name)]}
          onClose={() => setReadingLogs(false)}
        />
      )}
      {deploying && env.cluster && (
        <DeployDialog
          projectId={props.project.id}
          tier={env.name ?? env.tier}
          cluster={env.cluster.name}
          onClose={() => setDeploying(false)}
          onDone={() => {
            setDeploying(false);
            props.onPlaced();
          }}
        />
      )}
    </div>
  );
}

/** Company environments on levels the project does not use yet. */
export function addableEnvironments(
  catalog: EnvironmentDefinition[],
  project: Pick<ProjectDetail, "environments">,
): EnvironmentDefinition[] {
  const used = new Set(project.environments.map((e) => e.name));
  return catalog.filter((d) => !used.has(d.name));
}

function AddEnvironmentDialog(props: { project: ProjectDetail; onClose: () => void; onDone: () => void }) {
  const [load] = useLoad(() => api.environmentCatalog(), []);
  const options = load.state === "ready" ? addableEnvironments(load.data.environments, props.project) : [];
  const [name, setName] = useState("");
  const picked = name || options[0]?.name || "";
  return (
    <FormDialog
      title="Add environment"
      description="Images promote through the project's environments in the company's order. The new one takes its place in that order."
      submitLabel="Add environment"
      onClose={props.onClose}
      onSubmit={async () => {
        if (!picked)
          throw new Error(
            "Every environment the company offers is already in this project.",
          );
        await api.addProjectEnvironment(props.project.id, picked);
        props.onDone();
      }}
    >
      {load.state === "ready" && options.length === 0 ? (
        <p className="hint">
          Every environment the company offers is already in this project.
        </p>
      ) : (
        <Field label="Environment" htmlFor="add-env">
          <select id="add-env" value={picked} onChange={(e) => setName(e.target.value)} disabled={load.state !== "ready"}>
            {options.map((d) => (
              <option key={d.name} value={d.name}>
                {d.label} ({d.tier} level)
              </option>
            ))}
          </select>
        </Field>
      )}
    </FormDialog>
  );
}

function RemoveEnvironmentDialog(props: { project: ProjectDetail; env: EnvironmentView; onClose: () => void; onDone: () => void }) {
  return (
    <FormDialog
      title={`Remove ${props.env.label ?? props.env.tier}`}
      description={`Removes the environment and its placement, inputs and teardown state from ${props.project.name}. Gate history is kept. Images in it stay where they are; the next promotion goes to the following environment the project has.`}
      submitLabel="Remove environment"
      danger
      onClose={props.onClose}
      onSubmit={async () => {
        await api.removeProjectEnvironment(props.project.id, props.env.id!);
        props.onDone();
      }}
    >
      <span />
    </FormDialog>
  );
}

/**
 * The project's environment cards. Placement is offered to people who can list
 * clusters (platform admins); everyone else sees where each one runs.
 */
export function EnvironmentCards({
  project,
  canPlace,
  onChanged,
}: {
  project: ProjectDetail;
  canPlace: boolean;
  /** Called after an environment is added or removed, so the page reloads the project. */
  onChanged?: () => void;
}) {
  const session = useSession();
  const canEdit = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "project.update"));
  const canReadLogs = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "project.logs"));
  const canDeploy = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "project.deploy"));
  const canApprove = session.isPlatformAdmin || session.bindings.some((b) => roleAllows(b.role as Role, "promotion.approve"));
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<EnvironmentView | undefined>();
  const changed = () => {
    setAdding(false);
    setRemoving(undefined);
    reload();
    onChanged?.();
  };
  const [load, reload] = useLoad(async () => {
    const [views, clusters] = await Promise.all([
      api.environments(project.id).then(
        (r) => r.items,
        (error: unknown) => {
          // Servers without cluster status still show the environments.
          if (error instanceof ApiError && error.status === 404) return fallbackViews(project);
          throw error;
        },
      ),
      canPlace ? api.clusters().then((r) => r.items, () => undefined) : Promise.resolve(undefined),
    ]);
    return { views, clusters };
  }, [project.id, canPlace]);

  return (
    <section className="panel stack-tight" aria-labelledby="env-title">
      <div className="section-head">
        <div>
          <h2 id="env-title">Environments</h2>
          <span className="hint">
            Images promote {project.environments.map((e) => e.label ?? e.tier).join(", ")} in that order, with the same digest
          </span>
        </div>
        {canEdit && (
          <button type="button" className="button button-small" onClick={() => setAdding(true)}>
            Add environment
          </button>
        )}
      </div>
      {load.state === "error" && <p className="hint error-text">Live status could not be loaded. {describeError(load.error)}</p>}
      <div className="env-grid">
        {(load.state === "ready" ? load.data.views : fallbackViews(project)).map((env) => (
          <Card
            key={env.id ?? env.name ?? env.tier}
            project={project}
            env={env}
            clusters={load.state === "ready" ? load.data.clusters : undefined}
            onPlaced={reload}
            onRemove={canEdit && env.id && project.environments.length > 1 ? () => setRemoving(env) : undefined}
            canReadLogs={canReadLogs}
            canDeploy={canDeploy}
            canApprove={canApprove}
          />
        ))}
      </div>
      {adding && <AddEnvironmentDialog project={project} onClose={() => setAdding(false)} onDone={changed} />}
      {removing && <RemoveEnvironmentDialog project={project} env={removing} onClose={() => setRemoving(undefined)} onDone={changed} />}
    </section>
  );
}

/** A canary or blue-green release, with promote and abort. */
function RolloutRow(props: { project: ProjectDetail; env: EnvironmentView; service: ServiceStatus; canDeploy: boolean; canApprove: boolean; onDone: () => void }) {
  const r = props.service.rollout!;
  const [busy, setBusy] = useState<RolloutAction | undefined>();
  const [error, setError] = useState<string | undefined>();
  const prod = props.env.tier === "prod";
  const canPromote = prod ? props.canApprove : props.canDeploy;
  const inProgress = !r.aborted && !(r.phase === "Healthy" && (r.strategy === "blueGreen" || r.weight === 100));
  async function run(action: RolloutAction) {
    setBusy(action);
    setError(undefined);
    try {
      await api.controlRollout(props.project.id, props.env.name ?? props.env.tier, props.service.name, action);
      props.onDone();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(undefined);
    }
  }
  const label = r.strategy === "canary" ? "Canary" : "Blue-green";
  return (
    <div className="env-rollout" role="group" aria-label={`${props.service.name} ${label.toLowerCase()} release`}>
      <div className="env-rollout-head">
        <span>
          <span className="mono">{props.service.name}</span> <span className="hint">{label}</span>
        </span>
        <span className={r.aborted || r.phase === "Degraded" ? "error-text" : r.paused ? "warn-text" : "muted"}>{rolloutSummary(r)}</span>
      </div>
      {r.strategy === "canary" && r.steps > 0 && (
        <div className="meter" role="meter" aria-label="Traffic on the new version" aria-valuemin={0} aria-valuemax={100} aria-valuenow={r.weight}>
          <span className="meter-fill" style={{ width: `${r.weight}%` }} />
        </div>
      )}
      {(inProgress || r.aborted) && props.canDeploy && (
        <div className="row">
          {r.paused && canPromote && (
            <button type="button" className="button button-small" disabled={!!busy} onClick={() => void run("promote")}>
              {busy === "promote" ? "Promoting" : r.strategy === "blueGreen" ? "Switch traffic" : "Promote"}
            </button>
          )}
          {r.strategy === "canary" && !r.aborted && canPromote && (
            <button type="button" className="button button-small" disabled={!!busy} onClick={() => void run("promoteFull")}>
              {busy === "promoteFull" ? "Promoting" : "Promote fully"}
            </button>
          )}
          {!r.aborted && (
            <button type="button" className="button button-small button-danger" disabled={!!busy} onClick={() => void run("abort")}>
              {busy === "abort" ? "Aborting" : "Abort"}
            </button>
          )}
          {r.aborted && (
            <button type="button" className="button button-small" disabled={!!busy} onClick={() => void run("retry")}>
              {busy === "retry" ? "Retrying" : "Retry release"}
            </button>
          )}
          {prod && r.paused && !props.canApprove && <span className="hint">Promoting in prod needs an approver</span>}
        </div>
      )}
      {error && <p className="hint error-text">{error}</p>}
    </div>
  );
}

/** Why services or dependencies are not ready, as the cluster agent read it from their pods. */
function PodProblems({ items }: { items: { name: string; podProblem?: string }[] }) {
  const problems = items.filter((i) => i.podProblem);
  if (problems.length === 0) return null;
  return (
    <ul className="env-problems" aria-label="Why pods are not ready">
      {problems.map((p) => (
        <li key={p.name}>
          <span className="mono">{p.name}</span> <span className="error-text">{p.podProblem}</span>
        </li>
      ))}
    </ul>
  );
}
