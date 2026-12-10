import { type Action, environmentNameOf, formatImageRef, parseImageRef, resolveEnvironment } from "@launchpad/core";
import type { Actor, CapacityRepository, ClusterRepository, DeployRepository, GuardrailsRepository, LifecycleRepository, Repository, Resource, SecretStoreRepository, SettingsRepository } from "@launchpad/db";
import { credentialEnvIssues, type EnvironmentStatus, inputsFor, RenderError, type RenderContext, parseSpec, renderEnvironment, renderFleet } from "@launchpad/deploy";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { GitOpsError, type GitOpsWriter } from "./gitops.js";
import { resolvedStoresFor } from "../secrets/routes.js";
import { CapacityOverride, capacityGate } from "../capacity/gate.js";
import { reservationFromObjects } from "../capacity/placement.js";
import type { AgentPolicySource } from "../security/guardrails.js";
import { fleetTargetFor, staleGitRepoPaths } from "./fleet-target.js";

export interface DeployRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  deploys: DeployRepository;
  gitops?: GitOpsWriter;
  /** Allowed catalog images: chart values with the portal's on top. */
  catalogImages?: () => Promise<RenderContext["catalogImages"]>;
  tlsClusterIssuer?: string;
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
  /** Environment inputs and agent approvals. */
  guardrails?: GuardrailsRepository;
  agentPolicy?: AgentPolicySource;
  /** Counts an agent's deploy; returns seconds to wait when over the hourly limit. */
  agentDeployLimit?: (request: FastifyRequest, perHour: number) => number;
  appUrl?: string;
}

/** Runs a deploy request that a person approved for an agent. */
export type DeployRunner = (
  request: FastifyRequest,
  reply: FastifyReply,
  input: { projectId: string; tier: string; body: unknown; approvalId?: string },
) => Promise<FastifyReply>;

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
export function registerDeployRoutes(app: FastifyInstance, deps: DeployRouteDeps): DeployRunner {
  const { repo, clusters, deploys, gitops, authorize, actorOf } = deps;

  const run: DeployRunner = async (request, reply, params) => {
      const project = UUID.test(params.projectId) ? await repo.getProject(params.projectId) : undefined;
      const env = project ? resolveEnvironment(project.environments, params.tier) : undefined;
      const tier = env ? ({ success: true, data: env.tier } as const) : ({ success: false } as const);
      if (!project || !env || !tier.success) return reply.code(404).send({ error: "not_found" });
      // The environment's name (uat, qa-eu): namespaces, GitOps paths, hosts, secrets and admitted images follow it.
      const envName = environmentNameOf(env);
      const input = DeployInput.safeParse(params.body);
      if (!input.success) return reply.code(400).send({ error: "invalid_request", issues: input.error.issues });
      await authorize(request, "project.deploy", { type: "project", id: project.id });
      const viaAgent = request.principal?.via === "agent";
      if (viaAgent && input.data.capacityOverride) {
        return reply.code(403).send({ error: "human_only", message: "Only a person can override a capacity refusal, in the portal." });
      }

      if (!gitops) {
        return reply.code(503).send({ error: "gitops_not_configured", message: "set LAUNCHPAD_GITOPS_REPOSITORY" });
      }
      const cluster = env.clusterId ? await clusters.getCluster(env.clusterId) : undefined;
      if (!cluster) {
        return reply.code(409).send({ error: "not_placed", message: `place ${envName} on a cluster before deploying` });
      }

      const parsed = parseSpec(input.data.spec);
      if (!parsed.ok) return reply.code(400).send({ error: "invalid_spec", issues: parsed.issues });
      const spec = parsed.spec;
      const leaked = credentialEnvIssues(spec);
      if (leaked.length) return reply.code(400).send({ error: "invalid_spec", issues: leaked });

      // Inputs a person must set for this environment before it can deploy.
      const needed = inputsFor(spec, tier.data);
      let inputValues: Record<string, string> = {};
      if (needed.length) {
        if (!deps.guardrails) return reply.code(503).send({ error: "inputs_unavailable", message: "this server cannot store environment inputs" });
        const stored = await deps.guardrails.listInputs(env.id);
        inputValues = Object.fromEntries(stored.filter((r) => r.value !== null).map((r) => [r.name, r.value!]));
        const missingInputs = needed.filter((i) => inputValues[i.name] === undefined);
        if (missingInputs.length) {
          await deps.guardrails.requestInputs(
            env.id,
            missingInputs.map((i) => ({ name: i.name, description: i.description, ...(i.example ? { example: i.example } : {}) })),
          );
          const where = deps.appUrl ? `${deps.appUrl.replace(/\/$/, "")}/projects/${project.id}?inputs=${envName}` : `the project page`;
          return reply.code(409).send({
            error: "inputs_required",
            message: `A person must set ${missingInputs.map((i) => i.name).join(", ")} for ${envName} before it can deploy. Ask the user to fill them in at ${where}, then deploy again.`,
            inputs: missingInputs,
          });
        }
      }

      // Agents: deploys per hour, and tiers that need a person to approve.
      if (viaAgent && deps.agentPolicy) {
        const policy = await deps.agentPolicy.get();
        const wait = deps.agentDeployLimit?.(request, policy.deploysPerHour) ?? 0;
        if (wait > 0) {
          return reply.code(429).header("retry-after", String(wait)).send({ error: "rate_limited", message: `This agent reached ${policy.deploysPerHour} deploys this hour. Try again in ${Math.ceil(wait / 60)} minutes.` });
        }
        if (policy.requireApprovalTiers.includes(tier.data) && !params.approvalId) {
          if (!deps.guardrails) return reply.code(503).send({ error: "approvals_unavailable", message: "this server cannot hold approval requests" });
          const approval = await deps.guardrails.createApproval(actorOf(request), {
            action: "deploy",
            projectId: project.id,
            tier: tier.data,
            ...(request.principal?.clientId ? { clientId: request.principal.clientId } : {}),
            request: { spec: input.data.spec, environment: envName },
            summary: `Deploy ${project.slug} to ${envName}: ${spec.services.map((s) => s.name).join(", ")}`,
            ttlHours: policy.approvalTtlHours,
          });
          const link = deps.appUrl ? `${deps.appUrl.replace(/\/$/, "")}/approvals/${approval.id}` : `/approvals/${approval.id}`;
          return reply.code(202).send({
            approval: { id: approval.id, state: approval.state, expiresAt: approval.expiresAt.toISOString(), url: link },
            message: `Deploys to ${envName} need a person's approval. Ask the user to review it at ${link}.${policy.separateApprover ? " Someone other than the user you act for must approve it." : ""} Check its state with get_approval; once approved, Launchpad runs the deploy itself.`,
          });
        }
      }

      // Only images the gates admitted to this tier can run in it.
      const admitted = await deploys.admittedImages(project.id, tier.data, envName);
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
        // Version tag and digest: the digest is what runs, the tag shows people which release it is.
        images[svc.name] = formatImageRef({ registry: ref.registry, repository: ref.repository, ...(ref.tag ? { tag: ref.tag } : {}), digest: match.digest });
      }
      if (missing.length) {
        return reply.code(409).send({
          error: "images_not_admitted",
          message: `no image admitted to ${envName} for: ${missing.join(", ")}`,
          services: missing,
          fix: `Each service's image repository needs a digest that passed the gates for ${envName}: build and push it, register_image the digest, check get_gate_status, then promote it to ${envName}. Services that share one image repository need it only once.`,
        });
      }

      const ctx: RenderContext = {
        project: project.slug,
        tier: tier.data,
        environment: envName,
        ...(await deploys.ownership(project.teamId, project.costCenterId)),
        images,
        baseDomain: cluster.baseDomain,
        ...(cluster.ingressClassName ? { ingressClassName: cluster.ingressClassName } : {}),
        ...(deps.catalogImages ? { catalogImages: await deps.catalogImages() } : {}),
        ...(deps.tlsClusterIssuer ? { tlsClusterIssuer: deps.tlsClusterIssuer } : {}),
        ...(spec.secrets.length && deps.secretStores
          ? { secretStores: await resolvedStoresFor(deps.secretStores, project, tier.data, deps.secretsNamespace, envName) }
          : {}),
        ...(needed.length ? { inputs: inputValues } : {}),
      };
      let fleet;
      let rendered;
      try {
        rendered = renderEnvironment(spec, ctx);
        fleet = renderFleet(rendered, ctx, fleetTargetFor(cluster, gitops));
      } catch (error) {
        if (error instanceof RenderError) return reply.code(422).send({ error: error.code ?? "render_failed", message: error.message });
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
        `Deploy ${project.slug} to ${envName} on ${cluster.name}`,
        "",
        `Requested by ${actor.id} through Agentic Launchpad.`,
        "",
        ...Object.entries(images).map(([svc, ref]) => `- ${svc}: ${ref}`),
      ].join("\n");
      let commit;
      try {
        commit = await gitops.commit(fleet.files, params.approvalId ? `${message}\n\nApproved request ${params.approvalId} from an AI agent.` : message, {
          remove: staleGitRepoPaths(ctx, cluster, await clusters.listClusters()),
        });
      } catch (error) {
        if (error instanceof GitOpsError) {
          request.log.error(error);
          return reply.code(502).send({ error: error.code, message: error.message });
        }
        throw error;
      }
      // A deploy is activity, and its files are what a wake restores.
      await deps.lifecycle?.recordActive(env.id, fleet.files);
      await deploys.recordDeploy(actor, project.id, {
        tier: tier.data,
        environment: envName,
        cluster: cluster.name,
        commit: commit.sha,
        changed: commit.changed,
        images,
      });
      // What the last report said about the secrets this spec declares. Launchpad
      // never reads secret values, so the cluster confirms them once it syncs.
      const lastReport = (await clusters.statusForProject(project.id)).find((st) => st.environmentId === env.id)?.report as EnvironmentStatus | undefined;
      const secretsWaiting = (lastReport?.secrets ?? []).filter((x) => !x.ready && spec.secrets.some((d) => d.name === x.name)).map((x) => x.name);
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
        ...(secretsWaiting.length
          ? {
              secretsWaiting,
              secretsMessage: `The cluster could not read ${secretsWaiting.join(", ")} from the store at its last report. Put the values in the store; the environment waits for them and the project's alert routes are notified.`,
            }
          : {}),
        ...(params.approvalId ? { approvalId: params.approvalId } : {}),
      });
  };

  app.post<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/deploy", (request, reply) =>
    run(request, reply, { projectId: request.params.id, tier: request.params.tier, body: request.body }),
  );
  return run;
}
