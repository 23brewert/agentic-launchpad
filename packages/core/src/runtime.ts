import { ENVIRONMENT_TIERS, type EnvironmentTier, previousTierIn } from "./environments.js";
import type { ThresholdLayer } from "./thresholds.js";

/**
 * Runtime gate evidence. Before an image enters a tier, the environment one
 * tier below must have run that same digest under runtime monitoring: the
 * cluster agent reports Tetragon findings and Hubble policy drops for each
 * environment, and how long each service's current version has run. These
 * numbers are observed in the cluster, never attested by CI, so a CI metric
 * with one of these keys is ignored.
 */
export const RUNTIME_GATE_KEYS = {
  /** Hours the earlier tier has run this digest while the runtime sensor watched. */
  soakHours: "reliability.runtime_soak_hours",
  findingsCritical: "security.runtime_findings_critical",
  findingsHigh: "security.runtime_findings_high",
  findingsMedium: "security.runtime_findings_medium",
  /** Outbound flows network policy denied: egress launchpad.yaml does not declare. */
  egressDenied: "security.runtime_egress_denied",
} as const;
export type RuntimeGateKey = (typeof RUNTIME_GATE_KEYS)[keyof typeof RUNTIME_GATE_KEYS];

const RUNTIME_KEYS = new Set<string>(Object.values(RUNTIME_GATE_KEYS));

export function isRuntimeGateKey(key: string): key is RuntimeGateKey {
  return RUNTIME_KEYS.has(key);
}

/**
 * A starting point for prod, not applied by default: a day of clean soak in
 * stage. Add it to the company layer once stage clusters run Tetragon
 * (docs/runtime.md); without a sensor these checks fail closed.
 */
export const RECOMMENDED_RUNTIME_THRESHOLDS: ThresholdLayer = {
  [`${RUNTIME_GATE_KEYS.soakHours}@prod`]: { value: 24, direction: "min", overridable: true },
  [`${RUNTIME_GATE_KEYS.findingsCritical}@prod`]: { value: 0, direction: "max", overridable: false },
  [`${RUNTIME_GATE_KEYS.findingsHigh}@prod`]: { value: 0, direction: "max", overridable: true },
};

/** The tier an image comes from before `tier`, or undefined for dev. */
export function previousTier(tier: EnvironmentTier): EnvironmentTier | undefined {
  const index = ENVIRONMENT_TIERS.indexOf(tier);
  return index > 0 ? ENVIRONMENT_TIERS[index - 1] : undefined;
}

/** What the gate needs from an environment's latest status report. */
export interface RuntimeObservation {
  observedAt: string;
  /** True when the cluster agent has gone quiet. */
  stale: boolean;
  services: { name: string; image: string; runningSince?: string | undefined }[];
  runtime?:
    | {
        findings?:
          | { coverageHours: number; critical: number; high: number; medium: number; low: number }
          | undefined;
        policyDrops?: { coverageHours: number; ingress: number; egress: number } | undefined;
      }
    | undefined;
}

export interface RuntimeEvidence {
  /** The tier whose environment was observed. */
  from?: EnvironmentTier;
  metrics: Partial<Record<RuntimeGateKey, number>>;
  /** Why some metrics are missing; shown on the failing checks. */
  reason?: string;
}

const HOUR = 3_600_000;

function round2(n: number): number {
  return Math.floor(n * 100) / 100;
}

/**
 * Turns the earlier tier's status into runtime gate metrics for one digest.
 * Soak time is the shortest time any service has run this digest, capped by
 * how long the sensor actually watched, so findings always cover the whole
 * soak.
 */
export function runtimeEvidence(input: {
  tier: EnvironmentTier;
  digest: string;
  status: RuntimeObservation | undefined;
  /** The project's levels; the soak is observed in the one before `tier`. Defaults to all four. */
  tiers?: readonly EnvironmentTier[];
}): RuntimeEvidence {
  const from = input.tiers ? previousTierIn(input.tiers, input.tier) : previousTier(input.tier);
  if (!from) return { metrics: {}, reason: `${input.tier} has no earlier environment to observe` };
  const { status } = input;
  if (!status) return { from, metrics: {}, reason: `no status report from the ${from} environment` };
  if (status.stale) return { from, metrics: {}, reason: `the ${from} cluster agent has stopped reporting` };
  const running = status.services.filter((s) => s.image.endsWith(`@${input.digest}`));
  if (running.length === 0) {
    return { from, metrics: {}, reason: `${from} is not running ${input.digest.slice(0, 19)}` };
  }
  const metrics: RuntimeEvidence["metrics"] = {};
  const reasons: string[] = [];
  const drops = status.runtime?.policyDrops;
  if (drops) metrics[RUNTIME_GATE_KEYS.egressDenied] = drops.egress;
  else reasons.push(`${from} reports no Hubble policy drops`);

  const findings = status.runtime?.findings;
  if (!findings) {
    reasons.push(`${from} reports no runtime findings; enable Tetragon on its cluster`);
    return { from, metrics, reason: reasons.join("; ") };
  }
  metrics[RUNTIME_GATE_KEYS.findingsCritical] = findings.critical;
  metrics[RUNTIME_GATE_KEYS.findingsHigh] = findings.high;
  metrics[RUNTIME_GATE_KEYS.findingsMedium] = findings.medium;

  const observedAt = Date.parse(status.observedAt);
  const starts = running.map((s) => (s.runningSince ? Date.parse(s.runningSince) : Number.NaN));
  if (starts.some((t) => Number.isNaN(t)) || Number.isNaN(observedAt)) {
    reasons.push(`${from} does not report when its services started; update the cluster agent`);
  } else {
    const ranFor = Math.max(0, (observedAt - Math.max(...starts)) / HOUR);
    metrics[RUNTIME_GATE_KEYS.soakHours] = round2(Math.min(ranFor, findings.coverageHours));
  }
  return { from, metrics, ...(reasons.length > 0 && { reason: reasons.join("; ") }) };
}
