import {
  type CapacityPolicy,
  type CapacitySnapshot,
  CapacityPolicy as CapacityPolicySchema,
  DEFAULT_CAPACITY_POLICY_NEW,
  type EnvironmentTier,
  type FitResult,
  type Reservation,
  checkFit,
  mergeAlertThresholds,
  ALERT_METRICS,
  thresholdFor,
  type AlertThresholdLayer,
} from "@launchpad/core";
import type { CapacityRepository, Cluster, ClusterRepository, SettingsRepository } from "@launchpad/db";
import { DEFAULT_QUOTAS, type K8sObject, parseQuantity } from "@launchpad/deploy";

/** Settings key of the placement policy (refuse or warn, dev self-override, N+1). */
export const CAPACITY_POLICY_KEY = "capacity_policy" as const;

function quantity(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return 0;
  try {
    return parseQuantity(v);
  } catch {
    return 0;
  }
}

function add(into: Record<string, number>, name: string, amount: number) {
  if (amount > 0) into[name] = (into[name] ?? 0) + amount;
}

function addRequests(into: Record<string, number>, requests: Record<string, unknown> | undefined, times: number) {
  for (const [name, raw] of Object.entries(requests ?? {})) {
    const v = quantity(raw);
    add(into, name, name === "cpu" ? Math.round(v * 1000) * times : Math.round(v) * times);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- reads deep into rendered, untyped Kubernetes objects
type Obj = K8sObject & { spec?: Record<string, any> };

/**
 * What an environment's rendered objects ask the scheduler for: replicas
 * times container requests, catalog instances, and claimed storage by class
 * ("" for the default class).
 */
export function reservationFromObjects(objects: K8sObject[]): Reservation {
  const resources: Record<string, number> = {};
  const storage: Record<string, number> = {};
  for (const o of objects as Obj[]) {
    const spec = o.spec ?? {};
    switch (o.kind) {
      case "Deployment":
      case "StatefulSet":
      case "Rollout": {
        const replicas = typeof spec.replicas === "number" ? spec.replicas : 1;
        // Native sidecars (init containers with restartPolicy Always) run beside the app and count like containers.
        const sidecars = (spec.template?.spec?.initContainers ?? []).filter((c: { restartPolicy?: string }) => c.restartPolicy === "Always");
        for (const c of [...(spec.template?.spec?.containers ?? []), ...sidecars]) addRequests(resources, c.resources?.requests, replicas);
        add(resources, "pods", replicas);
        for (const t of spec.volumeClaimTemplates ?? []) {
          add(storage, t.spec?.storageClassName ?? "", quantity(t.spec?.resources?.requests?.storage) * replicas);
        }
        break;
      }
      case "PersistentVolumeClaim":
        add(storage, spec.storageClassName ?? "", quantity(spec.resources?.requests?.storage));
        break;
      case "Cluster": {
        if (!o.apiVersion.startsWith("postgresql.cnpg.io/")) break;
        const n = typeof spec.instances === "number" ? spec.instances : 1;
        addRequests(resources, spec.resources?.requests, n);
        add(resources, "pods", n);
        add(storage, spec.storage?.storageClass ?? "", quantity(spec.storage?.size) * n);
        break;
      }
      case "Tenant": {
        for (const pool of spec.pools ?? []) {
          const n = (pool.servers ?? 1) * (pool.volumesPerServer ?? 1);
          addRequests(resources, pool.resources?.requests, pool.servers ?? 1);
          add(resources, "pods", pool.servers ?? 1);
          add(storage, pool.volumeClaimTemplate?.spec?.storageClassName ?? "", quantity(pool.volumeClaimTemplate?.spec?.resources?.requests?.storage) * n);
        }
        break;
      }
      case "Redis":
      case "RedisReplication": {
        const n = typeof spec.clusterSize === "number" ? spec.clusterSize : 1;
        addRequests(resources, spec.kubernetesConfig?.resources?.requests, n);
        add(resources, "pods", n);
        const t = spec.storage?.volumeClaimTemplate?.spec;
        add(storage, t?.storageClassName ?? "", quantity(t?.resources?.requests?.storage) * n);
        break;
      }
    }
  }
  return { resources, storage };
}

/** The tier's quota as a reservation, for placements before any spec exists. */
export function reservationFromQuota(tier: EnvironmentTier): Reservation {
  const q = DEFAULT_QUOTAS[tier];
  return {
    resources: { cpu: Math.round(quantity(q.cpu) * 1000), memory: quantity(q.memory), pods: q.pods },
    storage: {},
  };
}

export async function capacityPolicy(settings: SettingsRepository): Promise<CapacityPolicy> {
  const stored = await settings.getSetting(CAPACITY_POLICY_KEY);
  const parsed = CapacityPolicySchema.safeParse(stored?.value);
  return parsed.success ? parsed.data : DEFAULT_CAPACITY_POLICY_NEW;
}

export interface FitDeps {
  capacity: CapacityRepository;
  clusters: ClusterRepository;
  settings: SettingsRepository;
}

/** Warning and critical levels for placement: the CPU and memory request thresholds in effect for the cluster. */
async function levels(deps: FitDeps, clusterName: string): Promise<{ warning: number; critical: number }> {
  const layers = await deps.capacity.listThresholdLayers();
  const { effective } = mergeAlertThresholds([
    { scope: "company", layer: layers.find((l) => l.scope === "company")?.layer as AlertThresholdLayer | undefined },
    { scope: "cluster", layer: layers.find((l) => l.scope === "cluster" && l.clusterName === clusterName)?.layer as AlertThresholdLayer | undefined },
  ]);
  const cpu = thresholdFor(effective, ALERT_METRICS.cpuRequested.key);
  return { warning: cpu?.warning ?? 80, critical: cpu?.critical ?? 90 };
}

/** The agent counts as silent past the agent-silent warning (5 minutes by default). */
export function agentSilent(cluster: Pick<Cluster, "lastReportAt">, now = new Date()): boolean {
  return !cluster.lastReportAt || now.getTime() - cluster.lastReportAt.getTime() > 5 * 60_000;
}

/** Checks one cluster for a reservation, counting other recent placements. */
export async function fitOn(deps: FitDeps, cluster: Cluster, need: Reservation, exceptEnvironmentId?: string): Promise<FitResult> {
  const [row, policy, lv, reserved] = await Promise.all([
    deps.capacity.getCapacity(cluster.name),
    capacityPolicy(deps.settings),
    levels(deps, cluster.name),
    deps.capacity.reserved(cluster.name, exceptEnvironmentId),
  ]);
  return checkFit(cluster.name, row?.capacity as CapacitySnapshot | undefined, need, {
    warningPct: lv.warning,
    criticalPct: lv.critical,
    nPlusOne: policy.nPlusOne,
    agentSilent: agentSilent(cluster),
    reserved,
  });
}

/** Checks every cluster and lists those where the reservation fits, best first. */
export async function fitEverywhere(deps: FitDeps, need: Reservation): Promise<FitResult[]> {
  const all = await deps.clusters.listClusters();
  const results = await Promise.all(all.map((c) => fitOn(deps, c, need)));
  const rank = { fits: 0, warn: 1, refuse: 2 };
  return results.sort((a, b) => rank[a.result] - rank[b.result] || a.cluster.localeCompare(b.cluster));
}

/**
 * Whether a refused placement may go ahead: a platform admin always may with
 * a reason; a project maintainer only in dev when the company allows it.
 * In warn mode nothing is refused.
 */
export function refusalApplies(policy: CapacityPolicy, fit: FitResult): boolean {
  return fit.result === "refuse" && policy.placement === "refuse";
}
