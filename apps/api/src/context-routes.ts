import { type Action, CONTEXT_GUIDANCE, ContextDocumentInput, type ContextDocumentSummary, type ContextScope } from "@launchpad/core";
import type { Actor, ContextRepository, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface ContextRouteDeps {
  repo: Repository;
  context: ContextRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  can(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Company context: documents for agents to follow (design guidelines, security
 * rules, language and style). Anyone signed in reads the company's; org unit
 * and project documents need read access there, or a project they apply to.
 * Writing needs context.manage at the document's scope, and only people may.
 */
export function registerContextRoutes(app: FastifyInstance, deps: ContextRouteDeps): void {
  const { repo, context, authorize, can, actorOf } = deps;

  function parse(body: unknown, reply: FastifyReply): ContextDocumentInput | undefined {
    const parsed = ContextDocumentInput.safeParse(body);
    if (parsed.success) return parsed.data;
    void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    return undefined;
  }

  async function canRead(request: FastifyRequest, scope: ContextScope): Promise<boolean> {
    if (scope.type === "global") return true;
    return (await can(request, "project.read", scope)) || (await can(request, "context.manage", scope));
  }

  /** Readable directly, or because it applies to a project the caller can read. */
  async function readable(request: FastifyRequest, doc: ContextDocumentSummary, projectId: string | undefined): Promise<boolean> {
    if (await canRead(request, doc.scope)) return true;
    if (!projectId || !UUID.test(projectId)) return false;
    if (!(await can(request, "project.read", { type: "project", id: projectId }))) return false;
    return (await context.forProject(projectId)).some((d) => d.id === doc.id);
  }

  async function docOr404(request: FastifyRequest<{ Params: { id: string }; Querystring: { projectId?: string } }>, reply: FastifyReply) {
    const doc = UUID.test(request.params.id) ? await context.get(request.params.id) : undefined;
    if (!doc || !(await readable(request, doc, request.query.projectId))) {
      void reply.code(404).send({ error: "not_found", message: "context document not found" });
      return undefined;
    }
    return doc;
  }

  app.get("/api/v1/context-documents", async (request) => {
    const out: (ContextDocumentSummary & { canManage: boolean })[] = [];
    for (const doc of await context.list()) {
      if (!(await canRead(request, doc.scope))) continue;
      out.push({ ...doc, canManage: await can(request, "context.manage", doc.scope) });
    }
    return { documents: out, guidance: CONTEXT_GUIDANCE };
  });

  app.post("/api/v1/context-documents", async (request, reply) => {
    const input = parse(request.body, reply);
    if (!input) return reply;
    await authorize(request, "context.manage", input.scope);
    return reply.code(201).send(await context.create(actorOf(request), input));
  });

  app.get<{ Params: { id: string }; Querystring: { projectId?: string; version?: string } }>("/api/v1/context-documents/:id", async (request, reply) => {
    const doc = await docOr404(request, reply);
    if (!doc) return reply;
    const canManage = await can(request, "context.manage", doc.scope);
    if (request.query.version !== undefined) {
      const n = Number(request.query.version);
      const old = Number.isInteger(n) && n > 0 ? await context.version(doc.id, n) : undefined;
      if (!old) return reply.code(404).send({ error: "not_found", message: `version ${request.query.version} not found` });
      return { ...doc, ...old, latestVersion: doc.version, canManage };
    }
    return { ...doc, latestVersion: doc.version, canManage };
  });

  app.get<{ Params: { id: string }; Querystring: { projectId?: string } }>("/api/v1/context-documents/:id/versions", async (request, reply) => {
    const doc = await docOr404(request, reply);
    if (!doc) return reply;
    return { id: doc.id, versions: await context.versions(doc.id) };
  });

  app.put<{ Params: { id: string } }>("/api/v1/context-documents/:id", async (request, reply) => {
    const doc = UUID.test(request.params.id) ? await context.get(request.params.id) : undefined;
    if (!doc) return reply.code(404).send({ error: "not_found", message: "context document not found" });
    await authorize(request, "context.manage", doc.scope);
    const input = parse(request.body, reply);
    if (!input) return reply;
    // Moving a document needs the right at its new scope too.
    await authorize(request, "context.manage", input.scope);
    return context.update(actorOf(request), doc.id, input);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/context-documents/:id", async (request, reply) => {
    const doc = UUID.test(request.params.id) ? await context.get(request.params.id) : undefined;
    if (!doc) return reply.code(404).send({ error: "not_found", message: "context document not found" });
    await authorize(request, "context.manage", doc.scope);
    await context.remove(actorOf(request), doc.id);
    return reply.code(204).send();
  });

  /** The company's documents, for agents before they have a project. */
  app.get<{ Querystring: { include?: string } }>("/api/v1/context", async (request) => {
    const docs = await context.forOrgUnit(undefined);
    return withBodies(docs, request.query.include === "body", { scope: "company" });
  });

  /** Every document that applies to a project, broadest first. */
  app.get<{ Params: { id: string }; Querystring: { include?: string } }>("/api/v1/projects/:id/context", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found", message: "project not found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const docs = await context.forProject(project.id);
    return withBodies(docs, request.query.include === "body", { scope: "project", projectId: project.id, project: project.name });
  });

  async function withBodies(docs: ContextDocumentSummary[], include: boolean, extra: Record<string, unknown>) {
    const documents = include ? await Promise.all(docs.map(async (d) => ({ ...d, body: (await context.get(d.id))?.body ?? "" }))) : docs;
    return {
      ...extra,
      guidance: CONTEXT_GUIDANCE,
      required: docs.filter((d) => d.priority === "required").map((d) => ({ id: d.id, title: d.title })),
      documents,
    };
  }
}
