import { type Action, normalizeRepoUrl, RepoUrl } from "@launchpad/core";
import type { Actor, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { blocksInRequireMode, type RepoAccessChecker } from "./repo-access.js";

export interface SourceRouteDeps {
  repo: Repository;
  sourceCheck?: RepoAccessChecker;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const ChangeRepository = z.object({ repoUrl: RepoUrl }).strict();

/** The reply for a repository the require-mode check refused. */
export function repoNotAccessible(message: string) {
  return {
    error: "repo_not_accessible",
    message,
    fix: "Make the repository readable by Launchpad's source check (install the GitHub App on it, or grant its GitHub, GitLab or Bitbucket token read access), fix the URL, then recheck the project's repository.",
  };
}

/**
 * The project's source repository: change it (people only, since it decides
 * which builds pass the provenance gate) and recheck that Launchpad can read it.
 */
export function registerSourceRoutes(app: FastifyInstance, deps: SourceRouteDeps): void {
  const { repo, sourceCheck, authorize, actorOf } = deps;

  app.get("/api/v1/source-check", async () => ({ mode: sourceCheck?.mode ?? "off" }));

  app.put<{ Params: { id: string } }>("/api/v1/projects/:id/repository", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.repository", { type: "project", id: project.id });
    const parsed = ChangeRepository.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const repoUrl = normalizeRepoUrl(parsed.data.repoUrl);
    // A new URL is a new repository: its id is not compared with the old one.
    const access = sourceCheck ? await sourceCheck.check(repoUrl) : null;
    if (sourceCheck?.mode === "require" && blocksInRequireMode(access, "save")) return reply.code(422).send(repoNotAccessible(access!.message));
    const row = await repo.setProjectRepository(actorOf(request), project.id, repoUrl, access);
    return { repoUrl: row.repoUrl, repoAccess: row.repoAccess };
  });

  app.post<{ Params: { id: string } }>("/api/v1/projects/:id/repo-check", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.deploy", { type: "project", id: project.id });
    if (!sourceCheck) return reply.code(409).send({ error: "source_check_off", message: "Source repository checks are off on this Launchpad (LAUNCHPAD_SOURCE_CHECK=off)." });
    const access = await sourceCheck.check(project.repoUrl, project.repoAccess);
    const row = await repo.setProjectRepository(actorOf(request), project.id, project.repoUrl, access);
    return { repoUrl: row.repoUrl, repoAccess: row.repoAccess, mode: sourceCheck.mode };
  });
}
