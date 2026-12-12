import type { K8sObject } from "./context.js";

/** Kubernetes APIs every conformant cluster serves; nothing to install for them. */
export const BUILT_IN_APIS = new Set([
  "v1",
  "apps/v1",
  "batch/v1",
  "policy/v1",
  "networking.k8s.io/v1",
  "autoscaling/v2",
  "rbac.authorization.k8s.io/v1",
  "storage.k8s.io/v1",
]);

export interface Operator {
  /** Short name people know it by. */
  name: string;
  /** The API group/version Launchpad renders for it. */
  apiVersion: string;
  /** What in launchpad.yaml needs it. */
  usedFor: string;
  /** Shell commands that install it with Helm. */
  install: string;
  /** Needed only for an optional feature, so the Clusters page does not list it as missing everywhere. */
  optional?: boolean;
}

/** The operators behind the service catalog and secrets, by the API they serve. */
export const OPERATORS: Operator[] = [
  {
    name: "CloudNativePG",
    apiVersion: "postgresql.cnpg.io/v1",
    usedFor: "postgres dependencies",
    install: [
      "helm repo add cnpg https://cloudnative-pg.github.io/charts",
      "helm upgrade --install cnpg cnpg/cloudnative-pg -n cnpg-system --create-namespace",
    ].join("\n"),
  },
  {
    name: "Redis Operator (OT-Container-Kit)",
    apiVersion: "redis.redis.opstreelabs.in/v1beta2",
    usedFor: "redis dependencies",
    install: [
      "helm repo add ot-helm https://ot-container-kit.github.io/helm-charts/",
      "helm upgrade --install redis-operator ot-helm/redis-operator -n redis-operator --create-namespace",
    ].join("\n"),
  },
  {
    name: "MinIO Operator",
    apiVersion: "minio.min.io/v2",
    usedFor: "object storage dependencies",
    install: [
      "helm repo add minio-operator https://operator.min.io",
      "helm upgrade --install minio-operator minio-operator/operator -n minio-operator --create-namespace",
    ].join("\n"),
  },
  {
    name: "External Secrets Operator",
    apiVersion: "external-secrets.io/v1",
    usedFor: "secrets from a secret store",
    install: [
      "helm repo add external-secrets https://charts.external-secrets.io",
      "helm upgrade --install external-secrets external-secrets/external-secrets -n external-secrets --create-namespace",
    ].join("\n"),
  },
  {
    name: "Traefik CRDs",
    apiVersion: "traefik.io/v1alpha1",
    usedFor: "the HTTP to HTTPS redirect on a cluster whose ingress class is Traefik",
    install: [
      "# RKE2's bundled Traefik installs them. For a Traefik you installed with Helm:",
      "helm repo add traefik https://traefik.github.io/charts",
      "helm upgrade --install traefik-crds traefik/traefik-crds -n traefik --create-namespace",
    ].join("\n"),
    optional: true,
  },
  {
    name: "Cilium",
    apiVersion: "cilium.io/v2",
    usedFor: "egress rules that name a host instead of a CIDR",
    install: [
      "# Cilium is the cluster's network plugin; it cannot be added beside another one.",
      "# New RKE2 clusters: set cni: cilium in /etc/rancher/rke2/config.yaml before the first start.",
      "# Existing clusters: see docs/cilium-migration.md (risky), or use cidr egress rules instead.",
    ].join("\n"),
    optional: true,
  },
  {
    name: "Argo Rollouts",
    apiVersion: "argoproj.io/v1alpha1",
    usedFor: "canary and blue-green releases (services[].rollout)",
    install: [
      "helm repo add argo https://argoproj.github.io/argo-helm",
      "helm upgrade --install argo-rollouts argo/argo-rollouts --version 2.44.0 \\",
      "  --namespace argo-rollouts --create-namespace",
    ].join("\n"),
    optional: true,
  },
];

export interface MissingApi {
  apiVersion: string;
  kinds: string[];
  operator?: Operator;
}

/**
 * The APIs rendered objects need that the cluster does not serve. Undefined
 * when the cluster has not reported its APIs (agents older than this check),
 * so callers skip the check instead of refusing.
 */
export function missingApis(objects: readonly Pick<K8sObject, "apiVersion" | "kind">[], served: readonly string[] | undefined): MissingApi[] | undefined {
  if (!served || served.length === 0) return undefined;
  const have = new Set(served);
  const missing = new Map<string, Set<string>>();
  for (const o of objects) {
    if (BUILT_IN_APIS.has(o.apiVersion) || have.has(o.apiVersion)) continue;
    const kinds = missing.get(o.apiVersion) ?? new Set<string>();
    kinds.add(o.kind);
    missing.set(o.apiVersion, kinds);
  }
  return [...missing].map(([apiVersion, kinds]) => {
    const operator = OPERATORS.find((op) => op.apiVersion === apiVersion);
    return { apiVersion, kinds: [...kinds].sort(), ...(operator ? { operator } : {}) };
  });
}

/** Which catalog operators a cluster has, for the Clusters page. */
export function operatorStatus(served: readonly string[] | undefined): (Operator & { installed: boolean })[] | undefined {
  if (!served || served.length === 0) return undefined;
  const have = new Set(served);
  return OPERATORS.filter((op) => !op.optional).map((op) => ({ ...op, installed: have.has(op.apiVersion) }));
}

export interface ReportedIngressClass {
  name: string;
  controller: string;
  default?: boolean;
}

/**
 * Why an environment's ingresses would never be served: the class the cluster
 * renders has no IngressClass, or no class is set and none is the default.
 * Undefined when there is no ingress, or the agent has not reported classes.
 */
export function ingressClassProblem(
  className: string | null | undefined,
  classes: readonly ReportedIngressClass[] | undefined,
  objects: readonly Pick<K8sObject, "kind">[],
): string | undefined {
  if (!classes || classes.length === 0 || !objects.some((o) => o.kind === "Ingress")) return undefined;
  const list = classes.map((c) => `${c.name} (${c.controller}${c.default ? ", default" : ""})`).join(", ");
  if (className) {
    return classes.some((c) => c.name === className) ? undefined : `the cluster has no IngressClass "${className}"; it has ${list}`;
  }
  return classes.some((c) => c.default) ? undefined : `no ingress class is set for the cluster and none of its IngressClasses is the default; it has ${list}`;
}
