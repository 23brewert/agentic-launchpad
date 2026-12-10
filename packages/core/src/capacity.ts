import { z } from "zod";
import { LAUNCHPAD_VERSION, agentCompatibility } from "./version.js";

/**
 * Cluster capacity, alert thresholds and placement fit (docs/capacity.md).
 * Pure functions over the capacity section the cluster agent reports, so
 * the API, the evaluator and the MCP tools give the same answers.
 */

// ------------------------------------------------------------------ shapes

/** One resource's figures, as the agent reports them (see ClusterCapacity in @launchpad/deploy). */
export interface Figures {
  capacity: number;
  allocatable: number;
  requested: number;
  limits: number;
  used?: number | undefined;
}
export type FigureMap = Record<string, Figures>;

export interface CapacityPool {
  name: string;
  nodes: number;
  readyNodes: number;
  cordonedNodes: number;
  resources: FigureMap;
  largestNode: Record<string, number>;
}

export interface CapacityStorageClass {
  name: string;
  provisioner: string;
  default: boolean;
  claims: number;
  pendingClaims: number;
  requested: number;
  bound: number;
  available?: number | undefined;
  backendCapacity?: number | undefined;
  used?: number | undefined;
}

export interface CapacitySnapshot {
  observedAt: string;
  source: string;
  totals: FigureMap;
  pools: CapacityPool[];
  storageClasses: CapacityStorageClass[];
  quota: { tier: string; environments: number; asleep: number; hard: Record<string, number> }[];
  pending: { total: number; byReason: Record<string, number>; byNamespace: Record<string, number> };
}

export interface ComponentState {
  name: string;
  namespace?: string | undefined;
  installed: boolean;
  ready: boolean;
  version?: string | undefined;
  message?: string | undefined;
}

// ------------------------------------------------------- supported versions

/**
 * Oldest supported version of each component Launchpad depends on. Data, not
 * code: update it in the same PR that starts relying on a newer feature.
 */
export const SUPPORTED_COMPONENTS: Record<string, { minVersion: string; requiredFor: string }> = {
  kubernetes: { minVersion: "1.33.0", requiredFor: "deploys and policies" },
  "fleet-agent": { minVersion: "0.12.0", requiredFor: "GitOps deploys" },
  cilium: { minVersion: "1.17.0", requiredFor: "network policy and the connection map" },
  "hubble-relay": { minVersion: "1.17.0", requiredFor: "the connection map" },
  tetragon: { minVersion: "1.4.0", requiredFor: "runtime findings for prod gates" },
  "cert-manager": { minVersion: "1.17.0", requiredFor: "ingress TLS" },
  "external-secrets": { minVersion: "1.0.0", requiredFor: "secrets from secret stores" },
  opencost: { minVersion: "1.115.0", requiredFor: "spend and budgets" },
  "metrics-server": { minVersion: "0.7.0", requiredFor: "measured capacity" },
  "cloudnative-pg": { minVersion: "1.25.0", requiredFor: "PostgreSQL catalog services" },
};

/** Components a cluster must have; missing ones raise an alert. Others alert only when installed and unhealthy. */
export const EXPECTED_COMPONENTS = ["fleet-agent", "metrics-server"] as const;

function parseLoose(version: string | undefined): [number, number, number] | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

/** True when `version` is older than `min`; false when either cannot be read. */
export function versionBelow(version: string | undefined, min: string): boolean {
  const a = parseLoose(version);
  const b = parseLoose(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

// --------------------------------------------------------------- thresholds

export const ALERT_CATEGORIES = ["capacity", "agent", "component", "environment", "placement", "forecast"] as const;
export type AlertCategory = (typeof ALERT_CATEGORIES)[number];
export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** Where a metric is measured; decides which layers may set it. */
export type MetricLevel = "cluster" | "environment";

export interface MetricDefinition {
  key: string;
  label: string;
  category: AlertCategory;
  level: MetricLevel;
  unit: "percent" | "count" | "minutes" | "days" | "flag";
  /** "above" fires when value >= threshold; "below" when value <= threshold. */
  direction: "above" | "below";
}

export const ALERT_METRICS = {
  cpuRequested: { key: "capacity.cpu_requested_pct", label: "CPU requested of allocatable", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  memoryRequested: { key: "capacity.memory_requested_pct", label: "Memory requested of allocatable", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  memoryUsed: { key: "capacity.memory_used_pct", label: "Memory used of allocatable", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  pods: { key: "capacity.pods_pct", label: "Pods of pod capacity", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  ephemeralUsed: { key: "capacity.ephemeral_used_pct", label: "Ephemeral storage used", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  storageRequested: { key: "capacity.storage_requested_pct", label: "Storage requested of backend capacity", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  pvcUsed: { key: "capacity.pvc_used_pct", label: "Volume fill (measured)", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  quotaOvercommit: { key: "capacity.quota_overcommit_pct", label: "Quota overcommit", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  gpuRequested: { key: "capacity.gpu_requested_pct", label: "GPUs requested of allocatable", category: "capacity", level: "cluster", unit: "percent", direction: "above" },
  pendingPods: { key: "capacity.pending_pods", label: "Pods pending for lack of resources", category: "capacity", level: "cluster", unit: "count", direction: "above" },
  nPlusOne: { key: "capacity.n_plus_one", label: "Pool cannot absorb the loss of its largest node", category: "capacity", level: "cluster", unit: "flag", direction: "above" },
  forecastDays: { key: "forecast.days_to_critical", label: "Days until a pool reaches critical", category: "forecast", level: "cluster", unit: "days", direction: "below" },
  agentSilent: { key: "agent.silent_minutes", label: "Agent silent", category: "agent", level: "cluster", unit: "minutes", direction: "above" },
  agentVersion: { key: "agent.version", label: "Agent outside the supported version window", category: "agent", level: "cluster", unit: "flag", direction: "above" },
  componentNotReady: { key: "component.not_ready_minutes", label: "Component not ready", category: "component", level: "cluster", unit: "minutes", direction: "above" },
  componentVersion: { key: "component.version", label: "Component older than supported", category: "component", level: "cluster", unit: "flag", direction: "above" },
  envPendingPods: { key: "environment.pending_pods", label: "Environment pods pending", category: "environment", level: "environment", unit: "count", direction: "above" },
  envSecretsMissing: { key: "environment.secrets_missing", label: "Secret values missing from the store", category: "environment", level: "environment", unit: "count", direction: "above" },
} as const satisfies Record<string, MetricDefinition>;

export const METRIC_BY_KEY: Record<string, MetricDefinition> = Object.fromEntries(
  Object.values(ALERT_METRICS).map((m) => [m.key, m as MetricDefinition]),
);

export const AlertThreshold = z
  .object({
    /** Turn the rule off at this level (and below, unless overridable). */
    enabled: z.boolean().default(true),
    warning: z.number().min(0).max(100_000).nullable(),
    critical: z.number().min(0).max(100_000).nullable(),
    /** How long the condition must hold before the alert fires. */
    forMinutes: z.number().int().min(0).max(10_080).default(0),
    /** Lower levels may loosen it. */
    overridable: z.boolean().default(false),
  })
  .strict();
export type AlertThreshold = z.infer<typeof AlertThreshold>;

/** A key such as capacity.cpu_requested_pct, optionally scoped to a pool with @pool:<name>. */
const ThresholdKey = z.string().regex(/^[a-z_]+\.[a-z0-9_]+(@pool:[A-Za-z0-9._+-]{1,253})?$/, "a metric key such as capacity.cpu_requested_pct");

export const AlertThresholdLayer = z.record(ThresholdKey, AlertThreshold).superRefine((layer, ctx) => {
  for (const key of Object.keys(layer)) {
    if (!METRIC_BY_KEY[key.split("@")[0]!]) ctx.addIssue({ code: "custom", path: [key], message: `unknown metric ${key}` });
  }
});
export type AlertThresholdLayer = z.infer<typeof AlertThresholdLayer>;

const t = (warning: number | null, critical: number | null, forMinutes: number, overridable = true): AlertThreshold => ({
  enabled: true,
  warning,
  critical,
  forMinutes,
  overridable,
});

/** Applies until a platform admin saves a company layer (docs/capacity.md). */
export const RECOMMENDED_ALERT_THRESHOLDS: AlertThresholdLayer = {
  [ALERT_METRICS.cpuRequested.key]: t(80, 90, 15),
  [ALERT_METRICS.memoryRequested.key]: t(80, 90, 15),
  [ALERT_METRICS.memoryUsed.key]: t(85, 95, 10),
  [ALERT_METRICS.pods.key]: t(85, 95, 15),
  [ALERT_METRICS.ephemeralUsed.key]: t(80, 90, 10),
  [ALERT_METRICS.storageRequested.key]: t(75, 90, 30),
  [ALERT_METRICS.pvcUsed.key]: t(80, 95, 10),
  [ALERT_METRICS.quotaOvercommit.key]: t(150, 200, 60),
  [ALERT_METRICS.gpuRequested.key]: t(90, 100, 30),
  [ALERT_METRICS.pendingPods.key]: t(1, 5, 10),
  [ALERT_METRICS.nPlusOne.key]: t(1, null, 30),
  [ALERT_METRICS.forecastDays.key]: t(30, 14, 0),
  [ALERT_METRICS.agentSilent.key]: t(5, 15, 0),
  [ALERT_METRICS.agentVersion.key]: t(1, null, 0),
  [ALERT_METRICS.componentNotReady.key]: t(5, 15, 0),
  [ALERT_METRICS.componentVersion.key]: t(1, null, 0),
  [ALERT_METRICS.envPendingPods.key]: t(1, 3, 10),
  [ALERT_METRICS.envSecretsMissing.key]: t(1, null, 5),
};

export type AlertLayerScope = "company" | "cluster" | "org_unit" | "project";

export interface EffectiveAlertThreshold extends AlertThreshold {
  setBy: AlertLayerScope | "recommended";
}

/** True when `next` is looser than `base` for a metric that fires on `direction`. */
function looser(base: AlertThreshold, next: AlertThreshold, direction: "above" | "below"): boolean {
  if (base.enabled && !next.enabled) return true;
  for (const k of ["warning", "critical"] as const) {
    const b = base[k];
    const n = next[k];
    if (b === null) continue;
    if (n === null) return true;
    if (direction === "above" ? n > b : n < b) return true;
  }
  return next.forMinutes > base.forMinutes;
}

/**
 * Merges layers top down. The cluster layer belongs to platform admins and
 * may loosen anything; org unit and project layers may tighten, and loosen
 * only what the level above marked overridable.
 */
export function mergeAlertThresholds(layers: { scope: AlertLayerScope; layer: AlertThresholdLayer | null | undefined }[]): {
  effective: Record<string, EffectiveAlertThreshold>;
  violations: { key: string; scope: AlertLayerScope; message: string }[];
} {
  const effective: Record<string, EffectiveAlertThreshold> = {};
  const violations: { key: string; scope: AlertLayerScope; message: string }[] = [];
  const company = layers.find((l) => l.scope === "company")?.layer;
  for (const [key, value] of Object.entries(company ?? RECOMMENDED_ALERT_THRESHOLDS)) {
    effective[key] = { ...value, setBy: company ? "company" : "recommended" };
  }
  for (const { scope, layer } of layers) {
    if (scope === "company" || !layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      const metric = METRIC_BY_KEY[key.split("@")[0]!];
      if (!metric) continue;
      if (scope !== "cluster" && metric.level === "cluster") {
        violations.push({ key, scope, message: "cluster thresholds are set by platform admins on the company or the cluster" });
        continue;
      }
      const base = effective[key] ?? effective[key.split("@")[0]!];
      if (scope !== "cluster" && base && !base.overridable && looser(base, value, metric.direction)) {
        violations.push({ key, scope, message: `${key} is not overridable here; a ${scope} may only tighten it` });
        continue;
      }
      effective[key] = { ...value, setBy: scope };
    }
  }
  return { effective, violations };
}

/** The threshold for a metric on a pool: key@pool:<name> wins over the key. */
export function thresholdFor(
  effective: Record<string, EffectiveAlertThreshold>,
  key: string,
  pool?: string,
): EffectiveAlertThreshold | undefined {
  return (pool ? effective[`${key}@pool:${pool}`] : undefined) ?? effective[key];
}

/** The severity a value reaches against a threshold, or undefined when it is fine. */
export function severityFor(value: number, threshold: AlertThreshold, direction: "above" | "below"): "warning" | "critical" | undefined {
  if (!threshold.enabled) return undefined;
  const hit = (limit: number | null) => limit !== null && (direction === "above" ? value >= limit : value <= limit);
  if (hit(threshold.critical)) return "critical";
  if (hit(threshold.warning)) return "warning";
  return undefined;
}

/**
 * Hysteresis: a firing alert resolves only once the value is 5 points (or 5
 * percent of a count) clear of its warning threshold.
 */
export function clearOf(value: number, threshold: AlertThreshold, direction: "above" | "below"): boolean {
  const limit = threshold.warning ?? threshold.critical;
  if (limit === null) return true;
  const margin = Math.max(Math.abs(limit) * 0.05, limit <= 5 ? 0 : 5);
  if (direction === "above") return limit <= 1 ? value < limit : value <= limit - margin;
  return value >= limit + margin;
}

// --------------------------------------------------------------- observing

/** One measured condition, before durations and state are applied. */
export interface Observation {
  metric: string;
  category: AlertCategory;
  /** What the observation is about: pool:<name>, storage:<class>, component:<name>, namespace:<ns>, cluster. */
  subject: string;
  value: number;
  pool?: string;
  namespace?: string;
  /** Severity fixed by the observation itself (version checks); otherwise from thresholds. */
  severity?: AlertSeverity;
  /** Known good (a ready component): never raises an alert and counts as clear, whatever the thresholds say. */
  healthy?: boolean;
  /**
   * A yes-or-no fact such as a version check: once healthy it resolves at
   * the next evaluation instead of after the usual quiet period, since it
   * cannot flap.
   */
  discrete?: boolean;
  message: string;
  action?: string;
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const GPU = /gpu/i;

function poolResources(pool: CapacityPool) {
  return Object.entries(pool.resources);
}

/**
 * Turns one capacity snapshot into observations. Allocatable counts only
 * Ready, schedulable nodes, so a pool losing nodes fills up on its own.
 */
export function observeCapacity(capacity: CapacitySnapshot): Observation[] {
  const out: Observation[] = [];
  for (const pool of capacity.pools) {
    const r = pool.resources;
    const subject = `pool:${pool.name}`;
    const base = { category: "capacity" as const, subject, pool: pool.name };
    if (r.cpu && r.cpu.allocatable > 0) {
      out.push({ ...base, metric: ALERT_METRICS.cpuRequested.key, value: pct(r.cpu.requested, r.cpu.allocatable), message: `CPU requested is ${pct(r.cpu.requested, r.cpu.allocatable)}% of allocatable in pool ${pool.name}`, action: `Add nodes to pool ${pool.name} or move environments to another cluster` });
    }
    if (r.memory && r.memory.allocatable > 0) {
      out.push({ ...base, metric: ALERT_METRICS.memoryRequested.key, value: pct(r.memory.requested, r.memory.allocatable), message: `Memory requested is ${pct(r.memory.requested, r.memory.allocatable)}% of allocatable in pool ${pool.name}`, action: `Add nodes to pool ${pool.name} or lower memory requests` });
      if (r.memory.used !== undefined) {
        out.push({ ...base, metric: ALERT_METRICS.memoryUsed.key, value: pct(r.memory.used, r.memory.allocatable), message: `Memory in use is ${pct(r.memory.used, r.memory.allocatable)}% of allocatable in pool ${pool.name}`, action: "Find workloads using more memory than they request" });
      }
    }
    if (r.pods && r.pods.allocatable > 0) {
      out.push({ ...base, metric: ALERT_METRICS.pods.key, value: pct(r.pods.requested, r.pods.allocatable), message: `Pods use ${pct(r.pods.requested, r.pods.allocatable)}% of pod capacity in pool ${pool.name}`, action: `Add nodes to pool ${pool.name}` });
    }
    const eph = r["ephemeral-storage"];
    if (eph?.used !== undefined && eph.allocatable > 0) {
      out.push({ ...base, metric: ALERT_METRICS.ephemeralUsed.key, value: pct(eph.used, eph.allocatable), message: `Ephemeral storage is ${pct(eph.used, eph.allocatable)}% used in pool ${pool.name}`, action: "Clean up images and logs on the nodes, or grow their disks" });
    }
    for (const [name, f] of poolResources(pool)) {
      if (GPU.test(name) && f.allocatable > 0) {
        out.push({ ...base, subject: `${subject}/${name}`, metric: ALERT_METRICS.gpuRequested.key, value: pct(f.requested, f.allocatable), message: `${name} requested is ${pct(f.requested, f.allocatable)}% of allocatable in pool ${pool.name}`, action: `Add ${name} nodes to pool ${pool.name}` });
      }
    }
    const n1 = nPlusOneShortfall(pool);
    out.push({ ...base, metric: ALERT_METRICS.nPlusOne.key, value: n1 ? 1 : 0, message: n1 ? `Pool ${pool.name} cannot absorb losing its largest node: ${n1}` : `Pool ${pool.name} can absorb losing its largest node`, action: `Add one node to pool ${pool.name}` });
  }
  for (const sc of capacity.storageClasses) {
    const base = { category: "capacity" as const, subject: `storage:${sc.name}` };
    const total = sc.backendCapacity ?? (sc.available !== undefined ? sc.bound + sc.available : undefined);
    if (total && total > 0) {
      const reserved = sc.backendCapacity !== undefined && sc.available !== undefined ? sc.backendCapacity - sc.available : sc.requested;
      out.push({ ...base, metric: ALERT_METRICS.storageRequested.key, value: pct(Math.max(reserved, sc.requested), total), message: `Storage class ${sc.name} has ${pct(Math.max(reserved, sc.requested), total)}% of its backend reserved`, action: `Expand the storage pool behind ${sc.name}` });
    }
    if (sc.used !== undefined && sc.bound > 0) {
      out.push({ ...base, metric: ALERT_METRICS.pvcUsed.key, value: pct(sc.used, sc.bound), message: `Volumes in ${sc.name} are ${pct(sc.used, sc.bound)}% full`, action: "Grow the fullest volumes or clean up data" });
    }
  }
  const over = quotaOvercommit(capacity);
  if (over !== undefined) {
    out.push({ category: "capacity", subject: "cluster", metric: ALERT_METRICS.quotaOvercommit.key, value: over, message: `Quotas of awake environments add up to ${over}% of allocatable`, action: "Lower tier quotas, put idle environments to sleep, or add nodes" });
  }
  const starving = Object.entries(capacity.pending.byReason)
    .filter(([reason]) => reason.startsWith("insufficient-"))
    .reduce((sum, [, n]) => sum + n, 0);
  out.push({ category: "capacity", subject: "cluster", metric: ALERT_METRICS.pendingPods.key, value: starving, message: `${starving} pods cannot be scheduled for lack of resources`, action: "Add nodes or lower requests" });
  for (const [namespace, n] of Object.entries(capacity.pending.byNamespace)) {
    out.push({ category: "environment", subject: `namespace:${namespace}`, namespace, metric: ALERT_METRICS.envPendingPods.key, value: n, message: `${n} pods in ${namespace} cannot be scheduled`, action: "Check the environment's requests and the cluster's headroom" });
  }
  return out;
}

/** Quota hard of awake environments over allocatable, the worse of CPU and memory, in percent. */
/**
 * Environments whose declared secrets do not sync, usually because the value
 * is missing from the store. The owner hears about it through the project's
 * alert routes.
 */
export function observeSecrets(envs: { namespace: string; secrets?: { name: string; ready: boolean; reason?: string; message?: string }[] }[]): Observation[] {
  return envs.flatMap((env) => {
    const failing = (env.secrets ?? []).filter((s) => !s.ready);
    return [
      {
        category: "environment" as const,
        subject: `secrets:${env.namespace}`,
        namespace: env.namespace,
        metric: ALERT_METRICS.envSecretsMissing.key,
        value: failing.length,
        ...(failing.length === 0 ? { healthy: true } : {}),
        message: failing.length
          ? `${env.namespace} is waiting for secret values: ${failing.map((s) => s.name).join(", ")}${failing[0]?.message ? ` (${failing[0].message})` : ""}`
          : `${env.namespace} has every secret value`,
        action: "Put the missing values in the secret store under the environment's key prefix; they sync within the store's refresh interval",
      },
    ];
  });
}

export function quotaOvercommit(capacity: CapacitySnapshot): number | undefined {
  const sum = (res: string) => capacity.quota.reduce((s, q) => s + (q.hard[res] ?? 0), 0);
  const values: number[] = [];
  for (const res of ["cpu", "memory"]) {
    const alloc = capacity.totals[res]?.allocatable ?? 0;
    if (alloc > 0 && capacity.quota.length) values.push(pct(sum(res), alloc));
  }
  return values.length ? Math.max(...values) : undefined;
}

/** Why a pool fails N+1 (requests do not fit once its largest node is gone), or undefined. */
export function nPlusOneShortfall(pool: CapacityPool): string | undefined {
  if (pool.readyNodes < 2) return pool.readyNodes === 1 ? "the pool has a single node" : undefined;
  const short: string[] = [];
  for (const res of ["cpu", "memory"]) {
    const f = pool.resources[res];
    const largest = pool.largestNode[res] ?? 0;
    if (f && f.requested > f.allocatable - largest) short.push(res);
  }
  return short.length ? `${short.join(" and ")} requests exceed what is left without the largest node` : undefined;
}

/** Agent observations, from the cluster row. */
export function observeAgent(
  cluster: { lastReportAt: Date | null; agentVersion: string | null },
  now: Date,
  controlPlaneVersion?: string,
): Observation[] {
  const out: Observation[] = [];
  if (cluster.lastReportAt) {
    const minutes = Math.floor((now.getTime() - cluster.lastReportAt.getTime()) / 60_000);
    out.push({
      category: "agent",
      subject: "agent",
      metric: ALERT_METRICS.agentSilent.key,
      value: minutes,
      message: `The cluster agent has not reported for ${minutes} minutes (last report ${cluster.lastReportAt.toISOString()}, agent ${cluster.agentVersion ?? "unknown"})`,
      action: "Check that the agent pod is running, its token is current, and it can reach the Launchpad API",
    });
  }
  if (cluster.agentVersion) {
    const status = agentCompatibility(cluster.agentVersion, controlPlaneVersion ?? LAUNCHPAD_VERSION);
    // Development builds (main, dev) cannot be compared: shown, never notified.
    const severity: AlertSeverity | undefined = status === "ahead" ? "critical" : status === "outdated" ? "warning" : status === "unknown" ? "info" : undefined;
    out.push({
      category: "agent",
      subject: "agent-version",
      metric: ALERT_METRICS.agentVersion.key,
      value: severity ? 1 : 0,
      discrete: true,
      ...(severity ? { severity } : { healthy: true }),
      message: severity
        ? `Agent ${cluster.agentVersion} is ${status} for control plane ${controlPlaneVersion ?? LAUNCHPAD_VERSION}`
        : `Agent ${cluster.agentVersion} is supported`,
      action: status === "ahead" ? "Upgrade the control plane before agents (docs/upgrading.md)" : "Upgrade the cluster agent (docs/upgrading.md)",
    });
  }
  return out;
}

/**
 * Component observations. `notReadySince` maps a component to when it was
 * first seen not ready, which the caller keeps; a missing expected
 * component counts as not ready.
 */
export function observeComponents(
  components: { kubernetesVersion: string; components: ComponentState[] },
  notReadySince: Record<string, Date>,
  now: Date,
  hostsProd: boolean,
): Observation[] {
  const out: Observation[] = [];
  const all: ComponentState[] = [
    { name: "kubernetes", installed: true, ready: true, version: components.kubernetesVersion },
    ...components.components,
  ];
  for (const comp of all) {
    const expected = (EXPECTED_COMPONENTS as readonly string[]).includes(comp.name);
    const broken = comp.installed ? !comp.ready : expected;
    if (comp.installed || expected) {
      const since = notReadySince[comp.name];
      const minutes = broken && since ? Math.floor((now.getTime() - since.getTime()) / 60_000) : 0;
      out.push({
        category: "component",
        subject: `component:${comp.name}`,
        metric: ALERT_METRICS.componentNotReady.key,
        value: broken ? minutes : 0,
        ...(broken ? {} : { healthy: true }),
        ...(broken && hostsProd && minutes >= 5 ? { severity: "critical" as const } : {}),
        message: broken
          ? `${comp.name} ${comp.installed ? "is not ready" : "is not installed"}${comp.message ? `: ${comp.message}` : ""}`
          : `${comp.name} is ready`,
        action: comp.installed ? `Check ${comp.name} in namespace ${comp.namespace ?? "?"}` : `Install ${comp.name}; ${SUPPORTED_COMPONENTS[comp.name]?.requiredFor ?? "Launchpad"} needs it`,
      });
    }
    const support = SUPPORTED_COMPONENTS[comp.name];
    if (comp.installed && support) {
      const old = versionBelow(comp.version, support.minVersion);
      out.push({
        category: "component",
        subject: `component-version:${comp.name}`,
        metric: ALERT_METRICS.componentVersion.key,
        value: old ? 1 : 0,
        discrete: true,
        ...(old ? {} : { healthy: true }),
        message: old
          ? `${comp.name} ${comp.version} is older than the supported minimum ${support.minVersion}`
          : `${comp.name} ${comp.version ?? ""} is supported`,
        action: `Upgrade ${comp.name} to ${support.minVersion} or later before upgrading Launchpad`,
      });
    }
  }
  return out;
}

/** Stable identity of an alert: one row per rule, cluster and subject. */
export function alertFingerprint(metric: string, cluster: string, subject: string): string {
  return `${metric}|${cluster}|${subject}`;
}

// ----------------------------------------------------------------- headroom

export type FitBand = "plenty" | "limited" | "full";

export interface Reservation {
  /** Millicores, bytes, units; storage per class in bytes. */
  resources: Record<string, number>;
  storage: Record<string, number>;
}

export interface FitShortfall {
  resource: string;
  pool?: string;
  storageClass?: string;
  needed: number;
  free: number;
  message: string;
}

export interface FitResult {
  cluster: string;
  result: "fits" | "warn" | "refuse";
  band: FitBand;
  shortfalls: FitShortfall[];
  warnings: string[];
  /** Free amounts after the reserve, cluster-wide, for display. */
  free: Record<string, number>;
}

export interface FitOptions {
  /** Keep pools below this percentage (the warning threshold) to call it a fit. */
  warningPct: number;
  /** Refuse above this percentage (the critical threshold). */
  criticalPct: number;
  /** Subtract the largest node (N+1). */
  nPlusOne: boolean;
  agentSilent: boolean;
  /** Pools the environment may land on; all when empty. */
  pools?: string[];
  /** Pending reservations from other placements in the last 15 minutes. */
  reserved?: Reservation;
}

function human(resource: string, amount: number): string {
  if (resource === "cpu") return `${(amount / 1000).toFixed(amount % 1000 === 0 ? 0 : 1)} CPU cores`;
  if (resource === "memory") return `${(amount / 2 ** 30).toFixed(1)} GiB of memory`;
  if (resource.includes("storage")) return `${(amount / 2 ** 30).toFixed(1)} GiB`;
  return `${amount} ${resource}`;
}

/**
 * Checks whether a reservation fits a cluster. The environment lands on the
 * pool with the most room for it; storage is checked per class.
 */
export function checkFit(cluster: string, capacity: CapacitySnapshot | undefined, need: Reservation, options: FitOptions): FitResult {
  const result: FitResult = { cluster, result: "fits", band: "plenty", shortfalls: [], warnings: [], free: {} };
  if (!capacity) {
    return { ...result, result: options.agentSilent ? "refuse" : "warn", band: "limited", warnings: ["No capacity data from this cluster yet; upgrade or check its agent"], shortfalls: options.agentSilent ? [{ resource: "agent", needed: 0, free: 0, message: "The cluster agent is silent" }] : [] };
  }
  if (options.agentSilent) {
    result.result = "refuse";
    result.shortfalls.push({ resource: "agent", needed: 0, free: 0, message: "The cluster agent is silent, so its capacity is unknown" });
  }
  const pools = capacity.pools.filter((p) => !options.pools?.length || options.pools.includes(p.name));
  const extra = options.reserved?.resources ?? {};
  let worst: "fits" | "warn" | "refuse" = "fits";
  const rank = { fits: 0, warn: 1, refuse: 2 };
  for (const [res, amount] of Object.entries(need.resources)) {
    if (amount <= 0) continue;
    let best: { pool: string; after: number; free: number; outcome: "fits" | "warn" | "refuse" } | undefined;
    for (const pool of pools) {
      const f = pool.resources[res];
      if (!f || f.allocatable <= 0) continue;
      const allocatable = f.allocatable - (options.nPlusOne && pool.readyNodes > 1 ? (pool.largestNode[res] ?? 0) : 0);
      const requested = f.requested + (extra[res] ?? 0);
      const after = allocatable > 0 ? ((requested + amount) / allocatable) * 100 : Infinity;
      const outcome = after >= options.criticalPct ? "refuse" : after >= options.warningPct ? "warn" : "fits";
      const free = Math.max(Math.floor((allocatable * options.warningPct) / 100) - requested, 0);
      if (!best || after < best.after) best = { pool: pool.name, after, free, outcome };
    }
    if (!best) {
      worst = "refuse";
      result.shortfalls.push({ resource: res, needed: amount, free: 0, message: `No node pool on ${cluster} offers ${res}` });
      continue;
    }
    result.free[res] = best.free;
    if (best.outcome === "refuse") {
      result.shortfalls.push({ resource: res, pool: best.pool, needed: amount, free: best.free, message: `Needs ${human(res, amount)}; pool ${best.pool} would reach ${Math.round(best.after)}% of its ${res === "cpu" ? "CPU" : res} (critical ${options.criticalPct}%)` });
    } else if (best.outcome === "warn") {
      result.warnings.push(`Pool ${best.pool} would reach ${Math.round(best.after)}% ${res} requested (warning ${options.warningPct}%)`);
    }
    if (rank[best.outcome] > rank[worst]) worst = best.outcome;
  }
  for (const [className, amount] of Object.entries(need.storage)) {
    if (amount <= 0) continue;
    const sc = capacity.storageClasses.find((s) => s.name === className) ?? (className === "" ? capacity.storageClasses.find((s) => s.default) : undefined);
    if (!sc) {
      worst = "refuse";
      result.shortfalls.push({ resource: "storage", storageClass: className || "default", needed: amount, free: 0, message: `Storage class ${className || "(default)"} does not exist on ${cluster}` });
      continue;
    }
    if (sc.available === undefined) continue; // backend size unknown: requested only
    const free = sc.available - (options.reserved?.storage[sc.name] ?? 0);
    result.free[`storage:${sc.name}`] = Math.max(free, 0);
    if (amount > free) {
      worst = "refuse";
      result.shortfalls.push({ resource: "storage", storageClass: sc.name, needed: amount, free: Math.max(free, 0), message: `Needs ${human("storage", amount)} in ${sc.name}; ${human("storage", Math.max(free, 0))} free` });
    }
  }
  if (options.agentSilent) worst = "refuse";
  result.result = worst;
  result.band = worst === "fits" ? "plenty" : worst === "warn" ? "limited" : "full";
  return result;
}

/** Rounds free amounts for callers without cluster.read: whole cores and GiB. */
export function trimFit(fit: FitResult): FitResult {
  const free: Record<string, number> = {};
  for (const [k, v] of Object.entries(fit.free)) {
    free[k] = k === "cpu" ? Math.floor(v / 1000) * 1000 : k === "memory" || k.startsWith("storage") ? Math.floor(v / 2 ** 30) * 2 ** 30 : v;
  }
  return {
    ...fit,
    free,
    shortfalls: fit.shortfalls.map((s) => {
      const copy = { ...s, message: s.message.replace(/pool \S+ /g, "the cluster ") };
      delete copy.pool;
      return copy;
    }),
    warnings: fit.warnings.map((w) => w.replace(/^Pool \S+ /, "The cluster ")),
  };
}

// ---------------------------------------------------------------- forecast

/** Least-squares slope and intercept of y over x. */
export function linearFit(points: { x: number; y: number }[]): { slope: number; intercept: number } | undefined {
  const n = points.length;
  if (n < 2) return undefined;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  if (den === 0) return undefined;
  const slope = num / den;
  return { slope, intercept: my - slope * mx };
}

export const FORECAST_MIN_DAYS = 14;

/**
 * Days until a series of daily peak percentages reaches `limitPct`, from a
 * linear trend over the last 30 days. Undefined when there are fewer than
 * 14 days or the trend is flat or falling. Known future demand (pending
 * placements) is added and scheduled teardowns subtracted as percentage
 * points by the caller in `adjustPct`.
 */
export function daysUntil(daily: { day: Date; pct: number }[], limitPct: number, now: Date, adjustPct = 0): number | undefined {
  const recent = daily.filter((d) => now.getTime() - d.day.getTime() <= 30 * 86_400_000);
  if (recent.length < FORECAST_MIN_DAYS) return undefined;
  const fit = linearFit(recent.map((d) => ({ x: d.day.getTime() / 86_400_000, y: d.pct })));
  if (!fit) return undefined;
  const today = now.getTime() / 86_400_000;
  const current = fit.slope * today + fit.intercept + adjustPct;
  if (current >= limitPct) return 0;
  if (fit.slope <= 0) return undefined;
  return Math.ceil((limitPct - current) / fit.slope);
}

// -------------------------------------------------------- placement policy

export const CapacityPolicy = z
  .object({
    /** refuse blocks placements over critical; warn only warns. */
    placement: z.enum(["refuse", "warn"]),
    /** Project maintainers may override a refusal in dev. */
    devSelfOverride: z.boolean().default(false),
    /** Subtract the largest node of each pool when checking fit. */
    nPlusOne: z.boolean().default(true),
  })
  .strict();
export type CapacityPolicy = z.infer<typeof CapacityPolicy>;

/** New installs refuse; an install upgraded from before capacity checks stays warn-only until an admin opts in. */
export const DEFAULT_CAPACITY_POLICY_NEW: CapacityPolicy = { placement: "refuse", devSelfOverride: false, nPlusOne: true };
export const DEFAULT_CAPACITY_POLICY_UPGRADED: CapacityPolicy = { placement: "warn", devSelfOverride: false, nPlusOne: true };
