import {
  type Action,
  DEFAULT_ENVIRONMENT_CATALOG,
  EnvironmentCatalog,
  type EnvironmentTier,
  chooseEnvironments,
} from "@launchpad/core";
import type { Actor, EnvironmentRow, Repository, Resource, SettingsRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

export interface EnvironmentRouteDeps {
  repo: Repository;
  settings: SettingsRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const PLATFORM: Resource = { type: "global" };

/** The company's environments, or dev, test, stage and prod when none are saved. */
export async function environmentCatalog(settings: SettingsRepository): Promise<{ catalog: EnvironmentCatalog; isDefault: boolean }> {
  const saved = await settings.getSetting("environments");
  const parsed = saved ? EnvironmentCatalog.safeParse(saved.value) : undefined;
  return parsed?.success ? { catalog: parsed.data, isDefault: false } : { catalog: DEFAULT_ENVIRONMENT_CATALOG, isDefault: true };
}

/** A project environment as the API shows it: name and label filled in for rows made before names existed. */
export function describeEnvironment(env: EnvironmentRow, catalog: EnvironmentCatalog): EnvironmentRow & { name: string; label: string } {
  const name = env.name ?? env.tier;
  const def = catalog.environments.find((e) => e.name === name);
  return { ...env, name, label: def?.label ?? name };
}

/**
 * Names projects still use that a new catalog drops or moves to another
 * level. Removing an environment from the catalog would orphan them.
 */
export function catalogConflicts(catalog: EnvironmentCatalog, inUse: { name: string; tier: EnvironmentTier; projects: number }[]): string[] {
  const problems: string[] = [];
  for (const used of inUse) {
    const def = catalog.environments.find((e) => e.name === used.name);
    if (!def) {
      problems.push(`${used.name} is used by ${used.projects} project(s); remove it from them first, or keep it and turn off its default`);
    } else if (def.tier !== used.tier) {
      problems.push(`${used.name} is on the ${used.tier} level in ${used.projects} project(s); it cannot move to ${def.tier}`);
    }
  }
  return problems;
}

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
  return undefined;
}

/** Company environments (admin) and a project's own environments. */
export function registerEnvironmentRoutes(app: FastifyInstance, deps: EnvironmentRouteDeps): void {
  const { repo, settings, authorize, actorOf } = deps;

  async function inUse() {
    return repo.environmentUsage();
  }

  // Readable by every signed-in user and agent: project forms and the MCP server list the choices.
  app.get("/api/v1/environments", async () => {
    const { catalog, isDefault } = await environmentCatalog(settings);
    const saved = await settings.getSetting("environments");
    return {
      ...catalog,
      isDefault,
      inUse: await inUse(),
      updatedBy: saved?.updatedBy ?? null,
      updatedAt: saved?.updatedAt ?? null,
    };
  });

  app.put("/api/v1/admin/environments", async (request, reply) => {
    await authorize(request, "org.manage", PLATFORM);
    const input = parse(EnvironmentCatalog, request.body, reply);
    if (!input) return reply;
    const problems = catalogConflicts(input, await inUse());
    if (problems.length)
      return reply
        .code(409)
        .send({
          error: "environment_in_use",
          message: problems.join("; "),
          problems,
        });
    await settings.putSetting(
      actorOf(request),
      "environments",
      input as unknown as Record<string, unknown>,
    );
    await repo.reorderEnvironments(input.environments.map((e) => e.name));
    return { ...input, isDefault: false };
  });

  app.delete("/api/v1/admin/environments", async (request, reply) => {
    await authorize(request, "org.manage", PLATFORM);
    const problems = catalogConflicts(DEFAULT_ENVIRONMENT_CATALOG, await inUse());
    if (problems.length) return reply.code(409).send({ error: "environment_in_use", message: problems.join("; "), problems });
    await settings.deleteSetting(actorOf(request), "environments");
    await repo.reorderEnvironments(
      DEFAULT_ENVIRONMENT_CATALOG.environments.map((e) => e.name),
    );
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/v1/projects/:id/environments", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.update", { type: "project", id: project.id });
    const input = parse(z.object({ name: z.string().min(1).max(20) }), request.body, reply);
    if (!input) return reply;
    const { catalog } = await environmentCatalog(settings);
    const choice = chooseEnvironments(catalog, [input.name]);
    if (!choice.ok) return reply.code(400).send({ error: "invalid_request", message: choice.message });
    const row = await repo.addEnvironment(actorOf(request), project.id, choice.environments[0]!);
    return reply.code(201).send(describeEnvironment(row, catalog));
  });

  app.delete<{ Params: { id: string; environmentId: string } }>(
    "/api/v1/projects/:id/environments/:environmentId",
    async (request, reply) => {
      const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
      if (!project || !UUID.test(request.params.environmentId)) return reply.code(404).send({ error: "not_found" });
      await authorize(request, "project.update", { type: "project", id: project.id });
      await repo.removeEnvironment(actorOf(request), project.id, request.params.environmentId);
      return reply.code(204).send();
    },
  );
}
