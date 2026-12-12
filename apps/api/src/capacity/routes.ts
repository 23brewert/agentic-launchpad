import {
  type Action,
  AlertThresholdLayer,
  type AlertThresholdLayer as Layer,
  type CapacitySnapshot,
  CapacityPolicy,
  EnvironmentRef,
  EnvironmentTier,
  environmentNameOf,
  resolveEnvironment,
  type FitResult,
  agentCompatibility,
  daysUntil,
  mergeAlertThresholds,
  ALERT_METRICS,
  thresholdFor,
  trimFit,
} from "@launchpad/core";
import type { Actor, AlertRow, CapacityRepository, ClusterRepository, RbacRepository, Repository, Resource, SettingsRepository } from "@launchpad/db";
import { imageSlots, operatorStatus, parseSpec, renderEnvironment, type RenderContext } from "@launchpad/deploy";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CHANNEL_KINDS, ChannelConfig, type ChannelKind, SECRET_KEY, type SecretKeyCheck, type Sender } from "./channels.js";
import { costRates } from "../costs/budget-gate.js";
import {
  CAPACITY_POLICY_KEY,
  agentSilent,
  capacityPolicy,
  fitEverywhere,
  type PricedFit,
  rankByCost,
  fitOn,
  reservationFromObjects,
  reservationFromQuota,
} from "./placement.js";

export interface CapacityRouteDeps {
  repo: Repository;
  rbac: RbacRepository;
  clusters: ClusterRepository;
  capacity: CapacityRepository;
  settings: SettingsRepository;
  send: Sender;
  /** Checks that a channel's secret keys exist in the mounted Secret before saving. Left out, saves are not checked. */
  secretKeyExists?: SecretKeyCheck;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  can(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean>;
  actorOf(request: FastifyRequest): Actor;
  catalogImages?: () => Promise<RenderContext["catalogImages"]>;
}

const UUID = /^[0-9a-f-]{36}$/i;
const GLOBAL: Resource = { type: "global" };

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
  return undefined;
}

const Scope = z
  .object({
    scopeType: z.enum(["global", "org_unit", "project"]),
    orgUnitId: z.uuid().nullish(),
    projectId: z.uuid().nullish(),
  })
  .refine(
    (s) =>
      (s.scopeType === "global" && !s.orgUnitId && !s.projectId) ||
      (s.scopeType === "org_unit" && !!s.orgUnitId && !s.projectId) ||
      (s.scopeType === "project" && !!s.projectId && !s.orgUnitId),
    { message: "global takes no ids; org_unit needs orgUnitId; project needs projectId" },
  );

function scopeResource(s: { scopeType: string; orgUnitId?: string | null; projectId?: string | null }): Resource {
  if (s.scopeType === "org_unit") return { type: "org_unit", id: s.orgUnitId! };
  if (s.scopeType === "project") return { type: "project", id: s.projectId! };
  return GLOBAL;
}

const ChannelInput = z
  .object({
    name: z.string().min(1).max(100),
    kind: z.enum(CHANNEL_KINDS),
    config: z.record(z.string(), z.unknown()).default({}),
    secretKey: SECRET_KEY.nullish(),
    enabled: z.boolean().default(true),
  })
  .and(Scope);

const ChannelUpdate = z
  .object({
    name: z.string().min(1).max(100),
    config: z.record(z.string(), z.unknown()),
    secretKey: SECRET_KEY.nullable(),
    enabled: z.boolean(),
  })
  .partial()
  .strict();

const RouteInput = z
  .object({
    channelId: z.uuid(),
    categories: z.array(z.enum(["capacity", "agent", "component", "environment", "placement", "forecast"])).max(6).default([]),
    minSeverity: z.enum(["warning", "critical"]).default("warning"),
    renotifyMinutes: z.number().int().min(15).max(10_080).nullish(),
  })
  .and(Scope);

const SilenceInput = z
  .object({
    alertId: z.uuid().optional(),
    clusterName: z.string().min(1).max(63).optional(),
    metric: z.string().min(1).max(100).optional(),
    reason: z.string().min(3).max(500),
    /** At most 30 days, like waivers. */
    hours: z.number().min(0.25).max(720),
  })
  .strict()
  .refine((s) => s.alertId || s.clusterName || s.metric, { message: "name an alert, a cluster or a metric" });

const PlacementCheckInput = z
  .object({
    projectId: z.uuid(),
    /** Environment name (uat) or level (stage). */
    tier: EnvironmentRef,
    /** launchpad.yaml; without it the tier's quota is used. */
    spec: z.string().max(256 * 1024).optional(),
    cluster: z.string().min(1).max(63).optional(),
    /** Traits the cluster must have, such as region-eu or gpu (set per cluster by admins). */
    requires: z.array(z.string().min(1).max(63)).max(10).optional(),
  })
  .strict();

/** Required config for each channel kind. Secrets are named, never sent. */
function checkChannelConfig(kind: ChannelKind, config: unknown, secretKey: string | null | undefined): string | undefined {
  const parsed = ChannelConfig[kind].safeParse(config);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  if ((kind === "webhook" || kind === "slack" || kind === "teams") && !secretKey) return `a ${kind} channel needs secretKey: the key holding its URL`;
  return undefined;
}

function publicAlert(a: AlertRow) {
  return {
    id: a.id,
    fingerprint: a.fingerprint,
    metric: a.metric,
    category: a.category,
    severity: a.severity,
    state: a.state,
    cluster: a.clusterName,
    projectId: a.projectId,
    namespace: a.namespace,
    subject: a.subject,
    value: a.value,
    threshold: a.threshold,
    message: a.message,
    action: a.action,
    firstSeenAt: a.firstSeenAt.toISOString(),
    lastSeenAt: a.lastSeenAt.toISOString(),
    resolvedAt: a.resolvedAt?.toISOString() ?? null,
    acknowledgedBy: a.acknowledgedBy,
    acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
  };
}

export function registerCapacityRoutes(app: FastifyInstance, deps: CapacityRouteDeps): void {
  const { repo, rbac, clusters, capacity, settings, authorize, can, actorOf } = deps;
  const fitDeps = { capacity, clusters, settings };

  async function readableProjectIds(request: FastifyRequest): Promise<"all" | string[]> {
    const p = request.principal!;
    return rbac.readableProjects({ userId: p.userId, groups: p.groups });
  }

  async function alertResource(a: AlertRow): Promise<Resource> {
    return a.projectId ? { type: "project", id: a.projectId } : GLOBAL;
  }

  async function effectiveFor(clusterName: string) {
    const layers = await capacity.listThresholdLayers();
    return mergeAlertThresholds([
      { scope: "company", layer: layers.find((l) => l.scope === "company")?.layer as Layer | undefined },
      { scope: "cluster", layer: layers.find((l) => l.scope === "cluster" && l.clusterName === clusterName)?.layer as Layer | undefined },
    ]).effective;
  }

  // -------------------------------------------------------------- capacity

  app.get<{ Params: { name: string } }>("/api/v1/clusters/:name/capacity", async (request, reply) => {
    await authorize(request, "cluster.read", GLOBAL);
    const cluster = await clusters.getCluster(request.params.name);
    if (!cluster) return reply.code(404).send({ error: "not_found" });
    const row = await capacity.getCapacity(cluster.name);
    const open = await capacity.listAlerts({ states: ["firing", "acknowledged"], clusterName: cluster.name });
    return {
      cluster: cluster.name,
      agent: {
        version: cluster.agentVersion,
        compatibility: agentCompatibility(cluster.agentVersion),
        lastReportAt: cluster.lastReportAt?.toISOString() ?? null,
        silent: agentSilent(cluster),
      },
      capacity: row?.capacity ?? null,
      capacityObservedAt: row?.capacityObservedAt?.toISOString() ?? null,
      components: row?.components ?? null,
      componentsObservedAt: row?.componentsObservedAt?.toISOString() ?? null,
      /** Catalog operators on the cluster; null until an agent reports its APIs. */
      operators: operatorStatus((row?.components as { apis?: string[] } | null | undefined)?.apis) ?? null,
      thresholds: await effectiveFor(cluster.name),
      openAlerts: open.map(publicAlert),
    };
  });

  app.get<{ Params: { name: string }; Querystring: { resource?: string; subject?: string; days?: string } }>(
    "/api/v1/clusters/:name/capacity/history",
    async (request, reply) => {
      await authorize(request, "cluster.read", GLOBAL);
      const cluster = await clusters.getCluster(request.params.name);
      if (!cluster) return reply.code(404).send({ error: "not_found" });
      const days = Math.min(Math.max(Number(request.query.days ?? 90) || 90, 1), 400);
      const now = new Date();
      const bucket = days <= 7 ? "hour" : "day";
      const rows = await capacity.samples(cluster.name, bucket, new Date(now.getTime() - days * 86_400_000), now, {
        ...(request.query.subject ? { subject: request.query.subject } : {}),
        ...(request.query.resource ? { resource: request.query.resource } : {}),
      });
      const effective = await effectiveFor(cluster.name);
      const series = new Map<string, { at: string; allocatable: number; requested: number; used: number | null }[]>();
      for (const r of rows) {
        const key = `${r.subject}|${r.resource}`;
        const list = series.get(key) ?? [];
        list.push({ at: r.at.toISOString(), allocatable: r.allocatable, requested: r.requested, used: r.used });
        series.set(key, list);
      }
      const daily = bucket === "day" ? rows : await capacity.samples(cluster.name, "day", new Date(now.getTime() - 31 * 86_400_000), now);
      return {
        bucket,
        series: [...series].map(([key, points]) => {
          const [subject, resource] = key.split("|") as [string, string];
          const pool = subject.startsWith("pool:") ? subject.slice(5) : undefined;
          const metric = resource === "memory" ? ALERT_METRICS.memoryRequested.key : ALERT_METRICS.cpuRequested.key;
          const critical = thresholdFor(effective, metric, pool)?.critical ?? 90;
          const trend = daily
            .filter((d) => d.subject === subject && d.resource === resource && d.allocatable > 0)
            .map((d) => ({ day: d.at, pct: (d.requested / d.allocatable) * 100 }));
          const forecastDays = resource === "cpu" || resource === "memory" ? daysUntil(trend, critical, now) : undefined;
          return { subject, resource, points, forecast: { criticalPct: critical, days: forecastDays ?? null, enoughHistory: trend.length >= 14 } };
        }),
      };
    },
  );

  app.get<{ Params: { name: string } }>("/api/v1/clusters/:name/components", async (request, reply) => {
    await authorize(request, "cluster.read", GLOBAL);
    const row = await capacity.getCapacity(request.params.name);
    if (!(await clusters.getCluster(request.params.name))) return reply.code(404).send({ error: "not_found" });
    return { components: row?.components ?? null, notReadySince: row?.notReadySince ?? {}, observedAt: row?.componentsObservedAt?.toISOString() ?? null };
  });

  // Headroom of every cluster. Without cluster.read: fit bands and rounded free amounts only.
  app.get("/api/v1/clusters/headroom", async (request) => {
    const full = await can(request, "cluster.read", GLOBAL);
    if (!full) {
      const readable = await readableProjectIds(request);
      if (readable !== "all" && readable.length === 0) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
    }
    const all = await clusters.listClusters();
    const items = await Promise.all(
      all.map(async (c) => {
        const fit = await fitOn(fitDeps, c, { resources: { cpu: 1, memory: 1 }, storage: {} });
        const row = await capacity.getCapacity(c.name);
        const cap = row?.capacity as CapacitySnapshot | undefined;
        const free = trimFit({ ...fit, free: fit.free }).free;
        const base = { cluster: c.name, band: fit.band, agentSilent: agentSilent(c), free };
        if (!full) return base;
        return { ...base, free: fit.free, totals: cap?.totals ?? null, storageClasses: cap?.storageClasses ?? [], pools: cap?.pools.map((p) => ({ name: p.name, nodes: p.nodes, resources: p.resources })) ?? [] };
      }),
    );
    return { items };
  });

  // Would this environment fit? Used by the portal, the deploy dialog and the check_placement MCP tool.
  app.post("/api/v1/placement/check", async (request, reply) => {
    const input = parse(PlacementCheckInput, request.body, reply);
    if (!input) return reply;
    const project = await repo.getProject(input.projectId);
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const env = resolveEnvironment(project.environments, input.tier);
    const levelOnly = EnvironmentTier.safeParse(input.tier);
    if (!env && !levelOnly.success) return reply.code(404).send({ error: "not_found", message: `the project has no environment ${input.tier}` });
    const level = env?.tier ?? (levelOnly.data as EnvironmentTier);
    let need = reservationFromQuota(level);
    let specRequires: string[] = [];
    if (input.spec) {
      const parsed = parseSpec(input.spec);
      if (!parsed.ok) return reply.code(422).send({ error: "invalid_spec", issues: parsed.issues });
      specRequires = parsed.spec.placement?.requires ?? [];
      const target = input.cluster ? await clusters.getCluster(input.cluster) : undefined;
      const images = Object.fromEntries(imageSlots(parsed.spec).map((s) => [s.key, `${s.image.split("@")[0]}@sha256:${"0".repeat(64)}`]));
      const catalogImages = deps.catalogImages ? await deps.catalogImages() : undefined;
      try {
        const rendered = renderEnvironment(parsed.spec, {
          project: project.slug,
          tier: level,
          ...(env ? { environment: environmentNameOf(env) } : {}),
          team: project.teamId,
          costCenter: project.costCenterId ?? "",
          images,
          baseDomain: target?.baseDomain ?? "example.internal",
          // Sizing only: render every shape, whatever the cluster allows.
          ingressClassName: "traefik",
          loadBalancers: true,
          ...(catalogImages ? { catalogImages } : {}),
        } as RenderContext);
        need = reservationFromObjects(rendered.objects);
      } catch (error) {
        return reply.code(422).send({ error: (error as { code?: string }).code ?? "render_failed", message: (error as Error).message });
      }
    }
    const full = await can(request, "cluster.read", GLOBAL);
    const shape = (f: FitResult) => (full ? f : trimFit(f));
    const all = await clusters.listClusters();
    const rates = await costRates(settings);
    const requires = [...new Set([...(input.requires ?? []), ...specRequires])];
    const priced = (fits: FitResult[]) => rankByCost(fits, all, need, rates, requires);
    const withShape = (f: PricedFit) => ({ ...shape(f), monthlyCost: f.monthlyCost, clusterRates: f.clusterRates, traits: f.traits, missingTraits: f.missingTraits });
    if (input.cluster) {
      const cluster = all.find((c) => c.name === input.cluster);
      if (!cluster) return reply.code(404).send({ error: "not_found", message: `cluster ${input.cluster} not found` });
      const fit = await fitOn(fitDeps, cluster, need, env?.id);
      const here = priced([fit]).ranked[0]!;
      const others = priced(await fitEverywhere(fitDeps, need)).ranked.filter((f) => f.cluster !== cluster.name && f.result !== "refuse" && f.missingTraits.length === 0);
      const alternatives = fit.result === "refuse" ? others.map((f) => f.cluster) : [];
      // A cluster with room that costs noticeably less, so people and agents can choose it.
      const cheaper = others.find((f) => f.result === "fits" && f.monthlyCost < here.monthlyCost * 0.9);
      return {
        need,
        policy: await capacityPolicy(settings),
        fit: withShape(here),
        alternatives,
        ...(cheaper ? { cheaper: { cluster: cheaper.cluster, monthlyCost: cheaper.monthlyCost } } : {}),
      };
    }
    const { ranked, recommended } = priced(await fitEverywhere(fitDeps, need));
    return { need, policy: await capacityPolicy(settings), fits: ranked.map(withShape), ...(recommended ? { recommended } : {}), ...(requires.length ? { requires } : {}) };
  });

  // ------------------------------------------------------------ policy

  app.get("/api/v1/admin/capacity-policy", async (request) => {
    await authorize(request, "cluster.read", GLOBAL);
    return capacityPolicy(settings);
  });
  app.put("/api/v1/admin/capacity-policy", async (request, reply) => {
    const input = parse(CapacityPolicy, request.body, reply);
    if (!input) return reply;
    await authorize(request, "cluster.manage", GLOBAL);
    await settings.putSetting(actorOf(request), CAPACITY_POLICY_KEY, input);
    return input;
  });

  // -------------------------------------------------------- thresholds

  type LayerTarget = { scope: "company" | "cluster" | "org_unit" | "project"; id?: string; resource: Resource };

  async function thresholdTarget(request: FastifyRequest, reply: FastifyReply, kind: string, id?: string): Promise<LayerTarget | undefined> {
    if (kind === "company") return { scope: "company", resource: GLOBAL };
    if (kind === "cluster") {
      if (!id || !(await clusters.getCluster(id))) return void reply.code(404).send({ error: "not_found" });
      return { scope: "cluster", id, resource: GLOBAL };
    }
    if (kind === "org_unit") {
      const unit = id && UUID.test(id) ? (await repo.listOrgUnits()).find((u) => u.id === id) : undefined;
      if (!unit) return void reply.code(404).send({ error: "not_found" });
      return { scope: "org_unit", id, resource: { type: "org_unit", id: unit.id } };
    }
    const project = id && UUID.test(id) ? await repo.getProject(id) : undefined;
    if (!project) return void reply.code(404).send({ error: "not_found" });
    return { scope: "project", id, resource: { type: "project", id: project.id } };
  }

  async function chainLayers(target: LayerTarget): Promise<{ scope: LayerTarget["scope"]; layer: Layer | undefined }[]> {
    const layers = await capacity.listThresholdLayers();
    const find = (scope: string, id?: string | null) =>
      layers.find((l) => l.scope === scope && (l.clusterName ?? l.orgUnitId ?? l.projectId ?? undefined) === (id ?? undefined))?.layer as Layer | undefined;
    const out: { scope: LayerTarget["scope"]; layer: Layer | undefined }[] = [{ scope: "company", layer: find("company") }];
    if (target.scope === "cluster") out.push({ scope: "cluster", layer: find("cluster", target.id) });
    if (target.scope === "org_unit" || target.scope === "project") {
      const units = await repo.listOrgUnits();
      const parent = new Map(units.map((u) => [u.id, u.parentId ?? null]));
      let start: string | null = target.scope === "org_unit" ? target.id! : ((await repo.getProject(target.id!))?.teamId ?? null);
      const chain: string[] = [];
      for (let u = start; u; u = parent.get(u) ?? null) chain.push(u);
      for (const u of chain.reverse()) out.push({ scope: "org_unit", layer: find("org_unit", u) });
      if (target.scope === "project") out.push({ scope: "project", layer: find("project", target.id) });
      start = null;
    }
    return out;
  }

  const thresholdPaths: [string, string][] = [
    ["/api/v1/alert-thresholds/company", "company"],
    ["/api/v1/clusters/:id/alert-thresholds", "cluster"],
    ["/api/v1/org-units/:id/alert-thresholds", "org_unit"],
    ["/api/v1/projects/:id/alert-thresholds", "project"],
  ];
  for (const [path, kind] of thresholdPaths) {
    app.get<{ Params: { id?: string } }>(path, async (request, reply) => {
      const target = await thresholdTarget(request, reply, kind, request.params.id);
      if (!target) return reply;
      await authorize(request, target.scope === "company" || target.scope === "cluster" ? "cluster.read" : "project.read", target.resource);
      const layers = await chainLayers(target);
      const merged = mergeAlertThresholds(layers);
      return { scope: target.scope, layer: layers.at(-1)?.layer ?? null, effective: merged.effective, violations: merged.violations };
    });
    app.put<{ Params: { id?: string } }>(path, async (request, reply) => {
      const target = await thresholdTarget(request, reply, kind, request.params.id);
      if (!target) return reply;
      const input = parse(z.object({ layer: AlertThresholdLayer }).strict(), request.body, reply);
      if (!input) return reply;
      await authorize(request, "alert.manage", target.resource);
      const layers = await chainLayers(target);
      layers[layers.length - 1] = { scope: target.scope, layer: input.layer };
      const { violations } = mergeAlertThresholds(layers);
      const own = violations.filter((v) => v.scope === target.scope);
      if (own.length) return reply.code(400).send({ error: "threshold_violation", violations: own });
      await capacity.setThresholdLayer(actorOf(request), target.scope, target.id, input.layer);
      return { scope: target.scope, layer: input.layer };
    });
    app.delete<{ Params: { id?: string } }>(path, async (request, reply) => {
      const target = await thresholdTarget(request, reply, kind, request.params.id);
      if (!target) return reply;
      await authorize(request, "alert.manage", target.resource);
      await capacity.setThresholdLayer(actorOf(request), target.scope, target.id, null);
      return reply.code(204).send();
    });
  }

  // ---------------------------------------------------------- channels

  /**
   * Refuses a channel whose secret keys are not in the mounted Secret, so a
   * typo, or a secret value typed where its key name goes, fails on save
   * instead of on every delivery. The answer never repeats the key.
   */
  async function missingSecretKeys(secretKey: string | null | undefined, config: unknown) {
    if (!deps.secretKeyExists) return undefined;
    const signing = (config as { signingSecretKey?: string } | undefined)?.signingSecretKey;
    const fields = [
      ...(secretKey ? [{ field: "secretKey", key: secretKey }] : []),
      ...(signing ? [{ field: "config.signingSecretKey", key: signing }] : []),
    ];
    const missing: string[] = [];
    for (const f of fields) if (!(await deps.secretKeyExists(f.key))) missing.push(f.field);
    if (!missing.length) return undefined;
    return {
      error: "secret_key_missing",
      fields: missing,
      message:
        "These fields name a key that is not in the channel secrets mounted into the API. They take the name of a key in that Kubernetes Secret, such as smtp-password, not the secret value itself",
      fix: "kubectl -n <launchpad namespace> create secret generic launchpad-channels --from-literal=<key name>=<value> (add more --from-literal for other channels), set the chart value secrets.channels.name: launchpad-channels, upgrade, then save the channel with that key name.",
    };
  }

  app.get("/api/v1/notification-channels", async (request) => {
    const all = await capacity.listChannels();
    const visible = [];
    for (const c of all) if (await can(request, "alert.manage", scopeResource(c))) visible.push(c);
    return { items: visible };
  });

  app.post("/api/v1/notification-channels", async (request, reply) => {
    const input = parse(ChannelInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "alert.manage", scopeResource(input));
    const problem = checkChannelConfig(input.kind, input.config, input.secretKey);
    if (problem) return reply.code(400).send({ error: "invalid_request", message: problem });
    const missing = await missingSecretKeys(input.secretKey, input.config);
    if (missing) return reply.code(400).send(missing);
    const config = ChannelConfig[input.kind].parse(input.config) as Record<string, unknown>;
    return reply.code(201).send(await capacity.createChannel(actorOf(request), { ...input, config }));
  });

  app.patch<{ Params: { id: string } }>("/api/v1/notification-channels/:id", async (request, reply) => {
    const channel = UUID.test(request.params.id) ? await capacity.getChannel(request.params.id) : undefined;
    if (!channel) return reply.code(404).send({ error: "not_found" });
    const input = parse(ChannelUpdate, request.body, reply);
    if (!input) return reply;
    await authorize(request, "alert.manage", scopeResource(channel));
    const config = input.config ?? channel.config;
    const secretKey = input.secretKey === undefined ? channel.secretKey : input.secretKey;
    const problem = checkChannelConfig(channel.kind as ChannelKind, config, secretKey);
    if (problem) return reply.code(400).send({ error: "invalid_request", message: problem });
    const missing = await missingSecretKeys(secretKey, config);
    if (missing) return reply.code(400).send(missing);
    return capacity.updateChannel(actorOf(request), channel.id, {
      ...input,
      ...(input.config ? { config: ChannelConfig[channel.kind as ChannelKind].parse(input.config) as Record<string, unknown> } : {}),
    });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/notification-channels/:id", async (request, reply) => {
    const channel = UUID.test(request.params.id) ? await capacity.getChannel(request.params.id) : undefined;
    if (!channel) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "alert.manage", scopeResource(channel));
    await capacity.deleteChannel(actorOf(request), channel.id);
    return reply.code(204).send();
  });

  // Sends a test message so an admin can confirm delivery.
  app.post<{ Params: { id: string } }>("/api/v1/notification-channels/:id/test", async (request, reply) => {
    const channel = UUID.test(request.params.id) ? await capacity.getChannel(request.params.id) : undefined;
    if (!channel) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "alert.manage", scopeResource(channel));
    try {
      await deps.send(channel, [
        {
          id: "test",
          fingerprint: "test",
          state: "firing",
          severity: "warning",
          category: "capacity",
          metric: "test",
          cluster: null,
          project: null,
          team: null,
          subject: "test",
          value: 0,
          threshold: null,
          since: new Date().toISOString(),
          message: `Test message from Launchpad for channel ${channel.name}`,
          action: null,
          link: "https://launchpad.invalid/alerts",
        },
      ]);
      await capacity.recordDelivery(channel.id, null);
      return { delivered: true };
    } catch (error) {
      await capacity.recordDelivery(channel.id, (error as Error).message);
      return reply.code(502).send({ error: "delivery_failed", message: (error as Error).message });
    }
  });

  // ------------------------------------------------------------ routes

  app.get("/api/v1/alert-routes", async (request) => {
    const all = await capacity.listRoutes();
    const visible = [];
    for (const r of all) if (await can(request, "alert.manage", scopeResource(r))) visible.push(r);
    return { items: visible };
  });

  app.post("/api/v1/alert-routes", async (request, reply) => {
    const input = parse(RouteInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "alert.manage", scopeResource(input));
    const channel = await capacity.getChannel(input.channelId);
    if (!channel) return reply.code(404).send({ error: "not_found", message: "channel not found" });
    // A route may only use a channel the caller manages.
    await authorize(request, "alert.manage", scopeResource(channel));
    return reply.code(201).send(await capacity.createRoute(actorOf(request), input));
  });

  app.delete<{ Params: { id: string } }>("/api/v1/alert-routes/:id", async (request, reply) => {
    const route = UUID.test(request.params.id) ? await capacity.getRoute(request.params.id) : undefined;
    if (!route) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "alert.manage", scopeResource(route));
    await capacity.deleteRoute(actorOf(request), route.id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ alerts

  // Alerts the caller can read: every alert with cluster.read, else their projects' alerts.
  app.get<{ Querystring: { state?: string; cluster?: string; limit?: string } }>("/api/v1/alerts", async (request) => {
    const full = await can(request, "cluster.read", GLOBAL);
    const states = (request.query.state ?? "firing,acknowledged")
      .split(",")
      .filter((s): s is AlertRow["state"] => ["pending", "firing", "acknowledged", "resolved"].includes(s));
    const readable = full ? "all" : await readableProjectIds(request);
    const rows = await capacity.listAlerts({
      states,
      ...(request.query.cluster ? { clusterName: request.query.cluster } : {}),
      ...(readable === "all" ? {} : { projectIds: readable }),
      limit: Number(request.query.limit ?? 200) || 200,
    });
    const silences = await capacity.activeSilences();
    return {
      items: rows.map((a) => ({
        ...publicAlert(a),
        silenced: silences.some((s) => (!s.fingerprint || s.fingerprint === a.fingerprint) && (!s.clusterName || s.clusterName === a.clusterName) && (!s.metric || s.metric === a.metric)),
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/v1/alerts/:id", async (request, reply) => {
    const alert = UUID.test(request.params.id) ? await capacity.getAlert(request.params.id) : undefined;
    if (!alert) return reply.code(404).send({ error: "not_found" });
    await authorize(request, alert.projectId ? "project.read" : "cluster.read", await alertResource(alert));
    return publicAlert(alert);
  });

  app.post<{ Params: { id: string } }>("/api/v1/alerts/:id/ack", async (request, reply) => {
    const alert = UUID.test(request.params.id) ? await capacity.getAlert(request.params.id) : undefined;
    if (!alert) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "alert.respond", await alertResource(alert));
    return publicAlert(await capacity.acknowledge(actorOf(request), alert.id));
  });

  app.get("/api/v1/alert-silences", async (request) => {
    await authorize(request, "alert.respond", GLOBAL).catch(async () => {
      if (!(await can(request, "cluster.read", GLOBAL))) throw new Error("forbidden");
    });
    return { items: await capacity.activeSilences() };
  });

  app.post("/api/v1/alert-silences", async (request, reply) => {
    const input = parse(SilenceInput, request.body, reply);
    if (!input) return reply;
    let fingerprint: string | null = null;
    let clusterName = input.clusterName ?? null;
    let resource: Resource = GLOBAL;
    if (input.alertId) {
      const alert = await capacity.getAlert(input.alertId);
      if (!alert) return reply.code(404).send({ error: "not_found" });
      fingerprint = alert.fingerprint;
      clusterName = alert.clusterName;
      resource = await alertResource(alert);
    }
    await authorize(request, "alert.respond", resource);
    const silence = await capacity.createSilence(actorOf(request), {
      fingerprint,
      clusterName,
      metric: input.metric ?? null,
      reason: input.reason,
      endsAt: new Date(Date.now() + input.hours * 3_600_000),
    });
    return reply.code(201).send(silence);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/alert-silences/:id", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "alert.respond", GLOBAL);
    await capacity.expireSilence(actorOf(request), request.params.id);
    return reply.code(204).send();
  });
}
