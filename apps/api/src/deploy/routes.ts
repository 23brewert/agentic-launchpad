import { type Action, EnvironmentTier, formatImageRef, parseImageRef } from "@launchpad/core";
import type { Actor, CapacityRepository, ClusterRepository, DeployRepository, LifecycleRepository, Repository, Resource, SecretStoreRepository, SettingsRepository } from "@launchpad/db";
import { credentialEnvIssues, RenderError, type RenderContext, parseSpec, renderEnvironment, renderFleet } from "@launchpad/deploy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { GitOpsError, type GitOpsWriter } from "./gitops.js";
import { resolvedStoresFor } from "../secrets/routes.js";
import { CapacityOverride, capacityGate } from "../capacity/gate.js";
import { reservationFromObjects } from "../capacity/placement.js";

export interface DeployRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  deploys: DeployRepository;
  gitops?: GitOpsWriter;
  catalogImages?: RenderContext["catalogImages"];
  /** Records what was deployed, so auto-teardown can hibernate and wake it. */
  lifecycle?: LifecycleRepository;
  /** Secret stores the spec's secrets can name. Without it, a spec that declares secrets fails to render. */
  secretStores?: SecretStoreRepository;
  secretsNamespace?: string;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  can?(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean>;
  actorOf(request: FastifyRequest): Actor;
  /** Checks the rendered requests fit on the cluster before committing. */
  capacity?: CapacityRepository;
  settings?: SettingsRepository;
}

const UUID = /^[0-9a-f-]{36}$/i;
const DeployInput = z.object({ spec: z.string().min(1).max(256 * 1024), capacityOverride: CapacityOverride.optional() }).strict();

function repositoryKey(ref: string): string | undefined {
  try {
    const parsed = parseImageRef(ref);
    return `${parsed.registry}/${parsed.repository}`;
  } catch {
    return undefined;
  }
}

/**
 * Deploys one project environment: validates launchpad.yaml, pins each service
 * to the newest image the gates admitted to that tier, renders the manifests
 * and commits them to the Fleet GitOps repository. Fleet applies the commit.
 */
export function registerDeployRoutes(app: FastifyInstance, deps: DeployRouteDeps): void {
  const { repo, clusters, deploys, gitops, authorize, actorOf } = deps;

  app.post<{ Params: { id: string; tier: string } }>(
    "/api/v1/projects/:id/environments/:tier/deploy",
    async (request, reply) => {
      const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
      const tier = EnvironmentTier.safeParse(request.params.tier);
      const env = tier.success ? project?.environments.find((e) => e.tier === tier.data) : undefined;
      if (!project || !env || !tier.success) return reply.code(404).send({ error: "not_found" });
      const input = DeployInput.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: "invalid_request", issues: input.error.issues });
      await authorize(request, "project.deploy", { type: "project", id: project.id });

      if (!gitops) {
        return reply.code(503).send({ error: "gitops_not_configured", message: "set LAUNCHPAD_GITOPS_REPOSITORY" });
      }
      const cluster = env.clusterId ? await clusters.getCluster(env.clusterId) : undefined;
      if (!cluster) {
        return reply.code(409).send({ error: "not_placed", message: `place ${env.tier} on a cluster before deploying` });
      }

      const parsed = parseSpec(input.data.spec);
      if (!parsed.ok) return reply.code(400).send({ error: "invalid_spec", issues: parsed.issues });
      const spec = parsed.spec;
      const leaked = credentialEnvIssues(spec);
      if (leaked.length) return reply.code(400).send({ error: "invalid_spec", issues: leaked });

      // Only images the gates admitted to this tier can run in it.
      const admitted = await deploys.admittedImages(project.id, tier.data);
      const images: Record<string, string> = {};
      const missing: string[] = [];
      for (const svc of spec.services) {
        const key = repositoryKey(svc.image);
        const match = key ? admitted.find((a) => repositoryKey(a.ref) === key) : undefined;
        if (!match) {
          missing.push(svc.name);
          continue;
        }
        const ref = parseImageRef(match.ref);
        images[svc.name] = formatImageRef({ registry: ref.registry, repository: ref.repository, digest: match.digest });
      }
      if (missing.length) {
        return reply.code(409).send({
          error: "images_not_admitted",
          message: `no image admitted to ${tier.data} for: ${missing.join(", ")}`,
          services: missing,
        });
      }

      const ctx: RenderContext = {
        project: project.slug,
        tier: tier.data,
        ...(await deploys.ownership(project.teamId, project.costCenterId)),
        images,
        baseDomain: cluster.baseDomain,
        ...(cluster.ingressClassName ? { ingressClassName: cluster.ingressClassName } : {}),
        ...(deps.catalogImages ? { catalogImages: deps.catalogImages } : {}),
        ...(spec.secrets.length && deps.secretStores
          ? { secretStores: await resolvedStoresFor(deps.secretStores, project, tier.data, deps.secretsNamespace) }
          : {}),
      };
      let fleet;
      let rendered;
      try {
        rendered = renderEnvironment(spec, ctx);
        fleet = renderFleet(rendered, ctx, {
          clusterName: cluster.name,
          repo: gitops.fleetRepoUrl,
          branch: gitops.branch,
          ...(gitops.fleetClientSecretName ? { clientSecretName: gitops.fleetClientSecretName } : {}),
          ...(gitops.fleetWorkspace ? { workspace: gitops.fleetWorkspace } : {}),
        });
      } catch (error) {
        if (error instanceof RenderError) return reply.code(422).send({ error: "render_failed", message: error.message });
        throw error;
      }

      const actor = actorOf(request);
      let capacityFit;
      if (deps.capacity && deps.settings && deps.can) {
        const running = (await clusters.statusForProject(project.id)).some((s) => s.environmentId === env.id && s.clusterName === cluster.name);
        const outcome = await capacityGate(
          { capacity: deps.capacity, clusters, settings: deps.settings, can: deps.can },
          request,
          actor,
          {
            cluster,
            need: reservationFromObjects(rendered.objects),
            environmentId: env.id,
            projectId: project.id,
            tier: tier.data,
            alreadyRunning: running,
            ...(input.data.capacityOverride ? { override: input.data.capacityOverride } : {}),
          },
        );
        if (!outcome.ok) return reply.code(outcome.status).send(outcome.body);
        if (outcome.fit.result !== "fits") capacityFit = outcome.fit;
      }
      const message = [
        `Deploy ${project.slug} to ${tier.data} on ${cluster.name}`,
        "",
        `Requested by ${actor.id} through Agentic Launchpad.`,
        "",
        ...Object.entries(images).map(([svc, ref]) => `- ${svc}: ${ref}`),
      ].join("\n");
      let commit;
      try {
        commit = await gitops.commit(fleet.files, message);
      } catch (error) {
        if (error instanceof GitOpsError) {
          request.log.error(error);
          return reply.code(502).send({ error: "gitops_failed", message: error.message });
        }
        throw error;
      }
      // A deploy is activity, and its files are what a wake restores.
      await deps.lifecycle?.recordActive(env.id, fleet.files);
      await deploys.recordDeploy(actor, project.id, {
        tier: tier.data,
        cluster: cluster.name,
        commit: commit.sha,
        changed: commit.changed,
        images,
      });
      return reply.code(commit.changed ? 201 : 200).send({
        commit,
        cluster: cluster.name,
        namespace: rendered.namespace,
        images,
        urls: rendered.urls,
        files: Object.keys(fleet.files),
        generatedSecrets: rendered.generatedSecrets.map((s) => s.name),
        externalSecrets: spec.secrets.map((s) => s.name),
        ...(capacityFit ? { capacity: capacityFit } : {}),
      });
    },
  );
}
