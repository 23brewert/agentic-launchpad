import { z } from "zod";

/**
 * Monthly cost estimates from what a deploy asks for: resource requests,
 * replicas and storage, priced with per-unit rates. They answer "what will
 * this environment cost if it runs all month", before it runs. Actual spend
 * still comes from OpenCost.
 */

/** Hours in an average month (8760 / 12). */
export const HOURS_PER_MONTH = 730;

export const CostRates = z
  .object({
    /** Price of one CPU core for one hour. */
    cpuCoreHour: z.number().min(0).max(1000),
    /** Price of one GiB of memory for one hour. */
    memoryGiBHour: z.number().min(0).max(1000),
    /** Price of one GiB of persistent storage for one month. */
    storageGiBMonth: z.number().min(0).max(1000),
  })
  .strict();
export type CostRates = z.infer<typeof CostRates>;

/** OpenCost's default on-demand prices, used until an admin sets the company's own. */
export const DEFAULT_COST_RATES: CostRates = { cpuCoreHour: 0.031611, memoryGiBHour: 0.004237, storageGiBMonth: 0.04 };

const BINARY: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50 };
const DECIMAL: Record<string, number> = { k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, m: 1e-3 };

/** A Kubernetes quantity as a plain number (cores for CPU, bytes for memory and storage). Unparseable values count as 0. */
export function parseQuantity(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return 0;
  const match = /^([0-9.]+)([A-Za-z]{0,2})$/.exec(value.trim());
  if (!match) return 0;
  const n = Number(match[1]);
  const unit = match[2] ?? "";
  if (!unit) return n;
  return n * (BINARY[unit] ?? DECIMAL[unit] ?? 0);
}

const GIB = 2 ** 30;

export interface CostEstimate {
  /** Estimated cost of a full month. */
  monthly: number;
  cpuCores: number;
  memoryGiB: number;
  storageGiB: number;
  /** One line per workload, for people to see where the money goes. */
  items: { kind: string; name: string; cpuCores: number; memoryGiB: number; storageGiB: number; monthly: number }[];
}

interface Obj {
  kind: string;
  metadata: { name: string };
  spec?: Record<string, unknown>;
}

/** Defaults the environment's LimitRange gives containers that request nothing. */
const DEFAULT_REQUEST = { cpu: 0.1, memory: 128 * 2 ** 20 };

function podRequests(podSpec: Record<string, unknown> | undefined): { cpu: number; memory: number } {
  // Native sidecars (init containers that keep running) count like containers.
  const sidecars = ((podSpec?.initContainers as { restartPolicy?: string }[] | undefined) ?? []).filter((c) => c.restartPolicy === "Always");
  const containers = [...((podSpec?.containers as unknown[]) ?? []), ...sidecars] as { resources?: { requests?: Record<string, unknown> } }[];
  let cpu = 0;
  let memory = 0;
  for (const c of containers) {
    const requests = c.resources?.requests;
    cpu += requests?.cpu !== undefined ? parseQuantity(requests.cpu) : DEFAULT_REQUEST.cpu;
    memory += requests?.memory !== undefined ? parseQuantity(requests.memory) : DEFAULT_REQUEST.memory;
  }
  return { cpu, memory };
}

/**
 * Estimates the monthly cost of rendered objects: Deployments and
 * StatefulSets by replicas times requests, PersistentVolumeClaims and
 * volume claim templates by size, and the catalog's PostgreSQL, Redis and
 * MinIO by instances and volumes. Catalog pods without requests count at the
 * environment's default request. Hibernated environments (zero replicas) cost only storage.
 */
export function estimateMonthlyCost(objects: readonly Obj[], rates: CostRates = DEFAULT_COST_RATES): CostEstimate {
  const items: CostEstimate["items"] = [];
  const price = (cpu: number, memGiB: number, storGiB: number) =>
    cpu * rates.cpuCoreHour * HOURS_PER_MONTH + memGiB * rates.memoryGiBHour * HOURS_PER_MONTH + storGiB * rates.storageGiBMonth;
  for (const o of objects) {
    const spec = o.spec ?? {};
    let cpu = 0;
    let mem = 0;
    let storage = 0;
    if (o.kind === "Deployment" || o.kind === "StatefulSet" || o.kind === "Rollout") {
      const replicas = typeof spec.replicas === "number" ? spec.replicas : 1;
      const template = spec.template as { spec?: Record<string, unknown> } | undefined;
      const r = podRequests(template?.spec);
      cpu = r.cpu * replicas;
      mem = r.memory * replicas;
      for (const claim of (spec.volumeClaimTemplates as { spec?: { resources?: { requests?: { storage?: unknown } } } }[] | undefined) ?? []) {
        storage += parseQuantity(claim.spec?.resources?.requests?.storage) * Math.max(replicas, 1);
      }
    } else if (o.kind === "PersistentVolumeClaim") {
      storage = parseQuantity((spec.resources as { requests?: { storage?: unknown } } | undefined)?.requests?.storage);
    } else if (o.kind === "Cluster" && typeof spec.instances === "number") {
      // CloudNativePG: instances, each with its own volume.
      const instances = spec.instances;
      const requests = (spec.resources as { requests?: Record<string, unknown> } | undefined)?.requests;
      cpu = (requests?.cpu !== undefined ? parseQuantity(requests.cpu) : DEFAULT_REQUEST.cpu) * instances;
      mem = (requests?.memory !== undefined ? parseQuantity(requests.memory) : DEFAULT_REQUEST.memory) * instances;
      storage = parseQuantity((spec.storage as { size?: unknown } | undefined)?.size) * instances;
    } else if (o.kind === "Redis" || o.kind === "RedisReplication") {
      const size = o.kind === "Redis" ? 1 : typeof spec.clusterSize === "number" ? spec.clusterSize : 1;
      const claim = (spec.storage as { volumeClaimTemplate?: { spec?: { resources?: { requests?: { storage?: unknown } } } } } | undefined)?.volumeClaimTemplate;
      cpu = DEFAULT_REQUEST.cpu * size;
      mem = DEFAULT_REQUEST.memory * size;
      storage = parseQuantity(claim?.spec?.resources?.requests?.storage) * size;
    } else if (o.kind === "Tenant") {
      // MinIO: servers times volumes per server, per pool.
      for (const pool of (spec.pools as { servers?: number; volumesPerServer?: number; volumeClaimTemplate?: { spec?: { resources?: { requests?: { storage?: unknown } } } } }[] | undefined) ?? []) {
        const servers = pool.servers ?? 1;
        cpu += DEFAULT_REQUEST.cpu * servers;
        mem += DEFAULT_REQUEST.memory * servers;
        storage += parseQuantity(pool.volumeClaimTemplate?.spec?.resources?.requests?.storage) * servers * (pool.volumesPerServer ?? 1);
      }
    } else {
      continue;
    }
    const memGiB = mem / GIB;
    const storGiB = storage / GIB;
    if (cpu === 0 && memGiB === 0 && storGiB === 0) continue;
    items.push({ kind: o.kind, name: o.metadata.name, cpuCores: round(cpu, 3), memoryGiB: round(memGiB, 3), storageGiB: round(storGiB, 3), monthly: round(price(cpu, memGiB, storGiB), 2) });
  }
  const sum = (k: "cpuCores" | "memoryGiB" | "storageGiB" | "monthly") => items.reduce((a, i) => a + i[k], 0);
  return { monthly: round(sum("monthly"), 2), cpuCores: round(sum("cpuCores"), 3), memoryGiB: round(sum("memoryGiB"), 3), storageGiB: round(sum("storageGiB"), 3), items };
}

function round(value: number, places: number): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

export interface CappedBudget {
  id: string;
  scopeType: "org_unit" | "cost_center" | "project";
  scopeId: string;
  amount: number;
  /** Linear month-end forecast of actual spend so far. */
  forecast: number;
}

export interface BudgetCapBreach extends CappedBudget {
  /** Forecast plus the deploy's added cost for the rest of the month. */
  projected: number;
}

/**
 * Which hard-capped budgets a deploy would push over. Only an increase counts:
 * a deploy that keeps or lowers an environment's estimate is never refused,
 * so teams can always scale down. The increase is charged for the rest of
 * the month only.
 */
export function budgetCapBreaches(budgets: readonly CappedBudget[], increaseMonthly: number, remainingFraction: number): BudgetCapBreach[] {
  if (increaseMonthly <= 0) return [];
  const added = increaseMonthly * Math.min(Math.max(remainingFraction, 0), 1);
  return budgets
    .map((b) => ({ ...b, projected: round(b.forecast + added, 2) }))
    .filter((b) => b.projected > b.amount);
}
