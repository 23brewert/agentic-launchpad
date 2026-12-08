import {
  type AutoMergeLevel,
  type CompanyUpgradePolicy,
  DEFAULT_OVERRIDABLE_FIELDS,
  mergeUpgradePolicy,
  UPGRADE_POLICY_FIELD_LABELS,
  UPGRADE_POLICY_FIELDS,
  UpgradePolicy,
  type UpgradePolicy as Policy,
  type UpgradePolicyField,
  type UpgradePolicyLayer,
  WEEKDAYS,
  type Weekday,
} from "@launchpad/core";
import { type FormEvent, useState } from "react";
import { api, type OrgUnit, type Project, type UpgradePolicySettings, upgradeApi } from "../api.js";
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

const RESPONSE_LABELS: Record<Policy["compromisedResponse"], string> = {
  fix_pr: "Open a fix PR; promotion gates only warn",
  fix_pr_and_out_of_policy: "Open a fix PR, block promotions and mark running deployments out of policy",
};

const GROUPING_LABELS: Record<Policy["grouping"], string> = {
  none: "One PR per dependency",
  by_ecosystem: "One PR per ecosystem (npm, Go, base images)",
  all_non_major: "One PR for all non-major upgrades",
};

const DAY_LABELS: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const LEVEL_LABELS = { company: "the company", team: "the team", project: "this project" } as const;

function hour(h: number): string {
  return `${String(h).padStart(2, "0")}:00`;
}

/** One line describing a field's value, for inherited values and summaries. */
export function describeField(policy: Policy, field: UpgradePolicyField): string {
  switch (field) {
    case "releaseAgeDays":
      return policy.releaseAgeDays === 0 ? "No hold" : `${policy.releaseAgeDays} ${policy.releaseAgeDays === 1 ? "day" : "days"}`;
    case "securitySkipsReleaseAge":
      return policy.securitySkipsReleaseAge ? "Yes" : "No, security fixes wait too";
    case "autoMerge":
      return AUTO_MERGE.find((o) => o.value === policy.autoMerge)!.label;
    case "requiredChecks": {
      const on = [policy.requiredChecks.ci && "CI", policy.requiredChecks.gates && "Promotion gates", policy.requiredChecks.imageScan && "Image scan"].filter(Boolean);
      return on.length ? on.join(", ") : "None";
    }
    case "compromisedResponse":
      return policy.compromisedResponse === "fix_pr" ? "Fix PR, gates warn" : "Fix PR, gates block";
    case "graceDays":
      return `${policy.graceDays} ${policy.graceDays === 1 ? "day" : "days"}`;
    case "schedule":
      return `${policy.schedule.days.map((d) => DAY_LABELS[d]).join(", ")}, ${hour(policy.schedule.startHour)} to ${hour(policy.schedule.endHour)} ${policy.schedule.timezone}`;
    case "grouping":
      return GROUPING_LABELS[policy.grouping];
  }
}

/** The input for one policy field. `id` keeps element ids unique when several forms are on the page. */
function FieldControl(props: { field: UpgradePolicyField; policy: Policy; id: string; onChange: (next: Partial<Policy>) => void }) {
  const { field, policy, id, onChange } = props;
  switch (field) {
    case "releaseAgeDays":
      return (
        <Field
          label="Days a new version must be public before it is offered"
          htmlFor={`${id}-age`}
          hint="Hijacked releases are usually yanked within days, so a short hold keeps them out."
        >
          <input
            id={`${id}-age`}
            type="number"
            min={0}
            max={30}
            className="narrow"
            value={policy.releaseAgeDays}
            onChange={(e) => onChange({ releaseAgeDays: Number(e.target.value) })}
          />
        </Field>
      );
    case "securitySkipsReleaseAge":
      return (
        <label className="check">
          <input type="checkbox" checked={policy.securitySkipsReleaseAge} onChange={(e) => onChange({ securitySkipsReleaseAge: e.target.checked })} />
          Security fixes skip the hold
        </label>
      );
    case "autoMerge":
      return (
        <>
          <fieldset className="radio-list">
            <legend className="visually-hidden">Auto-merge level</legend>
            {AUTO_MERGE.map((option) => (
              <label key={option.value} className="radio-card">
                <input type="radio" name={`${id}-auto-merge`} checked={policy.autoMerge === option.value} onChange={() => onChange({ autoMerge: option.value })} />
                <span>
                  <strong>{option.label}</strong>
                  <span className="hint">{option.detail}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <p className="hint">Major versions always need review.</p>
        </>
      );
    case "requiredChecks": {
      const toggle = (key: keyof Policy["requiredChecks"], on: boolean) => onChange({ requiredChecks: { ...policy.requiredChecks, [key]: on } });
      return (
        <fieldset className="check-group">
          <legend>Checks that must pass before an auto-merge</legend>
          <label className="check">
            <input type="checkbox" checked={policy.requiredChecks.ci} onChange={(e) => toggle("ci", e.target.checked)} />
            CI
          </label>
          <label className="check">
            <input type="checkbox" checked={policy.requiredChecks.gates} onChange={(e) => toggle("gates", e.target.checked)} />
            Promotion gates for the target environment
          </label>
          <label className="check">
            <input type="checkbox" checked={policy.requiredChecks.imageScan} onChange={(e) => toggle("imageScan", e.target.checked)} />
            Image scan
          </label>
        </fieldset>
      );
    }
    case "compromisedResponse":
      return (
        <Field
          label="Response"
          htmlFor={`${id}-response`}
          hint="Compromised means a package version known to be malicious (an OSV MAL- advisory) is in the image's SBOM."
        >
          <select
            id={`${id}-response`}
            value={policy.compromisedResponse}
            onChange={(e) => onChange({ compromisedResponse: e.target.value as Policy["compromisedResponse"] })}
          >
            {Object.entries(RESPONSE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      );
    case "graceDays":
      return (
        <Field
          label="Grace period in days"
          htmlFor={`${id}-grace`}
          hint="How long a running deployment may stay out of policy before it is blocked until it is fixed or waived."
        >
          <input
            id={`${id}-grace`}
            type="number"
            min={0}
            max={90}
            className="narrow"
            value={policy.graceDays}
            onChange={(e) => onChange({ graceDays: Number(e.target.value) })}
          />
        </Field>
      );
    case "schedule":
      return (
        <>
          <fieldset className="day-picker">
            <legend>Days</legend>
            {WEEKDAYS.map((day) => (
              <label key={day} className="day">
                <input
                  type="checkbox"
                  checked={policy.schedule.days.includes(day)}
                  onChange={(e) =>
                    onChange({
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
            <Field label="From" htmlFor={`${id}-start`}>
              <select
                id={`${id}-start`}
                value={policy.schedule.startHour}
                onChange={(e) => onChange({ schedule: { ...policy.schedule, startHour: Number(e.target.value) } })}
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {hour(h)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Until" htmlFor={`${id}-end`}>
              <select
                id={`${id}-end`}
                value={policy.schedule.endHour}
                onChange={(e) => onChange({ schedule: { ...policy.schedule, endHour: Number(e.target.value) } })}
              >
                {Array.from({ length: 24 }, (_, h) => h + 1).map((h) => (
                  <option key={h} value={h}>
                    {hour(h)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Time zone" htmlFor={`${id}-tz`} hint="IANA name, for example America/Chicago.">
              <input id={`${id}-tz`} value={policy.schedule.timezone} onChange={(e) => onChange({ schedule: { ...policy.schedule, timezone: e.target.value } })} />
            </Field>
          </div>
        </>
      );
    case "grouping":
      return (
        <Field label="Grouping" htmlFor={`${id}-group`} hint="Fewer, larger PRs are easier to review and cheaper to test.">
          <select id={`${id}-group`} value={policy.grouping} onChange={(e) => onChange({ grouping: e.target.value as Policy["grouping"] })}>
            {Object.entries(GROUPING_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      );
  }
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

// ------------------------------------------------------------------ company

function CompanyForm({ data, canEdit, onSaved }: { data: UpgradePolicySettings; canEdit: boolean; onSaved: () => void }) {
  const [policy, setPolicy] = useState<Policy>(data.policy);
  const [overridable, setOverridable] = useState<UpgradePolicyField[]>(data.overridable ?? [...DEFAULT_OVERRIDABLE_FIELDS]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const update = (next: Partial<Policy>) => {
    setSaved(false);
    setPolicy((p) => ({ ...p, ...next }));
  };
  const check = UpgradePolicy.safeParse(policy);
  const problem = check.success ? undefined : check.error.issues[0]?.message;
  const control = (field: UpgradePolicyField) => <FieldControl field={field} policy={policy} id="u" onChange={update} />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.saveUpgradePolicy(policy, overridable);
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
        {control("releaseAgeDays")}
        {control("securitySkipsReleaseAge")}

        <h2>Auto-merge</h2>
        {control("autoMerge")}
        {control("requiredChecks")}

        <h2>Compromised or vulnerable versions</h2>
        {control("compromisedResponse")}
        {policy.compromisedResponse === "fix_pr_and_out_of_policy" && control("graceDays")}

        <h2>Schedule for other upgrades</h2>
        {control("schedule")}
        {control("grouping")}

        <h2>Team and project overrides</h2>
        <fieldset className="check-group">
          <legend>Teams and projects may loosen or change</legend>
          {UPGRADE_POLICY_FIELDS.map((field) => (
            <label key={field} className="check">
              <input
                type="checkbox"
                checked={overridable.includes(field)}
                onChange={(e) => {
                  setSaved(false);
                  setOverridable((list) => (e.target.checked ? UPGRADE_POLICY_FIELDS.filter((f) => f === field || list.includes(f)) : list.filter((f) => f !== field)));
                }}
              />
              {UPGRADE_POLICY_FIELD_LABELS[field]}
            </label>
          ))}
        </fieldset>
        <p className="hint">
          Teams and projects can always make a field stricter. A field that is not checked here cannot be loosened below this level, and the
          schedule, grouping and security hold setting, which have no stricter direction, cannot be changed at all.
        </p>

        {problem && <ErrorMessage title={`${capitalize(problem)}.`} />}
        {error && <ErrorMessage title={error} />}
        {canEdit && (
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy || !!problem}>
              {busy ? "Saving" : "Save policy"}
            </button>
            {saved && (
              <span className="hint" role="status">
                Saved. Projects pick it up the next time their renovate.json is rendered.
              </span>
            )}
          </div>
        )}
      </fieldset>
      <aside className="panel stack-tight" aria-labelledby="applies-title">
        <h2 id="applies-title">Where this applies</h2>
        <p className="hint">
          This is the company policy. Launchpad renders the effective policy into each project's renovate.json, which agents write into the
          repository and the compliance check compares. Promotion gates apply the response to compromised versions.
        </p>
        <p className="hint">Pick a team or a project above to see or set its overrides.</p>
        <div className="row">{data.isDefault ? <Badge tone="neutral">Built-in default</Badge> : <Badge tone="accent">Customized</Badge>}</div>
        {data.updatedAt && (
          <p className="hint">
            Last changed by {data.updatedBy} on {formatDateTime(data.updatedAt)}.
          </p>
        )}
      </aside>
    </form>
  );
}

function CompanyPolicy({ canEdit }: { canEdit: boolean }) {
  const [load, reload] = useLoad(() => api.upgradePolicy());
  if (load.state === "loading") return <Loading what="the upgrade policy" />;
  if (load.state === "error") return <LoadError what="The upgrade policy" error={load.error} onRetry={reload} />;
  return <CompanyForm key={String(load.data.updatedAt)} data={load.data} canEdit={canEdit} onSaved={reload} />;
}

// ---------------------------------------------------------------- overrides

type Scope = { kind: "company" } | { kind: "team"; id: string } | { kind: "project"; id: string };
type LowerScope = Exclude<Scope, { kind: "company" }>;

interface OverrideData {
  parents: { company: CompanyUpgradePolicy; team?: UpgradePolicyLayer };
  layer: UpgradePolicyLayer | undefined;
  updatedBy: string | null;
  updatedAt: string | null;
}

async function loadOverrides(scope: LowerScope): Promise<OverrideData> {
  if (scope.kind === "team") {
    const data = await upgradeApi.team(scope.id);
    return { parents: { company: data.company }, layer: data.layer ?? undefined, updatedBy: data.updatedBy, updatedAt: data.updatedAt };
  }
  const data = await upgradeApi.project(scope.id);
  const { company, team, project } = data.layers;
  return { parents: { company, ...(team && { team }) }, layer: project, updatedBy: data.updatedBy, updatedAt: data.updatedAt };
}

function OverrideForm(props: { scope: LowerScope; data: OverrideData; canEdit: boolean; onSaved: () => void }) {
  const { scope, data, canEdit } = props;
  const level = scope.kind;
  const [layer, setLayer] = useState<UpgradePolicyLayer>(data.layer ?? { values: {}, overridable: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);

  const parent = mergeUpgradePolicy(data.parents);
  const preview = mergeUpgradePolicy({ ...data.parents, [level]: layer });
  const own = preview.violations.filter((v) => v.level === level);
  const inherited = preview.violations.filter((v) => v.level !== level);
  const values = layer.values as Partial<Policy>;

  function change(next: UpgradePolicyLayer) {
    setSaved(false);
    setLayer(next);
  }
  function toggle(field: UpgradePolicyField, on: boolean) {
    const nextValues = { ...layer.values } as Record<string, unknown>;
    if (on) nextValues[field] = structuredClone(parent.policy[field]);
    else delete nextValues[field];
    change({ values: nextValues as UpgradePolicyLayer["values"], overridable: on ? layer.overridable : layer.overridable.filter((f) => f !== field) });
  }
  function setValue(field: UpgradePolicyField, next: Partial<Policy>) {
    change({ ...layer, values: { ...layer.values, [field]: next[field] } as UpgradePolicyLayer["values"] });
  }

  async function run(action: () => Promise<unknown>, markSaved: boolean) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setSaved(markSaved);
      props.onSaved();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(() => (scope.kind === "team" ? upgradeApi.saveTeam(scope.id, layer) : upgradeApi.saveProject(scope.id, layer)), true);
  }

  const policyProblem = own.find((v) => v.field === "policy");
  return (
    <form className="form-layout" onSubmit={submit}>
      <fieldset className="panel form fieldset-reset" disabled={!canEdit}>
        <h2>Overrides for {level === "team" ? "this team" : "this project"}</h2>
        <p className="hint">
          Fields without an override follow {level === "team" ? "the company" : "the team and the company"}. You can always make a field stricter.
        </p>
        <ul className="override-list">
          {UPGRADE_POLICY_FIELDS.map((field) => {
            const on = values[field] !== undefined;
            const source = parent.fields[field];
            const problem = own.find((v) => v.field === field);
            const current = field === "requiredChecks" ? { ...parent.policy.requiredChecks, ...values.requiredChecks } : (values[field] ?? parent.policy[field]);
            const merged = { ...parent.policy, [field]: current } as Policy;
            return (
              <li key={field} className="override-row">
                <div className="override-head">
                  <span>
                    <strong>{UPGRADE_POLICY_FIELD_LABELS[field]}</strong>
                    <span className="hint">
                      {" "}
                      Inherited from {LEVEL_LABELS[source.setBy]}: {describeField(parent.policy, field)}.
                    </span>
                  </span>
                  <Badge tone={source.overridable ? "neutral" : "accent"}>{source.overridable ? "May be loosened" : "Tighten only"}</Badge>
                </div>
                <label className="check">
                  <input type="checkbox" checked={on} onChange={(e) => toggle(field, e.target.checked)} />
                  Override here
                </label>
                {on && <FieldControl field={field} policy={merged} id={`o-${field}`} onChange={(next) => setValue(field, next)} />}
                {on && level === "team" && source.overridable && (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={layer.overridable.includes(field)}
                      onChange={(e) =>
                        change({
                          ...layer,
                          overridable: e.target.checked ? [...layer.overridable, field] : layer.overridable.filter((f) => f !== field),
                        })
                      }
                    />
                    Projects may loosen this too
                  </label>
                )}
                {problem && <p className="field-error">{capitalize(problem.reason)}.</p>}
              </li>
            );
          })}
        </ul>
        {policyProblem && <ErrorMessage title={`${capitalize(policyProblem.reason)}.`} />}
        {error && <ErrorMessage title={error} />}
        {canEdit && (
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy || own.length > 0}>
              {busy ? "Saving" : "Save overrides"}
            </button>
            {data.layer && (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void run(() => (scope.kind === "team" ? upgradeApi.resetTeam(scope.id) : upgradeApi.resetProject(scope.id)), false)}
              >
                Remove all overrides
              </button>
            )}
            {saved && (
              <span className="hint" role="status">
                Saved.
              </span>
            )}
          </div>
        )}
      </fieldset>
      <aside className="panel stack-tight" aria-labelledby="effective-title">
        <h2 id="effective-title">Effective policy</h2>
        <p className="hint">
          What applies to {level === "team" ? "the team's projects, before their own overrides" : "this project"}, including the overrides on the left.
        </p>
        <dl className="definitions">
          {UPGRADE_POLICY_FIELDS.map((field) => (
            <div key={field}>
              <dt>{UPGRADE_POLICY_FIELD_LABELS[field]}</dt>
              <dd>
                {describeField(preview.policy, field)} <span className="hint">(set by {LEVEL_LABELS[preview.fields[field].setBy]})</span>
              </dd>
            </div>
          ))}
        </dl>
        {inherited.length > 0 && (
          <p className="hint">Some team overrides no longer fit the company policy and are ignored: {inherited.map((v) => v.reason).join("; ")}.</p>
        )}
        {data.updatedAt && (
          <p className="hint">
            Overrides last changed by {data.updatedBy} on {formatDateTime(data.updatedAt)}.
          </p>
        )}
      </aside>
    </form>
  );
}

function Overrides({ scope, canEdit }: { scope: LowerScope; canEdit: boolean }) {
  const [load, reload] = useLoad(() => loadOverrides(scope), [scope.kind, scope.id]);
  if (load.state === "loading") return <Loading what="the overrides" />;
  if (load.state === "error") return <LoadError what="The overrides" error={load.error} onRetry={reload} />;
  return <OverrideForm key={`${scope.id}-${String(load.data.updatedAt)}`} scope={scope} data={load.data} canEdit={canEdit} onSaved={reload} />;
}

// --------------------------------------------------------------------- page

export function scopeFromSearch(search: string): Scope {
  const query = new URLSearchParams(search);
  const project = query.get("project");
  const team = query.get("team");
  if (project) return { kind: "project", id: project };
  if (team) return { kind: "team", id: team };
  return { kind: "company" };
}

function scopeValue(scope: Scope): string {
  return scope.kind === "company" ? "company" : `${scope.kind}:${scope.id}`;
}

function ScopePicker(props: { scope: Scope; teams: OrgUnit[]; projects: Project[]; onChange: (scope: Scope) => void }) {
  return (
    <div className="field scope-picker">
      <label htmlFor="u-scope">Policy for</label>
      <select
        id="u-scope"
        value={scopeValue(props.scope)}
        onChange={(e) => {
          const [kind, id] = e.target.value.split(":");
          props.onChange(kind === "team" || kind === "project" ? { kind, id: id! } : { kind: "company" });
        }}
      >
        <option value="company">The company (default for everyone)</option>
        {props.teams.length > 0 && (
          <optgroup label="Teams">
            {props.teams.map((t) => (
              <option key={t.id} value={`team:${t.id}`}>
                {t.name}
              </option>
            ))}
          </optgroup>
        )}
        {props.projects.length > 0 && (
          <optgroup label="Projects">
            {props.projects.map((p) => (
              <option key={p.id} value={`project:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </div>
  );
}

export function UpgradePolicyPage() {
  const session = useSession();
  const [scope, setScope] = useState<Scope>(() => scopeFromSearch(window.location.search));
  const [targets] = useLoad(async () => {
    const [units, projects] = await Promise.all([api.orgUnits(), api.projects()]);
    return { teams: units.items.filter((u) => u.kind === "team"), projects: projects.items };
  });
  // The API has the final say. The company policy is offered to platform admins; overrides to people who
  // manage gate thresholds (org unit admins, project maintainers, security admins).
  const canEditCompany = session.isPlatformAdmin;
  const canEditOverrides =
    session.isPlatformAdmin || session.bindings.some((b) => b.role === "org_unit_admin" || b.role === "project_maintainer" || b.role === "security_admin");

  function choose(next: Scope) {
    setScope(next);
    const query = next.kind === "company" ? "" : `?${next.kind}=${next.id}`;
    window.history.replaceState(null, "", `/admin/upgrade-policy${query}`);
  }

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Upgrade policy"
        lead="How hosted apps take dependency and base image upgrades. The company sets the policy; teams and projects can tighten it. Every change is recorded in the audit log."
      />
      {targets.state === "ready" && <ScopePicker scope={scope} teams={targets.data.teams} projects={targets.data.projects} onChange={choose} />}
      {scope.kind === "company" ? <CompanyPolicy canEdit={canEditCompany} /> : <Overrides scope={scope} canEdit={canEditOverrides} />}
    </main>
  );
}
