import type { Action } from "@launchpad/core";
import type { Actor, RbacRepository, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

export interface PortalRouteDeps {
  repo: Repository;
  rbac: RbacRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const RenameInput = z.object({ name: z.string().trim().min(1).max(120) });

/** Routes the portal screens need beyond the core resource API. */
export function registerPortalRoutes(app: FastifyInstance, { repo, rbac, authorize, actorOf }: PortalRouteDeps): void {
  // The caller's own bindings, so the portal can show only what they can use.
  app.get("/api/v1/me/bindings", async (request) => {
    const principal = request.principal!;
    return { items: await rbac.bindingsFor({ userId: principal.userId, groups: principal.groups }) };
  });

  app.patch<{ Params: { id: string } }>("/api/v1/org-units/:id", async (request, reply) => {
    const unit = UUID.test(request.params.id) ? await repo.getOrgUnit(request.params.id) : undefined;
    if (!unit) return reply.code(404).send({ error: "not_found" });
    const parsed = RenameInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "org.manage", { type: "org_unit", id: unit.id });
    return repo.renameOrgUnit(actorOf(request), unit.id, parsed.data.name);
  });

  // Who has access to a project, including bindings inherited from above.
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/role-bindings", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    return { items: await rbac.bindingsOn({ type: "project", id: project.id }) };
  });
}
