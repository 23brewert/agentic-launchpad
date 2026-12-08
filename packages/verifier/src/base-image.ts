import type { ImageEvidence } from "@launchpad/core";
import type { VerifierConfig } from "./config.js";
import type { CommandRunner } from "./runner.js";

type BaseImage = ImageEvidence["baseImage"];

export const BASE_NAME = "org.opencontainers.image.base.name";
export const BASE_DIGEST = "org.opencontainers.image.base.digest";

interface Manifest {
  mediaType?: string;
  annotations?: Record<string, string>;
  manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
}

const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function baseFromAnnotations(annotations: Record<string, string> | undefined): BaseImage | undefined {
  const ref = annotations?.[BASE_NAME];
  if (!ref) return undefined;
  const digest = annotations?.[BASE_DIGEST];
  return { ref, ...(digest && DIGEST.test(digest) && { digest }) };
}

function repoOf(ref: string): string {
  return ref.split("@")[0]!;
}

/**
 * Reads the base image from OCI annotations. A multi-platform index often
 * carries them only on the per-platform manifest, so the linux/amd64 (or
 * first) manifest is read when the index has none.
 */
export async function collectBaseImage(runner: CommandRunner, config: VerifierConfig, ref: string): Promise<BaseImage> {
  const opts = { timeoutMs: config.timeouts.verifyMs, env: config.env };
  const top = await runner.run(config.tools.crane, ["manifest", ref], opts);
  if (top.exitCode !== 0) return {};
  let manifest: Manifest;
  try {
    manifest = JSON.parse(top.stdout) as Manifest;
  } catch {
    return {};
  }
  const direct = baseFromAnnotations(manifest.annotations);
  if (direct || !manifest.manifests?.length) return direct ?? {};
  const child =
    manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform.architecture === "amd64") ??
    manifest.manifests.find((m) => m.platform?.os !== "unknown") ??
    manifest.manifests[0]!;
  const sub = await runner.run(config.tools.crane, ["manifest", `${repoOf(ref)}@${child.digest}`], opts);
  if (sub.exitCode !== 0) return {};
  try {
    return baseFromAnnotations((JSON.parse(sub.stdout) as Manifest).annotations) ?? {};
  } catch {
    return {};
  }
}
