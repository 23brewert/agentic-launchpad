import { GateCategory, type ImageEvidence } from "@launchpad/core";
import { z } from "zod";
import type { VerifierConfig } from "./config.js";
import { coversDigest, cosignWithTrust, decodeAttestations, type Statement } from "./cosign.js";
import type { CommandRunner } from "./runner.js";

export const METRICS_PREDICATE = "https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1";
export const POLICY_PREDICATE = "https://github.com/23brewert/agentic-launchpad/attestations/policy/v1";

const METRIC_KEY = /^(quality|reliability|security)\.[a-z0-9_.]+$/;

/** Keeps finite numbers under quality., reliability. or security. keys; drops the rest. */
export function parseMetrics(statements: Statement[], digest: string): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const s of statements) {
    if (s.predicateType !== METRICS_PREDICATE || !coversDigest(s, digest)) continue;
    const raw = (s.predicate as { metrics?: unknown } | null)?.metrics;
    if (!raw || typeof raw !== "object") continue;
    for (const [key, value] of Object.entries(raw)) {
      if (METRIC_KEY.test(key) && typeof value === "number" && Number.isFinite(value)) metrics[key] = value;
    }
  }
  return metrics;
}

const PolicyResult = z.object({
  id: z.string().min(1).max(200),
  category: GateCategory.default("security"),
  passed: z.boolean(),
  message: z.string().max(2000).optional(),
});

export function parsePolicy(statements: Statement[], digest: string): ImageEvidence["policy"] {
  const results = new Map<string, ImageEvidence["policy"][number]>();
  for (const s of statements) {
    if (s.predicateType !== POLICY_PREDICATE || !coversDigest(s, digest)) continue;
    const raw = (s.predicate as { results?: unknown } | null)?.results;
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const parsed = PolicyResult.safeParse(item);
      if (!parsed.success) continue;
      // If the same rule appears twice, a failure wins.
      const prior = results.get(parsed.data.id);
      if (!prior || (prior.passed && !parsed.data.passed)) results.set(parsed.data.id, parsed.data);
    }
  }
  return [...results.values()];
}

async function statementsOfType(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
  type: string,
): Promise<Statement[]> {
  const attempt = await cosignWithTrust(runner, config, "verify-attestation", ref, ["--type", type]);
  return attempt.ok ? decodeAttestations(attempt.result.stdout) : [];
}

/** Both attestations are optional; missing ones yield empty results. */
export async function collectMetricsAndPolicy(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
  digest: string,
): Promise<{ metrics: Record<string, number>; policy: ImageEvidence["policy"] }> {
  const [metrics, policy] = await Promise.all([
    statementsOfType(runner, config, ref, METRICS_PREDICATE),
    statementsOfType(runner, config, ref, POLICY_PREDICATE),
  ]);
  return { metrics: parseMetrics(metrics, digest), policy: parsePolicy(policy, digest) };
}
