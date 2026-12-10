/**
 * Launchpad's own version and the compatibility rule between the control
 * plane and cluster agents (docs/upgrading.md#version-compatibility).
 */

/** The control plane's version. Equal to the root package.json version (a test checks it). */
export const LAUNCHPAD_VERSION = "0.1.0";

/** How many minor versions a cluster agent may lag behind the control plane. */
export const SUPPORTED_AGENT_MINOR_SKEW = 1;

interface Parsed {
  major: number;
  minor: number;
  patch: number;
}

/** Parses 1.2.3, v1.2.3 and 1.2.3-rc.1; anything else (dev, main-abc123) is not a release. */
export function parseReleaseVersion(version: string | null | undefined): Parsed | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version?.trim() ?? "");
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export type AgentCompatibility =
  /** Same release line, or at most SUPPORTED_AGENT_MINOR_SKEW minors behind. */
  | "supported"
  /** Too far behind: upgrade the agent. */
  | "outdated"
  /** Newer than the control plane: upgrade the control plane first. */
  | "ahead"
  /** A development build (dev, main-<sha>) or no version: not checked. */
  | "unknown";

/**
 * Whether a cluster agent may report to this control plane. Upgrades go
 * control plane first, then agents, so an agent may lag by one minor version
 * but never run ahead.
 */
export function agentCompatibility(agentVersion: string | null | undefined, serverVersion: string = LAUNCHPAD_VERSION): AgentCompatibility {
  const agent = parseReleaseVersion(agentVersion);
  const server = parseReleaseVersion(serverVersion);
  if (!agent || !server) return "unknown";
  if (agent.major !== server.major) return agent.major > server.major ? "ahead" : "outdated";
  if (agent.minor > server.minor) return "ahead";
  if (server.minor - agent.minor > SUPPORTED_AGENT_MINOR_SKEW) return "outdated";
  return "supported";
}

/** Orders two release versions (a prerelease sorts before its release); undefined when either is not one. */
export function compareReleaseVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | undefined {
  const pa = parseReleaseVersion(a);
  const pb = parseReleaseVersion(b);
  if (!pa || !pb) return undefined;
  for (const key of ["major", "minor", "patch"] as const) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  const preA = /-/.test(a!.trim());
  const preB = /-/.test(b!.trim());
  if (preA === preB) return a!.trim().replace(/^v/, "") === b!.trim().replace(/^v/, "") ? 0 : a!.trim() < b!.trim() ? -1 : 1;
  return preA ? -1 : 1;
}

export type AgentUpgradePlan = { ok: true; version: string } | { ok: false; reason: "not_a_release" | "ahead_of_control_plane" | "not_newer"; message: string };

/**
 * The version an agent upgrade from the Clusters page installs: the control
 * plane's own version unless a person picks an older release. Never ahead of
 * the control plane, and never a downgrade.
 */
export function planAgentUpgrade(agentVersion: string | null | undefined, requested?: string, serverVersion: string = LAUNCHPAD_VERSION): AgentUpgradePlan {
  const target = (requested ?? serverVersion).trim().replace(/^v/, "");
  if (!parseReleaseVersion(target)) {
    return { ok: false, reason: "not_a_release", message: `${target} is not a release version; agents upgrade to versions like ${serverVersion}` };
  }
  if (compareReleaseVersions(target, serverVersion) === 1) {
    return {
      ok: false,
      reason: "ahead_of_control_plane",
      message: `the control plane runs ${serverVersion}; upgrade it first, agents never run ahead of it`,
    };
  }
  const current = compareReleaseVersions(target, agentVersion);
  if (current !== undefined && current <= 0) {
    return { ok: false, reason: "not_newer", message: `the agent already runs ${agentVersion}` };
  }
  return { ok: true, version: target };
}
