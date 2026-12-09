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

/** Build context and Dockerfile of a service, relative to the repository root. */
export const Build = z
  .object({
    context: z.string().min(1).max(200).default("."),
    dockerfile: z.string().min(1).max(200).optional(),
  })
  .strict();

/** A key in the org's secret manager, relative to the store's prefix for the project and tier. */
const RemoteKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.\-/]+$/, { message: "use letters, digits and - _ . /" })
  .refine((v) => !v.startsWith("/") && !v.split("/").includes(".."), {
    message: "keys are relative to the store's prefix: no leading / and no ..",
  });

/** Kubernetes Secret data keys. */
const PropertyName = z.string().regex(/^[-._a-zA-Z0-9]{1,253}$/, { message: "use letters, digits and - _ ." });

const SecretUse = z.string().regex(/^[a-z]([-a-z0-9]*[a-z0-9])?(\.[-._a-zA-Z0-9]+)?$/, {
  message: 'use "<secret>" or "<secret>.<property>"',
});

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
    name: Name,
    description: z.string().min(1).max(500),
    /** Tiers that need it; all tiers when left out. */
    tiers: z.array(EnvironmentTier).min(1).optional(),
    /** An example value shown to the person filling it in. */
    example: z.string().max(200).optional(),
  })
  .strict();
export type InputRef = z.infer<typeof InputRef>;

export const SecretRef = z
  .object({
    name: Name,
    /** A store an admin connected; list_secret_stores shows the ones this project may use. */
    store: Name,
    /** Key in the store, under the store's prefix for this project and tier. */
    key: perTier(RemoteKey),
    /** Fields of a structured secret (JSON or key/value). Omit for a single value. */
    properties: z.array(PropertyName).min(1).max(50).optional(),
  })
  .strict();
export type SecretRef = z.infer<typeof SecretRef>;

/** Env var names that look like credentials, which must come from secrets rather than plain env. */
const CREDENTIAL_NAME = /(^|_)(PASSWORD|PASSWD|PASSPHRASE|SECRET|SECRET_KEY|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|CREDENTIALS?)$/i;

export const Service = z
  .object({
    name: Name,
    /**
     * Image repository, for example ghcr.io/acme/shop-web. The platform pins
     * the digest that passed the gates for each environment at deploy time; a
     * digest written here is used only when the platform has none.
     */
    image: z.string().min(1),
    /**
     * Port the container listens on. Other services reach it at
     * http://<name> (port 80). Leave it out for a background worker that
     * serves nothing: it then gets no Service, no ingress and no probes.
     */
    port: z.number().int().min(1).max(65535).optional(),
    command: z.array(z.string()).optional(),
    args: z.array(z.string()).optional(),
    replicas: perTier(z.number().int().min(0).max(50)).optional(),
    resources: Resources.prefault({}),
    healthCheck: HealthCheck.optional(),
    /** Plain, non-secret settings. Secrets come from the platform, never from this file. */
    env: z.record(EnvVarName, z.string()).default({}),
    /**
     * Env vars filled from declared secrets: "<secret>" for a single-value
     * secret, "<secret>.<property>" for a field of one with properties.
     */
    secretEnv: z.record(EnvVarName, SecretUse).default({}),
    /** Env vars filled from inputs that a person sets per environment, by input name. */
    inputEnv: z.record(EnvVarName, Name).default({}),
    ingress: Ingress.optional(),
    /**
     * Where the image is built from, relative to the repository root. The
     * platform never builds; check_compliance pairs the service with this
     * Dockerfile and CI templates read it.
     */
    build: Build.optional(),
    /** Catalog dependencies this service connects to, by dependency name. */
    uses: z.array(Name).default([]),
    /** Writable scratch space mounted at /tmp, because the root filesystem is read only. */
    tmpSize: Quantity.default("64Mi"),
    /**
     * Trust the organization's private CA as well as the public roots. Mounts
     * the ConfigMap launchpad-ca-bundle (key ca.crt) at /etc/launchpad/ca and
     * sets NODE_EXTRA_CA_CERTS and SSL_CERT_DIR. The ConfigMap is optional, so
     * the pod still starts in a namespace that does not have it yet.
     */
    trustCA: z.boolean().default(false),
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
    /** Secrets synced from the org's secret stores; services read them through secretEnv. */
    secrets: z.array(SecretRef).default([]),
    /** Settings a person provides per environment before it deploys; services read them through inputEnv. */
    inputs: z.array(InputRef).default([]),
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
  return spec.services.flatMap((svc, i) =>
    Object.entries(svc.env)
      .filter(([name, value]) => value && CREDENTIAL_NAME.test(name))
      .map(([name]) => ({
        path: `services[${i}].env.${name}`,
        message: `${name} looks like a credential; declare it under secrets and read it with secretEnv, never as a plain value`,
      })),
  );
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
  secrets: Object.keys(SecretRef.shape),
  inputs: Object.keys(InputRef.shape),
};

/** Field names agents often borrow from Compose, Kubernetes or other platforms, and what Launchpad calls them. */
const ALIASES: Record<string, Record<string, string>> = {
  services: {
    ports: "port (one number)",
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
    dockerfile: "build.dockerfile",
    context: "build.context",
    volumes: "a catalog dependency (postgres, redis or bucket); /tmp is writable scratch space sized by tmpSize",
  },
  "": {
    name: "metadata.name",
    version: "apiVersion",
    databases: "dependencies",
    env: "services[].env",
    ingress: "services[].ingress",
  },
  "services.ingress": { hostname: "host", domain: "host", prefix: "path", port: "the service's port (ingress always targets it)" },
  "services.healthCheck": { url: "path", endpoint: "path", httpGet: "path" },
  dependencies: { type: "kind", image: "kind and version (the platform picks the image)", size: "storage" },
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
  dependencies: (v) => (v && typeof v === "object" && !Array.isArray(v) ? "dependencies is a list: start each with - name: <name>" : undefined),
};

function explainIssue(issue: z.core.$ZodIssue, input: unknown): SpecIssue[] {
  const shape = shapeOf(issue.path);
  if (issue.code === "unrecognized_keys") {
    const allowed = FIELDS[shape];
    return issue.keys.map((key) => {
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
