import { randomUUID } from "node:crypto";
import type { CostRepository } from "@launchpad/db";
import { fetchAllocations } from "./opencost.js";

const DAY_MS = 86_400_000;
/** OpenCost on Prometheus keeps about two weeks by default; never ask for more than a month. */
const MAX_LOOKBACK_DAYS = 31;

export interface CollectorOptions {
  shareIdle?: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface ClusterCollection {
  cluster: string;
  ok: boolean;
  /** Days covered, start inclusive, end exclusive. */
  from?: string;
  to?: string;
  stored?: number;
  /** Namespaces with cost that belong to no Launchpad environment on this cluster, largest first. */
  unattributed?: { namespace: string; totalCost: number }[];
  error?: string;
}

const utcDay = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

/**
 * Where to start reading a cluster: the last stored day (it may have been
 * partial), or the start of the month on the first run. Always at least
 * yesterday, so the previous day is completed after midnight UTC.
 */
export function collectionStart(lastDay: string | undefined, now: Date): Date {
  const today = utcDay(now);
  const yesterday = new Date(today.getTime() - DAY_MS);
  const earliest = new Date(today.getTime() - MAX_LOOKBACK_DAYS * DAY_MS);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  let start = lastDay ? new Date(`${lastDay}T00:00:00Z`) : monthStart;
  if (start > yesterday) start = yesterday;
  if (start < earliest) start = earliest;
  return start;
}

/** Reads every cluster that has an OpenCost URL once. One failing cluster does not stop the others. */
export async function collectCosts(costs: CostRepository, options: CollectorOptions = {}): Promise<ClusterCollection[]> {
  const now = (options.now ?? (() => new Date()))();
  const results: ClusterCollection[] = [];
  for (const cluster of await costs.clustersWithOpencost()) {
    const start = collectionStart(await costs.lastCollectedDay(cluster.name), now);
    try {
      const rows = await fetchAllocations(cluster.opencostUrl, { start, end: now, shareIdle: options.shareIdle ?? false }, options.fetch);
      const stored = await costs.recordClusterCosts(cluster.name, rows);
      results.push({
        cluster: cluster.name,
        ok: true,
        from: start.toISOString().slice(0, 10),
        to: now.toISOString().slice(0, 10),
        stored: stored.stored,
        unattributed: stored.unattributed.slice(0, 20),
      });
    } catch (error) {
      results.push({ cluster: cluster.name, ok: false, error: (error as Error).message });
    }
  }
  return results;
}

/**
 * Runs collectCosts on an interval inside the API process. A lease in the
 * database means only one replica collects per interval. Returns a stop function.
 */
export function startCostCollector(
  costs: CostRepository,
  options: CollectorOptions & { intervalMs: number; log: (message: string, detail?: unknown) => void },
): () => void {
  const holder = randomUUID();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // Hold the lease a little less than an interval so a crashed holder is replaced next time.
      if (!(await costs.tryLease(holder, Math.max(options.intervalMs - 5_000, 5_000)))) return;
      const results = await collectCosts(costs, options);
      for (const result of results) options.log(result.ok ? "cost collection done" : "cost collection failed", result);
    } catch (error) {
      options.log("cost collection failed", { error: (error as Error).message });
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 30_000);
  const timer = setInterval(() => void tick(), options.intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
