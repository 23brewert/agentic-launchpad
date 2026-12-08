import { z } from "zod";
import {
  AutoMergeLevel,
  CompromisedResponse,
  DEFAULT_UPGRADE_POLICY,
  UpgradeGrouping,
  UpgradePolicy,
  UpgradeSchedule,
  type Weekday,
} from "./settings.js";
import { type ThresholdLevel } from "./thresholds.js";

/**
 * Upgrade policy layers. Like gate thresholds, the upgrade policy is set at
 * three levels: the company sets a full policy, and a team or project may
 * override single fields. A lower level may always tighten a field. It may
 * loosen one, or change a field that has no stricter direction (the schedule
 * and grouping), only where the level above marks that field overridable.
 */

export const UPGRADE_POLICY_FIELDS = [
  "releaseAgeDays",
  "securitySkipsReleaseAge",
  "autoMerge",
  "requiredChecks",
  "compromisedResponse",
  "graceDays",
  "schedule",
  "grouping",
] as const;
export const UpgradePolicyField = z.enum(UPGRADE_POLICY_FIELDS);
export type UpgradePolicyField = z.infer<typeof UpgradePolicyField>;

/** Fields a team or project may change by default: they affect when PRs open, not what is trusted. */
export const DEFAULT_OVERRIDABLE_FIELDS: readonly UpgradePolicyField[] = ["schedule", "grouping"];

/** Field labels for messages and the portal. */
export const UPGRADE_POLICY_FIELD_LABELS: Record<UpgradePolicyField, string> = {
  releaseAgeDays: "Release-age hold",
  securitySkipsReleaseAge: "Security fixes skip the hold",
  autoMerge: "Auto-merge level",
  requiredChecks: "Checks required before auto-merge",
  compromisedResponse: "Response to compromised versions",
  graceDays: "Grace period",
  schedule: "Schedule",
  grouping: "Grouping",
};

/** The company layer: a full policy plus the fields lower levels may loosen. */
export interface CompanyUpgradePolicy {
  policy: UpgradePolicy;
  overridable: UpgradePolicyField[];
}

export const UpgradePolicyOverrides = z
  .object({
    releaseAgeDays: z.number().int().min(0).max(30),
    securitySkipsReleaseAge: z.boolean(),
    autoMerge: AutoMergeLevel,
    requiredChecks: z.object({ ci: z.boolean(), gates: z.boolean(), imageScan: z.boolean() }).partial().strict(),
    compromisedResponse: CompromisedResponse,
    graceDays: z.number().int().min(0).max(90),
    schedule: UpgradeSchedule,
    grouping: UpgradeGrouping,
  })
  .partial()
  .strict();
export type UpgradePolicyOverrides = z.infer<typeof UpgradePolicyOverrides>;

/** Fields a level lets the level below loosen. */
export const OverridableFields = z.array(UpgradePolicyField).max(UPGRADE_POLICY_FIELDS.length);

/** A team or project layer. `overridable` passes the right to loosen a field on to the level below. */
export const UpgradePolicyLayer = z.object({
  values: UpgradePolicyOverrides,
  overridable: OverridableFields.default([]),
});
export type UpgradePolicyLayer = z.infer<typeof UpgradePolicyLayer>;

export interface UpgradePolicyFieldSource {
  setBy: ThresholdLevel;
  overridable: boolean;
}

export interface UpgradePolicyViolation {
  field: UpgradePolicyField | "policy";
  level: ThresholdLevel;
  reason: string;
}

export interface EffectiveUpgradePolicy {
  policy: UpgradePolicy;
  fields: Record<UpgradePolicyField, UpgradePolicyFieldSource>;
  violations: UpgradePolicyViolation[];
}

const AUTO_MERGE_RANK: Record<AutoMergeLevel, number> = {
  off: 3,
  security_patches: 2,
  all_patches: 1,
  patches_and_minors: 0,
};
const RESPONSE_RANK: Record<CompromisedResponse, number> = { fix_pr: 0, fix_pr_and_out_of_policy: 1 };
type Checks = UpgradePolicy["requiredChecks"];
const CHECK_KEYS = ["ci", "gates", "imageScan"] as const;

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, normalize((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * Whether `candidate` is at least as strict as `current` for a field, or
 * undefined when the field has no stricter direction.
 */
function atLeastAsStrict(field: UpgradePolicyField, candidate: unknown, current: unknown): boolean | undefined {
  switch (field) {
    case "releaseAgeDays":
      return (candidate as number) >= (current as number);
    case "graceDays":
      return (candidate as number) <= (current as number);
    case "autoMerge":
      return AUTO_MERGE_RANK[candidate as AutoMergeLevel] >= AUTO_MERGE_RANK[current as AutoMergeLevel];
    case "compromisedResponse":
      return RESPONSE_RANK[candidate as CompromisedResponse] >= RESPONSE_RANK[current as CompromisedResponse];
    case "requiredChecks":
      return CHECK_KEYS.every((k) => (candidate as Checks)[k] || !(current as Checks)[k]);
    case "securitySkipsReleaseAge":
    case "schedule":
    case "grouping":
      return undefined;
  }
}

function describeValue(field: UpgradePolicyField, value: unknown): string {
  if (field === "requiredChecks") {
    const on = CHECK_KEYS.filter((k) => (value as Checks)[k]);
    return on.length ? on.join(", ") : "none";
  }
  if (field === "schedule") {
    const s = value as UpgradeSchedule;
    return `${s.days.join(",")} ${s.startHour}-${s.endHour} ${s.timezone}`;
  }
  return String(value);
}

/**
 * Merges the company policy with optional team and project layers into the
 * policy that applies to one project. A layer value that would loosen a field
 * the level above did not mark overridable is skipped and reported, so the
 * stricter value stays in effect.
 */
export function mergeUpgradePolicy(layers: {
  company?: CompanyUpgradePolicy;
  team?: UpgradePolicyLayer;
  project?: UpgradePolicyLayer;
}): EffectiveUpgradePolicy {
  const company = layers.company ?? { policy: DEFAULT_UPGRADE_POLICY, overridable: [...DEFAULT_OVERRIDABLE_FIELDS] };
  const policy: UpgradePolicy = structuredClone(company.policy);
  const fields = Object.fromEntries(
    UPGRADE_POLICY_FIELDS.map((f) => [f, { setBy: "company" as ThresholdLevel, overridable: company.overridable.includes(f) }]),
  ) as Record<UpgradePolicyField, UpgradePolicyFieldSource>;
  const violations: UpgradePolicyViolation[] = [];

  for (const level of ["team", "project"] as const) {
    const layer = layers[level];
    if (!layer) continue;
    for (const field of layer.overridable) {
      if (layer.values[field] === undefined) {
        violations.push({ field, level, reason: `${field} is marked overridable but this level does not set it` });
      } else if (!fields[field].overridable) {
        violations.push({ field, level, reason: `cannot let lower levels loosen ${field}; the ${fields[field].setBy} level does not allow overrides` });
      }
    }
    for (const field of UPGRADE_POLICY_FIELDS) {
      const raw = layer.values[field];
      if (raw === undefined) continue;
      const current = policy[field];
      const candidate = field === "requiredChecks" ? { ...(current as Checks), ...(raw as Partial<Checks>) } : raw;
      const source = fields[field];
      const allowed = sameValue(candidate, current) || atLeastAsStrict(field, candidate, current) === true || source.overridable;
      if (!allowed) {
        const strict = atLeastAsStrict(field, candidate, current) === false;
        violations.push({
          field,
          level,
          reason: strict
            ? `cannot loosen ${field} from ${describeValue(field, current)} to ${describeValue(field, candidate)}; the ${source.setBy} level does not allow overrides`
            : `cannot change ${field}; the ${source.setBy} level does not allow overrides`,
        });
        continue;
      }
      (policy as Record<string, unknown>)[field] = structuredClone(candidate);
      fields[field] = { setBy: level, overridable: source.overridable && layer.overridable.includes(field) };
    }
  }

  // Overrides can combine into a policy the company form would refuse, such as
  // auto-merge without CI. Fall back to the safe side: nothing merges on its own.
  const valid = UpgradePolicy.safeParse(policy);
  if (!valid.success) {
    const level = layers.project ? "project" : layers.team ? "team" : "company";
    violations.push({ field: "policy", level, reason: `${valid.error.issues[0]?.message ?? "invalid policy"}; auto-merge is turned off` });
    policy.autoMerge = "off";
  }
  return { policy, fields, violations };
}

/** How a promotion gate treats an image with a known compromised (malicious) package. */
export function compromisedGateMode(policy: UpgradePolicy): "block" | "warn" {
  return policy.compromisedResponse === "fix_pr_and_out_of_policy" ? "block" : "warn";
}

// ------------------------------------------------------------ Renovate config

const CRON_DAY: Record<Weekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** The schedule window as a Renovate cron schedule (minutes must be `*`). */
export function scheduleToCron(schedule: UpgradeSchedule): string {
  const days = [...new Set(schedule.days.map((d) => CRON_DAY[d]))].sort((a, b) => a - b);
  const dayField = days.length === 7 ? "*" : days.join(",");
  const last = schedule.endHour - 1;
  const hourField =
    schedule.startHour === 0 && schedule.endHour === 24 ? "*" : last === schedule.startHour ? `${last}` : `${schedule.startHour}-${last}`;
  return `* ${hourField} * * ${dayField}`;
}

/** Where Launchpad expects the rendered config in the project repository. */
export const RENOVATE_CONFIG_PATH = "renovate.json";
export const RENOVATE_SCHEMA_URL = "https://docs.renovatebot.com/renovate-schema.json";
export const RENOVATE_PRESETS = ["config:best-practices"] as const;

/** Update types the release-age hold applies to; others carry no release timestamp. */
const AGED_UPDATE_TYPES = ["major", "minor", "patch", "digest"];

export interface RequiredStatusCheck {
  key: keyof UpgradePolicy["requiredChecks"];
  /** What the check must prove; the repository's branch protection names the concrete status. */
  description: string;
}

const CHECK_DESCRIPTIONS: Record<keyof UpgradePolicy["requiredChecks"], string> = {
  ci: "The repository's own CI (build and tests) passes on the update branch.",
  gates: "The image built from the update branch passes Launchpad's promotion gates for the target environment.",
  imageScan: "The image built from the update branch passes the vulnerability and malicious package scan.",
};

/**
 * Checks that must pass before an upgrade merges. Renovate has no setting for
 * this: with platformAutomerge it merges only once the platform's required
 * status checks pass, so these belong in the repository's branch protection.
 */
export function requiredStatusChecks(policy: UpgradePolicy): RequiredStatusCheck[] {
  return CHECK_KEYS.filter((k) => policy.requiredChecks[k]).map((key) => ({ key, description: CHECK_DESCRIPTIONS[key] }));
}

function days(n: number): string {
  return `${n} ${n === 1 ? "day" : "days"}`;
}

/** Fields of a rendered config that the drift check compares exactly. */
export const RENOVATE_POLICY_KEYS = [
  "extends",
  "timezone",
  "schedule",
  "minimumReleaseAge",
  "internalChecksFilter",
  "automerge",
  "automergeType",
  "platformAutomerge",
  "ignoreTests",
  "osvVulnerabilityAlerts",
  "vulnerabilityAlerts",
] as const;

/**
 * Renders the effective upgrade policy as a renovate.json for a project
 * repository. Pure: the same policy always yields the same document, so the
 * drift check can compare a repository's file against it.
 *
 * Option names follow Renovate's configuration options (checked against
 * docs.renovatebot.com and lib/config/options in December 2026).
 */
export function renderRenovateConfig(policy: UpgradePolicy): Record<string, unknown> {
  const hold = policy.releaseAgeDays > 0 ? days(policy.releaseAgeDays) : null;
  const packageRules: Record<string, unknown>[] = [];

  // Grouping first: later rules win, and the automerge rules below must be able to pull security fixes out of a group.
  const splitPatches = policy.autoMerge === "all_patches";
  if (policy.grouping !== "none") {
    const name = policy.grouping === "by_ecosystem" ? "{{manager}} " : "";
    if (splitPatches) {
      packageRules.push(
        { description: "Group routine minor updates", matchUpdateTypes: ["minor"], groupName: `${name}minor updates` },
        { description: "Group routine patch updates apart from minors, so patches can merge on their own", matchUpdateTypes: ["patch"], groupName: `${name}patch updates` },
      );
    } else {
      packageRules.push({
        description: policy.grouping === "by_ecosystem" ? "One PR per ecosystem for minor and patch updates" : "One PR for all minor and patch updates",
        matchUpdateTypes: ["minor", "patch"],
        groupName: `${name}non-major updates`,
      });
    }
  }

  // The hold also lives in a rule so presets that set their own, shorter hold for one ecosystem cannot win.
  if (hold) {
    packageRules.push({
      description: "Release-age hold from the upgrade policy: new versions wait before they are offered",
      matchUpdateTypes: AGED_UPDATE_TYPES,
      minimumReleaseAge: hold,
    });
  }

  const autoMergeTypes =
    policy.autoMerge === "all_patches" ? ["patch"] : policy.autoMerge === "patches_and_minors" ? ["patch", "minor"] : [];
  if (autoMergeTypes.length) {
    packageRules.push({
      description: `Routine ${autoMergeTypes.join(" and ")} updates merge on their own once required checks pass`,
      matchUpdateTypes: autoMergeTypes,
      automerge: true,
    });
  }
  if (policy.autoMerge !== "off") {
    packageRules.push({
      description: "Security fixes at patch level merge on their own once required checks pass",
      matchJsonata: ["isVulnerabilityAlert = true"],
      matchUpdateTypes: ["patch"],
      automerge: true,
      groupName: null,
    });
  }
  packageRules.push({
    description: "Major updates always wait for review",
    matchUpdateTypes: ["major"],
    automerge: false,
  });

  const checks = requiredStatusChecks(policy).map((c) => c.key);
  return {
    $schema: RENOVATE_SCHEMA_URL,
    description: [
      "Rendered by Agentic Launchpad from the project's upgrade policy. Do not edit policy fields by hand; fetch it again with get_renovate_config.",
      checks.length ? `Branch protection must require these checks before merge: ${checks.join(", ")}.` : "No checks are required before merge.",
    ],
    extends: [...RENOVATE_PRESETS],
    dependencyDashboard: true,
    labels: ["dependencies"],
    timezone: policy.schedule.timezone,
    schedule: [scheduleToCron(policy.schedule)],
    ...(hold && { minimumReleaseAge: hold }),
    internalChecksFilter: "strict",
    automerge: false,
    automergeType: "pr",
    platformAutomerge: true,
    ignoreTests: false,
    osvVulnerabilityAlerts: true,
    vulnerabilityAlerts: {
      enabled: true,
      labels: ["dependencies", "security"],
      vulnerabilityFixStrategy: "lowest",
      minimumReleaseAge: policy.securitySkipsReleaseAge ? null : hold,
    },
    packageRules,
  };
}
