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
  });

const Quantity = z.string().regex(/^[0-9]+(\.[0-9]+)?(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/, {
  message: 'use a Kubernetes quantity such as "250m", "1", "512Mi" or "10Gi"',
});

/** A value that is either the same in every environment or set per tier. */
function perTier<T extends z.ZodType>(schema: T) {
  return z.union([schema, z.partialRecord(EnvironmentTier, schema)]);
}

const EnvVarName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
  message: "environment variable names use letters, digits and underscores, and do not start with a digit",
});

export const Resources = z
  .object({
    cpu: Quantity.default("250m"),
    memory: Quantity.default("256Mi"),
  })
  .strict();
export type Resources = z.infer<typeof Resources>;

export const HealthCheck = z
  .object({
    path: z.string().startsWith("/").default("/healthz"),
    /** Defaults to the service port. */
    port: z.number().int().min(1).max(65535).optional(),
  })
  .strict();

export const Ingress = z
  .object({
    path: z.string().startsWith("/").default("/"),
    /**
     * Host label for this service. The platform appends the project, tier and
     * the cluster's base domain, so agents never pick a full hostname.
     */
    host: Name.optional(),
  })
  .strict();

export const Service = z
  .object({
    name: Name,
    /**
     * Image repository, for example ghcr.io/acme/shop-web. The platform pins
     * the digest that passed the gates for each environment at deploy time; a
     * digest written here is used only when the platform has none.
     */
    image: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    command: z.array(z.string()).optional(),
    args: z.array(z.string()).optional(),
    replicas: perTier(z.number().int().min(0).max(50)).optional(),
    resources: Resources.prefault({}),
    healthCheck: HealthCheck.optional(),
    /** Plain, non-secret settings. Secrets come from the platform, never from this file. */
    env: z.record(EnvVarName, z.string()).default({}),
    ingress: Ingress.optional(),
    /** Catalog dependencies this service connects to, by dependency name. */
    uses: z.array(Name).default([]),
    /** Writable scratch space mounted at /tmp, because the root filesystem is read only. */
    tmpSize: Quantity.default("64Mi"),
  })
  .strict();
export type Service = z.infer<typeof Service>;

export const CATALOG_KINDS = ["postgres", "redis", "bucket"] as const;
export const CatalogKind = z.enum(CATALOG_KINDS);
export type CatalogKind = z.infer<typeof CatalogKind>;

export const Dependency = z
  .object({
    name: Name,
    kind: CatalogKind,
    /** Major version, for example "18" for PostgreSQL. The platform's allowlist decides the image. */
    version: z.string().regex(/^[0-9]+(\.[0-9]+)*$/).optional(),
    storage: perTier(Quantity).optional(),
    /**
     * Instances. Defaults to 1 in dev and test and to a replicated set in
     * stage and prod; org admins can change those defaults.
     */
    replicas: perTier(z.number().int().min(1).max(9)).optional(),
  })
  .strict();
export type Dependency = z.infer<typeof Dependency>;

export const EgressRule = z
  .object({
    cidr: z.string().regex(/^[0-9a-fA-F:.]+\/[0-9]{1,3}$/, { message: "use CIDR notation such as 203.0.113.0/24" }),
    ports: z.array(z.number().int().min(1).max(65535)).min(1),
  })
  .strict();

export const LaunchpadSpec = z
  .object({
    apiVersion: z.literal(SPEC_API_VERSION),
    kind: z.literal("App"),
    metadata: z.object({ name: Name }).strict(),
    services: z.array(Service).min(1),
    dependencies: z.array(Dependency).default([]),
    /**
     * Outbound traffic is denied by default (zero trust). List the external
     * networks the app must reach. Catalog services and DNS are always allowed.
     */
    egress: z.array(EgressRule).default([]),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    for (const [i, item] of [...spec.services, ...spec.dependencies].entries()) {
      if (seen.has(item.name)) {
        const inServices = i < spec.services.length;
        ctx.addIssue({
          code: "custom",
          path: inServices ? ["services", i, "name"] : ["dependencies", i - spec.services.length, "name"],
          message: `"${item.name}" is used twice; service and dependency names must be unique`,
        });
      }
      seen.add(item.name);
    }
    spec.dependencies.forEach((dep, i) => {
      if (dep.kind === "bucket" && dep.name.length < 3) {
        ctx.addIssue({
          code: "custom",
          path: ["dependencies", i, "name"],
          message: "bucket names need at least 3 characters",
        });
      }
    });
    const deps = new Set(spec.dependencies.map((d) => d.name));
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

export interface SpecIssue {
  /** Dotted path into the document, for example services[0].port. */
  path: string;
  message: string;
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
  return {
    ok: false,
    issues: result.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message })),
  };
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
