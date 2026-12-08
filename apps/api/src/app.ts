import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { type Branding, CreateProjectInput, DEFAULT_BRANDING, type Project } from "@launchpad/core";

export interface AppOptions {
  logger?: boolean;
  branding?: Branding;
}

/**
 * Builds the REST API. Every client (web UI, CLI, MCP server) goes through
 * these routes. Storage is in memory until the PostgreSQL layer lands.
 */
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  const projects = new Map<string, Project>();

  app.get("/healthz", async () => ({ status: "ok" }));

  // Public: the sign-in page needs the product name and logo before login.
  const branding = options.branding ?? DEFAULT_BRANDING;
  app.get("/api/v1/branding", async () => branding);

  app.get("/api/v1/projects", async () => ({ items: [...projects.values()] }));

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id", async (request, reply) => {
    const project = projects.get(request.params.id);
    if (!project) return reply.code(404).send({ error: "not_found" });
    return project;
  });

  app.post("/api/v1/projects", async (request, reply) => {
    const parsed = CreateProjectInput.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    }
    const project: Project = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...parsed.data,
    };
    projects.set(project.id, project);
    return reply.code(201).send(project);
  });

  return app;
}
