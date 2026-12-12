import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { ENVIRONMENT_TIERS, EnvironmentTier } from "@launchpad/core";

/**
 * launchpad.yaml is the file an agent (or a person) writes next to an app to
 * say what it needs to run: its containers and the catalog services they use.
 * It is language agnostic: every service is a container image and a port.
 */
export const SPEC_API_VERSION = "launchpad/v1alpha1";

/** DNS-1123 label, short enough to combine into `<service>-<project>-<tier>`. */
const Name = z
  .string()
  .min(1)
  .max(30)
  .regex(/^[a-z]([-a-z0-9]*[a-z0-9])?$/, {
    message: "use lowercase letters, digits and hyphens; start with a letter and end with a letter or digit",
  })
  .meta({ allowed: "1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit" });

const Quantity = z
  .string()
  .regex(/^[0-9]+(\.[0-9]+)?(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/, {
    message: 'use a Kubernetes quantity such as "250m", "1", "512Mi" or "10Gi"',
  })
  .meta({ allowed: "a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi" });

/** A value that is either the same in every environment or set per tier. */
function perTier<T extends z.ZodType>(schema: T) {
  return z.union([schema, z.partialRecord(EnvironmentTier, schema)]).meta({ perTier: true });
}

const EnvVarName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
    message: "environment variable names use letters, digits and underscores, and do not start with a digit",
  })
  .meta({ allowed: "letters, digits and underscores, not starting with a digit" });

const Port = z.number().int().min(1).max(65535).meta({ allowed: "a whole number from 1 to 65535" });

export const Resources = z
  .object({
    cpu: Quantity.default("250m").meta({ description: "CPU the container requests and is limited to, in cores (250m is a quarter core).", examples: ["250m", "1"] }),
    memory: Quantity.default("256Mi").meta({ description: "Memory the container requests and is limited to.", examples: ["256Mi", "1Gi"] }),
  })
  .strict()
  .meta({ description: "CPU and memory for each replica. Requests equal limits." });
export type Resources = z.infer<typeof Resources>;

export const HealthCheck = z
  .object({
    path: z
      .string()
      .startsWith("/")
      .default("/healthz")
      .meta({
        description:
          "HTTP path that answers 2xx when the service is ready. Kubernetes calls the pod directly on the container port, not through the ingress, so use the app's own path and never let it depend on a catalog service being up.",
        allowed: "a path starting with /",
        examples: ["/healthz"],
      }),
    /** Defaults to path. */
    livenessPath: z
      .string()
      .startsWith("/")
      .optional()
      .meta({
        description:
          "Path for the liveness probe only, which restarts the pod when it fails. Defaults to path. Set it to an endpoint that does not check dependencies when path does, so a database outage takes pods out of traffic without restarting them.",
        allowed: "a path starting with /",
        examples: ["/livez"],
      }),
    /** Defaults to the service port. */
    port: Port.optional().meta({ description: "Port to probe. Defaults to the service's port." }),
  })
  .strict()
  .meta({ description: "Startup, readiness and liveness probes. Without it, a TCP check on port." });

export const Ingress = z
  .object({
    path: z
      .string()
      .startsWith("/")
      .default("/")
      .meta({
        description: "Path prefix this service serves. Passed to the app unchanged unless stripPath is true; the longest matching prefix wins.",
        allowed: "a path starting with /",
        examples: ["/", "/api"],
      }),
    /**
     * Host label for this service. The platform appends the project, tier and
     * the cluster's base domain, so agents never pick a full hostname.
     */
    host: Name.optional().meta({
      description:
        "Host label. The public host is <host>-<project>-<tier>.<base-domain> (no tier in prod). Defaults to the service name, so services that should share one origin need the same host.",
      examples: ["app"],
    }),
    stripPath: z.boolean().default(false).meta({
      description:
        "Remove path from the request before it reaches the app, so a request for /api/orders arrives as /orders. Works on Traefik and ingress-nginx clusters; deploys to other ingress classes are refused.",
    }),
  })
  .strict()
  .meta({
    description:
      "Expose the service over HTTP(S) on the cluster's ingress. HTTPS, certificates and redirects are set by the platform per cluster; there is no TLS field here.",
  });

/** Build context and Dockerfile of a service, relative to the repository root. */
export const Build = z
  .object({
    context: z.string().min(1).max(200).default(".").meta({ description: "Build context directory, relative to the repository root.", examples: [".", "backend"] }),
    dockerfile: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .meta({ description: "Dockerfile path, relative to the repository root. Defaults to <context>/Dockerfile.", examples: ["backend/Dockerfile"] }),
  })
  .strict()
  .meta({ description: "Where the image is built from. The platform never builds; check_compliance pairs the service with this Dockerfile and CI templates read it." });

/** A key in the org's secret manager, relative to the store's prefix for the project and tier. */
const RemoteKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.\-/]+$/, { message: "use letters, digits and - _ . /" })
  .refine((v) => !v.startsWith("/") && !v.split("/").includes(".."), {
    message: "keys are relative to the store's prefix: no leading / and no ..",
  })
  .meta({ allowed: "letters, digits and - _ . /, up to 200 characters; no leading / and no .." });

/** Kubernetes Secret data keys. */
const PropertyName = z
  .string()
  .regex(/^[-._a-zA-Z0-9]{1,253}$/, { message: "use letters, digits and - _ ." })
  .meta({ allowed: "letters, digits and - _ ." });

const SecretUse = z
  .string()
  .regex(/^[a-z]([-a-z0-9]*[a-z0-9])?(\.[-._a-zA-Z0-9]+)?$/, {
    message: 'use "<secret>" or "<secret>.<property>"',
  })
  .meta({ allowed: "<secret> or <secret>.<property>, naming an entry under secrets" });

/**
 * A secret the app reads from one of the org's secret stores. The platform
 * syncs it into the namespace with the External Secrets Operator; the value
 * never appears in this file, in Git or in Launchpad.
 */
/**
 * A setting a person must provide per environment before it can deploy, such
 * as a partner account id or a feature URL. Values are set in the portal or
 * the API by a human, never by an agent and never in this file. Credentials
 * are not inputs: declare them under secrets.
 */
export const InputRef = z
  .object({
    name: Name.meta({ description: "Input name; services read it with inputEnv.", examples: ["partner-id"] }),
    description: z.string().min(1).max(500).meta({ description: "What the person should enter, shown next to the field.", allowed: "1 to 500 characters" }),
    /** Tiers that need it; all tiers when left out. */
    tiers: z.array(EnvironmentTier).min(1).optional().meta({ description: "Environment levels that need it. All when left out." }),
    /** An example value shown to the person filling it in. */
    example: z.string().max(200).optional().meta({ description: "Example value shown to the person filling it in." }),
  })
  .strict()
  .meta({ description: "A plain setting a person sets per environment before it deploys. Never a credential." });
export type InputRef = z.infer<typeof InputRef>;

export const SecretRef = z
  .object({
    name: Name.meta({ description: "Secret name in this file; services read it with secretEnv.", examples: ["stripe"] }),
    /** A store an admin connected; list_secret_stores shows the ones this project may use. */
    store: Name.meta({ description: "A secret store an admin connected. list_secret_stores shows the ones this project may use.", examples: ["corp-vault"] }),
    /** Key in the store, under the store's prefix for this project and tier. */
    key: perTier(RemoteKey).meta({
      description: "Key in the store, under the store's prefix for the project and environment (by default <project>/<tier>/).",
      examples: ["stripe", { dev: "stripe-test", prod: "stripe" }],
    }),
    /** Fields of a structured secret (JSON or key/value). Omit for a single value. */
    properties: z
      .array(PropertyName)
      .min(1)
      .max(50)
      .optional()
      .meta({ description: "Fields of a structured secret (JSON or key/value), 1 to 50. Leave out for a single value.", examples: [["api_key", "webhook_secret"]] }),
  })
  .strict()
  .meta({ description: "A secret synced from one of the org's secret stores. The value never appears in this file, in Git or in Launchpad." });
export type SecretRef = z.infer<typeof SecretRef>;

/** Env var names that look like credentials, which must come from secrets rather than plain env. */
const CREDENTIAL_NAME = /(^|_)(PASSWORD|PASSWD|PASSPHRASE|SECRET|SECRET_KEY|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|CREDENTIALS?)$/i;

const Hostname = z
  .string()
  .toLowerCase()
  .max(253)
  .regex(/^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/, { message: "use a hostname such as api.stripe.com, or *.example.com for its subdomains" });

export const EgressRule = z
  .object({
    cidr: z
      .string()
      .regex(/^[0-9a-fA-F:.]+\/[0-9]{1,3}$/, { message: "use CIDR notation such as 203.0.113.0/24" })
      .optional()
      .meta({ description: "External network the app calls. Give cidr or host, not both.", allowed: "IPv4 or IPv6 CIDR", examples: ["203.0.113.0/24"] }),
    host: Hostname.optional().meta({
      description:
        "External hostname the app calls, or *.domain for its subdomains. Needs Cilium on the cluster (rendered as a CiliumNetworkPolicy); deploys to other clusters are refused. Give cidr or host, not both.",
      allowed: "a hostname, or *. followed by a domain",
      examples: ["api.stripe.com", "*.s3.amazonaws.com"],
    }),
    ports: z.array(Port).min(1).meta({ description: "TCP ports on that network or host.", examples: [[443]] }),
  })
  .strict()
  .refine((r) => (r.cidr === undefined) !== (r.host === undefined), { message: "give either cidr or host" })
  .meta({ description: "An external network or hostname the app may call." });
export type EgressRule = z.infer<typeof EgressRule>;

/** Per-service network rules, on top of the app-wide ones. */
export const ServiceNetwork = z
  .object({
    from: z
      .array(Name)
      .optional()
      .meta({
        description:
          "Services in this app that may call this one. Leave it out to accept every service in the app; [] accepts none. The ingress controller (for a service with ingress), monitoring and catalog operators are still let in.",
        examples: [["web"], []],
      }),
    egress: z
      .array(EgressRule)
      .default([])
      .meta({ description: "External networks or hosts only this service may call, on top of the app-wide egress." }),
  })
  .strict()
  .meta({ description: "Network rules for one service: who may call it and what else it may call." });
export type ServiceNetwork = z.infer<typeof ServiceNetwork>;

/** A container port beyond the main one: another TCP or UDP port, optionally reachable from outside the cluster. */
export const ServicePort = z
  .object({
    name: Name.meta({ description: "Port name, unique in the service. http is taken by the main port.", examples: ["grpc", "syslog"] }),
    port: Port.meta({ description: "Port the container listens on. Other services reach it at <service>:<port>.", examples: [9000, 5514] }),
    protocol: z.enum(["TCP", "UDP"]).default("TCP").meta({ description: "TCP or UDP." }),
    public: z.boolean().default(false).meta({
      description:
        "Reachable from outside the cluster through a LoadBalancer Service named <service>-public, on the same port. Only on clusters where an admin allows load balancers; other deploys are refused. HTTP belongs on ingress instead.",
    }),
    sourceRanges: z
      .array(z.string().regex(/^[0-9a-fA-F:.]+\/[0-9]{1,3}$/, { message: "use CIDR notation such as 203.0.113.0/24" }))
      .optional()
      .meta({ description: "With public: only these client networks may connect. Leave it out to allow any address.", examples: [["203.0.113.0/24"]] }),
  })
  .strict()
  .refine((p) => p.public || p.sourceRanges === undefined, { message: "sourceRanges needs public: true" })
  .meta({ description: "An extra TCP or UDP port." });
export type ServicePort = z.infer<typeof ServicePort>;

/** A helper container in a service's pod: a sidecar that runs beside it, or an init container that runs to completion first. */
export const HelperContainer = z
  .object({
    name: Name.meta({ description: "Container name, unique in the pod and different from the service name.", examples: ["proxy", "migrate"] }),
    image: z.string().min(1).meta({
      description: "Image repository. Like a service image, it must pass the gates for the environment: register and promote it, and the platform pins the digest.",
      examples: ["ghcr.io/acme/shop-api"],
    }),
    command: z.array(z.string()).optional().meta({ description: "Overrides the image's entrypoint." }),
    args: z.array(z.string()).optional().meta({ description: "Overrides the image's arguments.", examples: [["migrate", "up"]] }),
    env: z.record(EnvVarName, z.string()).default({}).meta({ description: "Plain settings. The service's catalog connections and LAUNCHPAD_*_URL variables are set too." }),
    secretEnv: z.record(EnvVarName, z.string()).default({}).meta({ description: "Variables filled from secrets, as on a service." }),
    resources: Resources.prefault({}),
  })
  .strict()
  .meta({ description: "A container that shares the service's pod: same network, its own image and resources." });
export type HelperContainer = z.infer<typeof HelperContainer>;

const Duration = z
  .string()
  .regex(/^[0-9]+(s|m|h)$/, { message: 'use a duration such as "30s", "5m" or "1h"' })
  .meta({ allowed: "a whole number followed by s, m or h" });

/** One canary step: send this share of traffic to the new version, then wait. */
export const CanaryStep = z
  .object({
    weight: z.number().int().min(1).max(100).meta({ description: "Percent of traffic (or of pods, without a traffic router) the new version gets.", examples: [10, 50] }),
    pause: z
      .union([Duration, z.literal("manual")])
      .default("manual")
      .meta({ description: "How long to wait before the next step, or manual to wait until a person promotes it in the portal.", examples: ["5m", "manual"] }),
  })
  .strict()
  .meta({ description: "One canary step." });

/** How a new version replaces the old one. Without it, a rolling update. */
export const RolloutStrategy = z
  .object({
    strategy: z.enum(["canary", "blueGreen"]).meta({
      description:
        "canary moves traffic to the new version in steps; blueGreen starts the new version beside the old one and switches all traffic at once when promoted. Both need Argo Rollouts on the cluster.",
    }),
    steps: z
      .array(CanaryStep)
      .min(1)
      .max(10)
      .optional()
      .meta({ description: "Canary steps, in order. Defaults to 20% then wait for a person, then 50% for 5 minutes. After the last step the new version gets all traffic.", examples: [[{ weight: 10, pause: "manual" }, { weight: 50, pause: "10m" }]] }),
    preview: z.boolean().default(false).meta({
      description: "blueGreen only: serve the waiting new version at <host>-preview-<project>-<tier>.<base domain> so people can check it before promoting. Needs ingress.",
    }),
    autoPromote: Duration.optional().meta({ description: "blueGreen only: switch traffic automatically after the new version has been ready this long. Without it, a person promotes.", examples: ["10m"] }),
    tiers: z.array(EnvironmentTier).optional().meta({
      description: "Environment levels that use this strategy. Others keep a rolling update. Defaults to every level.",
      examples: [["stage", "prod"]],
    }),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.strategy === "blueGreen" && r.steps) ctx.addIssue({ code: "custom", path: ["steps"], message: "steps are for canary; blueGreen switches all traffic at once" });
    if (r.strategy === "canary" && (r.preview || r.autoPromote)) ctx.addIssue({ code: "custom", path: [r.preview ? "preview" : "autoPromote"], message: "preview and autoPromote are for blueGreen; canary uses steps" });
  })
  .meta({ description: "Release a new version gradually (canary) or side by side (blueGreen) instead of a rolling update." });
export type RolloutStrategy = z.infer<typeof RolloutStrategy>;

/** A scheduled job: a container that runs to completion on a cron schedule. */
export const Job = z
  .object({
    name: Name.meta({ description: "Unique in the app, across services, jobs and dependencies.", examples: ["nightly-report"] }),
    image: z.string().min(1).meta({ description: "Image repository. Must pass the gates for the environment, like a service image.", examples: ["ghcr.io/acme/shop-jobs"] }),
    schedule: z
      .string()
      .regex(/^(@(yearly|annually|monthly|weekly|daily|midnight|hourly)|(\S+\s+){4}\S+)$/, { message: "use a five-field cron expression such as \"15 2 * * *\", or @daily" })
      .meta({ description: "Cron schedule, five fields, in timeZone.", examples: ["15 2 * * *", "@hourly"] }),
    timeZone: z.string().min(1).max(64).optional().meta({ description: "IANA time zone for the schedule. Defaults to UTC.", examples: ["Europe/Berlin"] }),
    command: z.array(z.string()).optional().meta({ description: "Overrides the image's entrypoint." }),
    args: z.array(z.string()).optional().meta({ description: "Overrides the image's arguments.", examples: [["report", "--yesterday"]] }),
    env: z.record(EnvVarName, z.string()).default({}).meta({ description: "Plain settings." }),
    secretEnv: z.record(EnvVarName, z.string()).default({}).meta({ description: "Variables filled from secrets, as on a service." }),
    inputEnv: z.record(EnvVarName, Name).default({}).meta({ description: "Variables filled from inputs, as on a service." }),
    uses: z.array(Name).default([]).meta({ description: "Dependencies the job connects to, by name." }),
    resources: Resources.prefault({}),
    tmpSize: Quantity.default("64Mi").meta({ description: "Size of the writable /tmp." }),
    trustCA: z.boolean().default(false).meta({ description: "Also trust the org's private CA, as on a service." }),
    concurrency: z
      .enum(["Forbid", "Replace", "Allow"])
      .default("Forbid")
      .meta({ description: "When a run is still going at the next scheduled time: Forbid skips the new run, Replace stops the old one, Allow runs both." }),
    timeoutSeconds: z.number().int().min(30).max(86400).default(3600).meta({ description: "Stop a run that takes longer than this." }),
    retries: z.number().int().min(0).max(10).default(1).meta({ description: "Times a failed run is retried before it counts as failed." }),
    suspend: perTier(z.boolean()).optional().meta({ description: "Do not start new runs. Set per environment to run a job only in some.", examples: [{ dev: true }] }),
    egress: z.array(EgressRule).default([]).meta({ description: "External networks or hosts only this job may call, on top of the app-wide egress." }),
  })
  .strict()
  .meta({ description: "A container that runs on a schedule and exits." });
export type Job = z.infer<typeof Job>;

export const Service = z
  .object({
    name: Name.meta({
      description: "Unique in the app, across services and dependencies. Other services reach it at http://<name> on port 80.",
      examples: ["web", "api"],
    }),
    /**
     * Image repository, for example ghcr.io/acme/shop-web. The platform pins
     * the digest that passed the gates for each environment at deploy time; a
     * digest written here is used only when the platform has none.
     */
    image: z
      .string()
      .min(1)
      .meta({
        description:
          "Image repository. The platform deploys the digest that passed the gates for each environment, never a tag. A digest written here is used only when the platform has none.",
        allowed: "an image repository such as ghcr.io/acme/shop-web",
        examples: ["ghcr.io/acme/shop-web"],
      }),
    /**
     * Port the container listens on. Other services reach it at
     * http://<name> (port 80). Leave it out for a background worker that
     * serves nothing: it then gets no Service, no ingress and no probes.
     */
    port: Port.optional().meta({
      description:
        "Port the container listens on. Leave it out for a background worker: it then gets no Service, ingress or probes. The container runs as a non-root user, so use a port above 1023.",
      examples: [8080],
    }),
    command: z.array(z.string()).optional().meta({ description: "Overrides the image's entrypoint.", examples: [["node", "dist/server.js"]] }),
    args: z.array(z.string()).optional().meta({ description: "Overrides the image's arguments.", examples: [["--port", "8080"]] }),
    replicas: perTier(z.number().int().min(0).max(50).meta({ allowed: "a whole number from 0 to 50" }))
      .optional()
      .meta({ description: "Running copies. Defaults to 1 in dev and test and 2 in stage and prod.", examples: [2, { dev: 1, prod: 3 }] }),
    resources: Resources.prefault({}),
    healthCheck: HealthCheck.optional(),
    /** Plain, non-secret settings. Secrets come from the platform, never from this file. */
    env: z
      .record(EnvVarName, z.string())
      .default({})
      .meta({
        description:
          "Plain settings, NAME: value. Never credentials: names that look like one (PASSWORD, TOKEN, API_KEY...) are refused. LAUNCHPAD_<SERVICE>_URL and LAUNCHPAD_<SERVICE>_PUBLIC_URL are set by the platform.",
        examples: [{ LOG_LEVEL: "info" }],
      }),
    /**
     * Env vars filled from declared secrets: "<secret>" for a single-value
     * secret, "<secret>.<property>" for a field of one with properties.
     */
    secretEnv: z
      .record(EnvVarName, SecretUse)
      .default({})
      .meta({ description: "Variables filled from secrets: <secret> for a single value, <secret>.<property> for a field.", examples: [{ STRIPE_KEY: "stripe.api_key" }] }),
    /** Env vars filled from inputs that a person sets per environment, by input name. */
    inputEnv: z
      .record(EnvVarName, Name)
      .default({})
      .meta({ description: "Variables filled from inputs a person sets per environment, by input name.", examples: [{ PARTNER_ID: "partner-id" }] }),
    ingress: Ingress.optional(),
    /**
     * Where the image is built from, relative to the repository root. The
     * platform never builds; check_compliance pairs the service with this
     * Dockerfile and CI templates read it.
     */
    build: Build.optional(),
    /** Catalog dependencies this service connects to, by dependency name. */
    uses: z
      .array(Name)
      .default([])
      .meta({ description: "Dependencies this service connects to, by name. Their connection variables are injected.", examples: [["orders-db"]] }),
    /** Writable scratch space mounted at /tmp, because the root filesystem is read only. */
    tmpSize: Quantity.default("64Mi").meta({ description: "Size of the writable /tmp. The root filesystem is read only.", examples: ["64Mi", "512Mi"] }),
    /**
     * Trust the organization's private CA as well as the public roots. Mounts
     * the ConfigMap launchpad-ca-bundle (key ca.crt) at /etc/launchpad/ca and
     * sets NODE_EXTRA_CA_CERTS and SSL_CERT_DIR. The ConfigMap is optional, so
     * the pod still starts in a namespace that does not have it yet.
     */
    trustCA: z.boolean().default(false).meta({
      description: "Also trust the org's private CA: mounts it at /etc/launchpad/ca and sets NODE_EXTRA_CA_CERTS and SSL_CERT_DIR.",
    }),
    network: ServiceNetwork.optional(),
    ports: z.array(ServicePort).default([]).meta({ description: "More TCP or UDP ports beyond port, for gRPC, syslog, game servers and the like." }),
    sidecars: z.array(HelperContainer).default([]).meta({
      description: "Containers that run beside the service in the same pod for its whole life, such as a proxy or log shipper. They start before the service and stop after it.",
    }),
    rollout: RolloutStrategy.optional(),
    initContainers: z.array(HelperContainer).default([]).meta({
      description: "Containers that run to completion, in order, before the service starts, such as database migrations. A failure stops the rollout.",
    }),
  })
  .strict()
  .meta({ description: "A container the app runs." });
export type Service = z.infer<typeof Service>;

export const CATALOG_KINDS = ["postgres", "redis", "bucket"] as const;
export const CatalogKind = z.enum(CATALOG_KINDS).meta({
  description: "postgres (CloudNativePG), redis (Redis Operator) or bucket (MinIO). get_service_catalog shows which ones this org can run.",
});
export type CatalogKind = z.infer<typeof CatalogKind>;

export const Dependency = z
  .object({
    name: Name.meta({
      description: "Unique in the app. Prefix of the injected variables: orders-db gives ORDERS_DB_URL. Buckets need at least 3 characters.",
      examples: ["orders-db"],
    }),
    kind: CatalogKind,
    /** Major version, for example "18" for PostgreSQL. The platform's allowlist decides the image. */
    version: z
      .string()
      .regex(/^[0-9]+(\.[0-9]+)*$/)
      .optional()
      .meta({ description: "Major version, quoted. The org's allowed catalog images decide the exact image.", allowed: "digits and dots, such as \"18\"", examples: ["18"] }),
    storage: perTier(Quantity).optional().meta({ description: "Volume size.", examples: ["1Gi", { dev: "1Gi", prod: "50Gi" }] }),
    /**
     * Instances. Defaults to 1 in dev and test and to a replicated set in
     * stage and prod; org admins can change those defaults.
     */
    replicas: perTier(z.number().int().min(1).max(9).meta({ allowed: "a whole number from 1 to 9" }))
      .optional()
      .meta({ description: "Instances. Defaults to 1 in dev and test and a replicated set in stage and prod; org admins can change the defaults." }),
    shareWith: z
      .array(Name)
      .default([])
      .meta({
        description:
          "Other projects (by name) whose environment of the same name may connect to this PostgreSQL. They declare it with from. Only postgres can be shared, and both environments must run on the same cluster.",
        examples: [["billing"]],
      }),
    from: z
      .object({
        project: Name.meta({ description: "Project that owns the database." }),
        dependency: Name.meta({ description: "The dependency's name in that project." }),
      })
      .strict()
      .optional()
      .meta({
        description:
          "Use another project's PostgreSQL instead of running one. The owner must list this project in shareWith. version, storage and replicas are the owner's; leave them out.",
        examples: [{ project: "orders", dependency: "orders-db" }],
      }),
  })
  .strict()
  .meta({ description: "A managed service from the catalog, run by an operator in the environment's namespace." });
export type Dependency = z.infer<typeof Dependency>;

/** Where the app may run: cluster traits that admins set on each cluster. */
export const Placement = z
  .object({
    requires: z
      .array(z.string().regex(/^[a-z0-9]([-a-z0-9.:]{0,61}[a-z0-9])?$/, { message: "use a lower-case trait such as region-eu, gpu or pci" }))
      .min(1)
      .max(10)
      .meta({
        description:
          "Traits every cluster running this app must have, such as region-eu, gpu or pci. Admins set traits per cluster; check_placement lists them. A deploy to a cluster without them is refused with cluster_traits_missing.",
        examples: [["region-eu"], ["pci"]],
      }),
  })
  .strict()
  .meta({ description: "Placement rules for every environment of the app. Among the clusters that qualify, check_placement recommends the cheapest one with room." });
export type Placement = z.infer<typeof Placement>;

export const LaunchpadSpec = z
  .object({
    apiVersion: z.literal(SPEC_API_VERSION).meta({ description: "Version of this file format." }),
    kind: z.literal("App").meta({ description: "Always App." }),
    metadata: z
      .object({ name: Name.meta({ description: "App name. Hosts, namespaces and GitOps paths use it.", examples: ["shop"] }) })
      .strict()
      .meta({ description: "About the app." }),
    services: z.array(Service).min(1).meta({ description: "The containers the app runs, at least one." }),
    jobs: z.array(Job).default([]).meta({ description: "Containers that run on a schedule and exit (CronJobs)." }),
    dependencies: z.array(Dependency).default([]).meta({ description: "Managed PostgreSQL, Redis and buckets from the service catalog." }),
    /**
     * Outbound traffic is denied by default (zero trust). List the external
     * networks the app must reach. Catalog services and DNS are always allowed.
     */
    egress: z
      .array(EgressRule)
      .default([])
      .meta({ description: "External networks the app may call. All other outbound traffic is denied; DNS, catalog services and other services in the app are always allowed." }),
    /** Secrets synced from the org's secret stores; services read them through secretEnv. */
    secrets: z.array(SecretRef).default([]).meta({ description: "Secrets synced from the org's secret stores." }),
    /** Settings a person provides per environment before it deploys; services read them through inputEnv. */
    inputs: z.array(InputRef).default([]).meta({ description: "Plain settings a person provides per environment before it deploys." }),
    placement: Placement.optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    const named: [string, number, string][] = [
      ...spec.services.map((s, i): [string, number, string] => ["services", i, s.name]),
      ...spec.jobs.map((j, i): [string, number, string] => ["jobs", i, j.name]),
      ...spec.dependencies.map((d, i): [string, number, string] => ["dependencies", i, d.name]),
    ];
    for (const [list, i, name] of named) {
      if (seen.has(name)) {
        ctx.addIssue({ code: "custom", path: [list, i, "name"], message: `"${name}" is used twice; service, job and dependency names must be unique` });
      }
      seen.add(name);
    }
    spec.dependencies.forEach((dep, i) => {
      if (dep.from) {
        if (dep.kind !== "postgres") ctx.addIssue({ code: "custom", path: ["dependencies", i, "from"], message: "only postgres can be shared between projects" });
        for (const key of ["version", "storage", "replicas"] as const) {
          if (dep[key] !== undefined) ctx.addIssue({ code: "custom", path: ["dependencies", i, key], message: `${key} is set by the project that owns the database; remove it` });
        }
        if (dep.shareWith.length) ctx.addIssue({ code: "custom", path: ["dependencies", i, "shareWith"], message: "only the owner of a database can share it" });
        if (dep.from.project === spec.metadata.name) ctx.addIssue({ code: "custom", path: ["dependencies", i, "from", "project"], message: "that is this project; use the dependency directly" });
      } else if (dep.shareWith.length && dep.kind !== "postgres") {
        ctx.addIssue({ code: "custom", path: ["dependencies", i, "shareWith"], message: "only postgres can be shared between projects" });
      }
    });
    spec.services.forEach((svc, i) => {
      const containers = new Set([svc.name]);
      for (const list of ["sidecars", "initContainers"] as const) {
        svc[list].forEach((c, j) => {
          if (containers.has(c.name)) ctx.addIssue({ code: "custom", path: ["services", i, list, j, "name"], message: `container name "${c.name}" is used twice in "${svc.name}"` });
          containers.add(c.name);
        });
      }
      const ports = new Set<string>(svc.port !== undefined ? [`TCP/${svc.port}`] : []);
      const portNames = new Set(["http"]);
      svc.ports.forEach((p, j) => {
        if (portNames.has(p.name)) ctx.addIssue({ code: "custom", path: ["services", i, "ports", j, "name"], message: `port name "${p.name}" is used twice` });
        if (ports.has(`${p.protocol}/${p.port}`)) ctx.addIssue({ code: "custom", path: ["services", i, "ports", j, "port"], message: `${p.protocol} port ${p.port} is listed twice` });
        portNames.add(p.name);
        ports.add(`${p.protocol}/${p.port}`);
      });
      if (svc.rollout?.preview && !svc.ingress) {
        ctx.addIssue({ code: "custom", path: ["services", i, "rollout", "preview"], message: "preview needs ingress on the service" });
      }
      if (svc.rollout && svc.port === undefined && svc.rollout.strategy === "blueGreen") {
        ctx.addIssue({ code: "custom", path: ["services", i, "rollout"], message: "blueGreen switches a Service between versions; the service needs a port" });
      }
      if (svc.ingress?.stripPath && svc.ingress.path === "/") {
        ctx.addIssue({ code: "custom", path: ["services", i, "ingress", "stripPath"], message: "stripPath needs a path other than /" });
      }
    });
    spec.dependencies.forEach((dep, i) => {
      if (dep.kind === "bucket" && dep.name.length < 3) {
        ctx.addIssue({
          code: "custom",
          path: ["dependencies", i, "name"],
          message: "bucket names need at least 3 characters",
        });
      }
    });
    const secrets = new Map<string, SecretRef>();
    spec.secrets.forEach((secret, i) => {
      if (secrets.has(secret.name)) {
        ctx.addIssue({ code: "custom", path: ["secrets", i, "name"], message: `secret "${secret.name}" is declared twice` });
      }
      secrets.set(secret.name, secret);
      if (secret.properties && new Set(secret.properties).size !== secret.properties.length) {
        ctx.addIssue({ code: "custom", path: ["secrets", i, "properties"], message: "properties are listed twice" });
      }
    });
    const serviceNames = new Set(spec.services.map((s) => s.name));
    spec.services.forEach((svc, i) => {
      (svc.network?.from ?? []).forEach((name, j) => {
        if (!serviceNames.has(name)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "network", "from", j], message: `"${name}" is not a service in this app` });
        } else if (name === svc.name) {
          ctx.addIssue({ code: "custom", path: ["services", i, "network", "from", j], message: "a service can always reach itself; leave its own name out" });
        }
      });
    });
    spec.services.forEach((svc, i) => {
      for (const [envName, use] of Object.entries(svc.secretEnv)) {
        const path = ["services", i, "secretEnv", envName];
        if (envName in svc.env) {
          ctx.addIssue({ code: "custom", path, message: `${envName} is set in both env and secretEnv` });
        }
        const [secretName, property] = use.split(/\.(.*)/s, 2) as [string, string | undefined];
        const secret = secrets.get(secretName);
        if (!secret) {
          ctx.addIssue({ code: "custom", path, message: `"${secretName}" is not declared under secrets` });
        } else if (secret.properties && !property) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `"${secretName}" has properties; use one of ${secret.properties.map((p) => `${secretName}.${p}`).join(", ")}`,
          });
        } else if (secret.properties && property && !secret.properties.includes(property)) {
          ctx.addIssue({ code: "custom", path, message: `"${property}" is not listed in the properties of "${secretName}"` });
        } else if (!secret.properties && property) {
          ctx.addIssue({ code: "custom", path, message: `"${secretName}" is a single value; list properties on it to read fields` });
        }
      }
    });
    const inputs = new Set<string>();
    spec.inputs.forEach((input, i) => {
      if (inputs.has(input.name)) ctx.addIssue({ code: "custom", path: ["inputs", i, "name"], message: `input "${input.name}" is declared twice` });
      inputs.add(input.name);
    });
    spec.services.forEach((svc, i) => {
      for (const [envName, input] of Object.entries(svc.inputEnv)) {
        const path = ["services", i, "inputEnv", envName];
        if (envName in svc.env || envName in svc.secretEnv) {
          ctx.addIssue({ code: "custom", path, message: `${envName} is set more than once across env, secretEnv and inputEnv` });
        }
        if (!inputs.has(input)) ctx.addIssue({ code: "custom", path, message: `"${input}" is not declared under inputs` });
        if (CREDENTIAL_NAME.test(envName)) {
          ctx.addIssue({ code: "custom", path, message: `${envName} looks like a credential; declare it under secrets and read it with secretEnv` });
        }
      }
    });
    const urlVars = new Map<string, string>();
    spec.services.forEach((svc, i) => {
      for (const name of [`${svc.name}`, `${svc.name}-public`]) {
        const owner = urlVars.get(name);
        if (owner !== undefined && owner !== svc.name) {
          ctx.addIssue({ code: "custom", path: ["services", i, "name"], message: `"${svc.name}" and "${owner}" would get the same LAUNCHPAD_*_URL variable; rename one` });
        }
        urlVars.set(name, svc.name);
      }
    });
    const platformVars = new Set(
      spec.services.flatMap((s) => {
        const prefix = `LAUNCHPAD_${s.name.toUpperCase().replace(/-/g, "_")}`;
        return [`${prefix}_URL`, `${prefix}_PUBLIC_URL`];
      }),
    );
    const routes = new Map<string, number>();
    spec.services.forEach((svc, i) => {
      if (svc.port === undefined && svc.ingress) {
        ctx.addIssue({ code: "custom", path: ["services", i, "ingress"], message: `"${svc.name}" has an ingress but no port; set port to the port the app listens on` });
      }
      if (svc.port === undefined && svc.healthCheck && svc.healthCheck.port === undefined) {
        ctx.addIssue({ code: "custom", path: ["services", i, "healthCheck"], message: `"${svc.name}" has a healthCheck but no port; set port, or healthCheck.port, or remove healthCheck for a worker` });
      }
      for (const envName of [...Object.keys(svc.env), ...Object.keys(svc.secretEnv), ...Object.keys(svc.inputEnv)]) {
        if (platformVars.has(envName)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "env", envName], message: `${envName} is set by the platform to a service URL; use another name` });
        }
      }
      if (svc.ingress) {
        const key = `${svc.ingress.host ?? svc.name} ${svc.ingress.path}`;
        const other = routes.get(key);
        if (other !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["services", i, "ingress"],
            message: `"${svc.name}" and "${spec.services[other]!.name}" both claim host "${svc.ingress.host ?? svc.name}" path ${svc.ingress.path}; give one a different path, such as /api`,
          });
        } else routes.set(key, i);
      }
    });
    const deps = new Set(spec.dependencies.map((d) => d.name));
    spec.jobs.forEach((job, i) => {
      job.uses.forEach((use, j) => {
        if (!deps.has(use)) ctx.addIssue({ code: "custom", path: ["jobs", i, "uses", j], message: `"${use}" is not declared under dependencies` });
      });
      for (const input of Object.values(job.inputEnv)) {
        if (!inputs.has(input)) ctx.addIssue({ code: "custom", path: ["jobs", i, "inputEnv"], message: `"${input}" is not declared under inputs` });
      }
    });
    const checkSecretUses = (uses: Record<string, string>, path: (string | number)[]) => {
      for (const [envName, use] of Object.entries(uses)) {
        const [secretName, property] = use.split(/\.(.*)/s, 2) as [string, string | undefined];
        const secret = secrets.get(secretName);
        if (!secret) ctx.addIssue({ code: "custom", path: [...path, envName], message: `"${secretName}" is not declared under secrets` });
        else if (secret.properties && (!property || !secret.properties.includes(property))) {
          ctx.addIssue({ code: "custom", path: [...path, envName], message: `use one of ${secret.properties.map((p) => `${secretName}.${p}`).join(", ")}` });
        } else if (!secret.properties && property) {
          ctx.addIssue({ code: "custom", path: [...path, envName], message: `"${secretName}" is a single value; list properties on it to read fields` });
        }
      }
    };
    spec.jobs.forEach((job, i) => checkSecretUses(job.secretEnv, ["jobs", i, "secretEnv"]));
    spec.services.forEach((svc, i) => {
      svc.sidecars.forEach((c, j) => checkSecretUses(c.secretEnv, ["services", i, "sidecars", j, "secretEnv"]));
      svc.initContainers.forEach((c, j) => checkSecretUses(c.secretEnv, ["services", i, "initContainers", j, "secretEnv"]));
    });
    spec.services.forEach((svc, i) => {
      svc.uses.forEach((use, j) => {
        if (!deps.has(use)) {
          ctx.addIssue({
            code: "custom",
            path: ["services", i, "uses", j],
            message: `"${use}" is not declared under dependencies`,
          });
        }
      });
    });
  });
export type LaunchpadSpec = z.infer<typeof LaunchpadSpec>;

/**
 * Plain env values whose names look like credentials. The deploy API refuses
 * them and check_compliance reports them: secrets belong under secrets and
 * secretEnv, never in a file that lives in Git.
 */
export function credentialEnvIssues(spec: LaunchpadSpec): SpecIssue[] {
  const check = (env: Record<string, string>, path: string): SpecIssue[] =>
    Object.entries(env)
      .filter(([name, value]) => value && CREDENTIAL_NAME.test(name))
      .map(([name]) => ({
        path: `${path}.env.${name}`,
        message: `${name} looks like a credential; declare it under secrets and read it with secretEnv, never as a plain value`,
      }));
  return [
    ...spec.services.flatMap((svc, i) => [
      ...check(svc.env, `services[${i}]`),
      ...svc.sidecars.flatMap((c, j) => check(c.env, `services[${i}].sidecars[${j}]`)),
      ...svc.initContainers.flatMap((c, j) => check(c.env, `services[${i}].initContainers[${j}]`)),
    ]),
    ...spec.jobs.flatMap((job, i) => check(job.env, `jobs[${i}]`)),
  ];
}

/** Every image the app runs, keyed as the deploy pins them: service, service/container, or job name. */
export function imageSlots(spec: LaunchpadSpec): { key: string; image: string }[] {
  return [
    ...spec.services.flatMap((svc) => [
      { key: svc.name, image: svc.image },
      ...[...svc.sidecars, ...svc.initContainers].map((c) => ({ key: `${svc.name}/${c.name}`, image: c.image })),
    ]),
    ...spec.jobs.map((job) => ({ key: job.name, image: job.image })),
  ];
}

export interface SpecIssue {
  /** Dotted path into the document, for example services[0].port. */
  path: string;
  message: string;
  /** How to fix it, when there is a likely fix. */
  fix?: string;
}

export type ParseResult = { ok: true; spec: LaunchpadSpec } | { ok: false; issues: SpecIssue[] };

function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    out += typeof part === "number" ? `[${part}]` : out ? `.${String(part)}` : String(part);
  }
  return out || "(root)";
}

/** Validates an already-parsed object. */
export function validateSpec(input: unknown): ParseResult {
  const result = LaunchpadSpec.safeParse(input);
  if (result.success) return { ok: true, spec: result.data };
  return { ok: false, issues: result.error.issues.flatMap((issue) => explainIssue(issue, input)) };
}

/** Fields each object in launchpad.yaml accepts, by path with indexes removed. */
const FIELDS: Record<string, readonly string[]> = {
  "": Object.keys(LaunchpadSpec.shape),
  metadata: ["name"],
  services: Object.keys(Service.shape),
  "services.ingress": Object.keys(Ingress.shape),
  "services.build": Object.keys(Build.shape),
  "services.healthCheck": Object.keys(HealthCheck.shape),
  "services.resources": Object.keys(Resources.shape),
  dependencies: Object.keys(Dependency.shape),
  egress: Object.keys(EgressRule.shape),
  "services.network": Object.keys(ServiceNetwork.shape),
  "services.network.egress": Object.keys(EgressRule.shape),
  "services.ports": Object.keys(ServicePort.shape),
  "services.rollout": Object.keys(RolloutStrategy.shape),
  "services.rollout.steps": Object.keys(CanaryStep.shape),
  "services.sidecars": Object.keys(HelperContainer.shape),
  "services.initContainers": Object.keys(HelperContainer.shape),
  "services.sidecars.resources": Object.keys(Resources.shape),
  "services.initContainers.resources": Object.keys(Resources.shape),
  jobs: Object.keys(Job.shape),
  "jobs.resources": Object.keys(Resources.shape),
  "jobs.egress": Object.keys(EgressRule.shape),
  "dependencies.from": ["project", "dependency"],
  secrets: Object.keys(SecretRef.shape),
  inputs: Object.keys(InputRef.shape),
  placement: Object.keys(Placement.shape),
};

/** Field names agents often borrow from Compose, Kubernetes or other platforms, and what Launchpad calls them. */
const ALIASES: Record<string, Record<string, string>> = {
  services: {
    containers: "sidecars or initContainers",
    initcontainers: "initContainers",
    containerPort: "port",
    targetPort: "port",
    expose: "ingress",
    exposed: "ingress",
    public: "ingress",
    route: "ingress",
    routes: "ingress",
    routing: "ingress",
    host: "ingress.host",
    hostname: "ingress.host",
    domain: "ingress.host",
    path: "ingress.path",
    environment: "env",
    envFrom: "env, secretEnv or inputEnv",
    secrets: "secretEnv (declare the secret under the top-level secrets list)",
    depends_on: "uses (for catalog dependencies); services reach each other at http://<name> without declaring anything",
    dependsOn: "uses (for catalog dependencies); services reach each other at http://<name> without declaring anything",
    links: "nothing: services reach each other at http://<name>",
    healthcheck: "healthCheck",
    health: "healthCheck",
    livenessProbe: "healthCheck",
    readinessProbe: "healthCheck",
    replica: "replicas",
    instances: "replicas",
    cpu: "resources.cpu",
    memory: "resources.memory",
    entrypoint: "command",
    strategy: "rollout.strategy",
    canary: "rollout: { strategy: canary }",
    blueGreen: "rollout: { strategy: blueGreen }",
    dockerfile: "build.dockerfile",
    context: "build.context",
    volumes: "a catalog dependency (postgres, redis or bucket); /tmp is writable scratch space sized by tmpSize",
  },
  "": {
    name: "metadata.name",
    version: "apiVersion",
    databases: "dependencies",
    cronjobs: "jobs",
    cronJobs: "jobs",
    cron: "jobs",
    env: "services[].env",
    ingress: "services[].ingress",
    nodeSelector: "placement.requires (cluster traits)",
    affinity: "placement.requires (cluster traits)",
    region: "placement.requires, for example [region-eu]",
    cluster: "placement.requires: Launchpad picks the cluster, and people place environments in the portal",
  },
  "services.ingress": { hostname: "host", domain: "host", prefix: "path", port: "the service's port (ingress always targets it)", rewrite: "stripPath", rewriteTarget: "stripPath", stripPrefix: "stripPath" },
  "services.healthCheck": { url: "path", endpoint: "path", httpGet: "path", readinessPath: "path", liveness: "livenessPath", livenessProbe: "livenessPath" },
  dependencies: { type: "kind", image: "kind and version (the platform picks the image)", size: "storage" },
};

const TLS_BY_PLATFORM =
  "remove it: HTTPS is set by the platform for each cluster (a cert-manager issuer, and optionally an HTTP to HTTPS redirect), so every exposed service gets a certificate without a field here. get_policy routing shows whether a cluster serves HTTPS.";

/** Keys agents try that the platform sets instead. Unknown on purpose, not unsupported. */
const PLATFORM_MANAGED: Record<string, Record<string, string>> = {
  "": {
    tls: TLS_BY_PLATFORM,
    https: TLS_BY_PLATFORM,
    namespace: "remove it: each environment gets its own namespace, <project>-<environment>.",
  },
  services: {
    tls: TLS_BY_PLATFORM,
    https: TLS_BY_PLATFORM,
    namespace: "remove it: each environment gets its own namespace, <project>-<environment>.",
    securityContext: "remove it: every container runs as a non-root user with a read-only root filesystem (get_policy runtime).",
    serviceAccount: "remove it: the platform gives each service an account without Kubernetes API access.",
    serviceAccountName: "remove it: the platform gives each service an account without Kubernetes API access.",
  },
  "services.ingress": {
    tls: TLS_BY_PLATFORM,
    https: TLS_BY_PLATFORM,
    certificate: TLS_BY_PLATFORM,
    issuer: TLS_BY_PLATFORM,
    clusterIssuer: TLS_BY_PLATFORM,
    redirect: TLS_BY_PLATFORM,
    className: "remove it: the cluster sets the ingress class (get_policy routing).",
    ingressClassName: "remove it: the cluster sets the ingress class (get_policy routing).",
    annotations: "remove it: ingress annotations are set by the platform.",
  },
};

function shapeOf(path: readonly PropertyKey[]): string {
  return path.filter((p) => typeof p === "string").join(".");
}

function distance(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  const row = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[y.length]!;
}

function suggestField(shape: string, key: string): string | undefined {
  const alias = ALIASES[shape]?.[key];
  if (alias) return alias;
  const fields = FIELDS[shape] ?? [];
  const close = fields.filter((f) => distance(f, key) <= Math.max(1, Math.floor(key.length / 4)));
  return close[0];
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let cur = input;
  for (const part of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[part];
  }
  return cur;
}

/** Type mistakes with a known fix, by field shape. */
const TYPE_FIXES: Record<string, (value: unknown) => string | undefined> = {
  "services.ingress": (v) => (v === true ? "write ingress: { path: / } to expose the service, or leave ingress out" : undefined),
  "services.env": (v) => (Array.isArray(v) ? "env is a map, not a list: write NAME: value on each line" : undefined),
  "services.port": (v) =>
    Array.isArray(v) || typeof v === "string" ? "port is one number, the port the app listens on, for example port: 8080" : undefined,
  "services.uses": (v) => (typeof v === "string" ? `uses is a list: write uses: [${v}]` : undefined),
  "services.healthCheck": (v) => (typeof v === "string" ? `write healthCheck: { path: ${v} }` : undefined),
  services: (v) => (v && typeof v === "object" && !Array.isArray(v) ? "services is a list: start each service with - name: <name>" : undefined),
  "services.ports": (v) =>
    typeof v === "number" || typeof v === "string"
      ? "use port: <number> for the port the app serves HTTP on; ports lists extra TCP or UDP ports as { name, port, protocol }"
      : undefined,
  dependencies: (v) => (v && typeof v === "object" && !Array.isArray(v) ? "dependencies is a list: start each with - name: <name>" : undefined),
};

function explainIssue(issue: z.core.$ZodIssue, input: unknown): SpecIssue[] {
  const shape = shapeOf(issue.path);
  if (issue.code === "unrecognized_keys") {
    const allowed = FIELDS[shape];
    return issue.keys.map((key) => {
      const managed = PLATFORM_MANAGED[shape]?.[key];
      if (managed) return { path: formatPath([...issue.path, key]), message: `"${key}" is set by the platform, not in launchpad.yaml`, fix: managed };
      const suggestion = suggestField(shape, key);
      return {
        path: formatPath([...issue.path, key]),
        message: `unknown field "${key}"`,
        fix: [suggestion ? `use ${suggestion}` : undefined, allowed ? `fields here: ${allowed.join(", ")}` : undefined]
          .filter(Boolean)
          .join(". "),
      };
    });
  }
  const out: SpecIssue = { path: formatPath(issue.path), message: issue.message };
  if (issue.code === "invalid_type" || issue.code === "invalid_union") {
    const fix = TYPE_FIXES[shape]?.(valueAt(input, issue.path));
    if (fix) out.fix = fix;
  }
  if (shape === "apiVersion") out.fix = `use apiVersion: ${SPEC_API_VERSION}`;
  if (shape === "kind" && issue.path.length === 1) out.fix = "use kind: App";
  return [out];
}

/** Parses launchpad.yaml text and returns either the spec or readable issues an agent can fix. */
export function parseSpec(text: string): ParseResult {
  let doc: unknown;
  try {
    doc = parseYaml(text, { prettyErrors: true });
  } catch (err) {
    return { ok: false, issues: [{ path: "(root)", message: `not valid YAML: ${(err as Error).message}` }] };
  }
  return validateSpec(doc);
}

/** Resolves a per-tier value for one environment. */
export function forTier<T>(
  value: T | Partial<Record<EnvironmentTier, T>> | undefined,
  tier: EnvironmentTier,
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.every((k) => (ENVIRONMENT_TIERS as readonly string[]).includes(k))) {
      return (value as Partial<Record<EnvironmentTier, T>>)[tier] ?? fallback;
    }
  }
  return value as T;
}

/** The inputs a tier needs, in declaration order. */
export function inputsFor(spec: LaunchpadSpec, tier: EnvironmentTier): InputRef[] {
  return spec.inputs.filter((i) => !i.tiers || i.tiers.includes(tier));
}
