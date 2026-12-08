import type { ImageEvidence } from "@launchpad/core";
import type { VerifierConfig } from "./config.js";
import type { CommandRunner } from "./runner.js";

export type ImageConfig = NonNullable<ImageEvidence["config"]>;

interface OciConfig {
  os?: string;
  architecture?: string;
  config?: {
    User?: string;
    ExposedPorts?: Record<string, unknown>;
    Env?: string[];
    Labels?: Record<string, string> | null;
    Entrypoint?: string[] | null;
    Cmd?: string[] | null;
    Healthcheck?: { Test?: string[] } | null;
  };
}

/** Reads `crane config` output. Environment values are dropped; only names are kept. */
export function parseImageConfig(stdout: string): ImageConfig | undefined {
  let doc: OciConfig;
  try {
    doc = JSON.parse(stdout) as OciConfig;
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object") return undefined;
  const c = doc.config ?? {};
  const test = c.Healthcheck?.Test ?? [];
  return {
    ...(c.User ? { user: c.User } : {}),
    ...(doc.os ? { os: doc.os } : {}),
    ...(doc.architecture ? { architecture: doc.architecture } : {}),
    exposedPorts: Object.keys(c.ExposedPorts ?? {}).sort(),
    envNames: (c.Env ?? []).map((e) => e.split("=", 1)[0]!).filter(Boolean),
    labels: c.Labels ?? {},
    entrypoint: c.Entrypoint ?? [],
    cmd: c.Cmd ?? [],
    healthcheck: test.length > 0 && test[0] !== "NONE",
  };
}

/** The linux/amd64 config when the image is multi-platform, else the only one. */
export async function collectImageConfig(
  runner: CommandRunner,
  config: VerifierConfig,
  ref: string,
): Promise<ImageConfig | undefined> {
  const opts = { timeoutMs: config.timeouts.verifyMs, env: config.env };
  let result = await runner.run(config.tools.crane, ["config", "--platform", "linux/amd64", ref], opts);
  if (result.exitCode !== 0) result = await runner.run(config.tools.crane, ["config", ref], opts);
  return result.exitCode === 0 ? parseImageConfig(result.stdout) : undefined;
}
