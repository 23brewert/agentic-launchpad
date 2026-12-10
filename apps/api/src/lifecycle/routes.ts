import { type Action, LifecyclePolicy, renewalDueAt, RenewInput, resolveEnvironment } from "@launchpad/core";
import type { Actor, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { type LifecycleDeps, loadPolicy, renewProject, sweep, verdictFor, wake } from "./service.js";

export interface LifecycleRouteDeps extends LifecycleDeps {
  repo: Repository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const PLATFORM: Resource = { type: "global" };

/** Auto-teardown: the org policy, each project's status, renewals and waking hibernated environments. */
export function registerLifecycleRoutes(app: FastifyInstance, deps: LifecycleRouteDeps): void {
  const { repo, authorize, actorOf } = deps;

  // Readable by everyone signed in, so agents and maintainers know the rules.
  app.get("/api/v1/admin/lifecycle-policy", async () => {
    const { policy, isDefault } = await loadPolicy(deps.settings);
    return { policy, isDefault };
  });

  app.put("/api/v1/admin/lifecycle-policy", async (request, reply) => {
    await authorize(request, "org.manage", PLATFORM);
    const parsed = LifecyclePolicy.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await deps.settings.putSetting(actorOf(request), "lifecycle_policy", parsed.data as unknown as Record<string, unknown>);
    return { policy: parsed.data, isDefault: false };
  });

  app.delete("/api/v1/admin/lifecycle-policy", async (request, reply) => {
    await authorize(request, "org.manage", PLATFORM);
    await deps.settings.deleteSetting(actorOf(request), "lifecycle_policy");
    return reply.code(204).send();
  });

  // Runs one sweep now; the scheduled sweep does the same every LAUNCHPAD_LIFECYCLE_SWEEP_MINUTES.
  app.post("/api/v1/admin/lifecycle/sweep", async (request) => {
    await authorize(request, "org.manage", PLATFORM);
    return { actions: await sweep(deps) };
  });

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/lifecycle", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const { policy } = await loadPolicy(deps.settings);
    const renewal = await deps.lifecycle.lastRenewal(project.id);
    const now = new Date();
    const environments = (await deps.lifecycle.listForProject(project.id)).map((env) => {
      const verdict = verdictFor(policy, env, renewal, now);
      return {
        tier: env.tier,
        environment: env.environment,
        deployed: env.lastFiles !== null,
        state: env.state,
        hibernatedAt: env.hibernatedAt,
        // The date the sweep will hibernate it, once a warning was sent.
        hibernatesOn: env.state === "warning" ? env.warnedFor : null,
        reason: env.reason,
        verdict,
      };
    });
    const due = renewalDueAt(policy, project.createdAt, renewal?.renewedAt);
    return {
      renewal: {
        enabled: policy.renewal.enabled,
        everyDays: policy.renewal.everyDays,
        tiers: policy.renewal.tiers,
        dueAt: due ?? null,
        last: renewal ?? null,
      },
      warnDays: policy.warnDays,
      idle: policy.tiers,
      environments,
    };
  });

  app.post<{ Params: { id: string } }>("/api/v1/projects/:id/renew", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.renew", { type: "project", id: project.id });
    const input = RenewInput.safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ error: "invalid_request", issues: input.error.issues });
    const result = await renewProject(deps, actorOf(request), project.id, input.data.note);
    const { policy } = await loadPolicy(deps.settings);
    return { ...result, nextDueAt: renewalDueAt(policy, project.createdAt, result.renewal.renewedAt) ?? null };
  });

  app.post<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/wake", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    const found = project ? resolveEnvironment(project.environments, request.params.tier) : undefined;
    const tier = found ? ({ success: true, data: found.tier } as const) : ({ success: false } as const);
    if (!project || !tier.success) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.deploy", { type: "project", id: project.id });
    const env = await deps.lifecycle.getEnvironmentById(found!.id);
    if (!env) return reply.code(404).send({ error: "not_found" });
    if (env.state !== "hibernated") return reply.code(409).send({ error: "not_hibernated", message: `${env.environment} is not hibernated` });
    if (!deps.gitops) return reply.code(503).send({ error: "gitops_not_configured", message: "set LAUNCHPAD_GITOPS_REPOSITORY" });
    const commit = await wake(deps, actorOf(request), env, "woken from the portal or API");
    return { commit, tier: tier.data, environment: env.environment };
  });
}
