import type { ImageEvidence } from "@launchpad/core";
import type { VerifierConfig } from "./config.js";
import { cosignWithTrust, describeTrust, parseJsonLines } from "./cosign.js";
import type { CommandRunner } from "./runner.js";

type Signature = ImageEvidence["signature"];

interface CosignVerifyItem {
  critical?: { image?: { "docker-manifest-digest"?: string } };
  optional?: Record<string, unknown> | null;
}

/**
 * Reads `cosign verify --output json`: one item per verified signature. For
 * keyless signatures the identity and issuer come from the certificate fields
 * cosign copies into `optional`.
 */
export function parseCosignVerify(stdout: string, digest: string): Signature {
  const items = parseJsonLines(stdout) as CosignVerifyItem[];
  const match = items.find((item) => item.critical?.image?.["docker-manifest-digest"] === digest);
  if (!match) {
    return { verified: false, error: items.length ? "no verified signature covers this digest" : "no signatures found" };
  }
  const optional = match.optional ?? {};
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = optional[key];
      if (typeof value === "string" && value) return value;
    }
    return undefined;
  };
  const identity = pick("Subject", "subject", "Identity");
  const issuer = pick("Issuer", "issuer", "1.3.6.1.4.1.57264.1.8", "1.3.6.1.4.1.57264.1.1");
  return { verified: true, ...(identity && { identity }), ...(issuer && { issuer }) };
}

export async function collectSignature(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
  digest: string,
): Promise<Signature> {
  const attempt = await cosignWithTrust(runner, config, "verify", ref);
  if (!attempt.ok) {
    return { verified: false, error: `${attempt.error ?? "signature verification failed"}; trusted signers: ${config.trust.map(describeTrust).join("; ")}` };
  }
  const parsed = parseCosignVerify(attempt.result.stdout, digest);
  if (parsed.verified && !parsed.identity && attempt.policy?.kind === "key") {
    return { ...parsed, identity: `key:${attempt.policy.key}` };
  }
  return parsed;
}
