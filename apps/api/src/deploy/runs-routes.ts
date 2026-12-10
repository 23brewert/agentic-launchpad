import type { Action } from "@launchpad/core";
import type { Actor, DeploymentRun, DeploymentRunRepository, DeploymentStep, GuardrailsRepository, RbacRepository, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DeployRunner } from "./routes.js";
import { expireRollouts } from "./runs.js";

export interface RunRouteDeps {
  repo: Repository;
  rbac: RbacRepository;
  runs: DeploymentRunRepository;
  runDeploy: DeployRunner;
  guardrails?: GuardrailsRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;

const ListQuery = z.object({
  projectId: z.uuid().optional(),
  environment: z.string().min(1).max(20).optional(),
  active: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const AbortInput = z
  .object({
    reason: z.string().max(500).optional(),
    /** Roll back to the last run that succeeded, when the run was already committed. Default true. */
    rollback: z.boolean().default(true),
  })
  .strict();

/** A run as the API, portal and MCP show it. The spec is left out of lists. */
export function runView(run: DeploymentRun, projects: Map<string, { slug: string; name: string }>, withSpec = false) {
  const project = projects.get(run.projectId);
  return {
    id: run.id,
    project: { id: run.projectId, slug: project?.slug ?? null, name: project?.name ?? null },
    environment: run.environment,
    tier: run.tier,
    cluster: run.clusterName,
    namespace: run.namespace,
    state: run.state,
    kind: run.kind,
    sourceRunId: run.sourceRunId,
    steps: run.steps as DeploymentStep[],
    requestedBy: run.requestedBy,
    actorType: run.actorType,
    approvalId: run.approvalId,
    images: run.images,
    commit: run.commitSha ? { sha: run.commitSha, changed: run.commitChanged } : null,
    error: run.error,
    finishedBy: run.finishedBy,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    ...(withSpec ? { spec: run.spec } : {}),
  };
}

/**
 * The deployment queue: every run with its steps, across the projects the
 * caller can read, and abort, retry and roll back.
 */
export function registerRunRoutes(app: FastifyInstance, deps: RunRouteDeps) {
  const { repo, rbac, runs, authorize, actorOf } = deps;

  async function projectNames(ids: string[]) {
    const unique = [...new Set(ids)];
    const rows = await Promise.all(unique.map((id) => repo.getProject(id)));
    return new Map(rows.filter((p) => p).map((p) => [p!.id, { slug: p!.slug, name: p!.name }]));
  }

  async function runOr404(id: string, reply: FastifyReply) {
    const run = UUID.test(id) ? await runs.get(id) : undefined;
    if (!run) {
      void reply.code(404).send({ error: "not_found" });
      return undefined;
    }
    return run;
  }

  app.get<{ Querystring: Record<string, string> }>("/api/v1/deployments", async (request, reply) => {
    const query = ListQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_request", issues: query.error.issues });
    await expireRollouts(runs);
    const principal = request.principal!;
    const readable = await rbac.readableProjects({ userId: principal.userId, groups: principal.groups });
    let projectIds = readable === "all" ? undefined : readable;
    if (query.data.projectId) {
      if (projectIds && !projectIds.includes(query.data.projectId)) return { items: [] };
      projectIds = [query.data.projectId];
    }
    let environmentId: string | undefined;
    if (query.data.environment && query.data.projectId) {
      const project = await repo.getProject(query.data.projectId);
      environmentId = project?.environments.find((e) => (e.name ?? e.tier) === query.data.environment)?.id;
      if (!environmentId) return { items: [] };
    }
    const rows = await runs.list({
      ...(projectIds ? { projectIds } : {}),
      ...(query.data.active ? { active: true } : {}),
      ...(environmentId ? { environmentId } : {}),
      ...(query.data.limit ? { limit: query.data.limit } : {}),
    });
    const names = await projectNames(rows.map((r) => r.projectId));
    return { items: rows.map((r) => runView(r, names)) };
  });

  app.get<{ Params: { id: string } }>("/api/v1/deployments/:id", async (request, reply) => {
    const run = await runOr404(request.params.id, reply);
    if (!run) return reply;
    await authorize(request, "project.read", { type: "project", id: run.projectId });
    await expireRollouts(runs);
    const fresh = (await runs.get(run.id))!;
    return runView(fresh, await projectNames([run.projectId]), true);
  });

  app.post<{ Params: { id: string } }>("/api/v1/deployments/:id/abort", async (request, reply) => {
    const run = await runOr404(request.params.id, reply);
    if (!run) return reply;
    const input = AbortInput.safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ error: "invalid_request", issues: input.error.issues });
    await authorize(request, "project.deploy", { type: "project", id: run.projectId });
    const actor = actorOf(request);
    const reason = input.data.reason?.trim() || `aborted by ${actor.id}`;

    if (run.state === "waiting_approval") {
      if (run.approvalId && deps.guardrails) {
        try {
          await deps.guardrails.decide(actor, run.approvalId, "rejected", reason);
        } catch {
          // Already decided or expired: the run still ends here.
        }
      }
      await runs.finish(run.id, "aborted", { error: reason, by: actor.id });
      await runs.audit(actor, "deployment.abort", run, { reason });
      return runView((await runs.get(run.id))!, await projectNames([run.projectId]));
    }
    if (run.state !== "rolling_out") {
      return reply.code(409).send({
        error: "not_abortable",
        message:
          run.state === "running"
            ? "the run is committing right now; abort it once it is rolling out, or roll back afterwards"
            : `the run already ended (${run.state})`,
      });
    }
    await runs.finish(run.id, "aborted", { error: reason, by: actor.id });
    await runs.audit(actor, "deployment.abort", run, { reason, rollback: input.data.rollback });
    const previous = input.data.rollback && run.environmentId ? await runs.lastSucceeded(run.environmentId, run.id) : undefined;
    if (!previous) {
      return {
        ...runView((await runs.get(run.id))!, await projectNames([run.projectId])),
        rollback: null,
        message: input.data.rollback
          ? "Aborted. There is no earlier successful run of this environment to roll back to, so what was committed stays in the repository."
          : "Aborted. What was committed stays in the repository.",
      };
    }
    return rollbackTo(request, reply, previous);
  });

  async function rollbackTo(request: FastifyRequest, reply: FastifyReply, target: DeploymentRun) {
    if (!target.spec || !target.images) return reply.code(409).send({ error: "not_rollbackable", message: "that run has no stored launchpad.yaml and images" });
    return deps.runDeploy(request, reply, {
      projectId: target.projectId,
      tier: target.environment,
      body: { spec: target.spec, images: target.images },
      kind: "rollback",
      sourceRunId: target.id,
    });
  }

  // Deploys exactly what a successful run deployed, with the images it pinned.
  app.post<{ Params: { id: string } }>("/api/v1/deployments/:id/rollback", async (request, reply) => {
    const run = await runOr404(request.params.id, reply);
    if (!run) return reply;
    await authorize(request, "project.deploy", { type: "project", id: run.projectId });
    if (run.state !== "succeeded") return reply.code(409).send({ error: "not_rollbackable", message: "roll back to a run that succeeded" });
    await runs.audit(actorOf(request), "deployment.rollback", run);
    return rollbackTo(request, reply, run);
  });

  // Runs a failed or aborted deploy again with the same launchpad.yaml and images.
  app.post<{ Params: { id: string } }>("/api/v1/deployments/:id/retry", async (request, reply) => {
    const run = await runOr404(request.params.id, reply);
    if (!run) return reply;
    await authorize(request, "project.deploy", { type: "project", id: run.projectId });
    if (!["failed", "aborted", "superseded"].includes(run.state)) {
      return reply.code(409).send({ error: "not_retryable", message: `the run is ${run.state}; retry runs that failed or were aborted` });
    }
    if (!run.spec) return reply.code(409).send({ error: "not_retryable", message: "the run has no stored launchpad.yaml" });
    await runs.audit(actorOf(request), "deployment.retry", run);
    return deps.runDeploy(request, reply, {
      projectId: run.projectId,
      tier: run.environment,
      body: { spec: run.spec, ...(run.images ? { images: run.images } : {}) },
      kind: "retry",
      sourceRunId: run.id,
    });
  });
}
