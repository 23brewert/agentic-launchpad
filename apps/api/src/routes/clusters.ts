import { type Action, agentCompatibility, buildConnectionMap, EnvironmentTier, LAUNCHPAD_VERSION } from "@launchpad/core";
import type { Actor, ClusterRepository, Repository, Resource } from "@launchpad/db";
import { ClusterStatusReport, type EnvironmentStatus } from "@launchpad/deploy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomToken, sha256 } from "../auth/crypto.js";

export interface ClusterRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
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
  })
  .strict();

const PlacementInput = z.object({ cluster: z.string().min(1).nullable() }).strict();

function newAgentToken(): string {
  return AGENT_TOKEN_PREFIX + randomToken(32);
}

export function registerClusterRoutes(app: FastifyInstance, deps: ClusterRouteDeps): void {
  const { repo, clusters, authorize, actorOf } = deps;

  app.get("/api/v1/clusters", async (request) => {
    await authorize(request, "cluster.manage", { type: "global" });
    const items = await clusters.listClusters();
    return {
      controlPlaneVersion: LAUNCHPAD_VERSION,
      items: items.map((c) => ({ ...c, agentCompatibility: agentCompatibility(c.agentVersion) })),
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
      const tier = EnvironmentTier.safeParse(request.params.tier);
      const env = tier.success ? project?.environments.find((e) => e.tier === tier.data) : undefined;
      if (!project || !env) return reply.code(404).send({ error: "not_found" });
      const parsed = PlacementInput.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      await authorize(request, "project.update", { type: "project", id: project.id });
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
    const now = Date.now();
    const order = EnvironmentTier.options;
    const items = await Promise.all(
      [...project.environments]
        .sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier))
        .map(async (env) => {
          const cluster = env.clusterId ? await clusters.getCluster(env.clusterId) : undefined;
          const row = statuses.get(env.id);
          const report = row?.report as EnvironmentStatus | undefined;
          return {
            tier: env.tier,
            namespace: env.namespace,
            cluster: cluster ? { name: cluster.name, baseDomain: cluster.baseDomain } : null,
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
                    ...(report.traffic && { traffic: report.traffic }),
                    ...(report.runtime && { runtime: report.runtime }),
                    ...(report.connections && {
                      connections: {
                        live: report.connections.live,
                        count: report.connections.items.length,
                        dropped: report.connections.items.filter((c) => c.dropped > 0).length,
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
    const tier = EnvironmentTier.safeParse(request.params.tier);
    const env = tier.success ? project?.environments.find((e) => e.tier === tier.data) : undefined;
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
