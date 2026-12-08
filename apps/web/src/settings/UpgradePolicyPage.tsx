import { type AutoMergeLevel, UpgradePolicy, type UpgradePolicy as Policy, WEEKDAYS, type Weekday } from "@launchpad/core";
import { type FormEvent, useState } from "react";
import { api, type UpgradePolicySettings } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { useSession } from "../lib/session.js";
import { Badge, describeError, Field, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { ErrorMessage } from "../StatusMessage.js";

const AUTO_MERGE: { value: AutoMergeLevel; label: string; detail: string }[] = [
  { value: "off", label: "Off", detail: "Every upgrade waits for a person to merge it." },
  { value: "security_patches", label: "Security patches only", detail: "Patch releases that fix a known vulnerability merge once checks pass." },
  { value: "all_patches", label: "All patches", detail: "Any patch release merges once checks pass." },
  { value: "patches_and_minors", label: "Patches and minors", detail: "Patch and minor releases merge once checks pass." },
];

const DAY_LABELS: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

function hour(h: number): string {
  return `${String(h).padStart(2, "0")}:00`;
}

function PolicyForm({ data, canEdit, onSaved }: { data: UpgradePolicySettings; canEdit: boolean; onSaved: () => void }) {
  const [policy, setPolicy] = useState<Policy>(data.policy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const update = (next: Partial<Policy>) => {
    setSaved(false);
    setPolicy((p) => ({ ...p, ...next }));
  };
  const check = UpgradePolicy.safeParse(policy);
  const problem = check.success ? undefined : check.error.issues[0]?.message;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.saveUpgradePolicy(policy);
      setSaved(true);
      onSaved();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form-layout" onSubmit={(event) => void submit(event)}>
      <fieldset className="panel form fieldset-reset" disabled={!canEdit}>
        <h2>Release age</h2>
        <Field
          label="Days a new version must be public before it is offered"
          htmlFor="u-age"
          hint="Hijacked releases are usually yanked within days, so a short hold keeps them out."
        >
          <input
            id="u-age"
            type="number"
            min={0}
            max={30}
            className="narrow"
            value={policy.releaseAgeDays}
            onChange={(e) => update({ releaseAgeDays: Number(e.target.value) })}
          />
        </Field>
        <label className="check">
          <input type="checkbox" checked={policy.securitySkipsReleaseAge} onChange={(e) => update({ securitySkipsReleaseAge: e.target.checked })} />
          Security fixes skip the hold
        </label>

        <h2>Auto-merge</h2>
        <fieldset className="radio-list">
          <legend className="visually-hidden">Auto-merge level</legend>
          {AUTO_MERGE.map((option) => (
            <label key={option.value} className="radio-card">
              <input type="radio" name="auto-merge" checked={policy.autoMerge === option.value} onChange={() => update({ autoMerge: option.value })} />
              <span>
                <strong>{option.label}</strong>
                <span className="hint">{option.detail}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="hint">Major versions always need review.</p>
        <fieldset className="check-group">
          <legend>Checks that must pass before an auto-merge</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={policy.requiredChecks.ci}
              onChange={(e) => update({ requiredChecks: { ...policy.requiredChecks, ci: e.target.checked } })}
            />
            CI
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={policy.requiredChecks.gates}
              onChange={(e) => update({ requiredChecks: { ...policy.requiredChecks, gates: e.target.checked } })}
            />
            Promotion gates for the target environment
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={policy.requiredChecks.imageScan}
              onChange={(e) => update({ requiredChecks: { ...policy.requiredChecks, imageScan: e.target.checked } })}
            />
            Image scan
          </label>
        </fieldset>

        <h2>Compromised or vulnerable versions</h2>
        <Field label="Response" htmlFor="u-response">
          <select
            id="u-response"
            value={policy.compromisedResponse}
            onChange={(e) => update({ compromisedResponse: e.target.value as Policy["compromisedResponse"] })}
          >
            <option value="fix_pr">Open a fix PR only</option>
            <option value="fix_pr_and_out_of_policy">Open a fix PR and mark running deployments out of policy</option>
          </select>
        </Field>
        {policy.compromisedResponse === "fix_pr_and_out_of_policy" && (
          <Field label="Grace period in days" htmlFor="u-grace" hint="After this, the deployment is blocked until it is fixed or waived.">
            <input
              id="u-grace"
              type="number"
              min={0}
              max={90}
              className="narrow"
              value={policy.graceDays}
              onChange={(e) => update({ graceDays: Number(e.target.value) })}
            />
          </Field>
        )}

        <h2>Schedule for other upgrades</h2>
        <fieldset className="day-picker">
          <legend>Days</legend>
          {WEEKDAYS.map((day) => (
            <label key={day} className="day">
              <input
                type="checkbox"
                checked={policy.schedule.days.includes(day)}
                onChange={(e) =>
                  update({
                    schedule: {
                      ...policy.schedule,
                      days: e.target.checked
                        ? WEEKDAYS.filter((d) => d === day || policy.schedule.days.includes(d))
                        : policy.schedule.days.filter((d) => d !== day),
                    },
                  })
                }
              />
              {DAY_LABELS[day]}
            </label>
          ))}
        </fieldset>
        <div className="three-col">
          <Field label="From" htmlFor="u-start">
            <select
              id="u-start"
              value={policy.schedule.startHour}
              onChange={(e) => update({ schedule: { ...policy.schedule, startHour: Number(e.target.value) } })}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {hour(h)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Until" htmlFor="u-end">
            <select
              id="u-end"
              value={policy.schedule.endHour}
              onChange={(e) => update({ schedule: { ...policy.schedule, endHour: Number(e.target.value) } })}
            >
              {Array.from({ length: 24 }, (_, h) => h + 1).map((h) => (
                <option key={h} value={h}>
                  {hour(h)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Time zone" htmlFor="u-tz" hint="IANA name, for example America/Chicago.">
            <input
              id="u-tz"
              value={policy.schedule.timezone}
              onChange={(e) => update({ schedule: { ...policy.schedule, timezone: e.target.value } })}
            />
          </Field>
        </div>
        <Field label="Grouping" htmlFor="u-group" hint="Fewer, larger PRs are easier to review and cheaper to test.">
          <select id="u-group" value={policy.grouping} onChange={(e) => update({ grouping: e.target.value as Policy["grouping"] })}>
            <option value="none">One PR per dependency</option>
            <option value="by_ecosystem">One PR per ecosystem (npm, Go, base images)</option>
            <option value="all_non_major">One PR for all non-major upgrades</option>
          </select>
        </Field>

        {problem && <ErrorMessage title={`${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`} />}
        {error && <ErrorMessage title={error} />}
        {canEdit && (
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy || !!problem}>
              {busy ? "Saving" : "Save policy"}
            </button>
            {saved && (
              <span className="hint" role="status">
                Saved. Projects pick it up on their next Renovate run.
              </span>
            )}
          </div>
        )}
      </fieldset>
      <aside className="panel stack-tight" aria-labelledby="applies-title">
        <h2 id="applies-title">Where this applies</h2>
        <p className="hint">
          This is the company default. Launchpad renders it into each project's Renovate config and the agent skills, so bots and agents
          follow the same rules.
        </p>
        <p className="hint">
          Department, team and project levels that can only tighten this policy come with the threshold layers in the gates work.
        </p>
        <div className="row">
          {data.isDefault ? <Badge tone="neutral">Built-in default</Badge> : <Badge tone="accent">Customized</Badge>}
        </div>
        {data.updatedAt && (
          <p className="hint">
            Last changed by {data.updatedBy} on {formatDateTime(data.updatedAt)}.
          </p>
        )}
      </aside>
    </form>
  );
}

export function UpgradePolicyPage() {
  const session = useSession();
  const [load, reload] = useLoad(() => api.upgradePolicy());
  // Org unit admins on the company may also save; the API checks that, the form offers it to platform admins.
  const canEdit = session.isPlatformAdmin;
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Upgrade policy"
        lead="How hosted apps take dependency and base image upgrades. Every change is recorded in the audit log."
      />
      {load.state === "loading" && <Loading what="the upgrade policy" />}
      {load.state === "error" && <LoadError what="The upgrade policy" error={load.error} onRetry={reload} />}
      {load.state === "ready" && <PolicyForm key={String(load.data.updatedAt)} data={load.data} canEdit={canEdit} onSaved={reload} />}
    </main>
  );
}
