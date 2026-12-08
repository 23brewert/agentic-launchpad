import { RENOVATE_CONFIG_PATH, RENOVATE_POLICY_KEYS } from "@launchpad/core";
import type { Finding } from "./check.js";

/** Config file names Renovate reads, in the order it looks for them. */
export const RENOVATE_CONFIG_FILES = [
  "renovate.json",
  "renovate.json5",
  ".github/renovate.json",
  ".github/renovate.json5",
  ".gitlab/renovate.json",
  ".gitlab/renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".renovaterc.json5",
] as const;

/**
 * Package rule options that decide what merges on its own and how long new
 * versions wait. Only the rendered policy rules may set them; a rule a team
 * adds for its own needs (allowedVersions, grouping, labels) may not.
 */
const RULE_POLICY_OPTIONS = [
  "automerge",
  "automergeType",
  "automergeStrategy",
  "automergeSchedule",
  "ignoreTests",
  "platformAutomerge",
  "minimumReleaseAge",
  "minimumReleaseAgeBehaviour",
  "internalChecksFilter",
  "prCreation",
  "vulnerabilityAlerts",
] as const;

/** Top-level options outside the rendered set that would weaken the policy. */
const WEAKENING_TOP_LEVEL = ["minimumReleaseAgeBehaviour", "ignorePresets", "automergeSchedule", "automergeStrategy"] as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Sorted keys, and object keys with null values dropped: Renovate treats null like unset. */
function canonical(value: unknown, dropNull: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => canonical(v, dropNull));
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((k) => !(dropNull && (value as Record<string, unknown>)[k] === null))
      .map((k) => [k, canonical((value as Record<string, unknown>)[k], dropNull)]);
    return Object.fromEntries(entries);
  }
  return value;
}

function same(a: unknown, b: unknown, dropNull: boolean): boolean {
  return JSON.stringify(canonical(a ?? null, dropNull)) === JSON.stringify(canonical(b ?? null, dropNull));
}

function show(value: unknown): string {
  return value === undefined ? "unset" : JSON.stringify(value);
}

const FIX = `Call get_renovate_config for the project and write its content to ${RENOVATE_CONFIG_PATH} unchanged, then check again with the file included.`;

/**
 * Compares a repository's Renovate config with the one rendered from the
 * project's upgrade policy. Policy fields must match exactly, every rendered
 * package rule must be present in the same order, and rules the team adds may
 * not set auto-merge or release-age options. Everything else (extra labels,
 * reviewers, allowedVersions, more grouping) is the team's choice.
 */
export function checkRenovateConfig(files: Record<string, string>, expected: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [];
  const present = RENOVATE_CONFIG_FILES.filter((path) => path in files);
  if (present.length === 0) {
    findings.push({
      rule: "deps.renovate_present",
      severity: "error",
      message: "No Renovate config was provided, so dependency upgrades do not follow the org's upgrade policy.",
      fix: FIX,
    });
    return findings;
  }
  const file = present[0]!;
  if (present.length > 1) {
    findings.push({
      rule: "deps.renovate_present",
      severity: "warning",
      file: present[1]!,
      message: `More than one Renovate config: Renovate reads ${file} and ignores ${present.slice(1).join(", ")}.`,
      fix: `Delete ${present.slice(1).join(", ")}.`,
    });
  }

  let actual: Record<string, Json>;
  try {
    const parsed: unknown = JSON.parse(files[file]!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    actual = parsed as Record<string, Json>;
  } catch {
    findings.push({
      rule: "deps.renovate_policy",
      severity: "error",
      file,
      message: file.endsWith(".json5")
        ? `${file} is not plain JSON, so Launchpad cannot check it against the upgrade policy.`
        : `${file} is not valid JSON.`,
      fix: FIX,
    });
    return findings;
  }

  const add = (message: string, severity: Finding["severity"] = "error") =>
    findings.push({ rule: "deps.renovate_policy", severity, file, message, fix: FIX });

  if (actual.enabled === false) add("Renovate is turned off (enabled: false).");
  for (const key of RENOVATE_POLICY_KEYS) {
    if (!same(actual[key], expected[key], true)) {
      add(`${key} is ${show(actual[key])}; the upgrade policy needs ${show(expected[key])}.`);
    }
  }
  for (const key of WEAKENING_TOP_LEVEL) {
    if (key in actual && !(key in expected)) add(`${key} is set; the upgrade policy does not allow changing it.`);
  }

  const expectedRules = (expected.packageRules as unknown[] | undefined) ?? [];
  const actualRules = Array.isArray(actual.packageRules) ? (actual.packageRules as unknown[]) : [];
  let cursor = 0;
  const matched = new Set<number>();
  for (const rule of expectedRules) {
    const at = actualRules.findIndex((candidate, i) => i >= cursor && !matched.has(i) && same(candidate, rule, false));
    const description = (rule as { description?: string }).description ?? JSON.stringify(rule);
    if (at < 0) {
      const anywhere = actualRules.some((candidate) => same(candidate, rule, false));
      add(anywhere ? `The package rule "${description}" is out of order; later rules win, so order matters.` : `The package rule "${description}" is missing or changed.`);
      continue;
    }
    matched.add(at);
    cursor = at + 1;
  }
  actualRules.forEach((rule, i) => {
    if (matched.has(i) || !rule || typeof rule !== "object") return;
    const r = rule as Record<string, unknown>;
    const label = typeof r.description === "string" ? `"${r.description}"` : `packageRules[${i}]`;
    const options = RULE_POLICY_OPTIONS.filter((k) => k in r);
    if (options.length) add(`The package rule ${label} sets ${options.join(", ")}, which only the upgrade policy may set.`);
    if (r.enabled === false) {
      add(`The package rule ${label} turns updates off, which also stops security fixes for those packages.`, "warning");
    }
  });
  return findings;
}
