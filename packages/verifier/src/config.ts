import { z } from "zod";

/**
 * One trusted signer. Keyless entries pin the Fulcio certificate identity and
 * OIDC issuer (for example a CI workflow); key entries name a public key file
 * or KMS URI that cosign understands.
 */
export const TrustPolicy = z.union([
  z.object({
    kind: z.literal("keyless"),
    identityRegexp: z.string().min(1),
    issuer: z.string().url().optional(),
    issuerRegexp: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("key"), key: z.string().min(1) }),
]);
export type TrustPolicy = z.infer<typeof TrustPolicy>;

/** Builder id patterns for hosted and common self-hosted CI systems. */
export const DEFAULT_CI_BUILDERS = [
  // GitHub-hosted and self-hosted runners, and the SLSA GitHub generator.
  "^https://github\\.com/actions/runner(/.*)?$",
  "^https://github\\.com/slsa-framework/slsa-github-generator/",
  "^https://github\\.com/[^/]+/[^/]+/\\.github/workflows/",
  // GitLab SaaS and self-managed runners.
  "^https://[^/]+/gitlab-org/gitlab-runner",
  "^https://gitlab\\.com/",
  // Bitbucket Pipelines.
  "^https://bitbucket\\.org/",
  // Harness CI.
  "^https://([a-z0-9-]+\\.)?harness\\.io/",
];

export const VerifierConfig = z.object({
  /** Signers trusted for signatures and attestations; tried in order. */
  trust: z.array(TrustPolicy).min(1),
  /** Regexes matched against the SLSA builder id; a match means a CI build. */
  ciBuilders: z.array(z.string()).default(DEFAULT_CI_BUILDERS),
  scanner: z.enum(["trivy", "grype"]).default("trivy"),
  tools: z
    .object({
      cosign: z.string().default("cosign"),
      syft: z.string().default("syft"),
      trivy: z.string().default("trivy"),
      grype: z.string().default("grype"),
      crane: z.string().default("crane"),
      kyverno: z.string().default("kyverno"),
    })
    .default({ cosign: "cosign", syft: "syft", trivy: "trivy", grype: "grype", crane: "crane", kyverno: "kyverno" }),
  /**
   * Directories of Kyverno ValidatingPolicies (evaluation mode JSON) the
   * platform runs against every image. Empty means no platform policies.
   */
  policies: z.object({ dirs: z.array(z.string().min(1)).default([]) }).default({ dirs: [] }),
  timeouts: z
    .object({ verifyMs: z.number().int().positive().default(120_000), scanMs: z.number().int().positive().default(900_000) })
    .default({ verifyMs: 120_000, scanMs: 900_000 }),
  /** Extra environment for the tools, for example DOCKER_CONFIG or TRIVY_DB_REPOSITORY for a mirror. */
  env: z.record(z.string(), z.string()).default({}),
});
export type VerifierConfig = z.infer<typeof VerifierConfig>;
export type VerifierConfigInput = z.input<typeof VerifierConfig>;
