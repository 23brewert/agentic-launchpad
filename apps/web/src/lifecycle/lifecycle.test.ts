import { describe, expect, it } from "vitest";
import type { LifecycleEnvironment } from "../api.js";
import { daysUntil, lifecycleSummary } from "./LifecyclePanel.js";

const env = (over: Partial<LifecycleEnvironment>): LifecycleEnvironment => ({
  tier: "dev",
  deployed: true,
  state: "active",
  hibernatedAt: null,
  hibernatesOn: null,
  reason: null,
  verdict: { state: "active", reasons: [] },
  ...over,
});

describe("auto-teardown panel", () => {
  it("says nothing about active environments", () => {
    expect(lifecycleSummary(env({}))).toBeUndefined();
  });

  it("explains warnings and hibernation", () => {
    expect(lifecycleSummary(env({ state: "warning", hibernatesOn: "2026-12-15T00:00:00Z" }))).toMatchObject({ label: "Hibernates soon", tone: "warn" });
    expect(lifecycleSummary(env({ state: "hibernated", hibernatedAt: "2026-12-01T00:00:00Z" }))?.detail).toMatch(/Data is kept/);
  });

  it("counts days until a date", () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    expect(daysUntil("2026-12-10T00:00:00Z", now)).toBe(2);
    expect(daysUntil("2026-12-07T00:00:00Z", now)).toBe(-1);
  });
});
