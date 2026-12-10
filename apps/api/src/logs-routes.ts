import { type Action, environmentNameOf, resolveEnvironment } from "@launchpad/core";
import type { Actor, AgentRequestRepository, AuditRepository, ClusterRepository, Repository, Resource } from "@launchpad/db";
import { LogsRequest, LogsResult } from "@launchpad/deploy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { sha256 } from "./auth/crypto.js";

/** The agent's work routes check its own bearer token instead of a user session. */
export const AGENT_WORK_PATH = /^\/api\/v1\/clusters\/[^/]+\/agent\/requests(\/[^/]+)?$/;

const AGENT_TOKEN_PREFIX = "lp_ca_";
const UUID = /^[0-9a-f-]{36}$/i;
/** How long a person or agent waits for the cluster agent to answer. */
const ANSWER_TIMEOUT_MS = 20_000;
/** Longest an agent long poll is held open. */
const MAX_WAIT_SECONDS = 25;

export interface LogsRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  requests: AgentRequestRepository;
  audit?: AuditRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
  /** Test hook: how often the API checks for an answer. */
  pollMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const LogsQuery = z.object({
  service: z.string().min(1).max(63).optional(),
  pod: z.string().min(1).max(253).optional(),
  tailLines: z.coerce.number().int().min(1).max(2000).optional(),
  sinceSeconds: z.coerce.number().int().min(1).max(604_800).optional(),
  previous: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

const Completion = z.union([z.object({ result: z.record(z.string(), z.unknown()) }).strict(), z.object({ error: z.string().min(1).max(2000) }).strict()]);

export function registerLogsRoutes(app: FastifyInstance, deps: LogsRouteDeps) {
  const { repo, clusters, requests, authorize, actorOf } = deps;
  const pollMs = deps.pollMs ?? 500;

  async function agentCluster(request: FastifyRequest<{ Params: { name: string } }>) {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const cluster = token.startsWith(AGENT_TOKEN_PREFIX) ? await clusters.findByTokenHash(sha256(token)) : undefined;
    if (!cluster) return { status: 401 as const, error: "unauthenticated" };
    if (cluster.name !== request.params.name) return { status: 403 as const, error: "forbidden" };
    return { cluster };
  }

  // The cluster agent's long poll for work.
  app.get<{ Params: { name: string }; Querystring: { wait?: string } }>("/api/v1/clusters/:name/agent/requests", async (request, reply) => {
    const auth = await agentCluster(request);
    if (!("cluster" in auth)) return reply.code(auth.status).send({ error: auth.error });
    const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, Number(request.query.wait ?? 0) || 0));
    const until = Date.now() + wait * 1000;
    for (;;) {
      const items = await requests.claim(auth.cluster!.name);
      if (items.length || Date.now() >= until || request.raw.destroyed) return { items };
      await sleep(Math.min(1000, Math.max(50, until - Date.now())));
    }
  });

  // The cluster agent's answer to one request.
  app.post<{ Params: { name: string; id: string } }>("/api/v1/clusters/:name/agent/requests/:id", async (request, reply) => {
    const auth = await agentCluster(request);
    if (!("cluster" in auth)) return reply.code(auth.status).send({ error: auth.error });
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    const parsed = Completion.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const stored = await requests.complete(auth.cluster!.name, request.params.id, parsed.data);
    if (!stored) return reply.code(404).send({ error: "not_found", message: "no claimed request with this id for this cluster" });
    return reply.code(204).send();
  });

  // Recent or new log lines and events for one environment of a project.
  app.get<{ Params: { id: string; env: string }; Querystring: Record<string, string> }>(
    "/api/v1/projects/:id/environments/:env/logs",
    async (request, reply) => {
      const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
      const env = project ? resolveEnvironment(project.environments, request.params.env) : undefined;
      if (!project || !env) return reply.code(404).send({ error: "not_found" });
      await authorize(request, "project.logs", { type: "project", id: project.id });
      const query = LogsQuery.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: "invalid_request", issues: query.error.issues });
      const name = environmentNameOf(env);
      if (!env.clusterId) {
        return reply.code(409).send({ error: "not_placed", message: `${name} is not placed on a cluster, so it has no pods yet` });
      }
      void requests.purge().catch(() => undefined);
      const logsRequest = LogsRequest.parse({ namespace: env.namespace, ...query.data });
      const actor = actorOf(request);
      const queued = await requests.create({
        cluster: env.clusterId,
        kind: "logs",
        request: logsRequest,
        requestedBy: actor.id,
        ttlMs: ANSWER_TIMEOUT_MS,
      });
      await deps.audit?.record(actor, "logs.read", "project", project.id, {
        environment: name,
        cluster: env.clusterId,
        ...(logsRequest.service ? { service: logsRequest.service } : {}),
        ...(logsRequest.pod ? { pod: logsRequest.pod } : {}),
        ...(logsRequest.previous ? { previous: true } : {}),
      });

      const until = Date.now() + ANSWER_TIMEOUT_MS;
      while (Date.now() < until) {
        await sleep(pollMs);
        const row = await requests.get(queued.id);
        if (!row) break;
        if (row.state === "failed") {
          return reply.code(502).send({ error: "agent_failed", message: `the cluster agent on ${env.clusterId} could not read the logs: ${row.error}` });
        }
        if (row.state === "done") {
          await requests.clearResult(queued.id);
          const result = LogsResult.safeParse(row.result);
          if (!result.success) return reply.code(502).send({ error: "agent_failed", message: "the cluster agent sent logs in a shape this version does not read" });
          return { environment: name, tier: env.tier, cluster: env.clusterId, ...result.data };
        }
      }
      const cluster = await clusters.getCluster(env.clusterId);
      return reply.code(504).send({
        error: "agent_unavailable",
        message:
          `the cluster agent on ${env.clusterId} did not answer within ${ANSWER_TIMEOUT_MS / 1000} seconds. ` +
          (cluster?.agentVersion
            ? `It reports version ${cluster.agentVersion}. Agents read logs once they run this control plane's version with the pods/log permission from deploy/cluster-agent/rbac.yaml: upgrade the agent and re-apply its manifest.`
            : "No agent has reported from this cluster yet."),
      });
    },
  );
}
