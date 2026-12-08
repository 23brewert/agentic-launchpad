import { describe, expect, it } from "vitest";
import type { EnvironmentRuntime } from "../api.js";
import { coverageText, ruleLabel, runtimeBadge, trafficSummary } from "./runtime.js";

const NOW = Date.parse("2026-12-08T04:00:00Z");

function runtime(over: Partial<NonNullable<EnvironmentRuntime["findings"]>> = {}): EnvironmentRuntime {
  return {
    windowHours: 24,
    findings: { source: "tetragon", coverageHours: 24, critical: 0, high: 0, medium: 0, low: 3, rules: [], ...over },
  };
}

describe("runtime display", () => {
  it("summarizes traffic, and says when a day is not counted yet", () => {
    expect(trafficSummary({ source: "traefik", requests24h: 1204, lastRequestAt: "2026-12-08T03:57:00Z" }, NOW)).toBe(
      "1,204 requests in 24 h, last 3 min ago",
    );
    expect(trafficSummary({ source: "hubble", requests24h: 0 }, NOW)).toBe("0 flows in 24 h");
    expect(trafficSummary({ source: "hubble", lastRequestAt: "2026-12-05T04:00:00Z" }, NOW)).toBe("last 3 days ago");
    expect(trafficSummary({ source: "hubble" }, NOW)).toBe("Counting, no full day yet");
  });

  it("shows the worst finding, and never calls an unwatched environment clean", () => {
    expect(runtimeBadge(undefined)).toEqual({ label: "No sensor", tone: "neutral" });
    expect(runtimeBadge({ windowHours: 24 }).label).toBe("No sensor");
    expect(runtimeBadge(runtime({ critical: 1, high: 4 }))).toEqual({ label: "1 critical", tone: "error" });
    expect(runtimeBadge(runtime({ high: 2 })).label).toBe("2 high");
    expect(runtimeBadge(runtime({ medium: 1 })).tone).toBe("warn");
    expect(runtimeBadge(runtime({ coverageHours: 5 })).label).toBe("Watching");
    expect(runtimeBadge(runtime())).toEqual({ label: "Clean", tone: "ok" });
  });

  it("labels coverage and rules", () => {
    expect(coverageText(runtime({ coverageHours: 6.27 }))).toBe("watched 6.2 of 24 h");
    expect(coverageText(runtime())).toBe("last 24 h");
    expect(ruleLabel("launchpad-shell-exec")).toBe("Shell exec");
  });
});
