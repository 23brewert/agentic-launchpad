import { type Action, environmentNameOf, formatImageRef, parseImageRef, resolveEnvironment } from "@launchpad/core";
import type { Actor, CapacityRepository, CostRepository, ClusterRepository, DeployRepository, DeploymentRunRepository, GuardrailsRepository, LifecycleRepository, RegistryCredentialRepository, Repository, Resource, SecretStoreRepository, SettingsRepository } from "@launchpad/db";
import { estimateMonthlyCost } from "@launchpad/core";
import { credentialEnvIssues, type EnvironmentStatus, imageSlots, type IngressTls, ingressClassProblem, inputsFor, missingApis, type ReportedIngressClass, RenderError, type RenderContext, parseSpec, renderEnvironment, renderFleet } from "@launchpad/deploy";
import { effectiveTls, renderTls } from "./tls.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { GitOpsError, type GitOpsWriter } from "./gitops.js";
import { RegistryCredentialError, resolvedRegistryCredentialsFor, resolvedStoresFor } from "../secrets/routes.js";
import { CapacityOverride, capacityGate } from "../capacity/gate.js";
import { BudgetOverride, budgetGate, costRates } from "../costs/budget-gate.js";
import { reservationFromObjects } from "../capacity/placement.js";
import { sharedDatabaseProblems } from "./shared-db.js";
import type { AgentPolicySource } from "../security/guardrails.js";
import { fleetTargetFor, staleGitRepoPaths } from "./fleet-target.js";
import { blocksInRequireMode, type RepoAccessChecker } from "../source/repo-access.js";
import { repoNotAccessible } from "../source/routes.js";

export interface DeployRouteDeps {
  repo: Repository;
  clusters: ClusterRepository;
  deploys: DeployRepository;
  gitops?: GitOpsWriter;
  /** Allowed catalog images: chart values with the portal's on top. */
  catalogImages?: () => Promise<RenderContext["catalogImages"]>;
  /** Install-wide HTTPS default; a cluster's own setting wins. */
  tls?: IngressTls;
  /** Records what was deployed, so auto-teardown can hibernate and wake it. */
  lifecycle?: LifecycleRepository;
  /** Secret stores the spec's secrets can name. Without it, a spec that declares secrets fails to render. */
  secretStores?: SecretStoreRepository;
  secretsNamespace?: string;
  /** Private registry credentials; services whose image one covers get a pull secret. */
  registryCredentials?: RegistryCredentialRepository;
  /** Spend data for hard-capped budgets. Without it, deploys are estimated but never refused for cost. */
  budgets?: { costs: CostRepository; currency: string; now?: () => Date };
  /** In require mode, a project whose repository Launchpad could not read does not deploy. */
  sourceCheck?: RepoAccessChecker;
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
  /** Deployment runs: each deploy's steps, for the queue and project pages. */
  runs?: DeploymentRunRepository;
}

/** Runs a deploy request that a person approved for an agent. */
export type DeployRunner = (
  request: FastifyRequest,
  reply: FastifyReply,
  input: {
    projectId: string;
    tier: string;
    body: unknown;
    approvalId?: string;
    /** retry or rollback, with the run it repeats. */
    kind?: "deploy" | "retry" | "rollback";
    sourceRunId?: string;
  },
) => Promise<FastifyReply>;

/** The steps every run shows, in order. */
export const RUN_STEPS = ["validate", "inputs", "approval", "images", "render", "capacity", "commit", "sync", "rollout"] as const;

const UUID = /^[0-9a-f-]{36}$/i;
const DeployInput = z
  .object({
    spec: z.string().min(1).max(256 * 1024),
    capacityOverride: CapacityOverride.optional(),
    /** A person going over a hard-capped budget, with why. Agents cannot. */
    budgetOverride: BudgetOverride.optional(),
    /** Exact images per service, for a retry or rollback. Each must still be admitted to the environment. */
    images: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();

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

  const runs = deps.runs;

  const run: DeployRunner = async (request, reply, params) => {
    const tracked: { id?: string } = {};
    let payload: unknown;
    const send = reply.send.bind(reply);
    reply.send = ((body?: unknown) => {
      payload = body;
      return send(body);
    }) as typeof reply.send;
    try {
      const result = await deploy(request, reply, params, tracked);
      if (runs && tracked.id) {
        const body = (payload ?? {}) as { error?: string; message?: string; approval?: { id: string } };
        if (reply.statusCode === 202 && body.approval) {
          await runs.patch(tracked.id, { state: "waiting_approval", approvalId: body.approval.id });
          await runs.setStep(tracked.id, "approval", "running", "waiting for a person to approve");
        } else if (reply.statusCode >= 400) {
          await runs.finish(tracked.id, "failed", { error: body.message ?? body.error ?? `HTTP ${reply.statusCode}` });
        }
      }
      return result;
    } catch (error) {
      if (runs && tracked.id) await runs.finish(tracked.id, "failed", { error: (error as Error).message });
      throw error;
    } finally {
      reply.send = send as typeof reply.send;
    }
  };

  const deploy = async (
    request: FastifyRequest,
    reply: FastifyReply,
    params: Parameters<DeployRunner>[2],
    tracked: { id?: string },
  ): Promise<FastifyReply> => {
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
      const step = async (name: (typeof RUN_STEPS)[number], message?: string) => {
        if (runs && tracked.id) await runs.step(tracked.id, name, message);
      };
      const skip = async (name: (typeof RUN_STEPS)[number], message?: string) => {
        if (runs && tracked.id) await runs.setStep(tracked.id, name, "skipped", message);
      };
      if (runs) {
        const resumed = params.approvalId ? await runs.byApproval(params.approvalId) : undefined;
        if (resumed) {
          tracked.id = resumed.id;
          await runs.patch(resumed.id, { state: "running" });
          await runs.setStep(resumed.id, "approval", "done", `approved, request ${params.approvalId}`);
        } else {
          tracked.id = (
            await runs.create({
              projectId: project.id,
              environmentId: env.id,
              environment: envName,
              tier: tier.data,
              clusterName: env.clusterId,
              actor: actorOf(request),
              kind: params.kind ?? "deploy",
              ...(params.sourceRunId ? { sourceRunId: params.sourceRunId } : {}),
              spec: input.data.spec,
              steps: [...RUN_STEPS],
            })
          ).id;
          await runs.patch(tracked.id, { namespace: env.namespace });
        }
        await step("validate");
      }
      if (viaAgent && input.data.capacityOverride) {
        return reply.code(403).send({ error: "human_only", message: "Only a person can override a capacity refusal, in the portal." });
      }

      if (deps.sourceCheck?.mode === "require" && blocksInRequireMode(project.repoAccess, "deploy")) {
        return reply.code(409).send(repoNotAccessible(project.repoAccess!.message));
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
      const missingTraits = (spec.placement?.requires ?? []).filter((t) => !(cluster.traits ?? []).includes(t));
      if (missingTraits.length) {
        return reply.code(409).send({
          error: "cluster_traits_missing",
          message: `${cluster.name} lacks ${missingTraits.join(", ")}, which launchpad.yaml placement.requires asks for`,
          cluster: cluster.name,
          missingTraits,
          traits: cluster.traits ?? [],
          fix: "Run check_placement to find a cluster with these traits, and ask a person to move the environment there, or a platform admin to add the traits if the cluster really has them.",
        });
      }
      const sharing = await sharedDatabaseProblems({ repo, ...(runs ? { runs } : {}) }, spec, project.slug, envName, cluster.name);
      if (sharing.length) {
        return reply.code(409).send({
          error: "dependency_not_shared",
          message: sharing.map((p) => `${p.dependency}: ${p.message}`).join("; "),
          problems: sharing,
          fix: "The project that owns the database lists this project under the dependency's shareWith and deploys the same environment first, on the same cluster.",
        });
      }

      // Inputs a person must set for this environment before it can deploy.
      await step("inputs");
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
      if (!params.approvalId) await skip("approval", "not needed");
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
      await step("images");
      const admitted = await deploys.admittedImages(project.id, tier.data, envName);
      const images: Record<string, string> = {};
      const missing: string[] = [];
      const pinned = input.data.images ?? {};
      // Services, their sidecars and init containers, and jobs: every image must have passed the gates.
      for (const slot of imageSlots(spec)) {
        const key = repositoryKey(slot.image);
        const wanted = pinned[slot.key] ? /@(sha256:[0-9a-f]{64})$/.exec(pinned[slot.key]!)?.[1] : undefined;
        const match = key
          ? admitted.find((a) => repositoryKey(a.ref) === key && (!pinned[slot.key] || a.digest === wanted))
          : undefined;
        if (!match) {
          missing.push(slot.key);
          continue;
        }
        const ref = parseImageRef(match.ref);
        // Version tag and digest: the digest is what runs, the tag shows people which release it is.
        images[slot.key] = formatImageRef({ registry: ref.registry, repository: ref.repository, ...(ref.tag ? { tag: ref.tag } : {}), digest: match.digest });
      }
      if (missing.length) {
        return reply.code(409).send({
          error: "images_not_admitted",
          message: `no image admitted to ${envName} for: ${missing.join(", ")}`,
          services: missing,
          fix: `Each image repository (services, sidecars, init containers and jobs) needs a digest that passed the gates for ${envName}: build and push it, register_image the digest, check get_gate_status, then promote it to ${envName}. Containers that share one image repository need it only once.`,
        });
      }

      const tls = renderTls(effectiveTls(cluster.tls, deps.tls));
      let registryCredentials: RenderContext["registryCredentials"] = [];
      if (deps.registryCredentials && deps.secretStores) {
        try {
          registryCredentials = await resolvedRegistryCredentialsFor(
            deps.registryCredentials,
            deps.secretStores,
            project,
            tier.data,
            Object.values(images),
            deps.secretsNamespace,
            envName,
          );
        } catch (error) {
          if (!(error instanceof RegistryCredentialError)) throw error;
          return reply.code(409).send({
            error: "registry_credential_unavailable",
            message: error.message,
            credential: error.credential,
            fix: "An admin assigns the secret store to this project's team or company and enables it for this environment, or moves the registry credential to a store the project can use.",
          });
        }
      }
      const ctx: RenderContext = {
        project: project.slug,
        tier: tier.data,
        environment: envName,
        ...(await deploys.ownership(project.teamId, project.costCenterId)),
        images,
        baseDomain: cluster.baseDomain,
        ...(cluster.ingressClassName ? { ingressClassName: cluster.ingressClassName } : {}),
        ...(cluster.ingressNamespaces?.length ? { ingressControllerNamespaces: cluster.ingressNamespaces } : {}),
        ...(cluster.monitoringNamespaces?.length ? { monitoringNamespaces: cluster.monitoringNamespaces } : {}),
        ...(cluster.loadBalancers ? { loadBalancers: true } : {}),
        ...(deps.catalogImages ? { catalogImages: await deps.catalogImages() } : {}),
        ...(tls ? { tls } : {}),
        ...(spec.secrets.length && deps.secretStores
          ? { secretStores: await resolvedStoresFor(deps.secretStores, project, tier.data, deps.secretsNamespace, envName) }
          : {}),
        ...(registryCredentials.length ? { registryCredentials } : {}),
        ...(needed.length ? { inputs: inputValues } : {}),
      };
      await step("render");
      let fleet;
      let rendered;
      try {
        rendered = renderEnvironment(spec, ctx);
        fleet = renderFleet(rendered, ctx, fleetTargetFor(cluster, gitops));
      } catch (error) {
        if (error instanceof RenderError) return reply.code(422).send({ error: error.code ?? "render_failed", message: error.message });
        throw error;
      }

      // The operators behind catalog dependencies and secrets must be on the
      // cluster, or Fleet applies the bundle and the pods never come up.
      if (deps.capacity) {
        const components = (await deps.capacity.getCapacity(cluster.name))?.components as { apis?: string[]; ingressClasses?: ReportedIngressClass[] } | null | undefined;
        const served = components?.apis;
        const classProblem = ingressClassProblem(cluster.ingressClassName, components?.ingressClasses, rendered.objects);
        if (classProblem) {
          return reply.code(409).send({
            error: "ingress_class_missing",
            message: `${cluster.name}: ${classProblem}. The app would deploy but never be reachable.`,
            cluster: cluster.name,
            ingressClass: cluster.ingressClassName,
            available: components?.ingressClasses,
            fix: "A platform admin sets the cluster's ingress class to one it has (Admin > Clusters > Network), then you deploy again.",
          });
        }
        const missing = missingApis(rendered.objects, served);
        if (missing?.length) {
          return reply.code(409).send({
            error: "operators_missing",
            message: `${cluster.name} does not serve ${missing.map((m) => `${m.apiVersion} (${m.kinds.join(", ")})`).join(", ")}; install ${missing.map((m) => m.operator?.name ?? m.apiVersion).join(", ")} on it first`,
            cluster: cluster.name,
            missing: missing.map((m) => ({
              apiVersion: m.apiVersion,
              kinds: m.kinds,
              ...(m.operator ? { operator: m.operator.name, usedFor: m.operator.usedFor, install: m.operator.install } : {}),
            })),
            fix: "A cluster admin installs the operator (commands under install, also on the cluster's Components tab), waits for the next agent report (5 minutes), then deploys again.",
          });
        }
      }

      const actor = actorOf(request);
      await step("capacity");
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
      // What this environment will cost a month at its requests, and whether
      // the increase breaks a hard-capped budget.
      const costEstimate = estimateMonthlyCost(rendered.objects, await costRates(deps.settings));
      const previousMonthly = env.estimatedMonthlyCost ?? 0;
      let budgetOverridden = false;
      if (deps.budgets) {
        const centers = await repo.listCostCenters();
        const gate = await budgetGate(
          {
            repo,
            costs: deps.budgets.costs,
            now: deps.budgets.now ?? (() => new Date()),
            canManage: async (b) => {
              if (!deps.can) return false;
              const resource: Resource =
                b.scopeType === "project"
                  ? { type: "project", id: b.scopeId }
                  : { type: "org_unit", id: b.scopeType === "org_unit" ? b.scopeId : (centers.find((c) => c.id === b.scopeId)?.ownerUnitId ?? "") };
              return deps.can(request, "budget.manage", resource);
            },
          },
          actor,
          {
            project,
            environment: envName,
            estimate: costEstimate,
            previousMonthly,
            currency: deps.budgets.currency,
            viaAgent,
            ...(input.data.budgetOverride ? { override: input.data.budgetOverride } : {}),
          },
        );
        if (!gate.ok) return reply.code(gate.status).send(gate.body);
        budgetOverridden = gate.overridden;
      }
      const message = [
        `Deploy ${project.slug} to ${envName} on ${cluster.name}`,
        "",
        `Requested by ${actor.id} through Agentic Launchpad.`,
        "",
        ...Object.entries(images).map(([svc, ref]) => `- ${svc}: ${ref}`),
      ].join("\n");
      await step("commit");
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
      if (runs && tracked.id) {
        await runs.setStep(
          tracked.id,
          "commit",
          "done",
          commit.changed ? `commit ${commit.sha.slice(0, 7)}` : `no change: the repository already had these files at ${commit.sha.slice(0, 7)}`,
        );
        await runs.patch(tracked.id, { state: "rolling_out", images, commitSha: commit.sha, commitChanged: commit.changed, clusterName: cluster.name, namespace: rendered.namespace });
        await runs.setStep(tracked.id, "sync", "running", `waiting for Fleet on ${cluster.name} to apply it`);
        await runs.supersede(env.id, tracked.id);
      }
      await deps.budgets?.costs.setEnvironmentEstimate(env.id, costEstimate.monthly);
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
        applied: "pending",
        appliedMessage:
          "Committed to the GitOps repository. Fleet applies it on its next poll; get_environments shows gitops.state (synced, pending, error or missing) and the rollout.",
        generatedSecrets: rendered.generatedSecrets.map((s) => s.name),
        externalSecrets: spec.secrets.map((s) => s.name),
        ...(capacityFit ? { capacity: capacityFit } : {}),
        costEstimate: { ...costEstimate, previousMonthly, ...(deps.budgets ? { currency: deps.budgets.currency } : {}), ...(budgetOverridden ? { budgetOverridden } : {}) },
        ...(secretsWaiting.length
          ? {
              secretsWaiting,
              secretsMessage: `The cluster could not read ${secretsWaiting.join(", ")} from the store at its last report. Put the values in the store; the environment waits for them and the project's alert routes are notified.`,
            }
          : {}),
        ...(params.approvalId ? { approvalId: params.approvalId } : {}),
        ...(tracked.id ? { runId: tracked.id } : {}),
        ...(commit.changed
          ? {}
          : {
              unchanged: true,
              note:
                "Nothing changed in the GitOps repository, so Fleet has nothing new to apply. If the cluster does not run this " +
                "yet, Fleet is not picking up the repository: check the cluster's Fleet tab in the portal (root GitRepo, repository " +
                "and path), then watch the run with get_deployment.",
            }),
      });
  };

  // What a spec would cost a month in an environment, without deploying it.
  app.post<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/estimate", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    const env = project ? resolveEnvironment(project.environments, request.params.tier) : undefined;
    if (!project || !env) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const body = z.object({ spec: z.string().min(1).max(256 * 1024) }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: body.error.issues });
    const parsed = parseSpec(body.data.spec);
    if (!parsed.ok) return reply.code(400).send({ error: "invalid_spec", issues: parsed.issues });
    const envName = environmentNameOf(env);
    const placeholder = "sha256:" + "0".repeat(64);
    let rendered;
    try {
      rendered = renderEnvironment(parsed.spec, {
        project: project.slug,
        tier: env.tier,
        environment: envName,
        images: Object.fromEntries(imageSlots(parsed.spec).map((s) => [s.key, `${s.image.split("@")[0]}@${placeholder}`])),
        baseDomain: "estimate.invalid",
        // Placement settings do not change the price: render as if the cluster allowed every shape.
        ingressClassName: "traefik",
        loadBalancers: true,
        ...(deps.catalogImages ? { catalogImages: await deps.catalogImages() } : {}),
        // Inputs and secrets do not change the price; render without their values.
        inputs: Object.fromEntries(parsed.spec.inputs.map((i) => [i.name, ""])),
        secretStores: Object.fromEntries(parsed.spec.secrets.map((s) => [s.store, { provider: {}, keyPrefix: "", refreshInterval: "1h" }])),
      });
    } catch (error) {
      if (error instanceof RenderError) return reply.code(422).send({ error: error.code ?? "render_failed", message: error.message });
      throw error;
    }
    const estimate = estimateMonthlyCost(rendered.objects, await costRates(deps.settings));
    return {
      environment: envName,
      ...estimate,
      previousMonthly: env.estimatedMonthlyCost ?? null,
      ...(deps.budgets ? { currency: deps.budgets.currency } : {}),
      basis: "Resource requests, replicas and storage times the company's rates, for a full month. Actual spend comes from OpenCost.",
    };
  });

  app.post<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/deploy", (request, reply) =>
    run(request, reply, { projectId: request.params.id, tier: request.params.tier, body: request.body }),
  );
  return run;
}
