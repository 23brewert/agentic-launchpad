import {
  type Action,
  type EffectiveUpgradePolicy,
  mergeUpgradePolicy,
  RENOVATE_CONFIG_PATH,
  renderRenovateConfig,
  requiredStatusChecks,
  UpgradePolicyLayer,
} from "@launchpad/core";
import type { Actor, Repository, Resource, UpgradePolicyRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface UpgradePolicyRouteDeps {
  repo: Repository;
  policies: UpgradePolicyRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;

/** The project's effective upgrade policy, with the layers it came from. */
export async function effectiveUpgradePolicy(policies: UpgradePolicyRepository, projectId: string) {
  const layers = await policies.layersForProject(projectId);
  return { ...mergeUpgradePolicy(layers), layers };
}

/** The renovate.json a project repository must carry, as the API and MCP serve it. */
export function renovateConfigResponse(effective: EffectiveUpgradePolicy) {
  const config = renderRenovateConfig(effective.policy);
  return {
    path: RENOVATE_CONFIG_PATH,
    content: `${JSON.stringify(config, null, 2)}\n`,
    config,
    requiredStatusChecks: requiredStatusChecks(effective.policy),
    policy: effective.policy,
    violations: effective.violations,
  };
}

/**
 * Team and project overrides of the company upgrade policy, the effective
 * policy per project, and the Renovate config rendered from it. Overrides use
 * the same permission and tighten-only rule as gate thresholds.
 */
export function registerUpgradePolicyRoutes(app: FastifyInstance, deps: UpgradePolicyRouteDeps): void {
  const { repo, policies, authorize, actorOf } = deps;

  async function projectOr404(id: string, reply: FastifyReply) {
    const project = UUID.test(id) ? await repo.getProject(id) : undefined;
    if (!project) void reply.code(404).send({ error: "not_found", message: "project not found" });
    return project;
  }

  async function teamOr404(id: string, reply: FastifyReply) {
    const unit = UUID.test(id) ? await repo.getOrgUnit(id) : undefined;
    if (!unit) void reply.code(404).send({ error: "not_found", message: "org unit not found" });
    return unit;
  }

  function parseLayer(body: unknown, reply: FastifyReply): UpgradePolicyLayer | undefined {
    const parsed = UpgradePolicyLayer.safeParse(body);
    if (parsed.success) return parsed.data;
    void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    return undefined;
  }

  app.get<{ Params: { id: string } }>("/api/v1/org-units/:id/upgrade-policy", async (request, reply) => {
    const unit = await teamOr404(request.params.id, reply);
    if (!unit) return reply;
    const company = await policies.getCompanyPolicy();
    const row = unit.kind === "team" ? await policies.getLayer({ scope: "team", orgUnitId: unit.id }) : undefined;
    const merged = row ? mergeUpgradePolicy({ company, team: row.layer }) : mergeUpgradePolicy({ company });
    return {
      orgUnitId: unit.id,
      kind: unit.kind,
      company: { policy: company.policy, overridable: company.overridable, isDefault: company.isDefault },
      layer: row?.layer ?? null,
      effective: merged,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  });

  app.put<{ Params: { id: string } }>("/api/v1/org-units/:id/upgrade-policy", async (request, reply) => {
    const unit = await teamOr404(request.params.id, reply);
    if (!unit) return reply;
    await authorize(request, "threshold.manage", { type: "org_unit", id: unit.id });
    if (unit.kind !== "team") {
      return reply.code(400).send({ error: "invalid", message: "set the company policy under Admin, Upgrade policy; overrides go on a team or a project" });
    }
    const layer = parseLayer(request.body, reply);
    if (!layer) return reply;
    const company = await policies.getCompanyPolicy();
    const { violations } = mergeUpgradePolicy({ company, team: layer });
    if (violations.length) return reply.code(400).send({ error: "upgrade_policy_violation", message: violations[0]!.reason, violations });
    await policies.setLayer(actorOf(request), { scope: "team", orgUnitId: unit.id }, layer);
    return { orgUnitId: unit.id, layer, effective: mergeUpgradePolicy({ company, team: layer }) };
  });

  app.delete<{ Params: { id: string } }>("/api/v1/org-units/:id/upgrade-policy", async (request, reply) => {
    const unit = await teamOr404(request.params.id, reply);
    if (!unit) return reply;
    await authorize(request, "threshold.manage", { type: "org_unit", id: unit.id });
    if (unit.kind === "team") await policies.deleteLayer(actorOf(request), { scope: "team", orgUnitId: unit.id });
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/upgrade-policy", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "project.read", { type: "project", id: project.id });
    const own = await policies.getLayer({ scope: "project", projectId: project.id });
    return { ...(await effectiveUpgradePolicy(policies, project.id)), updatedBy: own?.updatedBy ?? null, updatedAt: own?.updatedAt ?? null };
  });

  app.put<{ Params: { id: string } }>("/api/v1/projects/:id/upgrade-policy", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "threshold.manage", { type: "project", id: project.id });
    const layer = parseLayer(request.body, reply);
    if (!layer) return reply;
    const { company, team } = await policies.layersForProject(project.id);
    const { violations } = mergeUpgradePolicy({ company, ...(team && { team }), project: layer });
    // Only this layer's own violations block the save; a stale team layer is reported, not blamed on the project.
    const own = violations.filter((v) => v.level === "project");
    if (own.length) return reply.code(400).send({ error: "upgrade_policy_violation", message: own[0]!.reason, violations: own });
    await policies.setLayer(actorOf(request), { scope: "project", projectId: project.id }, layer);
    return effectiveUpgradePolicy(policies, project.id);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/projects/:id/upgrade-policy", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "threshold.manage", { type: "project", id: project.id });
    await policies.deleteLayer(actorOf(request), { scope: "project", projectId: project.id });
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/renovate-config", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "project.read", { type: "project", id: project.id });
    return renovateConfigResponse(await effectiveUpgradePolicy(policies, project.id));
  });
}
