import type { BuildOrigin, ImageEvidence } from "@launchpad/core";
import type { VerifierConfig } from "./config.js";
import { coversDigest, cosignWithTrust, decodeAttestations, type Statement } from "./cosign.js";
import type { CommandRunner } from "./runner.js";

type Provenance = ImageEvidence["provenance"];

export const SLSA_V1 = "https://slsa.dev/provenance/v1";
export const SLSA_V02 = "https://slsa.dev/provenance/v0.2";

interface SlsaV1 {
  buildDefinition?: {
    externalParameters?: {
      workflow?: { repository?: string; ref?: string };
      source?: { uri?: string; ref?: string } | string;
    };
    resolvedDependencies?: { uri?: string }[];
  };
  runDetails?: { builder?: { id?: string } };
}

interface SlsaV02 {
  builder?: { id?: string };
  invocation?: { configSource?: { uri?: string } };
  materials?: { uri?: string }[];
}

/** Splits `git+https://host/org/repo@refs/heads/main` into repo and ref. */
function splitGitUri(uri: string | undefined): { repo?: string; ref?: string } {
  if (!uri) return {};
  const clean = uri.replace(/^git\+/, "");
  const at = clean.lastIndexOf("@");
  if (at > clean.indexOf("://") + 3) return { repo: clean.slice(0, at), ref: clean.slice(at + 1) };
  return { repo: clean };
}

export function classifyOrigin(builderId: string | undefined, patterns: readonly string[]): BuildOrigin {
  if (!builderId) return "unknown";
  return patterns.some((p) => new RegExp(p).test(builderId)) ? "ci" : "local";
}

/** Reads builder, source repo and ref from a SLSA v1 or v0.2 provenance statement. */
export function parseProvenance(statement: Statement, ciBuilders: readonly string[]): Provenance {
  let builderId: string | undefined;
  let source: { repo?: string; ref?: string } = {};
  if (statement.predicateType === SLSA_V1) {
    const p = (statement.predicate ?? {}) as SlsaV1;
    builderId = p.runDetails?.builder?.id;
    const ext = p.buildDefinition?.externalParameters;
    if (ext?.workflow?.repository) {
      source = { repo: ext.workflow.repository, ...(ext.workflow.ref && { ref: ext.workflow.ref }) };
    } else if (typeof ext?.source === "string") {
      source = splitGitUri(ext.source);
    } else if (ext?.source?.uri) {
      source = { ...splitGitUri(ext.source.uri), ...(ext.source.ref && { ref: ext.source.ref }) };
    } else {
      source = splitGitUri(p.buildDefinition?.resolvedDependencies?.find((d) => d.uri?.startsWith("git+"))?.uri);
    }
  } else {
    const p = (statement.predicate ?? {}) as SlsaV02;
    builderId = p.builder?.id;
    source = splitGitUri(p.invocation?.configSource?.uri ?? p.materials?.find((m) => m.uri?.startsWith("git+"))?.uri);
  }
  return {
    verified: true,
    origin: classifyOrigin(builderId, ciBuilders),
    ...(builderId && { builderId }),
    ...(source.repo && { sourceRepo: source.repo }),
    ...(source.ref && { sourceRef: source.ref }),
  };
}

export function pickProvenance(statements: Statement[], digest: string): Statement | undefined {
  const candidates = statements.filter((s) => coversDigest(s, digest));
  return candidates.find((s) => s.predicateType === SLSA_V1) ?? candidates.find((s) => s.predicateType === SLSA_V02);
}

export async function collectProvenance(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
  digest: string,
): Promise<Provenance> {
  for (const type of ["slsaprovenance1", "slsaprovenance02"]) {
    const attempt = await cosignWithTrust(runner, config, "verify-attestation", ref, ["--type", type]);
    if (!attempt.ok) continue;
    const statement = pickProvenance(decodeAttestations(attempt.result.stdout), digest);
    if (statement) return parseProvenance(statement, config.ciBuilders);
  }
  return { verified: false, origin: "unknown", error: "no verified SLSA provenance attestation for this digest" };
}
