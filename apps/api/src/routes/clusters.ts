import {
  type Action,
  agentCompatibility,
  buildConnectionMap,
  CostRates,
  dropsResolved,
  DEFAULT_ENVIRONMENT_CATALOG,
  EnvironmentTier,
  LAUNCHPAD_VERSION,
  resolveEnvironment,
} from "@launchpad/core";
import type { Actor, CapacityRepository, ClusterRepository, DeploymentRunRepository, GuardrailsRepository, Repository, Resource, SettingsRepository } from "@launchpad/db";
import { checkFleetWatch, environmentSync, type ReportedGitRepo } from "../deploy/fleet-watch.js";
import { ClusterStatusReport, type EnvironmentStatus, type IngressTls, operatorStatus } from "@launchpad/deploy";
import { effectiveTls } from "../deploy/tls.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomToken, sha256 } from "../auth/crypto.js";
import { CapacityOverride, capacityGate } from "../capacity/gate.js";
import { describeEnvironment, environmentCatalog } from "../environments-routes.js";
import { agentSilent, reservationFromQuota } from "../capacity/placement.js";
import { fleetTargetFor, rootGitRepo } from "../deploy/fleet-target.js";
import type { GitOpsWriter } from "../deploy/gitops.js";
import { samplesFromCapacity } from "../capacity/samples.js";
import { observeRuns } from "../deploy/runs.js";

export interface ClusterRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  can(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean>;
  actorOf(request: FastifyRequest): Actor;
  /** Capacity, components and placement checks. Left out, reports keep only environments. */
  capacity?: CapacityRepository;
  settings?: SettingsRepository;
  /** Inputs a person must still set, shown on each environment. */
  guardrails?: GuardrailsRepository;
  /** For each cluster's Fleet target and root GitRepo. */
  gitops?: GitOpsWriter;
  /** Deployment runs rolling out on the cluster move forward with each report. */
  runs?: DeploymentRunRepository;
  /** Install-wide HTTPS default, shown for clusters without their own setting. */
  tls?: IngressTls;
}

/** The agent's status route checks its own bearer token instead of a user session. */
export const AGENT_STATUS_PATH = /^\/api\/v1\/clusters\/[^/]+\/status$/;

/** A report older than this is shown as stale: the agent may be down. */
export const STALE_AFTER_MS = 5 * 60 * 1000;

const AGENT_TOKEN_PREFIX = "lp_ca_";
const UUID = /^[0-9a-f-]{36}$/i;

const CreateClusterInput = z
  .object({
    name: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, { message: "use a DNS label such as rke2-dev" }),
    baseDomain: z
      .string()
      .regex(/^([a-z0-9]([-a-z0-9]*[a-z0-9])?\.)+[a-z]{2,63}$/, { message: "use a domain such as apps.example.com" }),
    ingressClassName: z.string().min(1).max(63).optional(),
    fleet: z.lazy(() => FleetSettings).optional(),
    network: z.lazy(() => NetworkSettings).optional(),
    tls: z.lazy(() => TlsSettings).optional(),
  })
  .strict();

const NAMESPACE = z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, { message: "use a namespace name such as traefik" });

/** Namespaces every environment on the cluster lets in: ingress controllers, and Prometheus or other scrapers. */
const NetworkSettings = z
  .object({
    ingressNamespaces: z.array(NAMESPACE).min(1).max(5).nullable().default(null),
    monitoringNamespaces: z.array(NAMESPACE).max(5).nullable().default(null),
    /** The IngressClass environments render. Left out keeps the current one; null uses the cluster's default class. */
    ingressClassName: z
      .string()
      .regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, { message: "use an IngressClass name such as traefik" })
      .nullable()
      .optional(),
    /** Let apps expose TCP and UDP ports through LoadBalancer Services. Left out keeps the current setting. */
    loadBalancers: z.boolean().optional(),
  })
  .strict();

/** HTTPS for the cluster's environment ingresses; null uses the install default. */
const TlsSettings = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal("off") }).strict(),
    z
      .object({
        mode: z.literal("on"),
        issuer: z.string().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, { message: "use the cert-manager issuer's name, such as vault-issuer" }),
        issuerKind: z.enum(["ClusterIssuer", "Issuer"]).default("ClusterIssuer"),
        redirect: z.boolean().default(true),
      })
      .strict(),
  ])
  .nullable();

/** A placement trait: lower case, such as region-eu, gpu or pci. */
export const TRAIT = z.string().regex(/^[a-z0-9]([-a-z0-9.:]{0,61}[a-z0-9])?$/, { message: "use a lower-case trait such as region-eu, gpu or pci" });

/** Prices and traits for cost-aware placement. Null rates use the company's estimate rates. */
const PlacementSettings = z
  .object({
    costRates: CostRates.nullable().default(null),
    traits: z.array(TRAIT).max(20).nullable().default(null),
  })
  .strict();

const K8S_NAME = z.string().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, { message: "use a Kubernetes object name" });

/** How Fleet reaches the cluster: a central Rancher, or the cluster's own (standalone). */
const FleetSettings = z
  .object({
    mode: z.enum(["central", "standalone"]),
    clusterName: K8S_NAME.nullable().default(null),
    workspace: K8S_NAME.nullable().default(null),
    clientSecretName: K8S_NAME.nullable().default(null),
  })
  .strict();

const PlacementInput = z.object({ cluster: z.string().min(1).nullable(), capacityOverride: CapacityOverride.optional() }).strict();

function newAgentToken(): string {
  return AGENT_TOKEN_PREFIX + randomToken(32);
}

export function registerClusterRoutes(app: FastifyInstance, deps: ClusterRouteDeps): void {
  const { repo, clusters, authorize, actorOf } = deps;
  const capacity = deps.capacity;

  // cluster_viewer and security_admin can read clusters; changing them still needs cluster.manage.
  app.get("/api/v1/clusters", async (request) => {
    await authorize(request, "cluster.read", { type: "global" });
    const items = await clusters.listClusters();
    const rows = capacity ? new Map((await capacity.listCapacity()).map((r) => [r.clusterName, r])) : new Map();
    const open = capacity ? await capacity.listAlerts({ states: ["firing", "acknowledged"] }) : [];
    return {
      controlPlaneVersion: LAUNCHPAD_VERSION,
      items: items.map((c) => {
        const row = rows.get(c.name);
        const cap = row?.capacity as { totals?: Record<string, unknown>; storageClasses?: unknown[]; pending?: unknown } | undefined;
        const comps =
          (row?.components as { kubernetesVersion?: string; distribution?: string; components?: { installed: boolean; ready: boolean }[]; apis?: string[] } | undefined) ??
          undefined;
        const operators = operatorStatus(comps?.apis);
        const mine = open.filter((a) => a.clusterName === c.name);
        return {
          ...c,
          agentCompatibility: agentCompatibility(c.agentVersion),
          agentSilent: agentSilent(c),
          effectiveTls: effectiveTls(c.tls, deps.tls),
          ...(capacity
            ? {
                capacity: cap ? { totals: cap.totals ?? {}, storageClasses: cap.storageClasses ?? [], pending: cap.pending ?? null, observedAt: row?.capacityObservedAt ?? null } : null,
                components: comps
                  ? {
                      kubernetesVersion: comps.kubernetesVersion ?? null,
                      distribution: comps.distribution ?? null,
                      installed: comps.components?.filter((x) => x.installed).length ?? 0,
                      notReady: comps.components?.filter((x) => x.installed && !x.ready).length ?? 0,
                      /** Catalog operators not installed; null until the agent reports its APIs. */
                      missingOperators: operators ? operators.filter((o) => !o.installed).map((o) => o.name) : null,
                    }
                  : null,
                alerts: {
                  critical: mine.filter((a) => a.severity === "critical").length,
                  warning: mine.filter((a) => a.severity === "warning").length,
                },
              }
            : {}),
        };
      }),
    };
  });

  // Registers a cluster and returns its agent token. The token is shown once and only its hash is kept.
  app.post("/api/v1/clusters", async (request, reply) => {
    const parsed = CreateClusterInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const token = newAgentToken();
    const cluster = await clusters.createCluster(actorOf(request), { ...parsed.data, tokenHash: sha256(token) });
    return reply.code(201).send({ cluster, token });
  });

  // How Fleet reaches this cluster, and the root GitRepo its Fleet manager needs.
  app.get<{ Params: { name: string } }>("/api/v1/clusters/:name/fleet", async (request, reply) => {
    await authorize(request, "cluster.read", { type: "global" });
    const cluster = await clusters.getCluster(request.params.name);
    if (!cluster) return reply.code(404).send({ error: "not_found" });
    const settings = {
      mode: cluster.fleetMode,
      clusterName: cluster.fleetClusterName,
      workspace: cluster.fleetWorkspace,
      clientSecretName: cluster.fleetClientSecretName,
    };
    if (!deps.gitops) return { settings, configured: false };
    const target = fleetTargetFor(cluster, deps.gitops);
    const workspace = target.workspace ?? "fleet-default";
    // A standalone cluster runs its own Fleet manager; a central one is
    // managed from whichever cluster runs Rancher, so look at every report.
    const reports = new Map<string, ReportedGitRepo[] | undefined>();
    if (capacity) {
      for (const row of await capacity.listCapacity()) {
        if (cluster.fleetMode === "standalone" && row.clusterName !== cluster.name) continue;
        reports.set(row.clusterName, (row.components as { gitRepos?: ReportedGitRepo[] } | null)?.gitRepos);
      }
    }
    return {
      settings,
      configured: true,
      target: { clusterName: target.clusterName, workspace, gitRepoDir: target.gitRepoDir, clientSecretName: target.clientSecretName ?? null },
      rootGitRepo: rootGitRepo(cluster, deps.gitops),
      watch: checkFleetWatch({ repo: deps.gitops.fleetRepoUrl, branch: deps.gitops.branch, path: target.gitRepoDir ?? "fleet/gitrepos", workspace }, reports),
    };
  });

  app.put<{ Params: { name: string } }>("/api/v1/clusters/:name/fleet", async (request, reply) => {
    const parsed = FleetSettings.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const cluster = await clusters.setFleet(actorOf(request), request.params.name, parsed.data);
    return { cluster };
  });

  app.put<{ Params: { name: string } }>("/api/v1/clusters/:name/network", async (request, reply) => {
    const parsed = NetworkSettings.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const { ingressNamespaces, monitoringNamespaces, ingressClassName, loadBalancers } = parsed.data;
    const cluster = await clusters.setNetwork(actorOf(request), request.params.name, {
      ingressNamespaces: ingressNamespaces ? [...new Set(ingressNamespaces)] : null,
      monitoringNamespaces: monitoringNamespaces?.length ? [...new Set(monitoringNamespaces)] : null,
      ...(ingressClassName !== undefined ? { ingressClassName } : {}),
      ...(loadBalancers !== undefined ? { loadBalancers } : {}),
    });
    return { cluster };
  });

  app.put<{ Params: { name: string } }>("/api/v1/clusters/:name/placement", async (request, reply) => {
    const parsed = PlacementSettings.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const traits = parsed.data.traits?.length ? [...new Set(parsed.data.traits)].sort() : null;
    const cluster = await clusters.setPlacement(actorOf(request), request.params.name, { costRates: parsed.data.costRates, traits });
    return { cluster };
  });

  app.put<{ Params: { name: string } }>("/api/v1/clusters/:name/tls", async (request, reply) => {
    const parsed = TlsSettings.safeParse(request.body ?? null);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const cluster = await clusters.setTls(actorOf(request), request.params.name, parsed.data);
    return { cluster: { ...cluster, effectiveTls: effectiveTls(cluster.tls, deps.tls) } };
  });

  app.post<{ Params: { name: string } }>("/api/v1/clusters/:name/token", async (request) => {
    await authorize(request, "cluster.manage", { type: "global" });
    const token = newAgentToken();
    await clusters.rotateToken(actorOf(request), request.params.name, sha256(token));
    return { token };
  });

  // Called by the cluster agent every sync.
  app.post<{ Params: { name: string } }>("/api/v1/clusters/:name/status", async (request, reply) => {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const cluster = token.startsWith(AGENT_TOKEN_PREFIX) ? await clusters.findByTokenHash(sha256(token)) : undefined;
    if (!cluster) return reply.code(401).send({ error: "unauthenticated" });
    if (cluster.name !== request.params.name) return reply.code(403).send({ error: "forbidden" });
    const parsed = ClusterStatusReport.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    if (parsed.data.cluster !== cluster.name) {
      return reply.code(400).send({ error: "invalid_request", message: "report names another cluster" });
    }
    const result = await clusters.recordReport(cluster.name, {
      agentVersion: parsed.data.agentVersion,
      observedAt: new Date(parsed.data.observedAt),
      environments: parsed.data.environments,
    });
    if (deps.runs) await observeRuns(deps.runs, cluster.name, parsed.data.environments);
    if (capacity && (parsed.data.capacity || parsed.data.components)) {
      await capacity.recordCapacity(cluster.name, {
        ...(parsed.data.capacity ? { capacity: parsed.data.capacity, samples: samplesFromCapacity(parsed.data.capacity) } : {}),
        ...(parsed.data.components ? { components: parsed.data.components } : {}),
      });
    }
    // Reports are always stored, so an agent that needs an upgrade keeps
    // reporting; the answer tells it, and the Clusters page shows it.
    return reply.code(202).send({
      ...result,
      agent: { compatibility: agentCompatibility(parsed.data.agentVersion), controlPlaneVersion: LAUNCHPAD_VERSION },
    });
  });

  // Places one environment of a project on a cluster (or clears it with null).
  app.put<{ Params: { id: string; tier: string } }>(
    "/api/v1/projects/:id/environments/:tier/cluster",
    async (request, reply) => {
      const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
      const env = project ? resolveEnvironment(project.environments, request.params.tier) : undefined;
      if (!project || !env) return reply.code(404).send({ error: "not_found" });
      const parsed = PlacementInput.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      await authorize(request, "project.update", { type: "project", id: project.id });
      const target = parsed.data.cluster ? await clusters.getCluster(parsed.data.cluster) : undefined;
      if (capacity && deps.settings && target && target.name !== env.clusterId) {
        const outcome = await capacityGate(
          { capacity, clusters, settings: deps.settings, can: deps.can },
          request,
          actorOf(request),
          {
            cluster: target,
            need: reservationFromQuota(env.tier),
            environmentId: env.id,
            projectId: project.id,
            tier: env.tier,
            ...(parsed.data.capacityOverride ? { override: parsed.data.capacityOverride } : {}),
          },
        );
        if (!outcome.ok) return reply.code(outcome.status).send(outcome.body);
      }
      // 204 as before; the portal shows warnings from POST /api/v1/placement/check first.
      await clusters.placeEnvironment(actorOf(request), env.id, parsed.data.cluster);
      return reply.code(204).send();
    },
  );

  // Each environment of a project with where it runs and the latest status from its cluster agent.
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/environments", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const statuses = new Map((await clusters.statusForProject(project.id)).map((s) => [s.environmentId, s]));
    const { catalog } = deps.settings ? await environmentCatalog(deps.settings) : { catalog: DEFAULT_ENVIRONMENT_CATALOG };
    const now = Date.now();
    const order = EnvironmentTier.options;
    const items = await Promise.all(
      [...project.environments]
        .sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier))
        .map(async (env) => {
          const cluster = env.clusterId ? await clusters.getCluster(env.clusterId) : undefined;
          const row = statuses.get(env.id);
          const report = row?.report as EnvironmentStatus | undefined;
          const inputs = deps.guardrails ? await deps.guardrails.listInputs(env.id) : [];
          const secrets = report?.secrets ?? [];
          const named = describeEnvironment(env, catalog);
          const lastRun = deps.runs ? (await deps.runs.list({ environmentId: env.id, limit: 1 }))[0] : undefined;
          const components = cluster && capacity ? ((await capacity.getCapacity(cluster.name))?.components as { gitRepos?: ReportedGitRepo[] } | undefined) : undefined;
          const gitops = cluster ? environmentSync(`${project.slug}-${named.name}`, components?.gitRepos, lastRun) : undefined;
          return {
            id: env.id,
            name: named.name,
            label: named.label,
            tier: env.tier,
            // Values a person has to provide before the environment works:
            // store values the cluster could not read, and unset inputs.
            waitingForSecrets: secrets.some((x) => !x.ready),
            inputsMissing: inputs.filter((i) => i.value === null).map((i) => ({ name: i.name, description: i.description, example: i.example })),
            namespace: env.namespace,
            cluster: cluster ? { name: cluster.name, baseDomain: cluster.baseDomain } : null,
            // Whether Fleet has picked up the last deploy: synced, pending, error, missing, unknown or not_deployed.
            ...(gitops ? { gitops } : {}),
            status:
              row && report
                ? {
                    phase: row.phase,
                    observedAt: row.observedAt.toISOString(),
                    receivedAt: row.receivedAt.toISOString(),
                    stale: now - row.receivedAt.getTime() > STALE_AFTER_MS,
                    urls: report.urls ?? {},
                    services: report.services ?? [],
                    dependencies: report.dependencies ?? [],
                    secrets,
                    ...(report.traffic && { traffic: report.traffic }),
                    ...(report.runtime && { runtime: report.runtime }),
                    ...(report.connections && {
                      connections: {
                        live: report.connections.live,
                        count: report.connections.items.length,
                        dropped: report.connections.items.filter((c) => c.dropped > 0 && !dropsResolved(c)).length,
                      },
                    }),
                  }
                : null,
          };
        }),
    );
    return { items };
  });

  // The connection map of one environment: who its workloads talk to, on which port and protocol.
  app.get<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/connections", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    const env = project ? resolveEnvironment(project.environments, request.params.tier) : undefined;
    if (!project || !env) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const row = (await clusters.statusForProject(project.id)).find((s) => s.environmentId === env.id);
    const report = row?.report as EnvironmentStatus | undefined;
    const base = { tier: env.tier, namespace: env.namespace };
    if (!row || !report) return { ...base, available: false, reason: "not_reporting" };
    const meta = {
      observedAt: row.observedAt.toISOString(),
      stale: Date.now() - row.receivedAt.getTime() > STALE_AFTER_MS,
    };
    if (!report.connections) return { ...base, ...meta, available: false, reason: "not_enabled" };
    const { source, live, coverageHours, truncated, items } = report.connections;
    return { ...base, ...meta, available: true, source, live, coverageHours, truncated, ...buildConnectionMap(items, env.namespace) };
  });
}
