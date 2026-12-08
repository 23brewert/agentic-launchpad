import { describe, expect, it } from "vitest";
import { DEFAULT_UPGRADE_POLICY, type UpgradePolicy } from "./settings.js";
import {
  compromisedGateMode,
  mergeUpgradePolicy,
  renderRenovateConfig,
  requiredStatusChecks,
  scheduleToCron,
  UpgradePolicyLayer,
} from "./upgrade-policy.js";

const company = { policy: DEFAULT_UPGRADE_POLICY, overridable: ["schedule" as const, "grouping" as const] };
const layer = (input: unknown) => UpgradePolicyLayer.parse(input);

describe("mergeUpgradePolicy", () => {
  it("uses the built-in default with schedule and grouping overridable when no company policy is saved", () => {
    const { policy, fields, violations } = mergeUpgradePolicy({});
    expect(policy).toEqual(DEFAULT_UPGRADE_POLICY);
    expect(fields.schedule).toEqual({ setBy: "company", overridable: true });
    expect(fields.autoMerge).toEqual({ setBy: "company", overridable: false });
    expect(violations).toEqual([]);
  });

  it("lets a team and project tighten any ordered field", () => {
    const result = mergeUpgradePolicy({
      company,
      team: layer({ values: { releaseAgeDays: 7, autoMerge: "off" } }),
      project: layer({ values: { graceDays: 2, releaseAgeDays: 10 } }),
    });
    expect(result.violations).toEqual([]);
    expect(result.policy).toMatchObject({ releaseAgeDays: 10, autoMerge: "off", graceDays: 2 });
    expect(result.fields.releaseAgeDays.setBy).toBe("project");
    expect(result.fields.autoMerge.setBy).toBe("team");
  });

  it("refuses to loosen a field the level above did not mark overridable", () => {
    const result = mergeUpgradePolicy({
      company,
      team: layer({ values: { releaseAgeDays: 1, autoMerge: "patches_and_minors", requiredChecks: { gates: false } } }),
    });
    expect(result.policy.releaseAgeDays).toBe(3);
    expect(result.policy.autoMerge).toBe("security_patches");
    expect(result.policy.requiredChecks.gates).toBe(true);
    expect(result.violations.map((v) => v.field).sort()).toEqual(["autoMerge", "releaseAgeDays", "requiredChecks"]);
    expect(result.violations[0]!.reason).toContain("cannot loosen");
  });

  it("treats fields without a stricter direction as changeable only where overridable", () => {
    const strict = { ...company, overridable: [] };
    const schedule = { days: ["sat"], startHour: 1, endHour: 5, timezone: "UTC" };
    const blocked = mergeUpgradePolicy({ company: strict, team: layer({ values: { schedule, securitySkipsReleaseAge: false } }) });
    expect(blocked.violations.map((v) => v.field).sort()).toEqual(["schedule", "securitySkipsReleaseAge"]);
    const allowed = mergeUpgradePolicy({ company, team: layer({ values: { schedule } }) });
    expect(allowed.policy.schedule).toEqual(schedule);
    expect(allowed.violations).toEqual([]);
  });

  it("allows loosening where the company marked a field overridable, and lets a team pass that on", () => {
    const open = { ...company, overridable: ["releaseAgeDays" as const] };
    const result = mergeUpgradePolicy({
      company: open,
      team: layer({ values: { releaseAgeDays: 2 }, overridable: ["releaseAgeDays"] }),
      project: layer({ values: { releaseAgeDays: 1 } }),
    });
    expect(result.violations).toEqual([]);
    expect(result.policy.releaseAgeDays).toBe(1);
    expect(result.fields.releaseAgeDays).toEqual({ setBy: "project", overridable: false });
  });

  it("stops a team from passing on a right it does not have", () => {
    const result = mergeUpgradePolicy({ company, team: layer({ values: { releaseAgeDays: 7 }, overridable: ["releaseAgeDays"] }) });
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.reason).toContain("does not allow overrides");
    expect(result.fields.releaseAgeDays.overridable).toBe(false);
  });

  it("turns auto-merge off when overrides would combine into auto-merge without CI", () => {
    const open = { ...company, overridable: ["requiredChecks" as const] };
    const result = mergeUpgradePolicy({ company: open, project: layer({ values: { requiredChecks: { ci: false } } }) });
    expect(result.policy.autoMerge).toBe("off");
    expect(result.violations.map((v) => v.field)).toEqual(["policy"]);
  });

  it("rejects unknown fields in a layer", () => {
    expect(UpgradePolicyLayer.safeParse({ values: { automerge: true } }).success).toBe(false);
  });
});

describe("compromisedGateMode", () => {
  it("blocks when running deployments go out of policy, and only warns for fix PRs", () => {
    expect(compromisedGateMode(DEFAULT_UPGRADE_POLICY)).toBe("block");
    expect(compromisedGateMode({ ...DEFAULT_UPGRADE_POLICY, compromisedResponse: "fix_pr" })).toBe("warn");
  });
});

describe("renderRenovateConfig", () => {
  const rules = (policy: UpgradePolicy) => renderRenovateConfig(policy).packageRules as Array<Record<string, unknown>>;

  it("renders the default policy", () => {
    const config = renderRenovateConfig(DEFAULT_UPGRADE_POLICY);
    expect(config).toMatchObject({
      extends: ["config:best-practices"],
      timezone: "UTC",
      schedule: ["* 6-17 * * 1,2,3,4"],
      minimumReleaseAge: "3 days",
      internalChecksFilter: "strict",
      automerge: false,
      platformAutomerge: true,
      ignoreTests: false,
      osvVulnerabilityAlerts: true,
      vulnerabilityAlerts: { enabled: true, minimumReleaseAge: null, vulnerabilityFixStrategy: "lowest" },
    });
    const automerging = rules(DEFAULT_UPGRADE_POLICY).filter((r) => r.automerge === true);
    expect(automerging).toEqual([
      expect.objectContaining({ matchJsonata: ["isVulnerabilityAlert = true"], matchUpdateTypes: ["patch"], groupName: null }),
    ]);
    expect(rules(DEFAULT_UPGRADE_POLICY).at(-1)).toMatchObject({ matchUpdateTypes: ["major"], automerge: false });
  });

  it("is deterministic", () => {
    expect(JSON.stringify(renderRenovateConfig(DEFAULT_UPGRADE_POLICY))).toBe(JSON.stringify(renderRenovateConfig(DEFAULT_UPGRADE_POLICY)));
  });

  it("puts the hold on security fixes too when they may not skip it", () => {
    const config = renderRenovateConfig({ ...DEFAULT_UPGRADE_POLICY, securitySkipsReleaseAge: false, releaseAgeDays: 1 });
    expect(config.vulnerabilityAlerts).toMatchObject({ minimumReleaseAge: "1 day" });
  });

  it("drops the hold at zero days", () => {
    const config = renderRenovateConfig({ ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 0 });
    expect("minimumReleaseAge" in config).toBe(false);
    expect(rules({ ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 0 }).some((r) => "minimumReleaseAge" in r)).toBe(false);
  });

  it("merges nothing on its own when auto-merge is off", () => {
    expect(rules({ ...DEFAULT_UPGRADE_POLICY, autoMerge: "off" }).some((r) => r.automerge === true)).toBe(false);
  });

  it("auto-merges patches apart from minor groups at the all_patches level", () => {
    const r = rules({ ...DEFAULT_UPGRADE_POLICY, autoMerge: "all_patches" });
    expect(r.filter((x) => x.groupName === "{{manager}} patch updates")).toHaveLength(1);
    expect(r.find((x) => x.automerge === true && !x.matchJsonata)).toMatchObject({ matchUpdateTypes: ["patch"] });
  });

  it("auto-merges minors too at the patches_and_minors level, never majors", () => {
    const r = rules({ ...DEFAULT_UPGRADE_POLICY, autoMerge: "patches_and_minors", grouping: "all_non_major" });
    expect(r.find((x) => x.automerge === true && !x.matchJsonata)).toMatchObject({ matchUpdateTypes: ["patch", "minor"] });
    expect(r[0]).toMatchObject({ groupName: "non-major updates" });
    expect(r.at(-1)).toMatchObject({ matchUpdateTypes: ["major"], automerge: false });
  });

  it("lists required checks for branch protection", () => {
    expect(requiredStatusChecks(DEFAULT_UPGRADE_POLICY).map((c) => c.key)).toEqual(["ci", "gates", "imageScan"]);
    const config = renderRenovateConfig({ ...DEFAULT_UPGRADE_POLICY, requiredChecks: { ci: true, gates: false, imageScan: false } });
    expect((config.description as string[])[1]).toContain("ci.");
  });
});

describe("scheduleToCron", () => {
  it("uses * minutes and compresses full ranges", () => {
    expect(scheduleToCron({ days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], startHour: 0, endHour: 24, timezone: "UTC" })).toBe("* * * * *");
    expect(scheduleToCron({ days: ["sat"], startHour: 5, endHour: 6, timezone: "UTC" })).toBe("* 5 * * 6");
  });
});
