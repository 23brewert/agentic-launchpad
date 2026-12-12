import { ALERT_METRICS } from "@launchpad/core";
import { ApiError } from "../api.js";
import type { Tone } from "../lib/ui.js";

/** Figures for one resource, as the cluster agent reports them. CPU in millicores, memory and storage in bytes. */
export interface Figures {
  capacity: number;
  allocatable: number;
  requested: number;
  limits: number;
  used?: number;
}

export interface PoolView {
  name: string;
  nodes: number;
  readyNodes: number;
  cordonedNodes: number;
  resources: Record<string, Figures>;
  largestNode: Record<string, number>;
}

export interface NodeView {
  name: string;
  pool: string;
  ready: boolean;
  schedulable: boolean;
  pressure: string[];
  kubeletVersion: string;
  pods: number;
  resources: Record<string, Figures>;
}

export interface StorageClassView {
  name: string;
  provisioner: string;
  default: boolean;
  claims: number;
  pendingClaims: number;
  requested: number;
  bound: number;
  available?: number;
  backendCapacity?: number;
  used?: number;
  backendSource?: string;
}

export interface CapacityView {
  observedAt: string;
  source: string;
  poolLabel: string;
  totals: Record<string, Figures>;
  nodes: NodeView[];
  nodesTruncated?: boolean;
  pools: PoolView[];
  storageClasses: StorageClassView[];
  quota: { tier: string; environments: number; asleep: number; hard: Record<string, number> }[];
  pending: { total: number; byReason: Record<string, number>; byNamespace: Record<string, number> };
  warnings?: string[];
}

export interface ComponentView {
  name: string;
  namespace?: string;
  installed: boolean;
  ready: boolean;
  version?: string;
  message?: string;
}

export interface ComponentsView {
  observedAt: string;
  kubernetesVersion: string;
  distribution?: string;
  components: ComponentView[];
}

export type AlertSeverity = "info" | "warning" | "critical";
export type AlertState = "pending" | "firing" | "acknowledged" | "resolved";

export interface AlertView {
  id: string;
  fingerprint: string;
  metric: string;
  category: string;
  severity: AlertSeverity;
  state: AlertState;
  cluster: string | null;
  projectId: string | null;
  namespace: string | null;
  subject: string;
  value: number;
  threshold: number | null;
  message: string;
  action: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  silenced?: boolean;
}

export interface ThresholdView {
  enabled: boolean;
  warning: number | null;
  critical: number | null;
  forMinutes: number;
  overridable: boolean;
  setBy?: string;
}

export interface OperatorStatus {
  name: string;
  apiVersion: string;
  usedFor: string;
  install: string;
  installed: boolean;
}

export interface ClusterCapacityDetail {
  cluster: string;
  agent: { version: string | null; compatibility: string; lastReportAt: string | null; silent: boolean };
  capacity: CapacityView | null;
  capacityObservedAt: string | null;
  components: ComponentsView | null;
  componentsObservedAt: string | null;
  /** Catalog operators; null until the agent reports the cluster's APIs. */
  operators?: OperatorStatus[] | null;
  thresholds: Record<string, ThresholdView>;
  openAlerts: AlertView[];
}

export interface HistorySeries {
  subject: string;
  resource: string;
  points: { at: string; allocatable: number; requested: number; used: number | null }[];
  forecast: { criticalPct: number; days: number | null; enoughHistory: boolean };
}

export interface FitShortfall {
  resource: string;
  needed: number;
  free: number;
  pool?: string;
  message: string;
}

export interface FitView {
  cluster: string;
  result: "fits" | "warn" | "refuse";
  band: "plenty" | "limited" | "full";
  shortfalls: FitShortfall[];
  warnings: string[];
  free: Record<string, number>;
  /** Estimated monthly cost on this cluster, at its own prices or the company's. */
  monthlyCost?: number;
  clusterRates?: boolean;
  traits?: string[];
  missingTraits?: string[];
}

export interface CapacityPolicy {
  placement: "refuse" | "warn";
  devSelfOverride: boolean;
  nPlusOne: boolean;
}

export type ChannelKind = "webhook" | "slack" | "teams" | "email" | "alertmanager";

export interface ChannelView {
  id: string;
  name: string;
  kind: ChannelKind;
  config: Record<string, unknown>;
  secretKey: string | null;
  enabled: number | boolean;
  scopeType: "global" | "org_unit" | "project";
  orgUnitId: string | null;
  projectId: string | null;
  lastDeliveryAt: string | null;
  lastError: string | null;
}

export interface RouteView {
  id: string;
  channelId: string;
  scopeType: "global" | "org_unit" | "project";
  orgUnitId: string | null;
  projectId: string | null;
  categories: string[];
  minSeverity: "warning" | "critical";
  renotifyMinutes: number | null;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: init.body ? { "content-type": "application/json" } : {},
  });
  const body = (await response.json().catch(() => undefined)) as ({ error?: string; message?: string } & Record<string, unknown>) | undefined;
  if (!response.ok) throw new ApiError(response.status, body?.error ?? `http_${response.status}`, body?.message, body);
  return body as T;
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const enc = encodeURIComponent;

export const capacityApi = {
  detail: (cluster: string) => call<ClusterCapacityDetail>(`/api/v1/clusters/${enc(cluster)}/capacity`),
  history: (cluster: string, days: number) => call<{ bucket: "hour" | "day"; series: HistorySeries[] }>(`/api/v1/clusters/${enc(cluster)}/capacity/history?days=${days}`),
  checkPlacement: (input: { projectId: string; tier: string; cluster?: string; spec?: string; requires?: string[] }) =>
    call<{
      need: unknown;
      policy: CapacityPolicy;
      fit?: FitView;
      fits?: FitView[];
      alternatives?: string[];
      /** Without cluster: the cheapest cluster with room and the required traits. */
      recommended?: string;
      /** With cluster: a cluster with room that costs noticeably less. */
      cheaper?: { cluster: string; monthlyCost: number };
    }>("/api/v1/placement/check", json("POST", input)),
  alerts: (query: { state?: string; cluster?: string } = {}) => {
    const q = new URLSearchParams(query as Record<string, string>).toString();
    return call<{ items: AlertView[] }>(`/api/v1/alerts${q ? `?${q}` : ""}`);
  },
  alert: (id: string) => call<AlertView>(`/api/v1/alerts/${enc(id)}`),
  ack: (id: string) => call<AlertView>(`/api/v1/alerts/${enc(id)}/ack`, json("POST", {})),
  silence: (input: { alertId?: string; clusterName?: string; metric?: string; reason: string; hours: number }) =>
    call<{ id: string }>("/api/v1/alert-silences", json("POST", input)),
  thresholds: (path: string) =>
    call<{ scope: string; layer: Record<string, ThresholdView> | null; effective: Record<string, ThresholdView>; violations: unknown[] }>(path),
  setThresholds: (path: string, layer: Record<string, ThresholdView>) => call<unknown>(path, json("PUT", { layer })),
  clearThresholds: (path: string) => call<void>(path, { method: "DELETE" }),
  policy: () => call<CapacityPolicy>("/api/v1/admin/capacity-policy"),
  setPolicy: (policy: CapacityPolicy) => call<CapacityPolicy>("/api/v1/admin/capacity-policy", json("PUT", policy)),
  channels: () => call<{ items: ChannelView[] }>("/api/v1/notification-channels"),
  createChannel: (input: Record<string, unknown>) => call<ChannelView>("/api/v1/notification-channels", json("POST", input)),
  updateChannel: (id: string, input: Record<string, unknown>) => call<ChannelView>(`/api/v1/notification-channels/${enc(id)}`, json("PATCH", input)),
  deleteChannel: (id: string) => call<void>(`/api/v1/notification-channels/${enc(id)}`, { method: "DELETE" }),
  testChannel: (id: string) => call<{ delivered: boolean }>(`/api/v1/notification-channels/${enc(id)}/test`, json("POST", {})),
  routes: () => call<{ items: RouteView[] }>("/api/v1/alert-routes"),
  createRoute: (input: Record<string, unknown>) => call<RouteView>("/api/v1/alert-routes", json("POST", input)),
  deleteRoute: (id: string) => call<void>(`/api/v1/alert-routes/${enc(id)}`, { method: "DELETE" }),
};

// ------------------------------------------------------------ formatting

/** Millicores as cores: 1500 -> "1.5", 250 -> "0.25". */
export function formatCpu(millicores: number): string {
  const cores = millicores / 1000;
  return cores >= 10 ? String(Math.round(cores)) : String(Math.round(cores * 100) / 100);
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/** Bytes in binary units with up to one decimal: 1610612736 -> "1.5 GiB". */
export function formatBytes(bytes: number): string {
  let v = bytes;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10} ${UNITS[i]}`;
}

/** A resource amount in its natural unit. */
export function formatAmount(resource: string, amount: number): string {
  if (resource === "cpu") return `${formatCpu(amount)} CPU`;
  if (resource === "memory" || resource === "storage" || resource.startsWith("ephemeral")) return formatBytes(amount);
  if (resource === "pods") return `${amount} pods`;
  return `${amount} ${resource}`;
}

export function percent(part: number | undefined, whole: number): number | undefined {
  if (part === undefined || whole <= 0) return undefined;
  return Math.round((part / whole) * 1000) / 10;
}

/** Tone for a percentage against warning and critical levels. */
export function levelTone(pct: number | undefined, warning = 80, critical = 90): Tone {
  if (pct === undefined) return "neutral";
  if (pct >= critical) return "error";
  if (pct >= warning) return "warn";
  return "ok";
}

export const SEVERITY_TONE: Record<AlertSeverity, Tone> = { info: "neutral", warning: "warn", critical: "error" };
export const STATE_LABEL: Record<AlertState, string> = {
  pending: "Pending",
  firing: "Firing",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
};

/** Human names for alert metrics, from the shared metric catalog. */
export const METRIC_LABELS: Record<string, string> = Object.fromEntries(Object.values(ALERT_METRICS).map((m) => [m.key, m.label]));

/** Unit shown after threshold numbers. */
export function metricUnit(metric: string): string {
  if (metric.endsWith("_pct")) return "%";
  if (metric.endsWith("_minutes")) return "min";
  if (metric === "forecast.days_to_critical") return "days";
  if (metric.endsWith("pending_pods")) return "pods";
  return "";
}

export function metricLabel(metric: string): string {
  const [base, pool] = metric.split("@pool:");
  const label = METRIC_LABELS[base!] ?? base!;
  return pool ? `${label} (pool ${pool})` : label;
}

/** Requested and used percentages for a figures row. */
export function usage(f: Figures | undefined): { requested?: number; used?: number } {
  if (!f) return {};
  const requested = percent(f.requested, f.allocatable);
  const used = percent(f.used, f.allocatable);
  return { ...(requested !== undefined ? { requested } : {}), ...(used !== undefined ? { used } : {}) };
}

/** Total and requested bytes for a storage class: backend capacity first, then CSI capacity. */
export function storageUsage(sc: StorageClassView): { total?: number; pct?: number } {
  const total = sc.backendCapacity ?? (sc.available !== undefined ? sc.bound + sc.available : undefined);
  if (total === undefined) return {};
  const pct = percent(sc.requested, total);
  return { total, ...(pct !== undefined ? { pct } : {}) };
}

/** Whether the signed-in user may read clusters: platform, security admins and cluster viewers. */
export function canReadClusters(bindings: { role: string; scopeType: string }[]): boolean {
  return bindings.some((b) => b.scopeType === "global" && ["platform_admin", "security_admin", "cluster_viewer"].includes(b.role));
}
