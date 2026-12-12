import type { SigningTrust } from "./deploy/config.js";
import { type ComplianceInput, POLICY_RULES, catalogForAgents, checkCompliance } from "@launchpad/compliance";
import { CATALOG_KINDS, catalogImageIssues, configReference, parseSpec, type RenderContext, SPEC_API_VERSION, resolvedRoutes, specWarnings, withResolvedHosts } from "@launchpad/deploy";
import { type ClusterRepository, type GatesRepository, toBaseImageRule } from "@launchpad/db";
import type { IngressTls } from "@launchpad/deploy";
import { effectiveTls, renderTls } from "./deploy/tls.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

const MAX_FILE_BYTES = 256 * 1024;

const CheckInput = z.object({
  /** With a project, the repository's Renovate config is checked against the project's upgrade policy. */
  projectId: z.string().uuid().optional(),
  files: z
    .record(z.string().min(1).max(512), z.string().max(MAX_FILE_BYTES))
    .refine((files) => Object.keys(files).length <= 50, "send at most 50 files"),
});
const ValidateInput = z.object({ text: z.string().max(MAX_FILE_BYTES) });

/** What a container must look like at runtime on Launchpad, whatever the language. */
export const RUNTIME_CONTRACT = {
  user: "numeric non-root UID (runAsNonRoot)",
  rootFilesystem: "read only; /tmp is a writable emptyDir sized by services[].tmpSize",
  configuration: "environment variables; catalog credentials are injected, never written in files",
  health: "HTTP GET on services[].healthCheck.path (default /healthz) must return 2xx when ready",
  network: "outbound traffic denied except catalog services, DNS and egress rules in launchpad.yaml",
  trust: "public CA roots; set services[].trustCA to also trust the organization's private CA (NODE_EXTRA_CA_CERTS, SSL_CERT_DIR)",
  logs: "write to stdout and stderr",
  shutdown: "exit cleanly within 30 seconds of SIGTERM",
};

/**
 * Policy, service catalog and compliance checks for agents and CI. Any
 * signed-in user may read policy and check files; nothing here changes state.
 */
export function registerComplianceRoutes(
  app: FastifyInstance,
  options: {
    gates?: GatesRepository;
    /** Renders a project's Renovate config after checking the caller may read the project; undefined when it does not exist. */
    renovateConfigFor?: (request: FastifyRequest, projectId: string) => Promise<Record<string, unknown> | undefined>;
    /** Allowed catalog images (chart plus portal), so agents learn early what the org can run. */
    catalogImages?: () => Promise<RenderContext["catalogImages"]>;
    /** Signers the gate worker trusts. */
    signingTrust?: SigningTrust[];
    /** Clusters, for how each one serves environments (routing.clusters). */
    clusters?: ClusterRepository;
    /** Install-wide HTTPS default. */
    tls?: IngressTls;
  },
) {
  async function baseImageRules() {
    return options.gates ? (await options.gates.listBaseImageRules()).map(toBaseImageRule) : [];
  }

  /** How each cluster serves environments, so an agent knows whether URLs will be https without guessing. */
  async function routing() {
    const clusters = options.clusters ? await options.clusters.listClusters() : [];
    return {
      note:
        "HTTPS, hostnames and the ingress class are set by the platform for each cluster, never in launchpad.yaml. On a cluster with https: true every exposed service gets a cert-manager certificate; redirect: true also sends plain HTTP to HTTPS. stripPath: true means ingress.stripPath works there; loadBalancers: true means services[].ports[].public works there.",
      clusters: clusters.map((c) => {
        const tls = renderTls(effectiveTls(c.tls, options.tls));
        return {
          name: c.name,
          baseDomain: c.baseDomain,
          ingressClass: c.ingressClassName,
          https: !!tls,
          redirect: !!tls?.redirect,
          // ingress.stripPath works on Traefik and ingress-nginx; ports[].public needs loadBalancers.
          stripPath: /traefik|nginx/i.test(c.ingressClassName ?? ""),
          loadBalancers: c.loadBalancers,
        };
      }),
    };
  }

  app.get("/api/v1/policy", async () => ({
    configFile: { name: "launchpad.yaml", apiVersion: SPEC_API_VERSION },
    rules: POLICY_RULES,
    runtime: RUNTIME_CONTRACT,
    routing: await routing(),
    baseImages: await baseImageRules(),
    baseImageMatching:
      "Empty tags, digests, mirrors or tiers mean any. In repository, * matches within one path segment, so dhi.io/* matches dhi.io/node but not dhi.io/team/node.",
    signing: {
      trusted: options.signingTrust ?? [],
      note: options.signingTrust?.length
        ? "Images and their attestations must be signed by one of these. For a GitHub Actions keyless signer, the identity is the workflow file at the ref that ran it, such as .../.github/workflows/ci.yml@refs/heads/main: a build from a tag (refs/tags/v1.2.3) only verifies if identityRegexp allows tags."
        : "The trusted signers are not published by this install; ask a platform admin which CI identity or key signs images.",
    },
  }));

  app.get("/api/v1/catalog", async () => {
    const images = options.catalogImages ? await options.catalogImages() : undefined;
    const has = (kind: string) => Object.keys(images?.[kind as keyof typeof images] ?? {}).length > 0;
    const availability = Object.fromEntries(
      CATALOG_KINDS.map((kind) => {
        if (kind === "redis" && !has("redis")) {
          return [kind, { available: false, reason: "No Redis image is set. A platform admin adds one under Admin > Images and mirrors > Catalog service images (or the chart's catalogImages.redis)." }];
        }
        if (kind === "redis" && !has("redis-sentinel")) {
          return [kind, { available: true, tiers: "single instance only", reason: "No Redis Sentinel image is set, so tiers that run Redis replicated (stage and prod by default) cannot deploy until a platform admin adds one." }];
        }
        const versions = Object.keys(images?.[kind] ?? {});
        return [kind, { available: true, ...(versions.length ? { versions } : { note: "Uses the operator's default image; a version must be set by a platform admin before launchpad.yaml can pin one." }) }];
      }),
    );
    return { ...catalogForAgents(), availability };
  });

  app.post("/api/v1/config/validate", { bodyLimit: MAX_FILE_BYTES * 2 }, async (request, reply) => {
    const parsed = ValidateInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const result = parseSpec(parsed.data.text);
    if (result.ok) {
      const catalog = catalogImageIssues(result.spec, options.catalogImages ? await options.catalogImages() : undefined);
      const errors = catalog.filter((i) => i.severity === "error");
      const warnings = [
        ...specWarnings(result.spec),
        ...catalog.filter((i) => i.severity === "warning").map((i) => ({ rule: i.code, path: i.path, message: i.message, fix: "Ask a platform admin to add the image, or keep replicas at 1 for Redis." })),
      ];
      if (errors.length) return { valid: false, code: "catalog_image_missing", issues: errors.map((i) => ({ path: i.path, message: i.message, code: i.code })), warnings };
      return { valid: true, spec: withResolvedHosts(result.spec), routes: resolvedRoutes(result.spec), warnings };
    }
    return { valid: false, issues: result.issues, reference: "Call the get_config_reference MCP tool (or GET /api/v1/config/reference) for every field, routing rules and examples." };
  });

  const reference = configReference();
  app.get("/api/v1/config/reference", async () => reference);

  app.post("/api/v1/compliance/check", { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const parsed = CheckInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const input: ComplianceInput = { files: parsed.data.files, baseImageRules: await baseImageRules() };
    if (parsed.data.projectId) {
      const config = options.renovateConfigFor ? await options.renovateConfigFor(request, parsed.data.projectId) : undefined;
      if (!config) return reply.code(404).send({ error: "not_found", message: "project not found" });
      input.renovateConfig = config;
    }
    return checkCompliance(input);
  });
}
