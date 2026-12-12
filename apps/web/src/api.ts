import type {
  Branding,
  ContextCategory,
  ContextDocumentSummary,
  ContextPriority,
  ContextScope,
  ConnectionMap,
  SecretProviderSpec,
  SecretStoreInput,
  SecretStoreInputRaw,
  SecretStoreSummary,
  RegistryCredentialInput,
  RegistryCredentialInputRaw,
  RegistryCredentialSummary,
  BrandingOverrides,
  CreateRegistryMirrorInput,
  EnvironmentTier,
  LifecyclePolicy,
  MirrorKind,
  OrgUnitKind,
  Role,
  EffectiveUpgradePolicy,
  UpgradePolicy,
  UpgradePolicyField,
  UpgradePolicyLayer,
} from "@launchpad/core";
import type { ConnectInfo } from "./connect/clients.js";

export type CatalogImageKind = "postgres" | "redis" | "redis-sentinel" | "bucket";
export interface CatalogImageRow {
  kind: CatalogImageKind;
  version: string;
  image: string;
  source: "built-in" | "chart" | "portal";
  /** The built-in or chart image for the same kind and version, when the portal replaces it. */
  replaces?: string;
}

export interface Me {
  userId: string;
  email: string;
  name: string;
  groups: string[];
  source: "oidc" | "local";
}

export interface Providers {
  oidc: boolean;
  local: boolean;
}

export interface ConnectedAgent {
  id: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AgentRequest {
  clientName: string;
  clientId: string;
  verifiedClientId: boolean;
  redirectTo: string;
  scope: string;
  resource: string;
}

export type LocalLoginResult = { mfa: "verify" } | { mfa: "enroll"; secret: string; otpauthUrl: string };

export interface OrgUnit {
  id: string;
  parentId: string | null;
  kind: OrgUnitKind;
  slug: string;
  name: string;
  createdAt: string;
}

export interface CostCenter {
  id: string;
  code: string;
  name: string;
  ownerUnitId: string;
  createdAt: string;
}

export interface Environment {
  id: string;
  projectId: string;
  tier: EnvironmentTier;
  /** Company environment name, such as uat. */
  name: string;
  label: string;
  namespace: string;
  clusterId: string | null;
  createdAt: string;
}

export interface EnvironmentDefinition {
  name: string;
  label: string;
  tier: EnvironmentTier;
  default: boolean;
  description?: string;
}

export interface EnvironmentCatalogView {
  environments: EnvironmentDefinition[];
  isDefault: boolean;
  /** Names projects use, on which level, and how many projects. */
  inUse: { name: string; tier: EnvironmentTier; projects: number }[];
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  teamId: string;
  costCenterId: string;
  repoUrl: string;
  /** The last source repository check; null before the first or when checks are off. */
  repoAccess?: RepoAccess | null;
  createdAt: string;
}

export interface RepoAccess {
  status: "accessible" | "not_found" | "changed" | "unsupported_host" | "error";
  checkedAt: string;
  message: string;
  repoId?: string;
  fullName?: string;
  visibility?: "public" | "private" | "internal";
  via?: "app" | "token" | "anonymous";
}

export type ProjectDetail = Project & { environments: Environment[] };

export type ScopeType = "global" | "org_unit" | "project";

export interface RoleBinding {
  id: string;
  subjectType: "user" | "group";
  subject: string;
  role: Role;
  scopeType: ScopeType;
  orgUnitId: string | null;
  projectId: string | null;
  createdBy: string;
  createdAt: string;
}

export interface NewRoleBinding {
  subjectType: "user" | "group";
  subject: string;
  role: Role;
  scopeType: ScopeType;
  scopeId?: string;
}

export interface AuditEvent {
  id: number;
  at: string;
  actorType: string;
  actor: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  decision: "allow" | "deny";
  detail: Record<string, unknown>;
}

export interface BrandingSettings {
  overrides: BrandingOverrides;
  defaults: Branding;
  effective: Branding;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface UpgradePolicySettings {
  policy: UpgradePolicy;
  /** Fields teams and projects may loosen or change. */
  overridable?: UpgradePolicyField[];
  isDefault: boolean;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export interface RegistryMirror {
  id: string;
  name: string;
  kind: MirrorKind;
  endpoint: string;
  upstream: string;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

/** A base image allowlist rule, served by the image gates API. */
export interface BaseImageRule {
  id: string;
  repository: string;
  tags: string[];
  digests: string[];
  mirrors: string[];
  tiers: EnvironmentTier[];
  expiresAt: string | null;
  note: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type BaseImageRuleInput = Pick<BaseImageRule, "repository" | "tags" | "digests" | "mirrors" | "tiers"> & {
  expiresAt?: string | null;
  note?: string | null;
};

export interface ClusterNetwork {
  /** Ingress controller namespaces let into each environment; null means kube-system. */
  ingressNamespaces: string[] | null;
  /** Prometheus or other scraper namespaces let in to every pod; null means none. */
  monitoringNamespaces: string[] | null;
  /** IngressClass environments render; null uses the cluster's default. Left out keeps it. */
  ingressClassName?: string | null;
  /** Let apps expose TCP and UDP ports through LoadBalancer Services. Left out keeps it. */
  loadBalancers?: boolean;
}

/** A cluster's own HTTPS setting; null uses the install default. */
export type ClusterTls = { mode: "off" } | { mode: "on"; issuer: string; issuerKind: "ClusterIssuer" | "Issuer"; redirect: boolean };

/** The HTTPS setting a cluster's environments get on their next deploy, and where it comes from. */
export interface EffectiveTls {
  enabled: boolean;
  source: "cluster" | "install" | "none";
  issuer?: string;
  issuerKind?: "ClusterIssuer" | "Issuer";
  redirect?: boolean;
}

export interface Cluster {
  name: string;
  baseDomain: string;
  ingressClassName: string | null;
  ingressNamespaces?: string[] | null;
  monitoringNamespaces?: string[] | null;
  loadBalancers?: boolean;
  tls?: ClusterTls | null;
  effectiveTls?: EffectiveTls;
  agentVersion: string | null;
  /** Whether the agent's version is supported by this control plane (docs/upgrading.md). */
  agentCompatibility?: "supported" | "outdated" | "ahead" | "unknown";
  lastReportAt: string | null;
  /** central: a Rancher that manages many clusters; standalone: the cluster's own Rancher. */
  fleetMode?: FleetMode;
  /** OpenCost API base URL the cost collector reads. */
  opencostUrl?: string | null;
  /** This cluster's own prices for estimates and placement; null uses the company's estimate rates. */
  costRates?: CostRatesInput | null;
  /** What the cluster offers for placement rules, such as region-eu or gpu. */
  traits?: string[] | null;
  /** More than five minutes since the last report. */
  agentSilent?: boolean;
  /** Latest capacity totals and storage classes, when the server collects capacity. */
  capacity?: {
    totals: Record<string, import("./capacity/capacity.js").Figures>;
    storageClasses: import("./capacity/capacity.js").StorageClassView[];
    pending: { total: number } | null;
    observedAt: string | null;
  } | null;
  components?: { kubernetesVersion: string | null; distribution: string | null; installed: number; notReady: number; missingOperators?: string[] | null } | null;
  alerts?: { critical: number; warning: number };
  createdBy: string;
  createdAt: string;
}

export interface ServiceStatus {
  name: string;
  image: string;
  desiredReplicas: number;
  readyReplicas: number;
  ready: boolean;
  failed: boolean;
  message?: string;
  /** Why pods are not ready, from the cluster agent. */
  podProblem?: string;
  runningSince?: string;
  /** Canary or blue-green release state, for services with rollout in launchpad.yaml. */
  rollout?: RolloutState;
}

export interface RolloutState {
  strategy: "canary" | "blueGreen";
  phase: string;
  message?: string;
  step: number;
  steps: number;
  weight: number;
  paused: boolean;
  aborted: boolean;
  stableImage?: string;
}

export type RolloutAction = "promote" | "promoteFull" | "abort" | "retry";

export interface DependencyStatus {
  name: string;
  kind: string;
  ready: boolean;
  message?: string;
  podProblem?: string;
}

/** One environment with where it runs and what its cluster agent last reported. */
export interface SecretSyncStatus {
  name: string;
  ready: boolean;
  reason?: string;
  message?: string;
}

export interface InputRequest {
  name: string;
  description: string;
  example: string | null;
}

export interface EnvironmentView {
  id?: string;
  name?: string;
  label?: string;
  tier: EnvironmentTier;
  namespace: string;
  cluster: { name: string; baseDomain: string } | null;
  /** The cluster could not read at least one secret value from the store. */
  waitingForSecrets?: boolean;
  /** Inputs a person still has to set before this environment can deploy. */
  inputsMissing?: InputRequest[];
  status: null | {
    secrets?: SecretSyncStatus[];
    phase: "ready" | "progressing" | "degraded";
    observedAt: string;
    receivedAt: string;
    stale: boolean;
    urls: Record<string, string>;
    services: ServiceStatus[];
    dependencies: DependencyStatus[];
    traffic?: EnvironmentTraffic;
    runtime?: EnvironmentRuntime;
    /** Present when the cluster agent reports a connection map. */
    connections?: { live: boolean; count: number; dropped: number };
  };
}

/** Inbound traffic the cluster agent saw; absent fields are unknown. */
export interface EnvironmentTraffic {
  source: string;
  lastRequestAt?: string;
  requests24h?: number;
}

export type RuntimeSeverity = "critical" | "high" | "medium" | "low";

/** Runtime monitoring: Tetragon findings and Hubble policy drops over the window. */
export interface EnvironmentRuntime {
  windowHours: number;
  findings?: {
    source: string;
    coverageHours: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    rules: { policy: string; severity: RuntimeSeverity; count: number; lastSeenAt?: string }[];
  };
  policyDrops?: { source: string; coverageHours: number; ingress: number; egress: number };
}

/** An HTTP error from the API, with the API's error code and message when it sent them. */
export type GateCategory = "quality" | "security" | "reliability";

export interface GateCheck {
  id: string;
  category: GateCategory;
  status: "pass" | "fail" | "waived" | "warn";
  message: string;
  actual?: number;
  waiverId?: string;
}

export interface GateStatus {
  tier: EnvironmentTier;
  digest: string;
  verdict: "pass" | "fail";
  checks: GateCheck[];
  blocking: string[];
  evidenceAt: string | null;
  fresh: boolean;
}

export interface ImageSummary {
  id: string;
  projectId: string;
  ref: string;
  digest: string;
  registeredBy: string;
  evidenceAt: string | null;
  createdAt: string;
  hasEvidence: boolean;
  currentTier: EnvironmentTier | null;
  /** Name of the environment the image was last admitted to. */
  currentEnvironment?: string | null;
}

export interface Evaluation {
  id: string;
  tier: EnvironmentTier;
  status: "pending" | "running" | "completed" | "error";
  verdict: "pass" | "fail" | null;
  blocking: string[];
  error: string | null;
  requestedBy: string;
  requestedAt: string;
  completedAt: string | null;
}

export interface Promotion {
  id: string;
  fromTier: EnvironmentTier | null;
  toTier: EnvironmentTier;
  outcome: "admitted" | "blocked";
  blocking: string[];
  actor: string;
  createdAt: string;
}

export interface ImageDetail {
  image: Omit<ImageSummary, "hasEvidence" | "currentTier">;
  currentTier: EnvironmentTier | null;
  /** Name of the environment the image was last admitted to. */
  currentEnvironment?: string | null;
  evaluations: Evaluation[];
  promotions: Promotion[];
}

export type PromoteResult =
  | { kind: "admitted"; promotion: Promotion }
  | { kind: "evaluating"; message: string };

export interface WaiverRow {
  id: string;
  projectId: string;
  checkId: string;
  imageDigest: string | null;
  tiers: EnvironmentTier[];
  reason: string;
  expiresAt: string;
  status: "requested" | "approved" | "rejected" | "revoked";
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
}

export interface WaiverRequest {
  checkId: string;
  imageDigest?: string;
  tiers: EnvironmentTier[];
  reason: string;
  expiresAt: string;
}

export interface DeployResult {
  commit: { sha: string; changed: boolean };
  cluster: string;
  namespace: string;
  images: Record<string, string>;
  urls: Record<string, string>;
  generatedSecrets: string[];
  /** Secrets the cluster could not read at its last report. */
  secretsWaiting?: string[];
  secretsMessage?: string;
  /** What the environment costs a month at its requests. */
  costEstimate?: { monthly: number; previousMonthly: number; currency?: string; budgetOverridden?: boolean };
}

export interface EnvironmentInput extends InputRequest {
  value: string | null;
  set: boolean;
  setBy: string | null;
  setAt: string | null;
}

export type ApprovalState = "pending" | "approved" | "rejected" | "expired" | "executed" | "failed";

export interface AgentApproval {
  id: string;
  action: string;
  projectId: string;
  project?: { name: string; slug: string };
  tier: EnvironmentTier;
  requestedBy: string;
  clientId: string | null;
  summary: string;
  request: { spec?: string };
  state: ApprovalState;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  expiresAt: string;
}

export interface AgentPolicy {
  enabled: boolean;
  pausedReason?: string;
  requireApprovalTiers: EnvironmentTier[];
  ratePerMinute: number;
  deploysPerHour: number;
  separateApprover: boolean;
  approvalTtlHours: number;
}

export interface ChainVerification {
  ok: boolean;
  checked: number;
  unchained: number;
  problems: { chainSeq: number; id: number; problem: "hash_mismatch" | "prev_mismatch" | "gap" }[];
}

export type FleetMode = "central" | "standalone";

export interface FleetSettings {
  mode: FleetMode;
  clusterName: string | null;
  workspace: string | null;
  clientSecretName: string | null;
}

export interface ClusterFleet {
  settings: FleetSettings;
  configured: boolean;
  target?: { clusterName: string; workspace: string; gitRepoDir: string; clientSecretName: string | null };
  rootGitRepo?: string;
  /** Whether a GitRepo on Fleet's manager watches this cluster's folder. */
  watch?: {
    state: "ok" | "not_ready" | "missing" | "wrong_repo" | "wrong_path" | "wrong_branch" | "unknown";
    message: string;
    gitRepo?: { cluster: string; namespace: string; name: string; repo: string; branch?: string; paths?: string[]; ready: boolean };
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
    /** The whole error body, for responses that explain themselves (blocking checks, spec issues). */
    readonly body?: Record<string, unknown>,
  ) {
    super(detail ?? code);
  }
}

/** The API could not be reached at all (not running, or the dev proxy failed). */
export class ApiUnreachableError extends Error {}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      ...init,
      headers: init.body ? { "content-type": "application/json" } : {},
    });
  } catch {
    throw new ApiUnreachableError("network");
  }
  const body = (await response.json().catch(() => undefined)) as ({ error?: string; message?: string } & Record<string, unknown>) | undefined;
  if (!response.ok) {
    // The Vite dev proxy answers 5xx without a JSON body when the API is down.
    if (response.status >= 500 && !body?.error) throw new ApiUnreachableError(`http_${response.status}`);
    throw new ApiError(response.status, body?.error ?? `http_${response.status}`, body?.message, body);
  }
  return body as T;
}

export const api = {
  me: () => request<Me>("/api/v1/me"),
  providers: () => request<Providers>("/auth/providers"),
  myBindings: () => request<{ items: RoleBinding[] }>("/api/v1/me/bindings"),
  orgUnits: () => request<{ items: OrgUnit[] }>("/api/v1/org-units"),
  createOrgUnit: (input: { kind: OrgUnitKind; slug: string; name: string; parentId?: string }) =>
    request<OrgUnit>("/api/v1/org-units", { method: "POST", body: JSON.stringify(input) }),
  renameOrgUnit: (id: string, name: string) =>
    request<OrgUnit>(`/api/v1/org-units/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  costCenters: () => request<{ items: CostCenter[] }>("/api/v1/cost-centers"),
  createCostCenter: (input: { code: string; name: string; ownerUnitId: string }) =>
    request<CostCenter>("/api/v1/cost-centers", { method: "POST", body: JSON.stringify(input) }),
  projects: () => request<{ items: Project[] }>("/api/v1/projects"),
  project: (id: string) => request<ProjectDetail>(`/api/v1/projects/${id}`),
  sourceCheck: () => request<{ mode: "off" | "warn" | "require" }>("/api/v1/source-check"),
  recheckRepository: (id: string) =>
    request<{ repoUrl: string; repoAccess: RepoAccess; mode: string }>(`/api/v1/projects/${id}/repo-check`, { method: "POST", body: "{}" }),
  changeRepository: (id: string, repoUrl: string) =>
    request<{ repoUrl: string; repoAccess: RepoAccess | null }>(`/api/v1/projects/${id}/repository`, { method: "PUT", body: JSON.stringify({ repoUrl }) }),
  projectAccess: (id: string) => request<{ items: RoleBinding[] }>(`/api/v1/projects/${id}/role-bindings`),
  environmentCatalog: () => request<EnvironmentCatalogView>("/api/v1/environments"),
  saveEnvironmentCatalog: (catalog: { environments: EnvironmentDefinition[] }) =>
    request<{ environments: EnvironmentDefinition[] }>("/api/v1/admin/environments", { method: "PUT", body: JSON.stringify(catalog) }),
  resetEnvironmentCatalog: () => request<void>("/api/v1/admin/environments", { method: "DELETE" }),
  addProjectEnvironment: (projectId: string, name: string) =>
    request<Environment>(`/api/v1/projects/${projectId}/environments`, { method: "POST", body: JSON.stringify({ name }) }),
  removeProjectEnvironment: (projectId: string, environmentId: string) =>
    request<void>(`/api/v1/projects/${projectId}/environments/${environmentId}`, { method: "DELETE" }),
  createProject: (input: { slug: string; name: string; teamId: string; costCenter: string; repoUrl: string; environments?: string[] }) =>
    request<ProjectDetail>("/api/v1/projects", { method: "POST", body: JSON.stringify(input) }),
  roleBindings: () => request<{ items: RoleBinding[] }>("/api/v1/role-bindings"),
  createRoleBinding: (input: NewRoleBinding) =>
    request<RoleBinding>("/api/v1/role-bindings", { method: "POST", body: JSON.stringify(input) }),
  deleteRoleBinding: (id: string) => request<void>(`/api/v1/role-bindings/${id}`, { method: "DELETE" }),
  environments: (projectId: string) => request<{ items: EnvironmentView[] }>(`/api/v1/projects/${projectId}/environments`),
  placeEnvironment: (projectId: string, tier: string, cluster: string | null, overrideReason?: string) =>
    request<void>(`/api/v1/projects/${projectId}/environments/${tier}/cluster`, {
      method: "PUT",
      body: JSON.stringify({ cluster, ...(overrideReason ? { capacityOverride: { reason: overrideReason } } : {}) }),
    }),
  controlRollout: (projectId: string, env: string, service: string, action: RolloutAction) =>
    request<{ done: boolean }>(
      `/api/v1/projects/${projectId}/environments/${encodeURIComponent(env)}/rollouts/${encodeURIComponent(service)}/${action}`,
      { method: "POST", body: "{}" },
    ),
  images: (projectId: string) => request<{ items: ImageSummary[] }>(`/api/v1/projects/${projectId}/images`),
  image: (projectId: string, imageId: string) => request<ImageDetail>(`/api/v1/projects/${projectId}/images/${imageId}`),
  registerImage: (projectId: string, ref: string) =>
    request<{ image: ImageSummary }>(`/api/v1/projects/${projectId}/images`, {
      method: "POST",
      body: JSON.stringify({ ref }),
    }),
  gateStatus: (projectId: string, imageId: string, tier: string) =>
    request<GateStatus>(
      `/api/v1/projects/${projectId}/images/${imageId}/gates/${tier}`,
    ),
  reverify: (projectId: string, imageId: string, tier: string) =>
    request<Evaluation>(
      `/api/v1/projects/${projectId}/images/${imageId}/evaluations`,
      { method: "POST", body: JSON.stringify({ tier }) },
    ),
  promote: async (
    projectId: string,
    imageId: string,
    to: string,
  ): Promise<PromoteResult> => {
    const body = await request<{
      promotion?: Promotion;
      status?: string;
      message?: string;
    }>(`/api/v1/projects/${projectId}/promotions`, {
      method: "POST",
      body: JSON.stringify({ imageId, to }),
    });
    return body.promotion ? { kind: "admitted", promotion: body.promotion } : { kind: "evaluating", message: body.message ?? "" };
  },
  waivers: (projectId: string) => request<{ items: WaiverRow[] }>(`/api/v1/projects/${projectId}/waivers`),
  requestWaiver: (projectId: string, input: WaiverRequest) =>
    request<WaiverRow>(`/api/v1/projects/${projectId}/waivers`, { method: "POST", body: JSON.stringify(input) }),
  decideWaiver: (projectId: string, waiverId: string, verb: "approve" | "reject" | "revoke", note?: string) =>
    request<WaiverRow>(`/api/v1/projects/${projectId}/waivers/${waiverId}/${verb}`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    }),
  deploy: (projectId: string, tier: string, spec: string, budgetOverride?: { reason: string }) =>
    request<DeployResult>(`/api/v1/projects/${projectId}/environments/${tier}/deploy`, { method: "POST", body: JSON.stringify({ spec, ...(budgetOverride ? { budgetOverride } : {}) }) }),
  clusters: () => request<{ items: Cluster[]; controlPlaneVersion?: string }>("/api/v1/clusters"),
  clusterFleet: (name: string) => request<ClusterFleet>(`/api/v1/clusters/${encodeURIComponent(name)}/fleet`),
  saveClusterFleet: (name: string, settings: FleetSettings) =>
    request<{ cluster: Cluster }>(`/api/v1/clusters/${encodeURIComponent(name)}/fleet`, { method: "PUT", body: JSON.stringify(settings) }),
  saveClusterNetwork: (name: string, network: ClusterNetwork) =>
    request<{ cluster: Cluster }>(`/api/v1/clusters/${encodeURIComponent(name)}/network`, { method: "PUT", body: JSON.stringify(network) }),
  saveClusterTls: (name: string, tls: ClusterTls | null) =>
    request<{ cluster: Cluster }>(`/api/v1/clusters/${encodeURIComponent(name)}/tls`, { method: "PUT", body: JSON.stringify(tls) }),
  createCluster: (input: {
    name: string;
    baseDomain: string;
    ingressClassName?: string;
    fleet?: Partial<FleetSettings> & { mode: FleetMode };
    network?: Partial<ClusterNetwork>;
  }) =>
    request<{ cluster: Cluster; token: string }>("/api/v1/clusters", { method: "POST", body: JSON.stringify(input) }),
  rotateClusterToken: (name: string) =>
    request<{ token: string }>(`/api/v1/clusters/${encodeURIComponent(name)}/token`, { method: "POST", body: "{}" }),
  brandingSettings: () => request<BrandingSettings>("/api/v1/admin/branding"),
  saveBranding: (overrides: BrandingOverrides) =>
    request<Branding>("/api/v1/admin/branding", { method: "PUT", body: JSON.stringify(overrides) }),
  resetBranding: () => request<void>("/api/v1/admin/branding", { method: "DELETE" }),
  upgradePolicy: () => request<UpgradePolicySettings>("/api/v1/admin/upgrade-policy"),
  saveUpgradePolicy: (policy: UpgradePolicy, overridable?: UpgradePolicyField[]) =>
    request<UpgradePolicySettings>("/api/v1/admin/upgrade-policy", { method: "PUT", body: JSON.stringify({ ...policy, overridable }) }),
  mirrors: () => request<{ items: RegistryMirror[] }>("/api/v1/admin/registry-mirrors"),
  catalogImages: () => request<{ items: CatalogImageRow[]; kinds: CatalogImageKind[] }>("/api/v1/admin/catalog-images"),
  saveCatalogImages: (images: Partial<Record<CatalogImageKind, Record<string, string>>>) =>
    request<{ images: unknown }>("/api/v1/admin/catalog-images", { method: "PUT", body: JSON.stringify({ images }) }),
  createMirror: (input: CreateRegistryMirrorInput) =>
    request<RegistryMirror>("/api/v1/admin/registry-mirrors", { method: "POST", body: JSON.stringify(input) }),
  deleteMirror: (id: string) => request<void>(`/api/v1/admin/registry-mirrors/${id}`, { method: "DELETE" }),
  baseImages: () => request<{ items: BaseImageRule[] }>("/api/v1/admin/base-images"),
  createBaseImage: (input: BaseImageRuleInput) =>
    request<BaseImageRule>("/api/v1/admin/base-images", { method: "POST", body: JSON.stringify(input) }),
  updateBaseImage: (id: string, input: BaseImageRuleInput) =>
    request<BaseImageRule>(`/api/v1/admin/base-images/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteBaseImage: (id: string) => request<void>(`/api/v1/admin/base-images/${id}`, { method: "DELETE" }),
  audit: (resourceType?: string, resourceId?: string) => {
    const query = new URLSearchParams();
    if (resourceType) query.set("resourceType", resourceType);
    if (resourceId) query.set("resourceId", resourceId);
    const suffix = query.size ? `?${query}` : "";
    return request<{ items: AuditEvent[] }>(`/api/v1/audit${suffix}`);
  },
  connect: () => request<ConnectInfo>("/api/v1/connect"),
  version: () => request<{ version: string; imageVersion: string | null }>("/api/v1/version"),
  agents: () => request<{ items: ConnectedAgent[] }>("/api/v1/oauth/agents"),
  revokeAgent: (id: string) => request<null>(`/api/v1/oauth/agents/${id}`, { method: "DELETE" }),
  agentRequest: (sealed: string) => request<AgentRequest>(`/api/v1/oauth/request?request=${encodeURIComponent(sealed)}`),
  agentDecision: (sealed: string, approve: boolean) =>
    request<{ redirectTo: string }>("/api/v1/oauth/decision", {
      method: "POST",
      body: JSON.stringify({ request: sealed, approve }),
    }),
  localLogin: (email: string, password: string) =>
    request<LocalLoginResult>("/auth/local/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  localMfa: (code: string) => request<{ ok: true }>("/auth/local/mfa", { method: "POST", body: JSON.stringify({ code }) }),
  logout: () => request<{ ok: true }>("/auth/logout", { method: "POST", body: "{}" }),
  logoutEverywhere: () => request<{ ok: true; sessions: number }>("/auth/logout-all", { method: "POST", body: "{}" }),
  environmentInputs: (projectId: string, tier: string) =>
    request<{ items: EnvironmentInput[] }>(`/api/v1/projects/${projectId}/environments/${tier}/inputs`),
  setEnvironmentInputs: (projectId: string, tier: string, values: Record<string, string | null>) =>
    request<void>(`/api/v1/projects/${projectId}/environments/${tier}/inputs`, { method: "PUT", body: JSON.stringify({ values }) }),
  approvals: (state?: ApprovalState) => request<{ items: AgentApproval[] }>(`/api/v1/agent-approvals${state ? `?state=${state}` : ""}`),
  approval: (id: string) => request<AgentApproval>(`/api/v1/agent-approvals/${id}`),
  decideApproval: (id: string, verb: "approve" | "reject", reason?: string) =>
    request<Record<string, unknown>>(`/api/v1/agent-approvals/${id}/${verb}`, { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }),
  agentPolicy: () => request<{ policy: AgentPolicy; updatedBy?: string; updatedAt?: string }>("/api/v1/admin/agent-policy"),
  saveAgentPolicy: (update: Partial<AgentPolicy>) =>
    request<{ policy: AgentPolicy }>("/api/v1/admin/agent-policy", { method: "PUT", body: JSON.stringify(update) }),
  revokeAllAgentTokens: () => request<{ revoked: number }>("/api/v1/admin/agent-tokens/revoke-all", { method: "POST", body: "{}" }),
  verifyAudit: () => request<ChainVerification>("/api/v1/audit/verify"),
};

/** Full-page redirect into the OIDC flow; the API sends the browser back to returnTo. */
export function oidcLoginUrl(returnTo: string): string {
  return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}

// ---- Spend and budgets (OpenCost) ----

export type BudgetScope = "org_unit" | "cost_center" | "project";
export type BudgetState = "ok" | "at_risk" | "over";

export interface Budget {
  id: string;
  scopeType: BudgetScope;
  scopeId: string;
  amount: number;
  currency: string;
  thresholds: number[];
  /** Deploys that would take the month over the amount are refused. */
  hardCap?: boolean;
  spent: number;
  forecast: number;
  percentUsed: number;
  forecastPercent: number;
  crossed: number[];
  state: BudgetState;
}

interface SpendHeader {
  month: string;
  currency: string;
  asOf: string | null;
  daysInMonth: number;
  daysElapsed: number;
}

export interface SpendLine {
  id: string;
  name: string;
  spent: number;
  forecast: number;
  budget: Budget | null;
}

export interface SpendSummary extends SpendHeader {
  total: { spent: number; forecast: number } | null;
  units: (SpendLine & { kind: OrgUnitKind; parentId: string | null })[];
  costCenters: (SpendLine & { code: string; ownerUnitId: string })[];
  projects: (SpendLine & { slug: string; teamId: string; costCenterId: string; byTier: Partial<Record<EnvironmentTier, number>> })[];
}

/** A budget that governs a project. Budgets above the caller's reach carry only the state and percentages. */
export type GoverningBudget = { name: string; kind: string; scopeType: BudgetScope; scopeId: string; state: BudgetState; percentUsed: number; forecastPercent: number; crossed: number[] } & Partial<Budget>;

export interface ProjectSpend extends SpendHeader {
  spent: number;
  forecast: number;
  byTier: Partial<Record<EnvironmentTier, number>>;
  daily: { day: string; tier: EnvironmentTier; totalCost: number }[];
  budgets: GoverningBudget[];
  overBudget: boolean;
  atRisk: boolean;
}

export interface CostRatesInput {
  cpuCoreHour: number;
  memoryGiBHour: number;
  storageGiBMonth: number;
}

export const costApi = {
  setClusterPlacement: (cluster: string, input: { costRates: CostRatesInput | null; traits: string[] | null }) =>
    request<{ cluster: Cluster }>(`/api/v1/clusters/${encodeURIComponent(cluster)}/placement`, { method: "PUT", body: JSON.stringify(input) }),
  summary: (month?: string) => request<SpendSummary>(`/api/v1/costs/summary${month ? `?month=${month}` : ""}`),
  project: (projectId: string, month?: string) =>
    request<ProjectSpend>(`/api/v1/projects/${projectId}/costs${month ? `?month=${month}` : ""}`),
  createBudget: (input: { scopeType: BudgetScope; scopeId: string; amount: number; thresholds: number[]; hardCap?: boolean }) =>
    request<Budget>("/api/v1/budgets", { method: "POST", body: JSON.stringify(input) }),
  updateBudget: (id: string, input: { amount: number; thresholds: number[]; hardCap?: boolean }) =>
    request<Budget>(`/api/v1/budgets/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
  deleteBudget: (id: string) => request<void>(`/api/v1/budgets/${id}`, { method: "DELETE" }),
  setOpencostUrl: (cluster: string, url: string | null) =>
    request<void>(`/api/v1/clusters/${encodeURIComponent(cluster)}/opencost`, { method: "PUT", body: JSON.stringify({ url }) }),
  collect: () =>
    request<{ items: { cluster: string; ok: boolean; stored?: number; error?: string }[] }>("/api/v1/costs/collect", {
      method: "POST",
      body: "{}",
    }),
};

// ------------------------------------------------------------ upgrade policy

export interface TeamUpgradePolicy {
  orgUnitId: string;
  kind: OrgUnitKind;
  company: { policy: UpgradePolicy; overridable: UpgradePolicyField[]; isDefault: boolean };
  layer: UpgradePolicyLayer | null;
  effective: EffectiveUpgradePolicy;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface ProjectUpgradePolicy extends EffectiveUpgradePolicy {
  layers: { company: { policy: UpgradePolicy; overridable: UpgradePolicyField[] }; team?: UpgradePolicyLayer; project?: UpgradePolicyLayer };
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface RenovateConfig {
  path: string;
  content: string;
  requiredStatusChecks: { key: string; description: string }[];
  policy: UpgradePolicy;
  violations: EffectiveUpgradePolicy["violations"];
}

export const upgradeApi = {
  team: (teamId: string) => request<TeamUpgradePolicy>(`/api/v1/org-units/${teamId}/upgrade-policy`),
  saveTeam: (teamId: string, layer: UpgradePolicyLayer) =>
    request<unknown>(`/api/v1/org-units/${teamId}/upgrade-policy`, { method: "PUT", body: JSON.stringify(layer) }),
  resetTeam: (teamId: string) => request<void>(`/api/v1/org-units/${teamId}/upgrade-policy`, { method: "DELETE" }),
  project: (projectId: string) => request<ProjectUpgradePolicy>(`/api/v1/projects/${projectId}/upgrade-policy`),
  saveProject: (projectId: string, layer: UpgradePolicyLayer) =>
    request<ProjectUpgradePolicy>(`/api/v1/projects/${projectId}/upgrade-policy`, { method: "PUT", body: JSON.stringify(layer) }),
  resetProject: (projectId: string) => request<void>(`/api/v1/projects/${projectId}/upgrade-policy`, { method: "DELETE" }),
  renovateConfig: (projectId: string) => request<RenovateConfig>(`/api/v1/projects/${projectId}/renovate-config`),
};

// ------------------------------------------------------------ auto-teardown

export interface LifecycleReason {
  kind: "idle" | "renewal";
  dueAt: string;
  idleSince?: string;
  lastRenewedAt?: string;
  source?: string;
}

export interface LifecycleEnvironment {
  tier: EnvironmentTier;
  /** Environment name, such as uat. */
  environment?: string;
  deployed: boolean;
  state: "active" | "warning" | "hibernated";
  hibernatedAt: string | null;
  hibernatesOn: string | null;
  reason: string | null;
  verdict: { state: "active" | "warning" | "due"; reasons: LifecycleReason[]; nextDueAt?: string; note?: string };
}

export interface ProjectLifecycle {
  renewal: {
    enabled: boolean;
    everyDays: number;
    tiers: EnvironmentTier[];
    dueAt: string | null;
    last: { renewedBy: string; renewedAt: string; note: string | null } | null;
  };
  warnDays: number;
  idle: Record<EnvironmentTier, { idleEnabled: boolean; idleDays: number }>;
  environments: LifecycleEnvironment[];
}

export type SweepAction = { project: string; tier: string; action: "warned" | "hibernated" | "cleared" | "failed"; dueAt?: string; reason?: string; error?: string };

export const lifecycleApi = {
  policy: () => request<{ policy: LifecyclePolicy; isDefault: boolean }>("/api/v1/admin/lifecycle-policy"),
  savePolicy: (policy: LifecyclePolicy) =>
    request<{ policy: LifecyclePolicy }>("/api/v1/admin/lifecycle-policy", { method: "PUT", body: JSON.stringify(policy) }),
  resetPolicy: () => request<void>("/api/v1/admin/lifecycle-policy", { method: "DELETE" }),
  sweep: () => request<{ actions: SweepAction[] }>("/api/v1/admin/lifecycle/sweep", { method: "POST", body: "{}" }),
  project: (projectId: string) => request<ProjectLifecycle>(`/api/v1/projects/${projectId}/lifecycle`),
  renew: (projectId: string, note?: string) =>
    request<{ woken: EnvironmentTier[]; nextDueAt: string | null }>(`/api/v1/projects/${projectId}/renew`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    }),
  wake: (projectId: string, tier: string) =>
    request<{ commit: { sha: string } }>(`/api/v1/projects/${projectId}/environments/${tier}/wake`, { method: "POST", body: "{}" }),
};

// ---------------------------------------------------------------- secret stores

export interface SecretStoreView extends SecretStoreInput {
  id: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  /** kubectl command, with placeholder values, that creates the store's credentials Secret. */
  credentialsCommand: string | null;
}

export interface RegistryCredentialView extends RegistryCredentialInput {
  id: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSecretStores {
  stores: SecretStoreSummary[];
  /** Private registries this project pulls from; older servers leave it out. */
  registryCredentials?: RegistryCredentialSummary[];
  example: string;
  howTo: string;
}

export const secretsApi = {
  providers: () => request<{ providers: SecretProviderSpec[]; namespace: string; chartVersion: string }>("/api/v1/secret-providers"),
  stores: () => request<{ stores: SecretStoreView[]; namespace: string }>("/api/v1/secret-stores"),
  create: (input: SecretStoreInputRaw) =>
    request<SecretStoreView>("/api/v1/secret-stores", { method: "POST", body: JSON.stringify(input) }),
  update: (id: string, input: SecretStoreInputRaw) =>
    request<SecretStoreView>(`/api/v1/secret-stores/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  remove: (id: string) => request<void>(`/api/v1/secret-stores/${id}`, { method: "DELETE" }),
  forProject: (projectId: string) => request<ProjectSecretStores>(`/api/v1/projects/${projectId}/secret-stores`),
  registries: () => request<{ credentials: RegistryCredentialView[] }>("/api/v1/registry-credentials"),
  createRegistry: (input: RegistryCredentialInputRaw) =>
    request<RegistryCredentialView>("/api/v1/registry-credentials", { method: "POST", body: JSON.stringify(input) }),
  updateRegistry: (id: string, input: RegistryCredentialInputRaw) =>
    request<RegistryCredentialView>(`/api/v1/registry-credentials/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  removeRegistry: (id: string) => request<void>(`/api/v1/registry-credentials/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------- company context

export interface ContextDocumentView extends ContextDocumentSummary {
  body: string;
  latestVersion: number;
  canManage: boolean;
  createdBy: string;
  createdAt: string;
}

export interface ContextVersionView {
  version: number;
  title: string;
  changeNote: string | null;
  createdBy: string;
  createdAt: string;
}

export interface ContextDocumentDraft {
  slug: string;
  title: string;
  category: ContextCategory;
  priority: ContextPriority;
  summary: string;
  body: string;
  scope: ContextScope;
  changeNote?: string;
}

export interface ProjectContext {
  guidance: string;
  required: { id: string; title: string }[];
  documents: ContextDocumentSummary[];
}

export const contextApi = {
  list: () => request<{ documents: (ContextDocumentSummary & { canManage: boolean })[]; guidance: string }>("/api/v1/context-documents"),
  get: (id: string, opts: { version?: number; projectId?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.version) params.set("version", String(opts.version));
    if (opts.projectId) params.set("projectId", opts.projectId);
    return request<ContextDocumentView>(`/api/v1/context-documents/${id}${params.size ? `?${params}` : ""}`);
  },
  versions: (id: string, projectId?: string) =>
    request<{ versions: ContextVersionView[] }>(`/api/v1/context-documents/${id}/versions${projectId ? `?projectId=${projectId}` : ""}`),
  create: (draft: ContextDocumentDraft) => request<ContextDocumentView>("/api/v1/context-documents", { method: "POST", body: JSON.stringify(draft) }),
  update: (id: string, draft: ContextDocumentDraft) =>
    request<ContextDocumentView>(`/api/v1/context-documents/${id}`, { method: "PUT", body: JSON.stringify(draft) }),
  remove: (id: string) => request<void>(`/api/v1/context-documents/${id}`, { method: "DELETE" }),
  forProject: (projectId: string) => request<ProjectContext>(`/api/v1/projects/${projectId}/context`),
};

// ---------------------------------------------------------------- connection map

export type EnvironmentConnectionsView =
  | { tier: EnvironmentTier; namespace: string; available: false; reason: "not_reporting" | "not_enabled"; observedAt?: string; stale?: boolean }
  | (ConnectionMap & {
      tier: EnvironmentTier;
      available: true;
      observedAt: string;
      stale: boolean;
      source: string;
      live: boolean;
      coverageHours: number;
      truncated: boolean;
    });

export const connectionsApi = {
  get: (projectId: string, tier: string) =>
    request<EnvironmentConnectionsView>(`/api/v1/projects/${projectId}/environments/${tier}/connections`),
};

/** One environment's pod logs and events, read through the cluster agent. */
export interface LogLine {
  time?: string;
  text: string;
}
export interface ContainerLogs {
  name: string;
  ready?: boolean;
  restarts?: number;
  lastTermination?: string;
  waiting?: string;
  lines: LogLine[];
  truncated: boolean;
  error?: string;
}
export interface PodLogs {
  name: string;
  phase: string;
  service?: string;
  node?: string;
  startedAt?: string;
  containers: ContainerLogs[];
}
export interface KubeEvent {
  type: string;
  reason: string;
  message: string;
  object: string;
  count?: number;
  lastSeen?: string;
}
export interface EnvironmentLogs {
  environment: string;
  tier: EnvironmentTier;
  cluster: string;
  namespace: string;
  pods: PodLogs[];
  events: KubeEvent[];
  collectedAt: string;
}
export interface LogsQuery {
  service?: string;
  tailLines?: number;
  sinceSeconds?: number;
  previous?: boolean;
}

export const logsApi = {
  get: (projectId: string, environment: string, query: LogsQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
    const qs = params.size ? `?${params}` : "";
    return request<EnvironmentLogs>(`/api/v1/projects/${projectId}/environments/${encodeURIComponent(environment)}/logs${qs}`);
  },
};

export type DeploymentRunState = "running" | "waiting_approval" | "rolling_out" | "succeeded" | "failed" | "aborted" | "superseded";
export interface DeploymentStep {
  name: string;
  state: "pending" | "running" | "done" | "failed" | "skipped";
  startedAt?: string;
  finishedAt?: string;
  message?: string;
}
export interface DeploymentRun {
  id: string;
  project: { id: string; slug: string | null; name: string | null };
  environment: string;
  tier: EnvironmentTier;
  cluster: string | null;
  namespace: string | null;
  state: DeploymentRunState;
  kind: "deploy" | "retry" | "rollback" | string;
  sourceRunId: string | null;
  steps: DeploymentStep[];
  requestedBy: string;
  actorType: string;
  approvalId: string | null;
  images: Record<string, string> | null;
  commit: { sha: string; changed: boolean | null } | null;
  error: string | null;
  finishedBy: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  spec?: string | null;
}

export const deploymentsApi = {
  list: (query: { projectId?: string; environment?: string; active?: boolean; limit?: number } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return request<{ items: DeploymentRun[] }>(`/api/v1/deployments${params.size ? `?${params}` : ""}`);
  },
  get: (id: string) => request<DeploymentRun>(`/api/v1/deployments/${id}`),
  abort: (id: string, body: { reason?: string; rollback?: boolean }) =>
    request<DeploymentRun & { runId?: string; message?: string }>(`/api/v1/deployments/${id}/abort`, { method: "POST", body: JSON.stringify(body) }),
  rollback: (id: string) => request<{ runId?: string }>(`/api/v1/deployments/${id}/rollback`, { method: "POST", body: "{}" }),
  retry: (id: string) => request<{ runId?: string }>(`/api/v1/deployments/${id}/retry`, { method: "POST", body: "{}" }),
};

export type AgentUpgradeState = "verifying" | "waiting_for_agent" | "upgrading" | "done" | "failed" | "expired";
export interface AgentUpgrade {
  id: string;
  state: AgentUpgradeState;
  version: string;
  image: string;
  pinned: string | null;
  signer: string | null;
  error: string | null;
  running: boolean;
  requestedBy: string;
  createdAt: string;
  completedAt: string | null;
}
export interface AgentUpgradeStatus {
  cluster: string;
  agentVersion: string | null;
  controlPlaneVersion: string;
  compatibility: "supported" | "outdated" | "ahead" | "unknown";
  repository: string;
  available: { version: string; image: string } | null;
  unavailableReason: string | null;
  manualCommand: string;
  upgrades: AgentUpgrade[];
}

export const agentUpgradeApi = {
  status: (cluster: string) => request<AgentUpgradeStatus>(`/api/v1/clusters/${encodeURIComponent(cluster)}/agent/upgrade`),
  start: (cluster: string) =>
    request<{ upgrade: AgentUpgrade }>(`/api/v1/clusters/${encodeURIComponent(cluster)}/agent/upgrade`, { method: "POST", body: "{}" }),
  cancel: (cluster: string, id: string) =>
    request<{ upgrade: AgentUpgrade }>(`/api/v1/clusters/${encodeURIComponent(cluster)}/agent/upgrade/${id}/cancel`, { method: "POST", body: "{}" }),
};

// ---------------------------------------------------------------- SCIM

export interface ScimTokenView {
  id: string;
  name: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export const scimApi = {
  tokens: () => request<{ tokens: ScimTokenView[]; baseUrl: string }>("/api/v1/admin/scim-tokens"),
  createToken: (name: string) =>
    request<{ id: string; name: string; token: string; baseUrl: string }>("/api/v1/admin/scim-tokens", { method: "POST", body: JSON.stringify({ name }) }),
  revokeToken: (id: string) => request<void>(`/api/v1/admin/scim-tokens/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------- cost rates

export interface CostRatesView {
  currency: string;
  cpuCoreHour: number;
  memoryGiBHour: number;
  storageGiBMonth: number;
  hoursPerMonth: number;
  custom: boolean;
  defaults: { cpuCoreHour: number; memoryGiBHour: number; storageGiBMonth: number };
}

export const costRatesApi = {
  get: () => request<CostRatesView>("/api/v1/cost-rates"),
  save: (rates: { cpuCoreHour: number; memoryGiBHour: number; storageGiBMonth: number }) =>
    request<CostRatesView>("/api/v1/admin/cost-rates", { method: "PUT", body: JSON.stringify(rates) }),
};
