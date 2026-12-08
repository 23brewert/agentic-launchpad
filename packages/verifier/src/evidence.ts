import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatImageRef, ImageEvidence, parseImageRef } from "@launchpad/core";
import { collectMetricsAndPolicy } from "./attestations.js";
import { collectBaseImage } from "./base-image.js";
import { VerifierConfig, type VerifierConfigInput } from "./config.js";
import { collectProvenance } from "./provenance.js";
import { type CommandRunner, errorSummary, execFileRunner } from "./runner.js";
import { collectSbom } from "./sbom.js";
import { collectSignature } from "./signature.js";
import { parseGrype, parseTrivy } from "./vulnerabilities.js";

export interface CollectResult {
  evidence: ImageEvidence;
  /** Tool failures that did not stop collection, for logs and the UI. */
  warnings: string[];
}

async function scan(
  runner: CommandRunner,
  config: VerifierConfig,
  document: string,
): Promise<{ vulnerabilities?: ImageEvidence["vulnerabilities"]; error?: string }> {
  const dir = await mkdtemp(join(tmpdir(), "launchpad-sbom-"));
  try {
    const file = join(dir, "sbom.json");
    await writeFile(file, document, { mode: 0o600 });
    const opts = { timeoutMs: config.timeouts.scanMs, env: config.env };
    if (config.scanner === "grype") {
      const result = await runner.run(config.tools.grype, [`sbom:${file}`, "-o", "json", "-q"], opts);
      if (result.exitCode !== 0) return { error: errorSummary("grype", result) };
      return { vulnerabilities: parseGrype(result.stdout) };
    }
    const result = await runner.run(
      config.tools.trivy,
      ["sbom", "--format", "json", "--scanners", "vuln", "--quiet", file],
      opts,
    );
    if (result.exitCode !== 0) return { error: errorSummary("trivy", result) };
    return { vulnerabilities: parseTrivy(result.stdout) };
  } catch (error) {
    return { error: `scan output could not be read: ${(error as Error).message}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Collects gate evidence for one digest-pinned image. Tool failures never
 * throw: they show up as unverified facts plus a warning, and the gate engine
 * fails the matching checks. Only a reference that is not pinned by digest
 * is rejected, because evidence for a moving tag means nothing.
 */
export async function collectEvidence(
  imageRef: string,
  configInput: VerifierConfigInput,
  runner: CommandRunner = execFileRunner,
  now: () => Date = () => new Date(),
): Promise<CollectResult> {
  const config = VerifierConfig.parse(configInput);
  const parsed = parseImageRef(imageRef);
  if (!parsed.digest) throw new Error("image reference must be pinned by digest (name@sha256:...)");
  const digest = parsed.digest;
  // Verify the canonical name@digest; never a tag that could move mid-check.
  const ref = formatImageRef({ registry: parsed.registry, repository: parsed.repository, digest });
  const warnings: string[] = [];

  const [signature, provenance, sbom, baseImage, extras] = await Promise.all([
    collectSignature(runner, config, ref, digest),
    collectProvenance(runner, config, ref, digest),
    collectSbom(runner, config, ref, digest),
    collectBaseImage(runner, config, ref),
    collectMetricsAndPolicy(runner, config, ref, digest),
  ]);

  if (signature.error) warnings.push(`signature: ${signature.error}`);
  if (provenance.error) warnings.push(`provenance: ${provenance.error}`);
  if (sbom.error) warnings.push(`sbom: ${sbom.error}`);

  let vulnerabilities: ImageEvidence["vulnerabilities"];
  if (sbom.document) {
    const scanned = await scan(runner, config, sbom.document);
    vulnerabilities = scanned.vulnerabilities;
    if (scanned.error) warnings.push(`scan: ${scanned.error}`);
  } else {
    warnings.push("scan: skipped because no SBOM was available");
  }

  const evidence = ImageEvidence.parse({
    digest,
    collectedAt: now().toISOString(),
    signature,
    provenance,
    sbom: sbom.evidence,
    vulnerabilities,
    baseImage,
    policy: extras.policy,
    metrics: extras.metrics,
  });
  return { evidence, warnings };
}
