import {
  ALERT_METRICS,
  type AlertThresholdLayer,
  type CapacitySnapshot,
  type ComponentState,
  type EffectiveAlertThreshold,
  METRIC_BY_KEY,
  type Observation,
  alertFingerprint,
  clearOf,
  daysUntil,
  mergeAlertThresholds,
  observeAgent,
  observeCapacity,
  observeComponents,
  observeSecrets,
  severityFor,
  thresholdFor,
} from "@launchpad/core";
import type { AlertRouteRow, AlertRow, CapacityRepository, ClusterRepository, NotificationChannelRow, Repository } from "@launchpad/db";
import type { AlertMessage, Sender } from "./channels.js";

/** A firing alert resolves after its value has been clear for this long. */
export const RESOLVE_AFTER_MS = 10 * 60_000;
/** Capacity older than this is stale and not evaluated. */
export const CAPACITY_STALE_MS = 20 * 60_000;
/** More alerts than this for one cluster in one run go out as one digest. */
export const DIGEST_OVER = 5;

export interface EvaluatorDeps {
  repo: Repository;
  clusters: ClusterRepository;
  capacity: CapacityRepository;
  send: Sender;
  appUrl: string;
  /** The legacy LAUNCHPAD_NOTIFY_WEBHOOK_URL, kept as a built-in company channel. */
  legacyNotify?: (text: string) => Promise<void>;
  log?: (message: string, detail?: unknown) => void;
}

interface Scoped {
  observation: Observation;
  cluster: string;
  projectId: string | null;
  teamId: string | null;
  threshold: EffectiveAlertThreshold | undefined;
}

type Layers = Awaited<ReturnType<CapacityRepository["listThresholdLayers"]>>;

function layerOf(layers: Layers, scope: string, id?: string | null) {
  const row = layers.find(
    (l) =>
      l.scope === scope &&
      (scope !== "cluster" || l.clusterName === id) &&
      (scope !== "org_unit" || l.orgUnitId === id) &&
      (scope !== "project" || l.projectId === id),
  );
  return row?.layer as AlertThresholdLayer | undefined;
}

/** Runs one evaluation: observe every cluster, move alert states, deliver notifications. */
export async function evaluateAlerts(deps: EvaluatorDeps, now = new Date()): Promise<{ firing: number; notified: number }> {
  const [clusterList, capacities, layers, silences, prodClusters, envs, units, channels, routes, open] = await Promise.all([
    deps.clusters.listClusters(),
    deps.capacity.listCapacity(),
    deps.capacity.listThresholdLayers(),
    deps.capacity.activeSilences(now),
    deps.capacity.prodClusters(),
    deps.capacity.environmentsByNamespace(),
    deps.repo.listOrgUnits(),
    deps.capacity.listChannels(),
    deps.capacity.listRoutes(),
    deps.capacity.listOpenAlerts(),
  ]);
  const parent = new Map(units.map((u) => [u.id, u.parentId ?? null]));
  const chain = (unit: string | null): string[] => {
    const out: string[] = [];
    for (let u = unit; u; u = parent.get(u) ?? null) out.push(u);
    return out;
  };
  const companyLayer = layerOf(layers, "company");
  const envByNs = new Map(envs.map((e) => [e.namespace, e]));
  const projectSlug = new Map(envs.map((e) => [e.projectId, e.projectSlug]));

  const scoped: Scoped[] = [];
  const suppressedClusters = new Set<string>();
  for (const cluster of clusterList) {
    const clusterEffective = mergeAlertThresholds([
      { scope: "company", layer: companyLayer },
      { scope: "cluster", layer: layerOf(layers, "cluster", cluster.name) },
    ]).effective;
    const agentObs = observeAgent(cluster, now);
    const silentTh = thresholdFor(clusterEffective, ALERT_METRICS.agentSilent.key);
    const silentMinutes = agentObs.find((o) => o.metric === ALERT_METRICS.agentSilent.key)?.value ?? Infinity;
    const silent = !cluster.lastReportAt || (silentTh?.warning !== null && silentTh?.warning !== undefined && silentMinutes >= silentTh.warning);
    const obs: Observation[] = [...agentObs];
    const cap = capacities.find((c) => c.clusterName === cluster.name);
    if (silent) {
      // Stale data: only the agent alert speaks for this cluster.
      suppressedClusters.add(cluster.name);
    } else if (cap) {
      if (cap.capacity && cap.capacityObservedAt && now.getTime() - cap.capacityObservedAt.getTime() < CAPACITY_STALE_MS) {
        obs.push(...observeCapacity(cap.capacity as unknown as CapacitySnapshot));
        obs.push(...(await forecasts(deps, cluster.name, clusterEffective, now)));
      }
      const statuses = await deps.clusters.statusForCluster(cluster.name);
      obs.push(...observeSecrets(statuses.map((st) => st.report as { namespace: string; secrets?: { name: string; ready: boolean; message?: string }[] })));
      if (cap.components) {
        const notReady = Object.fromEntries(Object.entries(cap.notReadySince).map(([k, v]) => [k, new Date(v)]));
        obs.push(
          ...observeComponents(
            cap.components as unknown as { kubernetesVersion: string; components: ComponentState[] },
            notReady,
            now,
            prodClusters.has(cluster.name),
          ),
        );
      }
    }
    for (const o of obs) {
      if (o.category === "environment" && o.namespace) {
        const env = envByNs.get(o.namespace);
        if (!env) continue;
        const projectLayers = [
          { scope: "company" as const, layer: companyLayer },
          ...chain(env.teamId)
            .reverse()
            .map((id) => ({ scope: "org_unit" as const, layer: layerOf(layers, "org_unit", id) })),
          { scope: "project" as const, layer: layerOf(layers, "project", env.projectId) },
        ];
        const effective = mergeAlertThresholds(projectLayers).effective;
        scoped.push({ observation: o, cluster: cluster.name, projectId: env.projectId, teamId: env.teamId, threshold: thresholdFor(effective, o.metric) });
      } else {
        scoped.push({ observation: o, cluster: cluster.name, projectId: null, teamId: null, threshold: thresholdFor(clusterEffective, o.metric, o.pool) });
      }
    }
  }

  const openByFp = new Map(open.map((a) => [a.fingerprint, a]));
  const seen = new Set<string>();
  const outbox: { alert: AlertRow; state: AlertMessage["state"]; teamId: string | null }[] = [];
  let firing = 0;

  for (const s of scoped) {
    const o = s.observation;
    const metric = METRIC_BY_KEY[o.metric];
    if (!metric || !s.threshold) continue;
    const fp = alertFingerprint(o.metric, s.cluster, o.subject);
    seen.add(fp);
    const current = openByFp.get(fp);
    const severity = o.healthy ? undefined : (o.severity ?? severityFor(o.value, s.threshold, metric.direction));
    const limit = severity === "critical" ? s.threshold.critical : s.threshold.warning;
    const base = { value: o.value, threshold: limit ?? null, message: o.message, action: o.action ?? null, lastSeenAt: now };
    if (severity && s.threshold.enabled) {
      if (!current) {
        const immediate = s.threshold.forMinutes === 0;
        const row = await deps.capacity.insertAlert({
          fingerprint: fp,
          metric: o.metric,
          category: o.category,
          severity,
          state: immediate ? "firing" : "pending",
          clusterName: s.cluster,
          projectId: s.projectId,
          namespace: o.namespace ?? null,
          subject: o.subject,
          pendingSince: now,
          firstSeenAt: now,
          ...base,
        });
        if (immediate) {
          firing++;
          if (severity !== "info") outbox.push({ alert: row, state: "firing", teamId: s.teamId });
        }
        continue;
      }
      const update: Partial<AlertRow> = { ...base, severity, clearSince: null };
      if (current.state === "pending") {
        if (now.getTime() - (current.pendingSince ?? now).getTime() >= s.threshold.forMinutes * 60_000) {
          update.state = "firing";
          update.firstSeenAt = now;
          if (severity !== "info") outbox.push({ alert: { ...current, ...update } as AlertRow, state: "firing", teamId: s.teamId });
        }
      } else if (severity === "critical" && current.notifiedSeverity === "warning") {
        // Escalation is the same alert with one new notification.
        outbox.push({ alert: { ...current, ...update } as AlertRow, state: current.state === "acknowledged" ? "acknowledged" : "firing", teamId: s.teamId });
      } else if (current.state === "firing" && severity !== "info" && current.notifiedAt) {
        const every = (severity === "critical" ? 240 : 1440) * 60_000;
        if (now.getTime() - current.notifiedAt.getTime() >= every) outbox.push({ alert: { ...current, ...update } as AlertRow, state: "firing", teamId: s.teamId });
      }
      if ((update.state ?? current.state) !== "pending") firing++;
      await deps.capacity.updateAlert(current.id, update);
      continue;
    }
    if (!current) continue;
    if (current.state === "pending") {
      await deps.capacity.updateAlert(current.id, { ...base, state: "resolved", resolvedAt: now });
      continue;
    }
    if (!o.healthy && !clearOf(o.value, s.threshold, metric.direction) && s.threshold.enabled) {
      firing++;
      await deps.capacity.updateAlert(current.id, { ...base, clearSince: null });
      continue;
    }
    const clearSince = current.clearSince ?? now;
    if (o.discrete || now.getTime() - clearSince.getTime() >= RESOLVE_AFTER_MS || !s.threshold.enabled) {
      await deps.capacity.updateAlert(current.id, { ...base, state: "resolved", resolvedAt: now, clearSince });
      if (current.notifiedAt) outbox.push({ alert: { ...current, ...base, state: "resolved" } as AlertRow, state: "resolved", teamId: s.teamId });
    } else {
      firing++;
      await deps.capacity.updateAlert(current.id, { ...base, clearSince });
    }
  }

  // Subjects that stopped being reported (a pool removed, a cluster deleted)
  // resolve after a while, unless their cluster is silent.
  for (const a of open) {
    if (seen.has(a.fingerprint) || (a.clusterName && suppressedClusters.has(a.clusterName) && a.category !== "agent")) continue;
    if (now.getTime() - a.lastSeenAt.getTime() >= RESOLVE_AFTER_MS + 5 * 60_000) {
      await deps.capacity.updateAlert(a.id, { state: "resolved", resolvedAt: now });
      if (a.notifiedAt) outbox.push({ alert: { ...a, state: "resolved" }, state: "resolved", teamId: null });
    }
  }

  const notified = await deliver(deps, outbox, { channels, routes, silences, chain, projectSlug, now });
  return { firing, notified };
}

async function forecasts(deps: EvaluatorDeps, cluster: string, effective: Record<string, EffectiveAlertThreshold>, now: Date): Promise<Observation[]> {
  const rows = await deps.capacity.samples(cluster, "day", new Date(now.getTime() - 31 * 86_400_000), now);
  const series = new Map<string, { day: Date; pct: number }[]>();
  for (const r of rows) {
    if (!r.subject.startsWith("pool:") || (r.resource !== "cpu" && r.resource !== "memory") || r.allocatable <= 0) continue;
    const key = `${r.subject}|${r.resource}`;
    const list = series.get(key) ?? [];
    list.push({ day: r.at, pct: (r.requested / r.allocatable) * 100 });
    series.set(key, list);
  }
  const out: Observation[] = [];
  for (const [key, points] of series) {
    const [subject, resource] = key.split("|") as [string, string];
    const pool = subject.slice(5);
    const metricKey = resource === "cpu" ? ALERT_METRICS.cpuRequested.key : ALERT_METRICS.memoryRequested.key;
    const critical = thresholdFor(effective, metricKey, pool)?.critical ?? 90;
    const days = daysUntil(points, critical, now);
    if (days === undefined) continue;
    out.push({
      category: "forecast",
      metric: ALERT_METRICS.forecastDays.key,
      subject: `${subject}/${resource}`,
      pool,
      value: days,
      message: `Pool ${pool} reaches ${critical}% ${resource} requested in about ${days} days at its 30-day trend`,
      action: `Plan capacity for pool ${pool}: add nodes or move environments`,
    });
  }
  return out;
}

function silenced(alert: AlertRow, silences: Awaited<ReturnType<CapacityRepository["activeSilences"]>>): boolean {
  return silences.some(
    (s) =>
      (!s.fingerprint || s.fingerprint === alert.fingerprint) &&
      (!s.clusterName || s.clusterName === alert.clusterName) &&
      (!s.metric || s.metric === alert.metric),
  );
}

const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 } as const;

/** Picks the routes for an alert: the nearest scope with a matching route wins. */
export function routesFor(
  alert: Pick<AlertRow, "projectId" | "category" | "severity">,
  teamId: string | null,
  routes: AlertRouteRow[],
  chain: (unit: string | null) => string[],
): AlertRouteRow[] {
  const matches = (r: AlertRouteRow) =>
    (!r.categories.length || r.categories.includes(alert.category)) && SEVERITY_RANK[alert.severity] >= SEVERITY_RANK[r.minSeverity];
  const levels: ((r: AlertRouteRow) => boolean)[] = [];
  if (alert.projectId) {
    levels.push((r) => r.scopeType === "project" && r.projectId === alert.projectId);
    for (const unit of chain(teamId)) levels.push((r) => r.scopeType === "org_unit" && r.orgUnitId === unit);
  }
  levels.push((r) => r.scopeType === "global");
  for (const level of levels) {
    const found = routes.filter((r) => level(r) && matches(r));
    if (found.length) return found;
  }
  return [];
}

async function deliver(
  deps: EvaluatorDeps,
  outbox: { alert: AlertRow; state: AlertMessage["state"]; teamId: string | null }[],
  ctx: {
    channels: NotificationChannelRow[];
    routes: AlertRouteRow[];
    silences: Awaited<ReturnType<CapacityRepository["activeSilences"]>>;
    chain: (unit: string | null) => string[];
    projectSlug: Map<string, string>;
    now: Date;
  },
): Promise<number> {
  const perChannel = new Map<string, AlertMessage[]>();
  const legacy: AlertMessage[] = [];
  let count = 0;
  for (const { alert, state, teamId } of outbox) {
    if (silenced(alert, ctx.silences)) continue;
    const message: AlertMessage = {
      id: alert.id,
      fingerprint: alert.fingerprint,
      state,
      severity: alert.severity,
      category: alert.category,
      metric: alert.metric,
      cluster: alert.clusterName,
      project: alert.projectId ? (ctx.projectSlug.get(alert.projectId) ?? null) : null,
      team: teamId,
      subject: alert.subject,
      value: alert.value,
      threshold: alert.threshold,
      since: alert.firstSeenAt.toISOString(),
      message: alert.message,
      action: alert.action,
      link: `${deps.appUrl.replace(/\/$/, "")}/alerts/${alert.id}`,
    };
    for (const route of routesFor(alert, teamId, ctx.routes, ctx.chain)) {
      const list = perChannel.get(route.channelId) ?? [];
      list.push(message);
      perChannel.set(route.channelId, list);
    }
    if (deps.legacyNotify && alert.severity !== "info") legacy.push(message);
    if (state !== "resolved") {
      await deps.capacity.updateAlert(alert.id, { notifiedAt: ctx.now, notifiedSeverity: alert.severity });
    }
    count++;
  }
  for (const [channelId, messages] of perChannel) {
    const channel = ctx.channels.find((c) => c.id === channelId);
    if (!channel || !channel.enabled) continue;
    // One digest per channel when many alerts fire at once; otherwise one message each.
    const batches = messages.length > DIGEST_OVER ? [messages] : messages.map((m) => [m]);
    for (const batch of batches) {
      try {
        await deps.send(channel, batch);
        await deps.capacity.recordDelivery(channel.id, null);
      } catch (error) {
        deps.log?.("alert delivery failed", { channel: channel.name, error: (error as Error).message });
        await deps.capacity.recordDelivery(channel.id, (error as Error).message);
      }
    }
  }
  if (deps.legacyNotify && legacy.length) {
    const text = legacy.length === 1 ? `${legacy[0]!.message} ${legacy[0]!.link}` : `${legacy.length} Launchpad alerts:\n${legacy.map((m) => `- ${m.message} ${m.link}`).join("\n")}`;
    await deps.legacyNotify(text);
  }
  return count;
}

/**
 * Runs evaluateAlerts every interval inside the API process; a lease keeps
 * replicas from evaluating twice. Prunes old samples once an hour.
 */
export function startAlertEvaluator(deps: EvaluatorDeps, options: { intervalMs: number; holder?: string }): () => void {
  const holder = options.holder ?? `api-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  let running = false;
  let lastPrune = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await deps.capacity.tryEvaluatorLease(holder, Math.max(options.intervalMs - 5_000, 5_000)))) return;
      const result = await evaluateAlerts(deps);
      if (result.notified) deps.log?.("alerts evaluated", result);
      if (Date.now() - lastPrune > 3_600_000) {
        lastPrune = Date.now();
        await deps.capacity.prune();
      }
    } catch (error) {
      deps.log?.("alert evaluation failed", { error: (error as Error).message });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
