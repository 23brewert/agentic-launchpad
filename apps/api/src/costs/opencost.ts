import type { NamespaceDayCost } from "@launchpad/db";

/**
 * Reads the OpenCost allocation API (GET /allocation on port 9003):
 * aggregate=namespace, step=1d, over an RFC3339 window. Each element of
 * `data` is one day: a map from namespace to its allocation.
 */

export interface AllocationQuery {
  start: Date;
  end: Date;
  /** Spread idle cluster cost over workloads (OpenCost shareIdle). */
  shareIdle?: boolean;
}

const rfc3339 = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

export function allocationUrl(baseUrl: string, query: AllocationQuery): string {
  const url = new URL("allocation", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  url.searchParams.set("window", `${rfc3339(query.start)},${rfc3339(query.end)}`);
  url.searchParams.set("aggregate", "namespace");
  url.searchParams.set("step", "1d");
  url.searchParams.set("accumulate", "false");
  url.searchParams.set("includeIdle", "false");
  url.searchParams.set("shareIdle", query.shareIdle ? "true" : "false");
  return url.href;
}

interface Allocation {
  name?: string;
  properties?: { namespace?: string };
  window?: { start?: string; end?: string };
  start?: string;
  cpuCost?: number;
  gpuCost?: number;
  ramCost?: number;
  pvCost?: number;
  networkCost?: number;
  totalCost?: number;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * Turns an allocation response into one row per namespace and day. Idle,
 * unallocated and unmounted entries (names starting with "__") are left out.
 */
export function parseAllocationResponse(body: unknown): NamespaceDayCost[] {
  const response = body as { code?: number; data?: unknown; message?: string };
  if (!response || typeof response !== "object" || !Array.isArray(response.data)) {
    throw new Error(`unexpected OpenCost response${response?.message ? `: ${response.message}` : ""}`);
  }
  if (response.code !== undefined && response.code !== 200) throw new Error(`OpenCost answered code ${response.code}`);
  const rows = new Map<string, NamespaceDayCost>();
  for (const set of response.data) {
    if (!set || typeof set !== "object") continue;
    for (const [key, value] of Object.entries(set as Record<string, Allocation>)) {
      const namespace = value.properties?.namespace ?? value.name ?? key;
      if (!namespace || namespace.startsWith("__")) continue;
      const start = value.window?.start ?? value.start;
      if (!start) continue;
      const day = new Date(start).toISOString().slice(0, 10);
      const cpuCost = num(value.cpuCost);
      const gpuCost = num(value.gpuCost);
      const ramCost = num(value.ramCost);
      const pvCost = num(value.pvCost);
      const networkCost = num(value.networkCost);
      const totalCost = num(value.totalCost);
      const otherCost = Math.max(0, totalCost - cpuCost - gpuCost - ramCost - pvCost - networkCost);
      const id = `${namespace}\u0000${day}`;
      const row = rows.get(id) ?? { namespace, day, cpuCost: 0, gpuCost: 0, ramCost: 0, pvCost: 0, networkCost: 0, otherCost: 0, totalCost: 0 };
      row.cpuCost += cpuCost;
      row.gpuCost += gpuCost;
      row.ramCost += ramCost;
      row.pvCost += pvCost;
      row.networkCost += networkCost;
      row.otherCost += otherCost;
      row.totalCost += totalCost;
      rows.set(id, row);
    }
  }
  return [...rows.values()];
}

export async function fetchAllocations(
  baseUrl: string,
  query: AllocationQuery,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): Promise<NamespaceDayCost[]> {
  const response = await fetchImpl(allocationUrl(baseUrl, query), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`OpenCost answered HTTP ${response.status}`);
  return parseAllocationResponse(await response.json());
}
