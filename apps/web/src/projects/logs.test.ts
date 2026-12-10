import { describe, expect, it } from "vitest";
import type { EnvironmentLogs } from "../api.js";
import { mergeLines, mergeLogs } from "./LogsDialog.js";

const base = (lines: { time?: string; text: string }[]): EnvironmentLogs => ({
  environment: "dev",
  tier: "dev",
  cluster: "rke2-a",
  namespace: "shop-dev",
  collectedAt: "2026-12-10T00:00:00Z",
  events: [],
  pods: [{ name: "api-1", phase: "Running", containers: [{ name: "api", lines, truncated: false }] }],
});

describe("following logs", () => {
  it("adds only lines it has not shown", () => {
    const a = { time: "2026-12-10T00:00:01Z", text: "a" };
    const b = { time: "2026-12-10T00:00:02Z", text: "b" };
    expect(mergeLines([a], [a, b])).toEqual([a, b]);
    expect(mergeLines([a, b], [{ text: "c" }], 2).map((l) => l.text)).toEqual(["b", "c"]);
  });

  it("keeps each container's history and takes new pods as they come", () => {
    const now = base([{ time: "t1", text: "one" }]);
    const next: EnvironmentLogs = {
      ...base([{ time: "t1", text: "one" }, { time: "t2", text: "two" }]),
      pods: [
        ...base([{ time: "t1", text: "one" }, { time: "t2", text: "two" }]).pods,
        { name: "api-2", phase: "Pending", containers: [{ name: "api", lines: [], truncated: false }] },
      ],
    };
    const merged = mergeLogs(now, next);
    expect(merged.pods[0]!.containers[0]!.lines.map((l) => l.text)).toEqual(["one", "two"]);
    expect(merged.pods.map((p) => p.name)).toEqual(["api-1", "api-2"]);
  });
});
