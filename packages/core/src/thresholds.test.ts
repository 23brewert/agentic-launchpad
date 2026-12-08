import { describe, expect, it } from "vitest";
import { mergeThresholds } from "./thresholds.js";

describe("mergeThresholds", () => {
  it("lets a team tighten a company threshold", () => {
    const { effective, violations } = mergeThresholds({
      company: { coverage: { value: 60, direction: "min", overridable: false } },
      team: { coverage: { value: 80, direction: "min", overridable: false } },
    });
    expect(violations).toEqual([]);
    expect(effective.coverage).toMatchObject({ value: 80, setBy: "team" });
  });

  it("refuses to loosen a non-overridable threshold", () => {
    const { effective, violations } = mergeThresholds({
      company: { criticalCves: { value: 0, direction: "max", overridable: false } },
      project: { criticalCves: { value: 3, direction: "max", overridable: false } },
    });
    expect(effective.criticalCves).toMatchObject({ value: 0, setBy: "company" });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ key: "criticalCves", level: "project" });
  });

  it("allows loosening when the level above marks it overridable", () => {
    const { effective, violations } = mergeThresholds({
      company: { coverage: { value: 80, direction: "min", overridable: true } },
      project: { coverage: { value: 50, direction: "min", overridable: false } },
    });
    expect(violations).toEqual([]);
    expect(effective.coverage).toMatchObject({ value: 50, setBy: "project" });
  });

  it("applies levels in company, team, project order", () => {
    const { effective } = mergeThresholds({
      project: { p95LatencyMs: { value: 200, direction: "max", overridable: false } },
      company: { p95LatencyMs: { value: 500, direction: "max", overridable: false } },
      team: { p95LatencyMs: { value: 300, direction: "max", overridable: false } },
    });
    expect(effective.p95LatencyMs).toMatchObject({ value: 200, setBy: "project" });
  });
});
