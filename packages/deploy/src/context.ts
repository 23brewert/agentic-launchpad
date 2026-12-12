import type { EnvironmentTier } from "@launchpad/core";
import type { CatalogKind } from "./spec.js";

/** A Kubernetes object as plain data, ready to serialize to YAML. */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  [field: string]: unknown;
}

/** Namespace-level limits. Org admins set these per tier (company, team, project). */
export interface EnvironmentQuota {
  /** Sum of CPU requests and limits allowed in the namespace. */
  cpu: string;
  memory: string;
  /** Total persistent volume storage requested in the namespace. */
  storage: string;
  pods: number;
  persistentVolumeClaims: number;
}

export const DEFAULT_QUOTAS: Record<EnvironmentTier, EnvironmentQuota> = {
  dev: { cpu: "4", memory: "8Gi", storage: "50Gi", pods: 30, persistentVolumeClaims: 10 },
  test: { cpu: "4", memory: "8Gi", storage: "50Gi", pods: 30, persistentVolumeClaims: 10 },
  stage: { cpu: "8", memory: "16Gi", storage: "200Gi", pods: 60, persistentVolumeClaims: 30 },
  prod: { cpu: "16", memory: "32Gi", storage: "500Gi", pods: 120, persistentVolumeClaims: 30 },
};

/**
 * Catalog instance counts by tier: a single persistent pod in dev and test, a
 * replicated set in stage and prod. Admins can override these per org.
 */
export const DEFAULT_CATALOG_REPLICAS: Record<EnvironmentTier, number> = {
  dev: 1,
  test: 1,
  stage: 3,
  prod: 3,
};

/** Namespaces where the catalog operators run; they must reach the instances they manage. */
export const DEFAULT_OPERATOR_NAMESPACES: Record<CatalogKind, string> = {
  postgres: "cnpg-system",
  redis: "redis-operator",
  bucket: "minio-operator",
};

/** Everything the renderer needs besides the spec. The platform fills this in. */
/** How an environment's ingresses get certificates. */
export interface IngressTls {
  /** Name of the cert-manager issuer. */
  issuer: string;
  /** ClusterIssuer (default) serves every namespace; an Issuer must exist in each environment's namespace. */
  issuerKind?: "ClusterIssuer" | "Issuer";
  /**
   * Redirect plain HTTP to HTTPS. Rendered for Traefik (a redirectScheme
   * Middleware) and ingress-nginx (force-ssl-redirect), picked by the ingress
   * class name; other controllers keep their own default.
   */
  redirect?: boolean;
}

export interface RenderContext {
  /** Project slug, a DNS label. */
  project: string;
  /** The environment's level: decides replicas, protections and the prod host. */
  tier: EnvironmentTier;
  /**
   * The environment's name, such as uat or qa-eu. Namespaces, GitOps paths and
   * hosts use it, so two environments on one level never collide. Defaults to
   * the level, which is what every environment was called before names existed.
   */
  environment?: string;
  /** Owning team and cost center, copied onto every object for cost and usage reports. */
  team?: string;
  costCenter?: string;
  /**
   * The image each service runs in this environment, pinned by digest, for
   * example ghcr.io/acme/web@sha256:... The gates decide these, not the agent.
   */
  images: Record<string, string>;
  /** Base domain for ingress hosts on the target cluster, for example apps.example.internal. */
  baseDomain: string;
  ingressClassName?: string;
  /** cert-manager ClusterIssuer for ingress TLS. TLS is skipped when unset. tls wins over it. */
  tlsClusterIssuer?: string;
  /** HTTPS for ingresses: the cert-manager issuer, its kind, and whether plain HTTP redirects. Wins over tlsClusterIssuer. */
  tls?: IngressTls;
  /** Namespace of the ingress controller, allowed through the network policy. */
  ingressControllerNamespace?: string;
  /** Namespaces of the ingress controllers; wins over ingressControllerNamespace. Default kube-system. */
  ingressControllerNamespaces?: string[];
  /** Namespaces of Prometheus or other scrapers, let in to every pod. Default none. */
  monitoringNamespaces?: string[];
  quota?: EnvironmentQuota;
  catalogReplicas?: Partial<Record<EnvironmentTier, number>>;
  operatorNamespaces?: Partial<Record<CatalogKind, string>>;
  /**
   * Images the org's allowlist approves for catalog services, keyed by kind and
   * then by major version ("default" when the spec names none). PostgreSQL and
   * buckets fall back to the operator's default image; Redis has none.
   */
  catalogImages?: Partial<Record<CatalogKind | "redis-sentinel", Record<string, string>>>;
  storageClassName?: string;
  /**
   * Secret stores this project may use in this tier, by store name, already
   * resolved for the environment. Launchpad fills these from the stores
   * admins connected; launchpad.yaml can only name them.
   */
  secretStores?: Record<string, ResolvedSecretStore>;
  /**
   * Credentials for private registries this project may use in this tier,
   * with their secret store already resolved for the environment. Services
   * whose image a credential covers pull with it.
   */
  registryCredentials?: ResolvedRegistryCredential[];
  /** Values people set for this environment's inputs, by input name. */
  inputs?: Record<string, string>;
  /** Whether the cluster lets apps expose TCP and UDP ports through LoadBalancer Services. Default false. */
  loadBalancers?: boolean;
}

export interface ResolvedSecretStore {
  /** External Secrets spec.provider block, with credentials as references only. */
  provider: Record<string, unknown>;
  /** Prefix every key is read under, for example shop/dev/. */
  keyPrefix: string;
  refreshInterval: string;
}

export interface ResolvedRegistryCredential {
  name: string;
  /** Registry host with an optional path prefix, such as ghcr.io/example-org. */
  registry: string;
  /** The secret store's name and its provider resolved for this environment. */
  storeName: string;
  store: ResolvedSecretStore;
  /** Full key in the store; not under the project's prefix. */
  key: string;
  usernameProperty: string;
  passwordProperty: string;
}

export class RenderError extends Error {
  /** A specific reason callers can act on, such as catalog_image_missing. */
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "RenderError";
    this.code = code;
  }
}

/** The name an environment goes by in namespaces, paths and hosts. */
export function environmentName(
  ctx: Pick<RenderContext, "tier" | "environment">,
): string {
  return ctx.environment ?? ctx.tier;
}
