import {
  type Branding,
  CreateCostCenterInput,
  CreateOrgUnitInput,
  CreateProjectInput,
  DEFAULT_BRANDING,
} from "@launchpad/core";
import { type Actor, DomainError, type Repository } from "@launchpad/db";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { type AuthOptions, registerAuth } from "./auth/plugin.js";
import type { z } from "zod";

export interface AppOptions {
  repo: Repository;
  auth: Omit<AuthOptions, "publicPaths">;
  logger?: boolean;
  branding?: Branding;
}

function actorOf(request: FastifyRequest): Actor {
  // The auth hook has already rejected requests without a principal.
  return { type: "user", id: request.principal!.email };
}

const STATUS = { not_found: 404, conflict: 409, invalid: 400 } as const;

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
  return undefined;
}

/**
 * Builds the REST API. Every client (web UI, CLI, MCP server) goes through
 * these routes.
 */
export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { repo } = options;
  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError) {
      return reply.code(STATUS[error.code]).send({ error: error.code, message: error.message });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "internal" });
  });

  await registerAuth(app, { ...options.auth, publicPaths: ["/api/v1/branding"] });

  app.get("/healthz", async () => ({ status: "ok" }));

  // Public: the sign-in page needs the product name and logo before login.
  const branding = options.branding ?? DEFAULT_BRANDING;
  app.get("/api/v1/branding", async () => branding);

  app.get("/api/v1/org-units", async () => ({ items: await repo.listOrgUnits() }));
  app.post("/api/v1/org-units", async (request, reply) => {
    const input = parse(CreateOrgUnitInput, request.body, reply);
    if (!input) return reply;
    return reply.code(201).send(await repo.createOrgUnit(actorOf(request), input));
  });

  app.get("/api/v1/cost-centers", async () => ({ items: await repo.listCostCenters() }));
  app.post("/api/v1/cost-centers", async (request, reply) => {
    const input = parse(CreateCostCenterInput, request.body, reply);
    if (!input) return reply;
    return reply.code(201).send(await repo.createCostCenter(actorOf(request), input));
  });

  app.get("/api/v1/projects", async () => ({ items: await repo.listProjects() }));
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id", async (request, reply) => {
    const project = /^[0-9a-f-]{36}$/i.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    return project;
  });
  app.post("/api/v1/projects", async (request, reply) => {
    const input = parse(CreateProjectInput, request.body, reply);
    if (!input) return reply;
    return reply.code(201).send(await repo.createProject(actorOf(request), input));
  });

  app.get<{ Querystring: { resourceType?: string; resourceId?: string } }>("/api/v1/audit", async (request) => ({
    items: await repo.listAudit(request.query.resourceType, request.query.resourceId),
  }));

  return app;
}
