import { describe, expect, it } from "vitest";
import type { EnvironmentView } from "../api.js";
import { environmentBadge } from "../projects/EnvironmentCards.js";
import { clusterState } from "./ClustersPage.js";

const env = (over: Partial<EnvironmentView>): EnvironmentView => ({ tier: "dev", namespace: "x-dev", cluster: null, status: null, ...over });
const status = (phase: "ready" | "progressing" | "degraded", stale = false) => ({
  phase,
  stale,
  observedAt: "2026-12-08T00:00:00Z",
  receivedAt: "2026-12-08T00:00:00Z",
  urls: {},
  services: [],
  dependencies: [],
});

describe("environment badge", () => {
  it("explains every state", () => {
    const cluster = { name: "rke2-dev", baseDomain: "apps.example.com" };
    expect(environmentBadge(env({})).label).toBe("Not placed");
    expect(environmentBadge(env({ cluster })).label).toBe("No report yet");
    expect(environmentBadge(env({ cluster, status: status("ready") })).label).toBe("Healthy");
    expect(environmentBadge(env({ cluster, status: status("degraded") })).tone).toBe("error");
    expect(environmentBadge(env({ cluster, status: status("ready", true) })).label).toBe("Agent silent");
  });
});

describe("cluster state", () => {
  it("is connected only with a recent report", () => {
    const now = Date.parse("2026-12-08T01:00:00Z");
    expect(clusterState({ lastReportAt: null }, now).label).toBe("Waiting for agent");
    expect(clusterState({ lastReportAt: "2026-12-08T00:58:00Z" }, now).label).toBe("Connected");
    expect(clusterState({ lastReportAt: "2026-12-08T00:30:00Z" }, now).label).toBe("Agent silent");
  });
});
