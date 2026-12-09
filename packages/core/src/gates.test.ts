import { describe, expect, it } from "vitest";
import {
  isSemverTag,
  SEMVER_TAG,
  type BaseImageRule,
  evaluateGate,
  GATE_KEYS,
  type ImageEvidence,
  isWaivable,
  matchBaseImage,
  parseImageRef,
  PinnedImageRef,
  RegisterImageInput,
  RECOMMENDED_COMPANY_THRESHOLDS,
  thresholdsForTier,
  type Waiver,
} from "./gates.js";
import { mergeThresholds } from "./thresholds.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const BASE_DIGEST = `sha256:${"b".repeat(64)}`;
const NOW = new Date("2026-12-08T00:00:00Z");

const RULES: BaseImageRule[] = [
  {
    id: "node-26",
    repository: "docker.io/library/node",
    tags: ["26", "26-*", "26.*"],
    digests: [],
    mirrors: ["registry.example.internal/dockerhub"],
    tiers: [],
  },
  { id: "chainguard", repository: "cgr.dev/chainguard/*", tags: [], digests: [], mirrors: [], tiers: [] },
];

function evidence(overrides: Partial<ImageEvidence> = {}): ImageEvidence {
  return {
    digest: DIGEST,
    collectedAt: NOW.toISOString(),
    signature: { verified: true, identity: "https://github.com/acme/app/.github/workflows/build.yml@refs/heads/main" },
    provenance: { verified: true, origin: "ci", builderId: "https://github.com/actions/runner" },
    sbom: { present: true, format: "cyclonedx", components: 120, source: "attestation" },
    vulnerabilities: {
      scanner: "trivy",
      counts: { critical: 0, high: 2, medium: 5, low: 9, unknown: 0 },
      fixable: { critical: 0, high: 0, medium: 1, low: 0, unknown: 0 },
      findings: [],
    },
    baseImage: { ref: "docker.io/library/node:26-slim", digest: BASE_DIGEST },
    policy: [],
    metrics: { "quality.tests_failed": 0, "quality.coverage_pct": 82 },
    ...overrides,
  };
}

const recommended = mergeThresholds({ company: RECOMMENDED_COMPANY_THRESHOLDS }).effective;

describe("parseImageRef", () => {
  it("expands Docker Hub short names", () => {
    expect(parseImageRef("node:26")).toEqual({ registry: "docker.io", repository: "library/node", tag: "26" });
  });
  it("keeps registry ports and digests", () => {
    expect(parseImageRef(`registry.example.internal:5000/team/app:1.2@${DIGEST}`)).toEqual({
      registry: "registry.example.internal:5000",
      repository: "team/app",
      tag: "1.2",
      digest: DIGEST,
    });
  });
  it("rejects bad digests", () => {
    expect(() => parseImageRef("ghcr.io/acme/app@sha256:nope")).toThrow();
  });
  it("only accepts digest-pinned refs for registration", () => {
    expect(PinnedImageRef.safeParse(`ghcr.io/acme/app@${DIGEST}`).success).toBe(true);
    expect(PinnedImageRef.safeParse("ghcr.io/acme/app:latest").success).toBe(false);
  });
});

describe("thresholdsForTier", () => {
  it("prefers tier-scoped keys and ignores other tiers", () => {
    const prod = thresholdsForTier(recommended, "prod");
    expect(prod[GATE_KEYS.vulnsCritical]?.value).toBe(0);
    expect(prod[GATE_KEYS.ciBuildRequired]?.value).toBe(1);
    const dev = thresholdsForTier(recommended, "dev");
    expect(dev[GATE_KEYS.vulnsCritical]).toBeUndefined();
    expect(dev[GATE_KEYS.ciBuildRequired]).toBeUndefined();
  });
});

describe("matchBaseImage", () => {
  it("approves an allowed repository and tag", () => {
    expect(matchBaseImage({ ref: "node:26.3-alpine" }, RULES, "prod", NOW)).toMatchObject({
      allowed: true,
      ruleId: "node-26",
    });
  });
  it("resolves mirrors to the canonical repository", () => {
    const match = matchBaseImage({ ref: "registry.example.internal/dockerhub/library/node:26" }, RULES, "dev", NOW);
    expect(match).toMatchObject({ allowed: true, ruleId: "node-26" });
  });
  it("rejects a version that is not approved and says why", () => {
    const match = matchBaseImage({ ref: "node:24" }, RULES, "dev", NOW);
    expect(match.allowed).toBe(false);
    expect(match.reason).toContain("tag 24");
  });
  it("supports repository globs", () => {
    expect(matchBaseImage({ ref: "cgr.dev/chainguard/python:latest" }, RULES, "prod", NOW).allowed).toBe(true);
  });
  it("honors tier limits, pinned digests and expiry", () => {
    const rules: BaseImageRule[] = [
      { ...RULES[0]!, id: "dev-only", tiers: ["dev"] },
      { ...RULES[0]!, id: "pinned", digests: [BASE_DIGEST], tiers: ["stage"] },
      { ...RULES[0]!, id: "old", tiers: ["test"], expiresAt: "2026-01-01T00:00:00Z" },
    ];
    expect(matchBaseImage({ ref: "node:26" }, rules, "prod", NOW).allowed).toBe(false);
    expect(matchBaseImage({ ref: "node:26" }, rules, "stage", NOW).allowed).toBe(false);
    expect(matchBaseImage({ ref: "node:26", digest: BASE_DIGEST }, rules, "stage", NOW).allowed).toBe(true);
    expect(matchBaseImage({ ref: "node:26" }, [rules[2]!], "test", NOW).reason).toContain("expired");
  });
  it("fails when the base image is unknown", () => {
    expect(matchBaseImage({}, RULES, "dev", NOW).allowed).toBe(false);
  });
});

describe("evaluateGate", () => {
  it("passes a signed CI build with a clean scan in prod", () => {
    const result = evaluateGate({ tag: "1.4.2", evidence: evidence(), tier: "prod", thresholds: recommended, baseImageRules: RULES, now: NOW });
    expect(result.blocking).toEqual([]);
    expect(result.verdict).toBe("pass");
    expect(result.checks.map((c) => c.id)).toContain(GATE_KEYS.signatureRequired);
  });

  it("warns in dev and fails from test up when test results are missing, naming what to attach", () => {
    const bare = evidence({ metrics: {} });
    const dev = evaluateGate({ tag: "1.4.2", evidence: bare, tier: "dev", thresholds: recommended, baseImageRules: RULES, now: NOW });
    const check = dev.checks.find((c) => c.id === "quality.tests_failed");
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain("attestations/metrics/v1");
    expect(check?.message).toContain('{"metrics":{"quality.tests_failed":0}}');
    expect(dev.blocking).not.toContain("quality.tests_failed");
    const test = evaluateGate({ tag: "1.4.2", evidence: bare, tier: "test", thresholds: recommended, baseImageRules: RULES, now: NOW });
    expect(test.checks.find((c) => c.id === "quality.tests_failed")?.status).toBe("fail");
    expect(test.blocking).toContain("quality.tests_failed");
  });

  it("lets a dev-machine build into dev but not stage", () => {
    const local = evidence({ provenance: { verified: false, origin: "local" } });
    expect(evaluateGate({ tag: "1.4.2", evidence: local, tier: "dev", thresholds: recommended, baseImageRules: RULES, now: NOW }).verdict).toBe("pass");
    const stage = evaluateGate({ tag: "1.4.2", evidence: local, tier: "stage", thresholds: recommended, baseImageRules: RULES, now: NOW });
    expect(stage.verdict).toBe("fail");
    expect(stage.blocking).toEqual([GATE_KEYS.ciBuildRequired, GATE_KEYS.provenanceRequired]);
  });

  it("fails vulnerability checks when the scan did not run", () => {
    const result = evaluateGate({ tag: "1.4.2",
      evidence: evidence({ vulnerabilities: undefined }),
      tier: "dev",
      thresholds: recommended,
      baseImageRules: RULES,
      now: NOW,
    });
    const check = result.checks.find((c) => c.id === GATE_KEYS.fixableCritical);
    expect(check).toMatchObject({ status: "fail" });
    expect(check?.message).toContain("did not run");
  });

  it("compares CI metrics and fails when a metric is missing", () => {
    const { effective } = mergeThresholds({
      company: { "quality.coverage_pct": { value: 70, direction: "min", overridable: false } },
      project: { "reliability.startup_seconds": { value: 10, direction: "max", overridable: false } },
    });
    const result = evaluateGate({ tag: "1.4.2", evidence: evidence(), tier: "test", thresholds: effective, baseImageRules: RULES, now: NOW });
    expect(result.checks.find((c) => c.id === "quality.coverage_pct")).toMatchObject({ status: "pass", actual: 82 });
    expect(result.checks.find((c) => c.id === "reliability.startup_seconds")).toMatchObject({
      status: "fail",
      category: "reliability",
    });
  });

  it("turns failing policy results into blocking checks", () => {
    const result = evaluateGate({ tag: "1.4.2",
      evidence: evidence({ policy: [{ id: "no-root", category: "security", passed: false, message: "runs as root" }] }),
      tier: "dev",
      thresholds: {},
      baseImageRules: RULES,
      now: NOW,
    });
    expect(result.blocking).toEqual(["policy:no-root"]);
  });

  it("applies an approved, unexpired waiver for the matching image and tier", () => {
    const failing = evidence({
      vulnerabilities: {
        scanner: "grype",
        counts: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        findings: [],
      },
    });
    const waiver: Waiver = {
      id: "w1",
      checkId: GATE_KEYS.vulnsCritical,
      imageDigest: DIGEST,
      tiers: ["prod"],
      expiresAt: "2026-12-20T00:00:00Z",
      status: "approved",
    };
    const base = { evidence: failing, tier: "prod" as const, thresholds: recommended, baseImageRules: RULES, now: NOW };
    expect(evaluateGate(base).verdict).toBe("fail");
    const waived = evaluateGate({ tag: "1.4.2", ...base, waivers: [waiver] });
    expect(waived.verdict).toBe("pass");
    expect(waived.checks.find((c) => c.id === GATE_KEYS.vulnsCritical)).toMatchObject({ status: "waived", waiverId: "w1" });
    expect(evaluateGate({ tag: "1.4.2", ...base, waivers: [{ ...waiver, status: "requested" }] }).verdict).toBe("fail");
    expect(evaluateGate({ tag: "1.4.2", ...base, waivers: [{ ...waiver, expiresAt: "2026-12-01T00:00:00Z" }] }).verdict).toBe("fail");
    expect(evaluateGate({ tag: "1.4.2", ...base, waivers: [{ ...waiver, imageDigest: BASE_DIGEST }] }).verdict).toBe("fail");
  });

  it("never waives a missing signature in prod", () => {
    expect(isWaivable(GATE_KEYS.signatureRequired, ["prod"])).toBe(false);
    expect(isWaivable(GATE_KEYS.signatureRequired, ["dev"])).toBe(true);
    const result = evaluateGate({ tag: "1.4.2",
      evidence: evidence({ signature: { verified: false, error: "no matching signatures" } }),
      tier: "prod",
      thresholds: recommended,
      baseImageRules: RULES,
      waivers: [
        { id: "w", checkId: GATE_KEYS.signatureRequired, tiers: ["prod"], expiresAt: "2027-01-01T00:00:00Z", status: "approved" },
      ],
      now: NOW,
    });
    expect(result.blocking).toContain(GATE_KEYS.signatureRequired);
  });
});

describe("known compromised packages", () => {
  const malicious = {
    id: "GHSA-mal1-wxyz-0001",
    aliases: ["MAL-2026-1234"],
    severity: "critical" as const,
    package: "event-streamz",
    version: "3.3.6",
  };
  const withMalware = (extra: Partial<ImageEvidence> = {}) =>
    evidence({
      vulnerabilities: {
        scanner: "grype",
        counts: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        findings: [malicious, { id: "CVE-2026-1001", aliases: [], severity: "high", package: "openssl", version: "3.0.1" }],
      },
      ...extra,
    });
  const gate = (ev: ImageEvidence, compromised?: "block" | "warn", waivers: Waiver[] = []) =>
    evaluateGate({ tag: "1.4.2", evidence: ev, tier: "dev", thresholds: {}, baseImageRules: RULES, now: NOW, waivers, ...(compromised && { compromised }) });

  it("is left out unless the upgrade policy is applied", () => {
    expect(gate(withMalware()).checks.find((c) => c.id === GATE_KEYS.knownCompromised)).toBeUndefined();
  });

  it("blocks an image with an OSV MAL- advisory when the policy blocks", () => {
    const result = gate(withMalware(), "block");
    const check = result.checks.find((c) => c.id === GATE_KEYS.knownCompromised)!;
    expect(check.status).toBe("fail");
    expect(check.actual).toBe(1);
    expect(check.message).toContain("event-streamz@3.3.6 (MAL-2026-1234)");
    expect(result.verdict).toBe("fail");
    expect(result.blocking).toContain(GATE_KEYS.knownCompromised);
  });

  it("only warns when the policy says so, and the verdict still passes", () => {
    const result = gate(withMalware(), "warn");
    expect(result.checks.find((c) => c.id === GATE_KEYS.knownCompromised)!.status).toBe("warn");
    expect(result.verdict).toBe("pass");
  });

  it("passes when no finding is a malicious package, and ignores ordinary CVEs", () => {
    const result = gate(evidence(), "block");
    expect(result.checks.find((c) => c.id === GATE_KEYS.knownCompromised)!.status).toBe("pass");
    expect(result.verdict).toBe("pass");
  });

  it("fails closed when the scan did not run", () => {
    const rest: Partial<ImageEvidence> = evidence();
    delete rest.vulnerabilities;
    const result = gate(rest as ImageEvidence, "block");
    expect(result.checks.find((c) => c.id === GATE_KEYS.knownCompromised)!.status).toBe("fail");
  });

  it("can be waived like any other failing check", () => {
    const waiver: Waiver = { id: "w1", checkId: GATE_KEYS.knownCompromised, tiers: ["dev"], expiresAt: "2026-12-20T00:00:00Z", status: "approved" };
    const result = gate(withMalware(), "block", [waiver]);
    expect(result.checks.find((c) => c.id === GATE_KEYS.knownCompromised)!.status).toBe("waived");
    expect(result.verdict).toBe("pass");
  });
});

describe("semver tags", () => {
  const gate = (tier: "dev" | "test" | "stage" | "prod", tag?: string) =>
    evaluateGate({ evidence: evidence(), tier, thresholds: recommended, baseImageRules: RULES, now: NOW, ...(tag !== undefined && { tag }) })
      .checks.find((c) => c.id === GATE_KEYS.semverTag);

  it("recognizes semantic versions with an optional v", () => {
    for (const tag of ["1.4.2", "v1.4.2", "2.0.0-rc.1", "1.0.0+build.5", "0.1.0-preview.3"]) expect(isSemverTag(tag)).toBe(true);
    for (const tag of [undefined, "latest", "main", "1.4", "01.2.3", "sha-abc123", "v1.2.3.4"]) expect(isSemverTag(tag)).toBe(false);
  });
  it("is required in every tier by default", () => {
    for (const tier of ["dev", "test", "stage", "prod"] as const) {
      expect(gate(tier, "main")?.status).toBe("fail");
      expect(gate(tier)?.status).toBe("fail");
      expect(gate(tier, "v1.4.2")?.status).toBe("pass");
    }
  });
  it("does not let a team turn it off below the company default", () => {
    const { effective, violations } = mergeThresholds({
      company: RECOMMENDED_COMPANY_THRESHOLDS,
      team: { [GATE_KEYS.semverTag]: { value: SEMVER_TAG.warn, direction: "min", overridable: false } },
    });
    expect(violations.map((v) => v.key)).toEqual([GATE_KEYS.semverTag]);
    const dev = evaluateGate({ evidence: evidence(), tier: "dev", thresholds: effective, baseImageRules: RULES, now: NOW, tag: "main" });
    expect(dev.blocking).toContain(GATE_KEYS.semverTag);
  });
  it("registers only version-tagged, digest-pinned images", () => {
    const digest = "sha256:" + "a".repeat(64);
    expect(RegisterImageInput.safeParse({ ref: `ghcr.io/acme/shop:1.4.2@${digest}` }).success).toBe(true);
    const message = (ref: string) => RegisterImageInput.safeParse({ ref }).error?.issues.map((i) => i.message).join("; ");
    expect(message(`ghcr.io/acme/shop:latest@${digest}`)).toMatch(/"latest" moves with every build.*ghcr\.io\/acme\/shop:1\.4\.2@sha256/);
    expect(message(`ghcr.io/acme/shop@${digest}`)).toMatch(/needs a version tag/);
    expect(message(`ghcr.io/acme/shop:build-42@${digest}`)).toMatch(/not a semantic version/);
    expect(message("ghcr.io/acme/shop:1.4.2")).toMatch(/pinned by digest/);
  });
  it("is left out when turned off", () => {
    const { effective } = mergeThresholds({ company: { [GATE_KEYS.semverTag]: { value: SEMVER_TAG.off, direction: "min", overridable: true } } });
    const result = evaluateGate({ evidence: evidence(), tier: "prod", thresholds: effective, baseImageRules: RULES, now: NOW });
    expect(result.checks.some((c) => c.id === GATE_KEYS.semverTag)).toBe(false);
  });
});
