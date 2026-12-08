import { describe, expect, it } from "vitest";
import {
  ALERT_METRICS,
  AlertThresholdLayer,
  type CapacitySnapshot,
  RECOMMENDED_ALERT_THRESHOLDS,
  checkFit,
  clearOf,
  daysUntil,
  mergeAlertThresholds,
  nPlusOneShortfall,
  observeAgent,
  observeCapacity,
  observeComponents,
  quotaOvercommit,
  severityFor,
  thresholdFor,
  trimFit,
  versionBelow,
} from "./capacity.js";

const GiB = 2 ** 30;

function snapshot(overrides: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return {
    observedAt: "2026-12-08T04:00:00Z",
    source: "metrics-server",
    totals: { cpu: { capacity: 24000, allocatable: 24000, requested: 18000, limits: 0 }, memory: { capacity: 96 * GiB, allocatable: 96 * GiB, requested: 40 * GiB, limits: 0 } },
    pools: [
      {
        name: "workers",
        nodes: 3,
        readyNodes: 3,
        cordonedNodes: 0,
        resources: {
          cpu: { capacity: 24000, allocatable: 24000, requested: 18000, limits: 0 },
          memory: { capacity: 96 * GiB, allocatable: 96 * GiB, requested: 40 * GiB, limits: 0, used: 90 * GiB },
          pods: { capacity: 330, allocatable: 330, requested: 100, limits: 0 },
          "nvidia.com/gpu": { capacity: 2, allocatable: 2, requested: 2, limits: 2 },
        },
        largestNode: { cpu: 8000, memory: 32 * GiB, pods: 110 },
      },
    ],
    storageClasses: [{ name: "longhorn", provisioner: "driver.longhorn.io", default: true, claims: 3, pendingClaims: 0, requested: 300 * GiB, bound: 300 * GiB, available: 100 * GiB, backendCapacity: 500 * GiB, used: 270 * GiB }],
    quota: [
      { tier: "dev", environments: 6, asleep: 2, hard: { cpu: 24000, memory: 48 * GiB } },
      { tier: "prod", environments: 1, asleep: 0, hard: { cpu: 16000, memory: 32 * GiB } },
    ],
    pending: { total: 3, byReason: { "insufficient-cpu": 2, "node-affinity": 1 }, byNamespace: { "shop-dev": 2 } },
    ...overrides,
  };
}

const value = (obs: ReturnType<typeof observeCapacity>, metric: string, subject?: string) =>
  obs.find((o) => o.metric === metric && (!subject || o.subject === subject))?.value;

describe("observeCapacity", () => {
  it("measures pools, storage, quota and pending pods", () => {
    const obs = observeCapacity(snapshot());
    expect(value(obs, ALERT_METRICS.cpuRequested.key)).toBe(75);
    expect(value(obs, ALERT_METRICS.memoryUsed.key)).toBe(93.8);
    expect(value(obs, ALERT_METRICS.gpuRequested.key, "pool:workers/nvidia.com/gpu")).toBe(100);
    expect(value(obs, ALERT_METRICS.storageRequested.key)).toBe(80);
    expect(value(obs, ALERT_METRICS.pvcUsed.key)).toBe(90);
    expect(value(obs, ALERT_METRICS.quotaOvercommit.key)).toBe(166.7);
    expect(value(obs, ALERT_METRICS.pendingPods.key)).toBe(2);
    expect(value(obs, ALERT_METRICS.envPendingPods.key, "namespace:shop-dev")).toBe(2);
  });

  it("flags a pool that cannot lose its largest node", () => {
    const pool = snapshot().pools[0]!;
    expect(nPlusOneShortfall(pool)).toMatch(/cpu requests exceed/);
    expect(nPlusOneShortfall({ ...pool, resources: { ...pool.resources, cpu: { ...pool.resources.cpu!, requested: 10000 } } })).toBeUndefined();
    expect(nPlusOneShortfall({ ...pool, readyNodes: 1 })).toBe("the pool has a single node");
  });

  it("counts only awake environments' quota", () => {
    expect(quotaOvercommit(snapshot({ quota: [] }))).toBeUndefined();
  });
});

describe("thresholds", () => {
  it("validates layers and rejects unknown metrics", () => {
    expect(AlertThresholdLayer.safeParse({ "capacity.cpu_requested_pct@pool:gpu": { warning: 95, critical: 99 } }).success).toBe(true);
    expect(AlertThresholdLayer.safeParse({ "capacity.nope": { warning: 1, critical: 2 } }).success).toBe(false);
  });

  it("lets the cluster layer loosen, and org units only tighten what is not overridable", () => {
    const company = { ...RECOMMENDED_ALERT_THRESHOLDS, [ALERT_METRICS.envPendingPods.key]: { enabled: true, warning: 1, critical: 3, forMinutes: 10, overridable: false } };
    const { effective, violations } = mergeAlertThresholds([
      { scope: "company", layer: company },
      { scope: "cluster", layer: { "capacity.cpu_requested_pct@pool:gpu": { enabled: true, warning: 95, critical: 99, forMinutes: 15, overridable: true } } },
      { scope: "org_unit", layer: { [ALERT_METRICS.envPendingPods.key]: { enabled: true, warning: 5, critical: 10, forMinutes: 10, overridable: false } } },
      { scope: "project", layer: { [ALERT_METRICS.cpuRequested.key]: { enabled: false, warning: null, critical: null, forMinutes: 0, overridable: false } } },
    ]);
    expect(thresholdFor(effective, ALERT_METRICS.cpuRequested.key, "gpu")?.warning).toBe(95);
    expect(thresholdFor(effective, ALERT_METRICS.cpuRequested.key, "workers")?.warning).toBe(80);
    expect(effective[ALERT_METRICS.envPendingPods.key]?.warning).toBe(1);
    expect(violations.map((v) => v.scope)).toEqual(["org_unit", "project"]);
  });

  it("finds severity and applies hysteresis", () => {
    const th = RECOMMENDED_ALERT_THRESHOLDS[ALERT_METRICS.cpuRequested.key]!;
    expect(severityFor(79, th, "above")).toBeUndefined();
    expect(severityFor(85, th, "above")).toBe("warning");
    expect(severityFor(90, th, "above")).toBe("critical");
    expect(clearOf(78, th, "above")).toBe(false);
    expect(clearOf(75, th, "above")).toBe(true);
    const days = RECOMMENDED_ALERT_THRESHOLDS[ALERT_METRICS.forecastDays.key]!;
    expect(severityFor(20, days, "below")).toBe("warning");
    expect(severityFor(10, days, "below")).toBe("critical");
    const flag = RECOMMENDED_ALERT_THRESHOLDS[ALERT_METRICS.nPlusOne.key]!;
    expect(severityFor(1, flag, "above")).toBe("warning");
    expect(clearOf(0, flag, "above")).toBe(true);
  });
});

describe("agent and components", () => {
  const now = new Date("2026-12-08T04:20:00Z");
  it("measures silence and version skew", () => {
    const obs = observeAgent({ lastReportAt: new Date("2026-12-08T04:00:00Z"), agentVersion: "0.3.0" }, now, "0.1.0");
    expect(obs[0]?.value).toBe(20);
    expect(obs[1]?.severity).toBe("critical");
    expect(observeAgent({ lastReportAt: now, agentVersion: "dev" }, now, "0.1.0")[1]?.severity).toBe("info");
  });

  it("raises missing expected components, unhealthy ones, and old versions", () => {
    const obs = observeComponents(
      {
        kubernetesVersion: "v1.32.4+rke2r1",
        components: [
          { name: "cert-manager", namespace: "cert-manager", installed: true, ready: false, version: "v1.19.2", message: "1 certificates not ready" },
          { name: "tetragon", installed: false, ready: false },
          { name: "fleet-agent", installed: false, ready: false },
        ],
      },
      { "cert-manager": new Date("2026-12-08T04:10:00Z"), "fleet-agent": new Date("2026-12-08T04:00:00Z") },
      now,
      true,
    );
    const by = (subject: string) => obs.find((o) => o.subject === subject);
    expect(by("component:cert-manager")).toMatchObject({ value: 10, severity: "critical" });
    expect(by("component:fleet-agent")?.message).toBe("fleet-agent is not installed");
    expect(by("component:tetragon")).toBeUndefined();
    expect(by("component-version:kubernetes")?.value).toBe(1);
    // Ready components never alert, even with a zero threshold.
    expect(by("component:kubernetes")).toMatchObject({ value: 0, healthy: true });
    expect(by("component-version:cert-manager")).toMatchObject({ healthy: true });
    expect(versionBelow("v1.19.2", "1.17.0")).toBe(false);
  });
});

describe("checkFit", () => {
  const opts = { warningPct: 80, criticalPct: 90, nPlusOne: false, agentSilent: false };
  it("fits, warns and refuses by the pool's state after placement", () => {
    const cap = snapshot();
    expect(checkFit("c", cap, { resources: { cpu: 500 }, storage: {} }, opts).result).toBe("fits");
    expect(checkFit("c", cap, { resources: { cpu: 2000 }, storage: {} }, opts).result).toBe("warn");
    const refused = checkFit("c", cap, { resources: { cpu: 4000 }, storage: { longhorn: 200 * GiB } }, opts);
    expect(refused.result).toBe("refuse");
    expect(refused.shortfalls.map((s) => s.resource)).toEqual(["cpu", "storage"]);
    expect(checkFit("c", cap, { resources: { cpu: 500 }, storage: {} }, { ...opts, nPlusOne: true }).result).toBe("refuse");
    expect(checkFit("c", cap, { resources: { cpu: 1 }, storage: { ssd: 1 } }, opts).shortfalls[0]?.message).toMatch(/does not exist/);
    expect(checkFit("c", cap, { resources: { "amd.com/gpu": 1 }, storage: {} }, opts).result).toBe("refuse");
  });

  it("refuses when the agent is silent and trims detail for non-admins", () => {
    const fit = checkFit("c", snapshot(), { resources: { cpu: 4000 }, storage: {} }, { ...opts, agentSilent: true });
    expect(fit.result).toBe("refuse");
    const trimmed = trimFit(checkFit("c", snapshot(), { resources: { cpu: 4000 }, storage: {} }, opts));
    expect(JSON.stringify(trimmed)).not.toContain("workers");
  });
});

describe("daysUntil", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const series = (start: number, perDay: number, days: number) =>
    Array.from({ length: days }, (_, i) => ({ day: new Date(now.getTime() - (days - 1 - i) * 86_400_000), pct: start + perDay * i }));
  it("projects a linear trend and needs 14 days of history", () => {
    expect(daysUntil(series(50, 1, 10), 90, now)).toBeUndefined();
    expect(daysUntil(series(50, 1, 30), 90, now)).toBe(11);
    expect(daysUntil(series(60, 0, 30), 90, now)).toBeUndefined();
    expect(daysUntil(series(95, 0, 30), 90, now)).toBe(0);
  });
});
