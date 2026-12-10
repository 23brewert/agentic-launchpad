import type { EnvironmentTier } from "@launchpad/core";
import { useState } from "react";
import { ApiError, type LifecycleEnvironment, lifecycleApi, type ProjectLifecycle } from "../api.js";
import { formatDate } from "../lib/model.js";
import { Badge, describeError, Field, FormDialog, type Tone, useLoad } from "../lib/ui.js";

/** Badge and one line for an environment's auto-teardown state. */
export function lifecycleSummary(env: LifecycleEnvironment): { label: string; tone: Tone; detail?: string } | undefined {
  if (env.state === "hibernated") {
    return { label: "Hibernated", tone: "neutral", detail: `Since ${env.hibernatedAt ? formatDate(env.hibernatedAt) : "recently"}. Data is kept.` };
  }
  if (env.state === "warning") {
    return { label: "Hibernates soon", tone: "warn", detail: env.hibernatesOn ? `On ${formatDate(env.hibernatesOn)} unless it is used, deployed or renewed.` : undefined };
  }
  return undefined;
}

/** Days until a date, rounded up; negative when past. */
export function daysUntil(iso: string, now = Date.now()): number {
  return Math.ceil((Date.parse(iso) - now) / 86_400_000);
}

function RenewDialog(props: { projectId: string; onClose: () => void; onDone: (woken: EnvironmentTier[]) => void }) {
  const [note, setNote] = useState("");
  return (
    <FormDialog
      title="Confirm this project is still in use"
      description="Renewing is recorded in your name. It resets the renewal clock and wakes environments a lapsed renewal hibernated."
      submitLabel="Renew project"
      onClose={props.onClose}
      onSubmit={async () => {
        const result = await lifecycleApi.renew(props.projectId, note.trim() || undefined);
        props.onDone(result.woken);
      }}
    >
      <Field label="Note" htmlFor="renew-note" hint="Optional, for example who still uses it.">
        <input id="renew-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

/**
 * Auto-teardown on the project page: shown only when something needs
 * attention (a renewal coming due, a warning, a hibernated environment).
 */
export function LifecyclePanel({ projectId, onChanged }: { projectId: string; onChanged: () => void }) {
  const [load, reload] = useLoad(
    () =>
      lifecycleApi.project(projectId).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    [projectId],
  );
  const [renewing, setRenewing] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

  if (load.state !== "ready" || !load.data) return null;
  const data: ProjectLifecycle = load.data;
  const flagged = data.environments.filter((e) => e.state !== "active");
  const renewDays = data.renewal.enabled && data.renewal.dueAt ? daysUntil(data.renewal.dueAt) : undefined;
  const renewalSoon = renewDays !== undefined && renewDays <= data.warnDays;
  if (!flagged.length && !data.renewal.enabled && !message) return null;

  async function wake(tier: string) {
    setMessage(undefined);
    try {
      await lifecycleApi.wake(projectId, tier);
      setMessage({ tone: "ok", text: `Waking ${tier}. Fleet restores it within a minute or two.` });
      reload();
      onChanged();
    } catch (error) {
      setMessage({ tone: "error", text: describeError(error) });
    }
  }

  return (
    <section className={`panel stack-tight${renewalSoon || flagged.length ? " panel-attention" : ""}`} aria-labelledby="lifecycle-title">
      <div className="section-head">
        <div>
          <h2 id="lifecycle-title">Auto-teardown</h2>
          {data.renewal.enabled && data.renewal.dueAt && (
            <p className="hint">
              {renewDays !== undefined && renewDays < 0
                ? `Renewal lapsed on ${formatDate(data.renewal.dueAt)}.`
                : `Renewal due ${formatDate(data.renewal.dueAt)}${renewDays !== undefined ? ` (in ${renewDays} ${renewDays === 1 ? "day" : "days"})` : ""}.`}{" "}
              {data.renewal.last ? `Last renewed by ${data.renewal.last.renewedBy} on ${formatDate(data.renewal.last.renewedAt)}.` : "Never renewed."}
            </p>
          )}
        </div>
        {data.renewal.enabled && (
          <button type="button" className={`button button-small${renewalSoon ? " button-primary" : ""}`} onClick={() => setRenewing(true)}>
            Confirm still in use
          </button>
        )}
      </div>
      {flagged.length > 0 && (
        <ul className="plain-list stack-tight">
          {flagged.map((env) => {
            const summary = lifecycleSummary(env)!;
            return (
              <li key={env.environment ?? env.tier} className="row">
                <span className="mono strong">{env.environment ?? env.tier}</span>
                <Badge tone={summary.tone}>{summary.label}</Badge>
                <span className="hint">
                  {summary.detail} {env.reason ? `Reason: ${env.reason}.` : ""}
                </span>
                {env.state === "hibernated" && (
                  <button type="button" className="button button-small" onClick={() => void wake(env.environment ?? env.tier)}>
                    Wake {env.environment ?? env.tier}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {message && (
        <p className={message.tone === "ok" ? "ok-text" : "error-text"} role="status">
          {message.text}
        </p>
      )}
      {renewing && (
        <RenewDialog
          projectId={projectId}
          onClose={() => setRenewing(false)}
          onDone={(woken) => {
            setRenewing(false);
            setMessage({ tone: "ok", text: woken.length ? `Renewed. Waking ${woken.join(", ")}.` : "Renewed." });
            reload();
            onChanged();
          }}
        />
      )}
    </section>
  );
}
