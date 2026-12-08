import { DEFAULT_LIFECYCLE_POLICY, ENVIRONMENT_TIERS, type EnvironmentTier, LifecyclePolicy } from "@launchpad/core";
import { type FormEvent, useEffect, useState } from "react";
import { lifecycleApi, type SweepAction } from "../api.js";
import { useSession } from "../lib/session.js";
import { describeError, Field, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

const ACTION_TEXT: Record<SweepAction["action"], string> = {
  warned: "warned",
  hibernated: "hibernated",
  cleared: "warning cleared",
  failed: "failed",
};

/** Admin > Auto-teardown: when idle or unrenewed environments are hibernated. */
export function TeardownPolicyPage() {
  const session = useSession();
  const [load, reload] = useLoad(() => lifecycleApi.policy());
  const [policy, setPolicy] = useState<LifecyclePolicy | undefined>();
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const [sweep, setSweep] = useState<SweepAction[] | undefined>();

  useEffect(() => {
    if (load.state === "ready") setPolicy(load.data.policy);
  }, [load]);

  if (load.state === "loading" || !policy) {
    return (
      <main className="shell-main">
        <PageHeader eyebrow="Admin" title="Auto-teardown" />
        {load.state === "error" ? <LoadError what="The auto-teardown policy" error={load.error} onRetry={reload} /> : <Loading what="the policy" />}
      </main>
    );
  }
  const canEdit = session.isPlatformAdmin;
  const tier = (t: EnvironmentTier, patch: Partial<LifecyclePolicy["tiers"]["dev"]>) =>
    setPolicy({ ...policy, tiers: { ...policy.tiers, [t]: { ...policy.tiers[t], ...patch } } });

  async function save(event: FormEvent) {
    event.preventDefault();
    const parsed = LifecyclePolicy.safeParse(policy);
    if (!parsed.success) return setStatus({ tone: "error", text: "Some values are out of range." });
    setBusy(true);
    try {
      await lifecycleApi.savePolicy(parsed.data);
      setStatus({ tone: "ok", text: "Saved. The next sweep uses it." });
      reload();
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Auto-teardown"
        lead="Hibernate environments nobody uses. Workloads scale to zero and stop being exposed, PostgreSQL is hibernated, and every volume and data service is kept. A deploy, a wake or a renewal restores exactly what ran."
      />
      <form className="form-layout" onSubmit={(e) => void save(e)}>
        <div className="stack">
          <section className="panel stack" aria-labelledby="idle-title">
            <div>
              <h2 id="idle-title">Idle environments</h2>
              <p className="hint">
                Idle means no inbound traffic and no deploys. It needs the cluster agent to report traffic (see docs/runtime.md); environments
                without traffic data are never treated as idle.
              </p>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Environment</th>
                  <th>Hibernate when idle</th>
                  <th>After (days)</th>
                </tr>
              </thead>
              <tbody>
                {ENVIRONMENT_TIERS.map((t) => (
                  <tr key={t}>
                    <td className="mono">{t}</td>
                    <td>
                      <label className="check">
                        <input type="checkbox" disabled={!canEdit} checked={policy.tiers[t].idleEnabled} onChange={(e) => tier(t, { idleEnabled: e.target.checked })} />
                        {policy.tiers[t].idleEnabled ? "On" : "Off"}
                      </label>
                    </td>
                    <td>
                      <input
                        aria-label={`${t} idle days`}
                        className="input narrow"
                        type="number"
                        min={1}
                        max={365}
                        disabled={!canEdit || !policy.tiers[t].idleEnabled}
                        value={policy.tiers[t].idleDays}
                        onChange={(e) => tier(t, { idleDays: Number(e.target.value) })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="panel stack" aria-labelledby="renew-title">
            <div>
              <h2 id="renew-title">Project renewal</h2>
              <p className="hint">A project maintainer confirms the project is still needed. If nobody does, its environments are hibernated.</p>
            </div>
            <label className="check">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={policy.renewal.enabled}
                onChange={(e) => setPolicy({ ...policy, renewal: { ...policy.renewal, enabled: e.target.checked } })}
              />
              Require renewal
            </label>
            <Field label="Renew every (days)" htmlFor="renew-days">
              <input
                id="renew-days"
                type="number"
                min={7}
                max={730}
                disabled={!canEdit || !policy.renewal.enabled}
                value={policy.renewal.everyDays}
                onChange={(e) => setPolicy({ ...policy, renewal: { ...policy.renewal, everyDays: Number(e.target.value) } })}
              />
            </Field>
            <fieldset className="check-group">
              <legend>Environments hibernated when a renewal lapses</legend>
              <div className="row">
                {ENVIRONMENT_TIERS.map((t) => (
                  <label key={t} className="check">
                    <input
                      type="checkbox"
                      disabled={!canEdit || !policy.renewal.enabled}
                      checked={policy.renewal.tiers.includes(t)}
                      onChange={(e) =>
                        setPolicy({
                          ...policy,
                          renewal: { ...policy.renewal, tiers: e.target.checked ? [...policy.renewal.tiers, t] : policy.renewal.tiers.filter((x) => x !== t) },
                        })
                      }
                    />
                    {t}
                  </label>
                ))}
              </div>
            </fieldset>
          </section>

          <section className="panel stack" aria-labelledby="warn-title">
            <h2 id="warn-title">Warnings</h2>
            <Field
              label="Warn before hibernating (days)"
              htmlFor="warn-days"
              hint="Warnings go to the audit log, the project page, agents (get_lifecycle) and LAUNCHPAD_NOTIFY_WEBHOOK_URL when set. Nothing is hibernated without a warning first, even when the policy is new."
            >
              <input
                id="warn-days"
                type="number"
                min={1}
                max={60}
                disabled={!canEdit}
                value={policy.warnDays}
                onChange={(e) => setPolicy({ ...policy, warnDays: Number(e.target.value) })}
              />
            </Field>
          </section>

          {canEdit && (
            <div className="row">
              <button type="submit" className="button button-primary" disabled={busy}>
                Save policy
              </button>
              <button type="button" className="button" disabled={busy} onClick={() => setPolicy(DEFAULT_LIFECYCLE_POLICY)}>
                Use recommended defaults
              </button>
              {status && (
                <span className={status.tone === "ok" ? "ok-text" : "error-text"} role="status">
                  {status.text}
                </span>
              )}
            </div>
          )}
        </div>

        <aside className="panel stack-tight">
          <h2>How it works</h2>
          <ol className="connect-steps">
            <li>Every hour the sweep checks each deployed environment.</li>
            <li>When one is due within the warning period, maintainers are warned and the date is fixed.</li>
            <li>On that date it is hibernated through a GitOps commit. Data stays.</li>
            <li>Deploying, waking or renewing brings it back as it was.</li>
          </ol>
          <p className="hint">Production is off by default. {load.state === "ready" && load.data.isDefault ? "This is the recommended default policy." : ""}</p>
          {canEdit && (
            <>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void lifecycleApi.sweep().then(
                    (r) => setSweep(r.actions),
                    (error: unknown) => setStatus({ tone: "error", text: describeError(error) }),
                  )
                }
              >
                Run a sweep now
              </button>
              {sweep && (
                <ul className="plain-list stack-tight" aria-label="Sweep results">
                  {sweep.length === 0 && <li className="hint">Nothing to do.</li>}
                  {sweep.map((a, i) => (
                    <li key={i} className="hint">
                      <span className="mono">
                        {a.project} {a.tier}
                      </span>{" "}
                      {ACTION_TEXT[a.action]}
                      {a.dueAt && `, hibernates ${a.dueAt.slice(0, 10)}`}
                      {a.error && `: ${a.error}`}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </aside>
      </form>
    </main>
  );
}
