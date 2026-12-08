import type { ImageEvidence } from "@launchpad/core";
import type { VerifierConfig } from "./config.js";
import { coversDigest, cosignWithTrust, decodeAttestations } from "./cosign.js";
import { type CommandRunner, errorSummary } from "./runner.js";

type Sbom = ImageEvidence["sbom"];

export const CYCLONEDX_PREDICATE = "https://cyclonedx.org/bom";
export const SPDX_PREDICATE = "https://spdx.dev/Document";

export interface SbomResult {
  evidence: Sbom;
  /** The SBOM document, serialized, ready to hand to a scanner. */
  document?: string;
  error?: string;
}

interface CycloneDxComponent {
  components?: CycloneDxComponent[];
}

function countCycloneDx(components: CycloneDxComponent[] | undefined): number {
  if (!components) return 0;
  return components.reduce((n, c) => n + 1 + countCycloneDx(c.components), 0);
}

/**
 * Recognizes a CycloneDX or SPDX JSON document and counts its components.
 * Returns undefined for anything else.
 */
export function describeSbom(doc: unknown): { format: "cyclonedx" | "spdx"; components: number } | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const d = doc as { bomFormat?: string; components?: CycloneDxComponent[]; spdxVersion?: string; packages?: unknown[] };
  if (d.bomFormat === "CycloneDX") return { format: "cyclonedx", components: countCycloneDx(d.components) };
  if (typeof d.spdxVersion === "string") return { format: "spdx", components: d.packages?.length ?? 0 };
  return undefined;
}

/** Older cosign versions wrap custom predicates as {Data, Timestamp}. */
function unwrapPredicate(predicate: unknown): unknown {
  const p = predicate as { Data?: unknown } | null;
  if (p && typeof p === "object" && "Data" in p) {
    return typeof p.Data === "string" ? JSON.parse(p.Data) : p.Data;
  }
  return predicate;
}

export function sbomFromAttestations(stdout: string, digest: string): SbomResult | undefined {
  for (const statement of decodeAttestations(stdout)) {
    if (!coversDigest(statement, digest)) continue;
    if (statement.predicateType !== CYCLONEDX_PREDICATE && statement.predicateType !== SPDX_PREDICATE) continue;
    const doc = unwrapPredicate(statement.predicate);
    const described = describeSbom(doc);
    if (!described) continue;
    return { evidence: { present: true, ...described, source: "attestation" }, document: JSON.stringify(doc) };
  }
  return undefined;
}

export function sbomFromSyft(stdout: string): SbomResult {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return { evidence: { present: false }, error: "syft output is not JSON" };
  }
  const described = describeSbom(doc);
  if (!described) return { evidence: { present: false }, error: "syft output is not a CycloneDX document" };
  return { evidence: { present: true, ...described, source: "generated" }, document: stdout };
}

/** Prefers an SBOM the build attested to; generates one with syft otherwise. */
export async function collectSbom(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
  digest: string,
): Promise<SbomResult> {
  for (const type of ["cyclonedx", "spdxjson"]) {
    const attempt = await cosignWithTrust(runner, config, "verify-attestation", ref, ["--type", type]);
    if (!attempt.ok) continue;
    const found = sbomFromAttestations(attempt.result.stdout, digest);
    if (found) return found;
  }
  const result = await runner.run(config.tools.syft, ["scan", `registry:${ref}`, "-o", "cyclonedx-json", "-q"], {
    timeoutMs: config.timeouts.scanMs,
    env: config.env,
  });
  if (result.exitCode !== 0) return { evidence: { present: false }, error: errorSummary("syft", result) };
  return sbomFromSyft(result.stdout);
}
