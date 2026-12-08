import type {
  Branding,
  BrandingOverrides,
  CreateRegistryMirrorInput,
  EnvironmentTier,
  MirrorKind,
  OrgUnitKind,
  Role,
  UpgradePolicy,
} from "@launchpad/core";
import type { ConnectInfo } from "./connect/clients.js";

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
  namespace: string;
  clusterId: string | null;
  createdAt: string;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  teamId: string;
  costCenterId: string;
  repoUrl: string;
  createdAt: string;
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

export interface Cluster {
  name: string;
  baseDomain: string;
  ingressClassName: string | null;
  agentVersion: string | null;
  lastReportAt: string | null;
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
}

export interface DependencyStatus {
  name: string;
  kind: string;
  ready: boolean;
  message?: string;
}

/** One environment with where it runs and what its cluster agent last reported. */
export interface EnvironmentView {
  tier: EnvironmentTier;
  namespace: string;
  cluster: { name: string; baseDomain: string } | null;
  status: null | {
    phase: "ready" | "progressing" | "degraded";
    observedAt: string;
    receivedAt: string;
    stale: boolean;
    urls: Record<string, string>;
    services: ServiceStatus[];
    dependencies: DependencyStatus[];
  };
}

/** An HTTP error from the API, with the API's error code and message when it sent them. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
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
  const body = (await response.json().catch(() => undefined)) as { error?: string; message?: string } | undefined;
  if (!response.ok) {
    // The Vite dev proxy answers 5xx without a JSON body when the API is down.
    if (response.status >= 500 && !body?.error) throw new ApiUnreachableError(`http_${response.status}`);
    throw new ApiError(response.status, body?.error ?? `http_${response.status}`, body?.message);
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
  projectAccess: (id: string) => request<{ items: RoleBinding[] }>(`/api/v1/projects/${id}/role-bindings`),
  createProject: (input: { slug: string; name: string; teamId: string; costCenter: string; repoUrl: string }) =>
    request<ProjectDetail>("/api/v1/projects", { method: "POST", body: JSON.stringify(input) }),
  roleBindings: () => request<{ items: RoleBinding[] }>("/api/v1/role-bindings"),
  createRoleBinding: (input: NewRoleBinding) =>
    request<RoleBinding>("/api/v1/role-bindings", { method: "POST", body: JSON.stringify(input) }),
  deleteRoleBinding: (id: string) => request<void>(`/api/v1/role-bindings/${id}`, { method: "DELETE" }),
  environments: (projectId: string) => request<{ items: EnvironmentView[] }>(`/api/v1/projects/${projectId}/environments`),
  placeEnvironment: (projectId: string, tier: EnvironmentTier, cluster: string | null) =>
    request<void>(`/api/v1/projects/${projectId}/environments/${tier}/cluster`, {
      method: "PUT",
      body: JSON.stringify({ cluster }),
    }),
  clusters: () => request<{ items: Cluster[] }>("/api/v1/clusters"),
  createCluster: (input: { name: string; baseDomain: string; ingressClassName?: string }) =>
    request<{ cluster: Cluster; token: string }>("/api/v1/clusters", { method: "POST", body: JSON.stringify(input) }),
  rotateClusterToken: (name: string) =>
    request<{ token: string }>(`/api/v1/clusters/${encodeURIComponent(name)}/token`, { method: "POST", body: "{}" }),
  brandingSettings: () => request<BrandingSettings>("/api/v1/admin/branding"),
  saveBranding: (overrides: BrandingOverrides) =>
    request<Branding>("/api/v1/admin/branding", { method: "PUT", body: JSON.stringify(overrides) }),
  resetBranding: () => request<void>("/api/v1/admin/branding", { method: "DELETE" }),
  upgradePolicy: () => request<UpgradePolicySettings>("/api/v1/admin/upgrade-policy"),
  saveUpgradePolicy: (policy: UpgradePolicy) =>
    request<UpgradePolicySettings>("/api/v1/admin/upgrade-policy", { method: "PUT", body: JSON.stringify(policy) }),
  mirrors: () => request<{ items: RegistryMirror[] }>("/api/v1/admin/registry-mirrors"),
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
};

/** Full-page redirect into the OIDC flow; the API sends the browser back to returnTo. */
export function oidcLoginUrl(returnTo: string): string {
  return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}
