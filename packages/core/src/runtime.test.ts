import { describe, expect, it } from "vitest";
import { evaluateGate, type ImageEvidence, RECOMMENDED_COMPANY_THRESHOLDS } from "./gates.js";
import {
  previousTier,
  RECOMMENDED_RUNTIME_THRESHOLDS,
  RUNTIME_GATE_KEYS,
  type RuntimeObservation,
  runtimeEvidence,
} from "./runtime.js";
import { mergeThresholds } from "./thresholds.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"f".repeat(64)}`;
const NOW = new Date("2026-12-08T04:00:00Z");

function status(overrides: Partial<RuntimeObservation> = {}): RuntimeObservation {
  return {
    observedAt: "2026-12-08T04:00:00Z",
    stale: false,
    services: [
      { name: "web", image: `ghcr.io/acme/web@${DIGEST}`, runningSince: "2026-12-06T04:00:00Z" },
      { name: "api", image: `ghcr.io/acme/api@${DIGEST}`, runningSince: "2026-12-07T10:00:00Z" },
      { name: "worker", image: `ghcr.io/acme/worker@${OTHER}`, runningSince: "2026-12-08T03:00:00Z" },
    ],
    runtime: {
      findings: { coverageHours: 24, critical: 0, high: 0, medium: 2, low: 7 },
      policyDrops: { coverageHours: 24, ingress: 4, egress: 1 },
    },
    ...overrides,
  };
}

function evidence(metrics: Record<string, number> = {}): ImageEvidence {
  return {
    digest: DIGEST,
    collectedAt: NOW.toISOString(),
    signature: { verified: true, identity: "ci" },
    provenance: { verified: true, origin: "ci" },
    sbom: { present: true },
    vulnerabilities: {
      scanner: "trivy",
      counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      findings: [],
    },
    baseImage: { ref: "docker.io/library/node:26-slim" },
    policy: [],
    metrics: { "quality.tests_failed": 0, ...metrics },
  };
}

const RULES = [{ id: "node", repository: "docker.io/library/node", tags: [], digests: [], mirrors: [], tiers: [] }];
const thresholds = mergeThresholds({ company: { ...RECOMMENDED_COMPANY_THRESHOLDS, ...RECOMMENDED_RUNTIME_THRESHOLDS } }).effective;

describe("runtimeEvidence", () => {
  it("measures soak from the newest service running the digest, capped by sensor coverage", () => {
    const result = runtimeEvidence({ tier: "prod", digest: DIGEST, status: status() });
    expect(result.from).toBe("stage");
    // api started 18h ago; the worker runs another image and does not count.
    expect(result.metrics).toEqual({
      [RUNTIME_GATE_KEYS.soakHours]: 18,
      [RUNTIME_GATE_KEYS.findingsCritical]: 0,
      [RUNTIME_GATE_KEYS.findingsHigh]: 0,
      [RUNTIME_GATE_KEYS.findingsMedium]: 2,
      [RUNTIME_GATE_KEYS.egressDenied]: 1,
    });
    expect(result.reason).toBeUndefined();

    const restarted = status({ runtime: { findings: { coverageHours: 2.5, critical: 0, high: 0, medium: 0, low: 0 } } });
    const capped = runtimeEvidence({ tier: "prod", digest: DIGEST, status: restarted });
    expect(capped.metrics[RUNTIME_GATE_KEYS.soakHours]).toBe(2.5);
    expect(capped.metrics[RUNTIME_GATE_KEYS.egressDenied]).toBeUndefined();
    expect(capped.reason).toContain("no Hubble policy drops");
  });

  it("explains why there is no evidence", () => {
    expect(runtimeEvidence({ tier: "dev", digest: DIGEST, status: status() }).reason).toContain("no earlier environment");
    expect(runtimeEvidence({ tier: "prod", digest: DIGEST, status: undefined }).reason).toContain("no status report from the stage");
    expect(runtimeEvidence({ tier: "prod", digest: DIGEST, status: status({ stale: true }) }).reason).toContain("stopped reporting");
    expect(runtimeEvidence({ tier: "prod", digest: OTHER.replace("f", "e"), status: status() }).reason).toContain("is not running");
    const noSensor = runtimeEvidence({ tier: "prod", digest: DIGEST, status: status({ runtime: undefined }) });
    expect(noSensor.metrics).toEqual({});
    expect(noSensor.reason).toContain("enable Tetragon");
    const oldAgent = runtimeEvidence({
      tier: "prod",
      digest: DIGEST,
      status: status({ services: [{ name: "web", image: `ghcr.io/acme/web@${DIGEST}` }] }),
    });
    expect(oldAgent.metrics[RUNTIME_GATE_KEYS.findingsHigh]).toBe(0);
    expect(oldAgent.metrics[RUNTIME_GATE_KEYS.soakHours]).toBeUndefined();
    expect(oldAgent.reason).toContain("update the cluster agent");
  });

  it("knows the tier before each tier", () => {
    expect([previousTier("dev"), previousTier("test"), previousTier("stage"), previousTier("prod")]).toEqual([
      undefined,
      "dev",
      "test",
      "stage",
    ]);
  });
});

describe("runtime gate checks", () => {
  it("blocks prod until stage has soaked for a day without high findings", () => {
    const early = evaluateGate({ tag: "1.4.2",
      evidence: evidence(),
      tier: "prod",
      thresholds,
      baseImageRules: RULES,
      now: NOW,
      runtime: runtimeEvidence({ tier: "prod", digest: DIGEST, status: status() }),
    });
    expect(early.blocking).toEqual([RUNTIME_GATE_KEYS.soakHours]);
    const soak = early.checks.find((c) => c.id === RUNTIME_GATE_KEYS.soakHours);
    expect(soak).toMatchObject({ category: "reliability", actual: 18 });
    expect(soak?.message).toContain("observed in stage");

    const later = status({
      services: [{ name: "web", image: `ghcr.io/acme/web@${DIGEST}`, runningSince: "2026-12-06T04:00:00Z" }],
    });
    const ok = evaluateGate({ tag: "1.4.2",
      evidence: evidence(),
      tier: "prod",
      thresholds,
      baseImageRules: RULES,
      now: NOW,
      runtime: runtimeEvidence({ tier: "prod", digest: DIGEST, status: later }),
    });
    expect(ok.verdict).toBe("pass");

    const shell = { ...later, runtime: { findings: { coverageHours: 24, critical: 0, high: 3, medium: 0, low: 0 } } };
    const blocked = evaluateGate({ tag: "1.4.2",
      evidence: evidence(),
      tier: "prod",
      thresholds,
      baseImageRules: RULES,
      now: NOW,
      runtime: runtimeEvidence({ tier: "prod", digest: DIGEST, status: shell }),
    });
    expect(blocked.blocking).toEqual([RUNTIME_GATE_KEYS.findingsHigh]);
    expect(blocked.checks.find((c) => c.id === RUNTIME_GATE_KEYS.findingsHigh)?.category).toBe("security");
  });

  it("fails closed without a sensor and ignores CI claims about runtime", () => {
    const result = evaluateGate({ tag: "1.4.2",
      evidence: evidence({ [RUNTIME_GATE_KEYS.soakHours]: 999, [RUNTIME_GATE_KEYS.findingsHigh]: 0 }),
      tier: "prod",
      thresholds,
      baseImageRules: RULES,
      now: NOW,
      runtime: runtimeEvidence({ tier: "prod", digest: DIGEST, status: status({ runtime: undefined }) }),
    });
    expect(result.blocking).toEqual([
      RUNTIME_GATE_KEYS.soakHours,
      RUNTIME_GATE_KEYS.findingsCritical,
      RUNTIME_GATE_KEYS.findingsHigh,
    ]);
    expect(result.checks.find((c) => c.id === RUNTIME_GATE_KEYS.soakHours)?.message).toContain("enable Tetragon");

    const notConsulted = evaluateGate({ tag: "1.4.2", evidence: evidence(), tier: "prod", thresholds, baseImageRules: RULES, now: NOW });
    expect(notConsulted.checks.find((c) => c.id === RUNTIME_GATE_KEYS.findingsHigh)?.message).toContain("not consulted");
  });

  it("leaves tiers without runtime thresholds alone", () => {
    const result = evaluateGate({ tag: "1.4.2", evidence: evidence(), tier: "stage", thresholds, baseImageRules: RULES, now: NOW });
    expect(result.checks.some((c) => c.id.includes("runtime"))).toBe(false);
  });
});
