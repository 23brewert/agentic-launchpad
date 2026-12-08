import { DEFAULT_UPGRADE_POLICY, renderRenovateConfig } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { checkCompliance } from "./check.js";
import { checkRenovateConfig } from "./renovate.js";

const expected = renderRenovateConfig(DEFAULT_UPGRADE_POLICY);
const text = (value: unknown) => JSON.stringify(value, null, 2);
const errors = (findings: ReturnType<typeof checkRenovateConfig>) => findings.filter((f) => f.severity === "error");

describe("checkRenovateConfig", () => {
  it("accepts the rendered config as is", () => {
    expect(checkRenovateConfig({ "renovate.json": text(expected) }, expected)).toEqual([]);
  });

  it("accepts team additions that do not touch the policy", () => {
    const rules = expected.packageRules as unknown[];
    const config = {
      ...expected,
      labels: ["dependencies", "team-payments"],
      reviewers: ["team:payments"],
      packageRules: [{ description: "Stay on TypeScript 6.0", matchPackageNames: ["typescript"], allowedVersions: "<6.1" }, ...rules],
    };
    expect(checkRenovateConfig({ ".github/renovate.json": text(config) }, expected)).toEqual([]);
  });

  it("treats an explicit null like an unset option, as Renovate does", () => {
    const config = renderRenovateConfig({ ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 0 });
    const withNull = { ...config, minimumReleaseAge: null, vulnerabilityAlerts: { ...(config.vulnerabilityAlerts as object), minimumReleaseAge: undefined } };
    expect(checkRenovateConfig({ "renovate.json": text(withNull) }, config)).toEqual([]);
  });

  it("requires a config", () => {
    const [finding] = checkRenovateConfig({ Dockerfile: "FROM scratch" }, expected);
    expect(finding).toMatchObject({ rule: "deps.renovate_present", severity: "error" });
    expect(finding!.fix).toContain("get_renovate_config");
  });

  it("reports drift in policy fields", () => {
    const drifted = { ...expected, minimumReleaseAge: "1 day", extends: ["config:recommended", ":automergeAll"] };
    const found = errors(checkRenovateConfig({ "renovate.json": text(drifted) }, expected));
    expect(found.map((f) => f.message)).toEqual([
      expect.stringContaining("extends is"),
      expect.stringContaining('minimumReleaseAge is "1 day"; the upgrade policy needs "3 days"'),
    ]);
  });

  it("reports a missing or reordered policy rule", () => {
    const rules = expected.packageRules as unknown[];
    const missing = errors(checkRenovateConfig({ "renovate.json": text({ ...expected, packageRules: rules.slice(0, -1) }) }, expected));
    expect(missing[0]!.message).toContain("Major updates always wait for review");
    const reordered = errors(checkRenovateConfig({ "renovate.json": text({ ...expected, packageRules: [...rules].reverse() }) }, expected));
    expect(reordered.some((f) => f.message.includes("out of order"))).toBe(true);
  });

  it("refuses extra rules that auto-merge or shorten the hold, and warns when updates are turned off", () => {
    const rules = expected.packageRules as unknown[];
    const config = {
      ...expected,
      packageRules: [...rules, { matchUpdateTypes: ["major"], automerge: true }, { description: "Ignore lodash", matchPackageNames: ["lodash"], enabled: false }],
    };
    const findings = checkRenovateConfig({ "renovate.json": text(config) }, expected);
    expect(errors(findings)[0]!.message).toContain("sets automerge");
    expect(findings.find((f) => f.severity === "warning")!.message).toContain('"Ignore lodash" turns updates off');
  });

  it("reads the file Renovate would read and flags the others", () => {
    const findings = checkRenovateConfig({ "renovate.json": text(expected), ".renovaterc": "{}" }, expected);
    expect(findings).toEqual([expect.objectContaining({ severity: "warning", file: ".renovaterc" })]);
  });

  it("cannot check JSON5", () => {
    const [finding] = checkRenovateConfig({ "renovate.json5": "{ // comment\n extends: [] }" }, expected);
    expect(finding!.message).toContain("not plain JSON");
  });

  it("runs inside checkCompliance only when a rendered config is given", () => {
    const without = checkCompliance({ files: {}, baseImageRules: [] });
    expect(without.findings.some((f) => f.rule.startsWith("deps."))).toBe(false);
    const withConfig = checkCompliance({ files: {}, baseImageRules: [], renovateConfig: expected });
    expect(withConfig.findings.some((f) => f.rule === "deps.renovate_present")).toBe(true);
  });
});
