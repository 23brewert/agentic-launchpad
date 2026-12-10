import type { AgentRequestRepository } from "@launchpad/db";
import { type CommandRunner, errorSummary, parseJsonLines } from "@launchpad/verifier";
import type { AgentUpgradeRequest } from "./agent-upgrade-routes.js";

export interface AgentSigner {
  identityRegexp: string;
  issuer: string;
}

export interface VerifyOptions {
  cosign: string;
  signer: AgentSigner;
  timeoutMs?: number;
  env?: Record<string, string>;
}

/** The manifest digest cosign verified, from `cosign verify --output json`. */
export function verifiedDigest(stdout: string): string | undefined {
  const digests = new Set<string>();
  for (const item of parseJsonLines(stdout)) {
    const digest = (item as { critical?: { image?: { "docker-manifest-digest"?: unknown } } }).critical?.image?.["docker-manifest-digest"];
    if (typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest)) digests.add(digest);
  }
  // Every signature must be over the same image; anything else is refused.
  return digests.size === 1 ? [...digests][0] : undefined;
}

/**
 * Checks the signature of the next requested agent upgrade and pins it to the
 * verified digest, so the agent only ever installs an image Launchpad's own
 * release workflows signed. Returns false when there was nothing to do.
 */
export async function verifyNextAgentUpgrade(requests: AgentRequestRepository, runner: CommandRunner, options: VerifyOptions, log: (message: string) => void = () => {}): Promise<boolean> {
  const row = await requests.leaseVerification("upgrade");
  if (!row) return false;
  const upgrade = row.request as unknown as AgentUpgradeRequest;
  const result = await runner.run(
    options.cosign,
    ["verify", "--certificate-identity-regexp", options.signer.identityRegexp, "--certificate-oidc-issuer", options.signer.issuer, "--output", "json", upgrade.image],
    { timeoutMs: options.timeoutMs ?? 120_000, ...(options.env ? { env: options.env } : {}) },
  );
  if (result.exitCode !== 0) {
    const reason = errorSummary("cosign", result);
    log(`agent upgrade ${row.id} for ${row.clusterName}: signature did not verify: ${reason}`);
    await requests.reject(row.id, `The signature of ${upgrade.image} did not verify against Launchpad's release signer, so the agent was not upgraded: ${reason}`);
    return true;
  }
  const digest = verifiedDigest(result.stdout);
  if (!digest) {
    await requests.reject(row.id, `cosign verified ${upgrade.image} but did not name one image digest, so the agent was not upgraded`);
    return true;
  }
  const repository = upgrade.image.slice(0, upgrade.image.lastIndexOf(":"));
  const pinned: AgentUpgradeRequest = { ...upgrade, pinned: `${repository}@${digest}`, signer: options.signer.identityRegexp };
  await requests.verified(row.id, pinned as unknown as Record<string, unknown>);
  log(`agent upgrade ${row.id} for ${row.clusterName}: ${pinned.pinned} verified`);
  return true;
}
