import { describe, expect, it } from "vitest";
import { duration, runActions } from "./DeploymentRuns.js";

describe("deployment runs", () => {
  it("offers abort while live, retry after a failure and rollback after a success", () => {
    expect(runActions({ state: "rolling_out", images: null })).toEqual(["abort"]);
    expect(runActions({ state: "waiting_approval", images: null })).toEqual(["abort"]);
    expect(runActions({ state: "running", images: null })).toEqual([]);
    expect(runActions({ state: "failed", images: null })).toEqual(["retry"]);
    expect(runActions({ state: "aborted", images: null })).toEqual(["retry"]);
    expect(runActions({ state: "succeeded", images: { web: "x" } })).toEqual(["rollback"]);
  });

  it("formats durations", () => {
    const t = "2026-12-10T10:00:00Z";
    expect(duration(t, "2026-12-10T10:00:42Z")).toBe("42s");
    expect(duration(t, "2026-12-10T10:03:05Z")).toBe("3m 5s");
    expect(duration(t, "2026-12-10T12:07:00Z")).toBe("2h 7m");
    expect(duration(t, undefined, Date.parse("2026-12-10T10:00:10Z"))).toBe("10s");
    expect(duration(undefined)).toBe("");
  });
});
