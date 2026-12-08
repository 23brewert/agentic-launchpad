import { describe, expect, it } from "vitest";
import { canReadClusters, formatAmount, formatBytes, formatCpu, levelTone, metricLabel, metricUnit, storageUsage, usage } from "./capacity.js";

describe("capacity formatting", () => {
  it("formats CPU and bytes", () => {
    expect(formatCpu(1500)).toBe("1.5");
    expect(formatCpu(250)).toBe("0.25");
    expect(formatCpu(24_000)).toBe("24");
    expect(formatBytes(1610612736)).toBe("1.5 GiB");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatAmount("pods", 3)).toBe("3 pods");
    expect(formatAmount("nvidia.com/gpu", 2)).toBe("2 nvidia.com/gpu");
  });

  it("computes usage and tones", () => {
    expect(usage({ capacity: 10, allocatable: 10, requested: 9, limits: 0, used: 4 })).toEqual({ requested: 90, used: 40 });
    expect(usage({ capacity: 0, allocatable: 0, requested: 0, limits: 0 })).toEqual({});
    expect(levelTone(79)).toBe("ok");
    expect(levelTone(80)).toBe("warn");
    expect(levelTone(95)).toBe("error");
    expect(levelTone(undefined)).toBe("neutral");
  });

  it("prefers backend storage capacity over CSI capacity", () => {
    const base = { name: "longhorn", provisioner: "driver.longhorn.io", default: true, claims: 1, pendingClaims: 0, requested: 50, bound: 50 };
    expect(storageUsage({ ...base, backendCapacity: 200, available: 10 })).toEqual({ total: 200, pct: 25 });
    expect(storageUsage({ ...base, available: 50 })).toEqual({ total: 100, pct: 50 });
    expect(storageUsage(base)).toEqual({});
  });

  it("labels metrics, including pool overrides", () => {
    expect(metricLabel("capacity.cpu_requested_pct@pool:gpu")).toMatch(/pool gpu/);
    expect(metricUnit("agent.silent_minutes")).toBe("min");
    expect(metricUnit("forecast.days_to_critical")).toBe("days");
  });

  it("lets platform admins, security admins and cluster viewers read clusters", () => {
    expect(canReadClusters([{ role: "cluster_viewer", scopeType: "global" }])).toBe(true);
    expect(canReadClusters([{ role: "developer", scopeType: "global" }])).toBe(false);
    expect(canReadClusters([{ role: "security_admin", scopeType: "org_unit" }])).toBe(false);
  });
});
