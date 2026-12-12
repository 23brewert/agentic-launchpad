import type { SigningTrust } from "./deploy/config.js";
import {
  type Action,
  type Branding,
  CreateCostCenterInput,
  CreateRoleBindingInput,
  CreateOrgUnitInput,
  CreateProjectInput,
  chooseEnvironments,
  normalizeRepoUrl,
  DEFAULT_BRANDING,
  HUMAN_ONLY_ACTIONS,
  LAUNCHPAD_VERSION,
} from "@launchpad/core";
import {
  type Actor,
  type AgentRequestRepository,
  type DeploymentRunRepository,
  type AuditRepository,
  type CapacityRepository,
  type ClusterRepository,
  type DeployRepository,
  DomainError,
  type GatesRepository,
  type GuardrailsRepository,
  type LifecycleRepository,
  type RegistryCredentialRepository,
  type ScimRepository,
  type SecretStoreRepository,
  type ContextRepository,
  type OAuthRepository,
  type RbacRepository,
  type Repository,
  type Resource,
  type SettingsRepository,
  type UpgradePolicyRepository,
} from "@launchpad/db";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { type AuthOptions, registerAuth } from "./auth/plugin.js";
import { registerGateRoutes } from "./gates/routes.js";
import { runtimeStatusSource } from "./gates/runtime.js";
import { createGateService } from "./gates/service.js";
import { canonicalResource, registerOAuthServer } from "./oauth/server.js";
import { registerPortalRoutes } from "./portal-routes.js";
import { registerComplianceRoutes } from "./compliance-routes.js";
import { AGENT_STATUS_PATH, registerClusterRoutes } from "./routes/clusters.js";
import { AGENT_WORK_PATH, registerLogsRoutes } from "./logs-routes.js";
import { registerRolloutRoutes } from "./rollout-routes.js";
import { registerAgentUpgradeRoutes } from "./agent-upgrade-routes.js";
import { registerRunRoutes } from "./deploy/runs-routes.js";
import { registerCapacityRoutes } from "./capacity/routes.js";
import type { SecretKeyCheck, Sender } from "./capacity/channels.js";
import type { GitOpsWriter } from "./deploy/gitops.js";
import { registerDeployRoutes } from "./deploy/routes.js";
import { registerLifecycleRoutes } from "./lifecycle/routes.js";
import { registerSecretRoutes } from "./secrets/routes.js";
import { blocksInRequireMode, type RepoAccessChecker } from "./source/repo-access.js";
import { registerSourceRoutes, repoNotAccessible } from "./source/routes.js";
import { registerScimRoutes } from "./scim/routes.js";
import { registerContextRoutes } from "./context-routes.js";
import type { IngressTls, RenderContext } from "@launchpad/deploy";
import { describeEnvironment, environmentCatalog, registerEnvironmentRoutes } from "./environments-routes.js";
import { effectiveBranding, registerSettingsRoutes } from "./settings-routes.js";
import { catalogImageSource, registerCatalogImageRoutes } from "./catalog-images.js";
import type { z } from "zod";
import { type CostOptions, registerCostRoutes } from "./costs/routes.js";
import { agentPolicySource, deployLimiter, registerAgentGuard } from "./security/guardrails.js";
import { registerHardening } from "./security/hardening.js";
import { registerSecurityRoutes } from "./security/routes.js";
import { effectiveUpgradePolicy, registerUpgradePolicyRoutes, renovateConfigResponse } from "./upgrade-policy-routes.js";

export interface AppOptions {
  /** Tag of the image this API runs from (LAUNCHPAD_IMAGE_VERSION); for tests. */
  imageVersion?: string;
  repo: Repository;
  rbac: RbacRepository;
  clusters: ClusterRepository;
  deploys: DeployRepository;
  /** Where deploys are committed for Fleet. Deploys answer 503 when unset. */
  gitops?: GitOpsWriter;
  /** Allowed catalog images by kind and version, from LAUNCHPAD_CATALOG_IMAGES. */
  catalogImages?: RenderContext["catalogImages"];
  /** cert-manager ClusterIssuer for environment ingresses. Superseded by tls; kept for embedders. */
  tlsClusterIssuer?: string;
  /** Install-wide HTTPS default for clusters without their own setting (LAUNCHPAD_TLS_*). */
  tls?: IngressTls;
  /** Signers the gate worker trusts (LAUNCHPAD_SIGNING_TRUST), shown in get_policy. */
  signingTrust?: SigningTrust[];
  settings: SettingsRepository;
  auth: Omit<AuthOptions, "publicPaths" | "oauthRepo" | "mcpResource">;
  oauthRepo: OAuthRepository;
  /** Accept https client_id URLs (Client ID Metadata Documents). Default true. */
  oauthMetadataDocuments?: boolean;
  /** Used to fetch client metadata documents; tests pass a stub. */
  fetch?: typeof fetch;
  logger?: boolean;
  /** Fastify trustProxy: true, a hop count, or trusted addresses/CIDRs. Set it behind an ingress so rate limits see real clients. */
  trustProxy?: boolean | number | string;
  branding?: Branding;
  /** Public URL agents use to reach the MCP server. Defaults to /mcp on the app URL. */
  mcpUrl?: string;
  /** Image gates: registration, results, promotions, waivers, thresholds and the base image allowlist. */
  gates?: GatesRepository;
  /** Evidence older than this is collected again before a promotion. Default 24 hours. */
  evidenceMaxAgeHours?: number;
  /** Auto-teardown state. The routes are left out when unset. */
  lifecycle?: LifecycleRepository;
  /** Posts auto-teardown warnings, for example to a chat incoming webhook. */
  notify?: (text: string) => Promise<void>;
  /** Spend and budgets from OpenCost. The routes are left out when unset. */
  costs?: CostOptions;
  /** Team and project upgrade policy overrides; the routes, Renovate config and compromised-package gate need it. */
  upgradePolicies?: UpgradePolicyRepository;
  /** Secret stores (External Secrets Operator). The routes are left out when unset. */
  secretStores?: SecretStoreRepository;
  /** Namespace the External Secrets Operator runs in on every cluster. Default external-secrets. */
  secretsNamespace?: string;
  /** Private registry credentials kept in secret stores. Needs secretStores; the routes are left out when unset. */
  registryCredentials?: RegistryCredentialRepository;
  /** SCIM 2.0 users, groups and tokens. The routes are left out when unset. */
  scim?: ScimRepository;
  /** Checks that Launchpad can read each project's source repository. Off when unset. */
  sourceCheck?: RepoAccessChecker;
  /** Company context documents for agents. The routes are left out when unset. */
  context?: ContextRepository;
  /** Cluster capacity, component health, alerts and placement checks. The routes are left out when unset. */
  capacity?: CapacityRepository;
  /** Delivers alerts to notification channels; needed for channel test sends. */
  alertSender?: Sender;
  /** Checks a notification channel's secret keys exist in the mounted channel secrets before it is saved. */
  channelSecretKeyExists?: SecretKeyCheck;
  /** Audit export, chain check, and a record of every agent call. */
  audit?: AuditRepository;
  /** Agent approvals, the agent policy and environment inputs. Needs audit too. */
  guardrails?: GuardrailsRepository;
  /** Deployment runs and the queue. The run routes are left out when unset. */
  runs?: DeploymentRunRepository;
  /** Work for cluster agents, such as reading logs. The log routes are left out when unset. */
  agentRequests?: AgentRequestRepository;
  /** Test hook: how often rollout actions check for the agent's answer. */
  rolloutPollMs?: number;
  /** LAUNCHPAD_AGENT_IMAGE_REPOSITORY: where cluster agents pull upgrades from. */
  agentImageRepository?: string;
  /** API requests per minute per user (or address before sign-in). 0 turns it off. Default 600. */
  rateLimitPerMinute?: number;
}

/** The effective upgrade policy per project, for the gate service. */
export function upgradePolicySource(policies: UpgradePolicyRepository) {
  return async (projectId: string) => (await effectiveUpgradePolicy(policies, projectId)).policy;
}

function actorOf(request: FastifyRequest): Actor {
  // The auth hook has already rejected requests without a principal.
  const p = request.principal!;
  return { type: p.via === "agent" ? "agent" : "user", id: p.email };
}

const STATUS = { not_found: 404, conflict: 409, invalid: 400, forbidden: 403 } as const;

class ForbiddenError extends Error {}
class HumanOnlyError extends Error {}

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
  const { repo, rbac } = options;
  const installTls: IngressTls | undefined =
    options.tls ?? (options.tlsClusterIssuer ? { issuer: options.tlsClusterIssuer, issuerKind: "ClusterIssuer", redirect: false } : undefined);

  /** Checks the signed-in user's roles; denials are audited and return 403. */
  async function authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void> {
    const principal = request.principal!;
    // Some actions need a person even when the user's roles allow them.
    if (principal.via === "agent" && HUMAN_ONLY_ACTIONS.includes(action)) {
      await rbac.auditDenied(actorOf(request), action, resource);
      throw new HumanOnlyError(action);
    }
    if (await rbac.can({ userId: principal.userId, groups: principal.groups }, action, resource)) return;
    await rbac.auditDenied(actorOf(request), action, resource);
    throw new ForbiddenError(action);
  }
  async function can(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean> {
    const principal = request.principal!;
    return rbac.can({ userId: principal.userId, groups: principal.groups }, action, resource);
  }
  const hops = options.trustProxy;
  const app = Fastify({
    logger: options.logger ?? false,
    // A hop count trusts that many proxies in front of the API.
    trustProxy: typeof hops === "number" ? (_address: string, hop: number) => hop < hops : (hops ?? false),
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HumanOnlyError) {
      return reply.code(403).send({
        error: "human_only",
        action: error.message,
        message: `Only a person can do ${error.message}, in the portal. Ask the user to do it there.`,
      });
    }
    if (error instanceof ForbiddenError) {
      return reply.code(403).send({ error: "forbidden", action: error.message });
    }
    if (error instanceof DomainError) {
      return reply.code(STATUS[error.code]).send({ error: error.code, message: error.message });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "internal" });
  });

  const mcpUrl = options.mcpUrl ?? new URL("/mcp", options.auth.appUrl).href;
  const mcpResource = canonicalResource(mcpUrl);
  if (!mcpResource) throw new Error("LAUNCHPAD_MCP_URL must be an absolute URL");

  await registerAuth(app, {
    ...options.auth,
    oauthRepo: options.oauthRepo,
    mcpResource,
    publicPaths: ["/api/v1/branding"],
    publicPatterns: [AGENT_STATUS_PATH, AGENT_WORK_PATH],
  });
  registerHardening(app, {
    appUrl: options.auth.appUrl,
    hsts: options.auth.cookieSecure,
    ratePerMinute: options.rateLimitPerMinute ?? 600,
  });
  const agentPolicy = agentPolicySource(options.settings);
  if (options.audit) registerAgentGuard(app, { policy: agentPolicy, audit: options.audit });
  await registerOAuthServer(app, {
    oauthRepo: options.oauthRepo,
    authRepo: options.auth.authRepo,
    sealer: options.auth.sealer,
    issuer: options.auth.appUrl,
    mcpUrl,
    metadataDocuments: options.oauthMetadataDocuments ?? true,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // Public: the sign-in page needs the product name and logo before login.
  const branding = options.branding ?? DEFAULT_BRANDING;
  app.get("/api/v1/branding", async () => effectiveBranding(options.settings, branding));

  // Signed-in users only: the release this server runs and its image tag, so
  // the cluster wizard pins the matching agent version.
  app.get("/api/v1/version", async () => ({
    version: LAUNCHPAD_VERSION,
    imageVersion: options.imageVersion ?? process.env.LAUNCHPAD_IMAGE_VERSION ?? null,
  }));

  // Signed-in users only: what the "Connect an agent" page needs to fill in client configs.
  app.get("/api/v1/connect", async () => ({ mcpUrl: mcpResource, serverName: "launchpad", oauth: true }));

  app.get("/api/v1/org-units", async () => ({ items: await repo.listOrgUnits() }));
  app.post("/api/v1/org-units", async (request, reply) => {
    const input = parse(CreateOrgUnitInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "org.manage", input.parentId ? { type: "org_unit", id: input.parentId } : { type: "global" });
    return reply.code(201).send(await repo.createOrgUnit(actorOf(request), input));
  });

  app.get("/api/v1/cost-centers", async () => ({ items: await repo.listCostCenters() }));
  app.post("/api/v1/cost-centers", async (request, reply) => {
    const input = parse(CreateCostCenterInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "cost_center.manage", { type: "org_unit", id: input.ownerUnitId });
    return reply.code(201).send(await repo.createCostCenter(actorOf(request), input));
  });

  app.get("/api/v1/projects", async (request) => {
    const principal = request.principal!;
    const readable = await rbac.readableProjects({ userId: principal.userId, groups: principal.groups });
    return { items: await repo.listProjects(readable) };
  });
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id", async (request, reply) => {
    const id = request.params.id;
    const project = /^[0-9a-f-]{36}$/i.test(id) ? await repo.getProject(id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id });
    const { catalog } = await environmentCatalog(options.settings);
    return { ...project, environments: project.environments.map((e) => describeEnvironment(e, catalog)) };
  });
  app.post("/api/v1/projects", async (request, reply) => {
    const input = parse(CreateProjectInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "project.create", { type: "org_unit", id: input.teamId });
    const { catalog } = await environmentCatalog(options.settings);
    const choice = chooseEnvironments(catalog, input.environments);
    if (!choice.ok) return reply.code(400).send({ error: "invalid_request", message: choice.message });
    const repoUrl = normalizeRepoUrl(input.repoUrl);
    const repoAccess = options.sourceCheck ? await options.sourceCheck.check(repoUrl) : undefined;
    if (options.sourceCheck?.mode === "require" && blocksInRequireMode(repoAccess, "save")) {
      return reply.code(422).send(repoNotAccessible(repoAccess!.message));
    }
    const project = await repo.createProject(actorOf(request), {
      ...input,
      repoUrl,
      ...(repoAccess ? { repoAccess } : {}),
      environments: choice.environments,
    });
    return reply.code(201).send({ ...project, environments: project.environments.map((e) => describeEnvironment(e, catalog)) });
  });

  app.get<{ Querystring: { resourceType?: string; resourceId?: string } }>("/api/v1/audit", async (request) => {
    const company = await repo.getCompany();
    await authorize(request, "audit.read", company ? { type: "org_unit", id: company.id } : { type: "global" });
    return { items: await repo.listAudit(request.query.resourceType, request.query.resourceId) };
  });

  app.get("/api/v1/role-bindings", async (request) => {
    await authorize(request, "role_binding.manage", { type: "global" });
    return { items: await rbac.listBindings() };
  });

  app.post("/api/v1/role-bindings", async (request, reply) => {
    const input = parse(CreateRoleBindingInput, request.body, reply);
    if (!input) return reply;
    const scope: Resource =
      input.scopeType === "global" ? { type: "global" } : { type: input.scopeType, id: input.scopeId! };
    await authorize(request, "role_binding.manage", scope);
    return reply.code(201).send(await rbac.createBinding(actorOf(request), input));
  });

  app.delete<{ Params: { id: string } }>("/api/v1/role-bindings/:id", async (request, reply) => {
    const binding = /^[0-9a-f-]{36}$/i.test(request.params.id) ? await rbac.getBinding(request.params.id) : undefined;
    if (!binding) return reply.code(404).send({ error: "not_found" });
    const scope: Resource =
      binding.scopeType === "global"
        ? { type: "global" }
        : binding.scopeType === "org_unit"
          ? { type: "org_unit", id: binding.orgUnitId! }
          : { type: "project", id: binding.projectId! };
    await authorize(request, "role_binding.manage", scope);
    await rbac.deleteBinding(actorOf(request), binding.id);
    return reply.code(204).send();
  });

  if (options.gates) {
    const service = createGateService(options.gates, {
      evidenceMaxAgeMs: (options.evidenceMaxAgeHours ?? 24) * 3_600_000,
      runtimeStatus: runtimeStatusSource(repo, options.clusters),
      ...(options.upgradePolicies && { upgradePolicy: upgradePolicySource(options.upgradePolicies) }),
    });
    registerGateRoutes(app, { repo, gates: options.gates, service, authorize, actorOf });
  }
  registerPortalRoutes(app, { repo, rbac, authorize, actorOf });
  const policies = options.upgradePolicies;
  const catalogImages = catalogImageSource(options.settings, options.catalogImages);
  registerComplianceRoutes(app, {
    catalogImages: () => catalogImages.effective(),
    clusters: options.clusters,
    ...(installTls ? { tls: installTls } : {}),
    ...(options.signingTrust ? { signingTrust: options.signingTrust } : {}),
    ...(options.gates ? { gates: options.gates } : {}),
    ...(policies && {
      renovateConfigFor: async (request: FastifyRequest, projectId: string) => {
        if (!(await repo.getProject(projectId))) return undefined;
        await authorize(request, "project.read", { type: "project", id: projectId });
        return renovateConfigResponse(await effectiveUpgradePolicy(policies, projectId)).config;
      },
    }),
  });
  const capacityDeps = options.capacity ? { capacity: options.capacity, settings: options.settings } : {};
  const guardrailDeps = options.guardrails ? { guardrails: options.guardrails } : {};
  registerClusterRoutes(app, {
    repo,
    clusters: options.clusters,
    authorize,
    can,
    actorOf,
    ...capacityDeps,
    ...guardrailDeps,
    ...(options.gitops ? { gitops: options.gitops } : {}),
    ...(options.runs ? { runs: options.runs } : {}),
    ...(installTls ? { tls: installTls } : {}),
  });
  if (options.agentRequests) {
    registerLogsRoutes(app, {
      repo,
      clusters: options.clusters,
      requests: options.agentRequests,
      ...(options.audit ? { audit: options.audit } : {}),
      authorize,
      actorOf,
    });
    registerRolloutRoutes(app, {
      repo,
      clusters: options.clusters,
      requests: options.agentRequests,
      ...(options.audit ? { audit: options.audit } : {}),
      authorize,
      actorOf,
      ...(options.rolloutPollMs ? { pollMs: options.rolloutPollMs } : {}),
    });
    registerAgentUpgradeRoutes(app, {
      clusters: options.clusters,
      requests: options.agentRequests,
      ...(options.audit ? { audit: options.audit } : {}),
      ...(options.agentImageRepository ? { imageRepository: options.agentImageRepository } : {}),
      authorize,
      actorOf,
    });
  }
  if (options.capacity) {
    registerCapacityRoutes(app, {
      repo,
      rbac,
      clusters: options.clusters,
      capacity: options.capacity,
      settings: options.settings,
      send:
        options.alertSender ??
        (async () => {
          throw new Error("no alert sender configured");
        }),
      ...(options.channelSecretKeyExists ? { secretKeyExists: options.channelSecretKeyExists } : {}),
      authorize,
      can,
      actorOf,
      catalogImages: () => catalogImages.effective(),
    });
  }
  const runDeploy = registerDeployRoutes(app, {
    repo,
    clusters: options.clusters,
    deploys: options.deploys,
    ...(options.gitops ? { gitops: options.gitops } : {}),
    catalogImages: () => catalogImages.effective(),
    ...(installTls ? { tls: installTls } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    ...(options.secretStores ? { secretStores: options.secretStores } : {}),
    ...(options.secretsNamespace ? { secretsNamespace: options.secretsNamespace } : {}),
    ...(options.registryCredentials ? { registryCredentials: options.registryCredentials } : {}),
    ...(options.sourceCheck ? { sourceCheck: options.sourceCheck } : {}),
    ...(options.costs ? { budgets: { costs: options.costs.repo, currency: options.costs.currency ?? "USD", ...(options.costs.now ? { now: options.costs.now } : {}) } } : {}),
    ...capacityDeps,
    ...guardrailDeps,
    agentPolicy,
    ...(options.runs ? { runs: options.runs } : {}),
    agentDeployLimit: deployLimiter(),
    appUrl: options.auth.appUrl,
    authorize,
    can,
    actorOf,
  });
  if (options.audit && options.guardrails) {
    registerSecurityRoutes(app, {
      repo,
      rbac,
      audit: options.audit,
      guardrails: options.guardrails,
      settings: options.settings,
      oauthRepo: options.oauthRepo,
      policy: agentPolicy,
      runDeploy,
      ...(options.runs ? { runs: options.runs } : {}),
      authorize,
      actorOf,
    });
  }
  if (options.runs) {
    registerRunRoutes(app, {
      repo,
      rbac,
      runs: options.runs,
      runDeploy,
      ...(options.guardrails ? { guardrails: options.guardrails } : {}),
      authorize,
      actorOf,
    });
  }
  registerSettingsRoutes(app, { repo, settings: options.settings, envBranding: branding, authorize, actorOf });
  registerEnvironmentRoutes(app, { repo, settings: options.settings, authorize, actorOf });
  registerCatalogImageRoutes(app, { settings: options.settings, seed: options.catalogImages, source: catalogImages, authorize, actorOf });
  if (options.costs) registerCostRoutes(app, { repo, rbac, costs: options.costs, ...(options.settings ? { settings: options.settings } : {}), authorize, actorOf });
  if (options.lifecycle) {
    registerLifecycleRoutes(app, {
      repo,
      lifecycle: options.lifecycle,
      settings: options.settings,
      ...(options.gitops ? { gitops: options.gitops } : {}),
      ...(options.notify ? { notify: options.notify } : {}),
      appUrl: options.auth.appUrl,
      authorize,
      actorOf,
    });
  }
  if (policies) registerUpgradePolicyRoutes(app, { repo, policies, authorize, actorOf });
  if (options.secretStores) {
    registerSecretRoutes(app, {
      repo,
      stores: options.secretStores,
      ...(options.registryCredentials ? { registries: options.registryCredentials } : {}),
      ...(options.secretsNamespace ? { namespace: options.secretsNamespace } : {}),
      authorize,
      can,
      actorOf,
    });
  }
  if (options.scim) registerScimRoutes(app, { scim: options.scim, appUrl: options.auth.appUrl, authorize, actorOf });
  registerSourceRoutes(app, { repo, ...(options.sourceCheck ? { sourceCheck: options.sourceCheck } : {}), authorize, actorOf });
  if (options.context) registerContextRoutes(app, { repo, context: options.context, authorize, can, actorOf });

  return app;
}
