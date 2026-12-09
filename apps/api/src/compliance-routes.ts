import { type ComplianceInput, POLICY_RULES, catalogForAgents, checkCompliance } from "@launchpad/compliance";
import { configReference, parseSpec, SPEC_API_VERSION, specWarnings } from "@launchpad/deploy";
import { type GatesRepository, toBaseImageRule } from "@launchpad/db";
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
  },
) {
  async function baseImageRules() {
    return options.gates ? (await options.gates.listBaseImageRules()).map(toBaseImageRule) : [];
  }

  app.get("/api/v1/policy", async () => ({
    configFile: { name: "launchpad.yaml", apiVersion: SPEC_API_VERSION },
    rules: POLICY_RULES,
    runtime: RUNTIME_CONTRACT,
    baseImages: await baseImageRules(),
  }));

  app.get("/api/v1/catalog", async () => catalogForAgents());

  app.post("/api/v1/config/validate", { bodyLimit: MAX_FILE_BYTES * 2 }, async (request, reply) => {
    const parsed = ValidateInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const result = parseSpec(parsed.data.text);
    return result.ok
      ? { valid: true, spec: result.spec, warnings: specWarnings(result.spec) }
      : { valid: false, issues: result.issues, reference: "Call get_config_reference (GET /api/v1/config/reference) for every field, routing rules and examples." };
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
