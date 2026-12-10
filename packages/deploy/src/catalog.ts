import {
  DEFAULT_CATALOG_REPLICAS,
  RenderError,
  type K8sObject,
  type RenderContext,
} from "./context.js";
import { LABELS, commonLabels, envPrefix, namespaceName } from "./labels.js";
import { forTier, type CatalogKind, type Dependency, type LaunchpadSpec } from "./spec.js";
import { ENVIRONMENT_TIERS } from "@launchpad/core";

/**
 * Catalog services run on operators installed once per cluster:
 * CloudNativePG for PostgreSQL, the OT-Container-Kit Redis operator, and the
 * MinIO operator for buckets. The renderer only writes their custom resources.
 */

/** Name of the single MinIO tenant that holds every bucket in one environment. */
export const BUCKET_TENANT = "objects";

/** A secret the cluster agent must create with random values when it is missing. */
export interface GeneratedSecret {
  name: string;
  /** Keys filled with random URL-safe strings. */
  keys: string[];
  /**
   * Optional extra keys built from the random ones, with ${key} placeholders.
   * MinIO reads its root credentials from a config.env file in this form.
   */
  templates?: Record<string, string>;
}

export interface EnvFromSecret {
  name: string;
  valueFrom: { secretKeyRef: { name: string; key: string } };
}
export interface EnvValue {
  name: string;
  value: string;
}
export type EnvVar = EnvValue | EnvFromSecret;

export interface CatalogRender {
  objects: K8sObject[];
  secrets: GeneratedSecret[];
  /** Env vars to inject into each service that `uses` the dependency, by dependency name. */
  connections: Record<string, EnvVar[]>;
}

const DEFAULT_STORAGE: Record<CatalogKind, string> = {
  postgres: "5Gi",
  redis: "1Gi",
  bucket: "10Gi",
};

function replicasFor(dep: Dependency, ctx: RenderContext): number {
  const tierDefault = ctx.catalogReplicas?.[ctx.tier] ?? DEFAULT_CATALOG_REPLICAS[ctx.tier];
  return forTier(dep.replicas, ctx.tier, tierDefault);
}

function storageFor(dep: Dependency, ctx: RenderContext): string {
  return forTier(dep.storage, ctx.tier, DEFAULT_STORAGE[dep.kind]);
}

/**
 * Images Launchpad uses for catalog services when neither the chart nor a
 * platform admin sets one. They are the images the operators are built and
 * tested with: the Redis operator needs its own Redis images (their
 * entrypoint writes redis.conf from the operator's settings, which the
 * official docker.io/library/redis image does not do), and CloudNativePG
 * needs its PostgreSQL operand images. Admins replace any of them, for
 * example with a copy in their own registry, on Admin > Images and mirrors.
 * Postgres without a version and buckets use the operator's own default.
 */
export const BUILTIN_CATALOG_IMAGES: Readonly<Record<CatalogKind | "redis-sentinel", Readonly<Record<string, string>>>> = {
  postgres: {
    "16": "ghcr.io/cloudnative-pg/postgresql:16.16-standard-trixie",
    "17": "ghcr.io/cloudnative-pg/postgresql:17.12-standard-trixie",
    "18": "ghcr.io/cloudnative-pg/postgresql:18.7-standard-trixie",
  },
  redis: {
    default: "quay.io/opstree/redis:v8.2.1",
    "8": "quay.io/opstree/redis:v8.2.1",
    "7": "quay.io/opstree/redis:v7.0.15",
  },
  // The operator publishes Sentinel 7 images; Sentinel 7 monitors Redis 8.
  "redis-sentinel": {
    default: "quay.io/opstree/redis-sentinel:v7.0.15",
    "8": "quay.io/opstree/redis-sentinel:v7.0.15",
    "7": "quay.io/opstree/redis-sentinel:v7.0.15",
  },
  bucket: {},
};

const CATALOG_IMAGE_EXAMPLES: Record<CatalogKind | "redis-sentinel", string> = {
  postgres: BUILTIN_CATALOG_IMAGES.postgres["18"]!,
  redis: BUILTIN_CATALOG_IMAGES.redis.default!,
  "redis-sentinel": BUILTIN_CATALOG_IMAGES["redis-sentinel"].default!,
  bucket: "quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z",
};

/** Says exactly which catalog image is missing and where a platform admin sets it. */
export function missingCatalogImage(kind: CatalogKind | "redis-sentinel", version: string | undefined, depName: string, why = ""): string {
  const key = version ?? "default";
  const known = Object.keys(BUILTIN_CATALOG_IMAGES[kind]).filter((v) => v !== "default");
  return (
    `no ${kind} image is set for version "${key}" (needed by dependency "${depName}"${why}). ` +
    (known.length ? `Launchpad has ${kind} images for version ${known.join(", ")}. ` : "") +
    `A platform admin adds one under Admin > Images and mirrors > Catalog service images (kind ${kind}, version ${key}), ` +
    `for example ${CATALOG_IMAGE_EXAMPLES[kind]}.` +
    (version ? ` Or remove version from the dependency to use the default image.` : "")
  );
}

function catalogImage(kind: CatalogKind | "redis-sentinel", version: string | undefined, ctx: RenderContext) {
  const allowed = ctx.catalogImages?.[kind];
  return allowed?.[version ?? "default"];
}

function meta(name: string, dep: Dependency, ctx: RenderContext) {
  return {
    name,
    namespace: namespaceName(ctx),
    labels: { ...commonLabels(ctx), [LABELS.dependency]: dep.name },
  };
}

function pvcTemplate(storage: string, ctx: RenderContext) {
  return {
    spec: {
      accessModes: ["ReadWriteOnce"],
      ...(ctx.storageClassName ? { storageClassName: ctx.storageClassName } : {}),
      resources: { requests: { storage } },
    },
  };
}

function renderPostgres(dep: Dependency, ctx: RenderContext, out: CatalogRender) {
  const image = catalogImage("postgres", dep.version, ctx);
  if (dep.version && !image) {
    throw new RenderError(
      missingCatalogImage("postgres", dep.version, dep.name),
      "catalog_image_missing",
    );
  }
  const instances = replicasFor(dep, ctx);
  out.objects.push({
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Cluster",
    metadata: meta(dep.name, dep, ctx),
    spec: {
      instances,
      ...(image ? { imageName: image } : {}),
      primaryUpdateStrategy: "unsupervised",
      enablePDB: instances > 1,
      storage: {
        size: storageFor(dep, ctx),
        ...(ctx.storageClassName ? { storageClass: ctx.storageClassName } : {}),
      },
      bootstrap: { initdb: { database: "app", owner: "app" } },
      inheritedMetadata: { labels: { ...commonLabels(ctx), [LABELS.dependency]: dep.name } },
    },
  });
  // CloudNativePG writes <cluster>-app with a ready-made connection URI.
  out.connections[dep.name] = [
    { name: `${envPrefix(dep.name)}_URL`, valueFrom: { secretKeyRef: { name: `${dep.name}-app`, key: "uri" } } },
  ];
}

function renderRedis(dep: Dependency, ctx: RenderContext, out: CatalogRender) {
  const image = catalogImage("redis", dep.version, ctx);
  if (!image) {
    throw new RenderError(
      missingCatalogImage("redis", dep.version, dep.name),
      "catalog_image_missing",
    );
  }
  const secretName = `${dep.name}-redis-auth`;
  out.secrets.push({ name: secretName, keys: ["password"] });
  const replicas = replicasFor(dep, ctx);
  const kubernetesConfig = {
    image,
    imagePullPolicy: "IfNotPresent",
    redisSecret: { name: secretName, key: "password" },
    resources: {
      requests: { cpu: "100m", memory: "128Mi" },
      limits: { cpu: "500m", memory: "256Mi" },
    },
  };
  // Launchpad namespaces enforce the restricted Pod Security Standard, so the
  // operator's pods must drop every capability and forbid privilege escalation.
  const podSecurityContext = { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } };
  const securityContext = {
    allowPrivilegeEscalation: false,
    capabilities: { drop: ["ALL"] },
    runAsNonRoot: true,
    seccompProfile: { type: "RuntimeDefault" },
  };
  const common = {
    kubernetesConfig,
    podSecurityContext,
    securityContext,
    storage: { volumeClaimTemplate: pvcTemplate(storageFor(dep, ctx), ctx) },
  };
  let host: string;
  if (replicas === 1) {
    out.objects.push({
      apiVersion: "redis.redis.opstreelabs.in/v1beta2",
      kind: "Redis",
      metadata: meta(dep.name, dep, ctx),
      spec: common,
    });
    host = dep.name;
  } else {
    const sentinelImage = catalogImage("redis-sentinel", dep.version, ctx);
    if (!sentinelImage) {
      throw new RenderError(
        missingCatalogImage("redis-sentinel", dep.version, dep.name, `, because Redis runs replicated in ${ctx.tier}`),
        "catalog_image_missing",
      );
    }
    out.objects.push({
      apiVersion: "redis.redis.opstreelabs.in/v1beta2",
      kind: "RedisReplication",
      metadata: meta(dep.name, dep, ctx),
      spec: {
        ...common,
        clusterSize: replicas,
        sentinel: {
          size: 3,
          image: sentinelImage,
          resolveHostnames: "yes",
          announceHostnames: "yes",
          podSecurityContext,
          securityContext,
        },
      },
    });
    // The operator points <name>-master at whichever pod Sentinel elected.
    host = `${dep.name}-master`;
  }
  const prefix = envPrefix(dep.name);
  out.connections[dep.name] = [
    { name: `${prefix}_HOST`, value: host },
    { name: `${prefix}_PORT`, value: "6379" },
    { name: `${prefix}_PASSWORD`, valueFrom: { secretKeyRef: { name: secretName, key: "password" } } },
  ];
}

function renderBuckets(deps: Dependency[], ctx: RenderContext, out: CatalogRender) {
  if (deps.length === 0) return;
  const first = deps[0]!;
  const servers = Math.max(...deps.map((d) => replicasFor(d, ctx)));
  // Erasure coding needs at least 4 drives once there is more than one server.
  const volumesPerServer = servers === 1 ? 1 : Math.max(1, Math.ceil(4 / servers));
  const storage = deps.map((d) => storageFor(d, ctx)).sort(compareQuantity).at(-1)!;
  const image = catalogImage("bucket", first.version, ctx);
  const configSecret = `${BUCKET_TENANT}-config`;
  const userSecret = `${BUCKET_TENANT}-user`;
  out.secrets.push(
    {
      name: configSecret,
      keys: ["rootUser", "rootPassword"],
      templates: {
        "config.env": 'export MINIO_ROOT_USER="${rootUser}"\nexport MINIO_ROOT_PASSWORD="${rootPassword}"\n',
      },
    },
    { name: userSecret, keys: ["CONSOLE_ACCESS_KEY", "CONSOLE_SECRET_KEY"] },
  );
  out.objects.push({
    apiVersion: "minio.min.io/v2",
    kind: "Tenant",
    metadata: {
      name: BUCKET_TENANT,
      namespace: namespaceName(ctx),
      labels: { ...commonLabels(ctx), [LABELS.dependency]: deps.map((d) => d.name).join(".") },
    },
    spec: {
      ...(image ? { image } : {}),
      configuration: { name: configSecret },
      users: [{ name: userSecret }],
      buckets: deps.map((d) => ({ name: d.name })),
      requestAutoCert: true,
      pools: [
        {
          name: "pool-0",
          servers,
          volumesPerServer,
          volumeClaimTemplate: { metadata: { name: "data" }, ...pvcTemplate(storage, ctx) },
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containerSecurityContext: {
            runAsNonRoot: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
        },
      ],
    },
  });
  for (const dep of deps) {
    const prefix = envPrefix(dep.name);
    out.connections[dep.name] = [
      { name: `${prefix}_ENDPOINT`, value: `https://minio.${namespaceName(ctx)}.svc` },
      { name: `${prefix}_BUCKET`, value: dep.name },
      { name: `${prefix}_ACCESS_KEY_ID`, valueFrom: { secretKeyRef: { name: userSecret, key: "CONSOLE_ACCESS_KEY" } } },
      { name: `${prefix}_SECRET_ACCESS_KEY`, valueFrom: { secretKeyRef: { name: userSecret, key: "CONSOLE_SECRET_KEY" } } },
    ];
  }
}

const UNITS: Record<string, number> = {
  "": 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40,
};

/** Parses a Kubernetes quantity of the forms the spec allows. */
export function parseQuantity(q: string): number {
  const match = /^([0-9.]+)([a-zA-Z]*)$/.exec(q);
  if (!match || !(match[2]! in UNITS)) throw new RenderError(`cannot read quantity "${q}"`);
  return Number(match[1]) * UNITS[match[2]!]!;
}

function compareQuantity(a: string, b: string): number {
  return parseQuantity(a) - parseQuantity(b);
}

export function renderCatalog(deps: Dependency[], ctx: RenderContext): CatalogRender {
  const out: CatalogRender = { objects: [], secrets: [], connections: {} };
  for (const dep of deps) {
    if (dep.kind === "postgres") renderPostgres(dep, ctx, out);
    else if (dep.kind === "redis") renderRedis(dep, ctx, out);
  }
  renderBuckets(
    deps.filter((d) => d.kind === "bucket"),
    ctx,
    out,
  );
  return out;
}

/** A dependency the org's catalog images cannot run yet, found before anything is built or deployed. */
export interface CatalogImageIssue {
  path: string;
  severity: "error" | "warning";
  code: "catalog_image_missing";
  message: string;
}

/**
 * Checks a spec's dependencies against the allowed catalog images, so an agent
 * learns before building around Redis that the org has not allowed an image.
 */
export function catalogImageIssues(spec: LaunchpadSpec, images: RenderContext["catalogImages"]): CatalogImageIssue[] {
  const out: CatalogImageIssue[] = [];
  const has = (kind: CatalogKind | "redis-sentinel", version: string | undefined) => Boolean(images?.[kind]?.[version ?? "default"]);
  spec.dependencies.forEach((dep, i) => {
    const path = `dependencies[${i}]`;
    if (dep.kind === "redis" && !has("redis", dep.version)) {
      out.push({ path, severity: "error", code: "catalog_image_missing", message: missingCatalogImage("redis", dep.version, dep.name) });
    } else if (dep.kind === "postgres" && dep.version && !has("postgres", dep.version)) {
      out.push({ path, severity: "error", code: "catalog_image_missing", message: missingCatalogImage("postgres", dep.version, dep.name) });
    }
    if (dep.kind === "redis" && !has("redis-sentinel", dep.version)) {
      const replicated = ENVIRONMENT_TIERS.filter((tier) => forTier(dep.replicas, tier, DEFAULT_CATALOG_REPLICAS[tier]) > 1);
      if (replicated.length) {
        out.push({
          path,
          severity: "warning",
          code: "catalog_image_missing",
          message: missingCatalogImage("redis-sentinel", dep.version, dep.name, `, because Redis runs replicated in ${replicated.join(", ")}`),
        });
      }
    }
  });
  return out;
}
