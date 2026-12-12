import { type Action, environmentNameOf, resolveEnvironment } from "@launchpad/core";
import type { Actor, AgentRequestRepository, AuditRepository, ClusterRepository, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

const UUID = /^[0-9a-f-]{36}$/i;
const SERVICE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
/** How long a person or agent waits for the cluster agent to act. */
const ANSWER_TIMEOUT_MS = 20_000;

export const ROLLOUT_ACTIONS = ["promote", "promoteFull", "abort", "retry"] as const;
const RolloutAction = z.enum(ROLLOUT_ACTIONS);

export interface RolloutRouteDeps {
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

/**
 * Promote, abort or retry a canary or blue-green release. The cluster agent
 * patches the Rollout. Promoting in a prod-level environment needs
 * promotion.approve, which only people hold; aborting needs project.deploy,
 * so anyone who can ship can also stop a bad release.
 */
export function registerRolloutRoutes(app: FastifyInstance, deps: RolloutRouteDeps) {
  const { repo, clusters, requests, authorize, actorOf } = deps;
  const pollMs = deps.pollMs ?? 500;

  app.post<{ Params: { id: string; env: string; service: string; action: string } }>(
    "/api/v1/projects/:id/environments/:env/rollouts/:service/:action",
    async (request, reply) => {
      const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
      const env = project ? resolveEnvironment(project.environments, request.params.env) : undefined;
      if (!project || !env || !SERVICE.test(request.params.service)) return reply.code(404).send({ error: "not_found" });
      const action = RolloutAction.safeParse(request.params.action);
      if (!action.success) return reply.code(404).send({ error: "not_found", message: `actions: ${ROLLOUT_ACTIONS.join(", ")}` });
      const promoting = action.data === "promote" || action.data === "promoteFull";
      await authorize(request, promoting && env.tier === "prod" ? "promotion.approve" : "project.deploy", { type: "project", id: project.id });
      const name = environmentNameOf(env);
      if (!env.clusterId) return reply.code(409).send({ error: "not_placed", message: `${name} is not placed on a cluster` });

      const actor = actorOf(request);
      const queued = await requests.create({
        cluster: env.clusterId,
        kind: "rollout",
        request: { namespace: env.namespace, service: request.params.service, action: action.data },
        requestedBy: actor.id,
        ttlMs: ANSWER_TIMEOUT_MS,
      });
      await deps.audit?.record(actor, `rollout.${action.data}`, "project", project.id, { environment: name, service: request.params.service, cluster: env.clusterId });

      const until = Date.now() + ANSWER_TIMEOUT_MS;
      while (Date.now() < until) {
        await sleep(pollMs);
        const row = await requests.get(queued.id);
        if (!row) break;
        if (row.state === "failed") {
          return reply.code(502).send({ error: "agent_failed", message: `the cluster agent on ${env.clusterId} could not ${action.data} ${request.params.service}: ${row.error}` });
        }
        if (row.state === "done") {
          await requests.clearResult(queued.id);
          return { environment: name, service: request.params.service, action: action.data, done: true };
        }
      }
      const cluster = await clusters.getCluster(env.clusterId);
      return reply.code(504).send({
        error: "agent_unavailable",
        message:
          `the cluster agent on ${env.clusterId} did not answer within ${ANSWER_TIMEOUT_MS / 1000} seconds. ` +
          (cluster?.agentVersion
            ? `It reports version ${cluster.agentVersion}. Agents control releases once they run this control plane's version with the rollouts permission from deploy/cluster-agent/rbac.yaml.`
            : "No agent has reported from this cluster yet."),
      });
    },
  );
}
