import type { CapacitySnapshot } from "@launchpad/core";
import type { SamplePoint } from "@launchpad/db";

const TRACKED = (name: string) => name === "cpu" || name === "memory" || name === "pods" || /gpu/i.test(name);

/** Trend points for one report: the cluster, each pool, and each storage class. */
export function samplesFromCapacity(capacity: CapacitySnapshot): SamplePoint[] {
  const out: SamplePoint[] = [];
  for (const [resource, f] of Object.entries(capacity.totals)) {
    if (TRACKED(resource)) out.push({ subject: "cluster", resource, allocatable: f.allocatable, requested: f.requested, used: f.used });
  }
  for (const pool of capacity.pools) {
    for (const [resource, f] of Object.entries(pool.resources)) {
      if (TRACKED(resource)) out.push({ subject: `pool:${pool.name}`, resource, allocatable: f.allocatable, requested: f.requested, used: f.used });
    }
  }
  for (const sc of capacity.storageClasses) {
    const total = sc.backendCapacity ?? (sc.available !== undefined ? sc.bound + sc.available : 0);
    out.push({ subject: `storage:${sc.name}`, resource: "storage", allocatable: total, requested: sc.requested, used: sc.used });
  }
  return out;
}
