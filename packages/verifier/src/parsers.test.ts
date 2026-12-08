import { describe, expect, it } from "vitest";
import { parseMetrics, parsePolicy, METRICS_PREDICATE, POLICY_PREDICATE } from "./attestations.js";
import { baseFromAnnotations } from "./base-image.js";
import { DEFAULT_CI_BUILDERS } from "./config.js";
import { decodeAttestations, parseJsonLines, trustArgs } from "./cosign.js";
import { classifyOrigin, parseProvenance } from "./provenance.js";
import { describeSbom, sbomFromAttestations, sbomFromSyft, CYCLONEDX_PREDICATE } from "./sbom.js";
import { parseCosignVerify } from "./signature.js";
import { DIGEST, dsse, fixture, statement } from "./test-helpers.js";
import { normalizeSeverity, parseGrype, parseTrivy } from "./vulnerabilities.js";

describe("cosign helpers", () => {
  it("builds keyless and key trust flags", () => {
    expect(trustArgs({ kind: "keyless", identityRegexp: "^https://github.com/acme/", issuer: "https://token.actions.githubusercontent.com" })).toEqual([
      "--certificate-identity-regexp",
      "^https://github.com/acme/",
      "--certificate-oidc-issuer",
      "https://token.actions.githubusercontent.com",
    ]);
    expect(trustArgs({ kind: "keyless", identityRegexp: "x" })).toContain("--certificate-oidc-issuer-regexp");
    expect(trustArgs({ kind: "key", key: "k8s://launchpad/cosign-pub" })).toEqual(["--key", "k8s://launchpad/cosign-pub"]);
  });
  it("reads one JSON document per line or a single array", () => {
    expect(parseJsonLines('{"a":1}\n{"b":2}\n')).toHaveLength(2);
    expect(parseJsonLines('[{"a":1},{"b":2}]')).toHaveLength(2);
    expect(parseJsonLines("")).toEqual([]);
  });
  it("decodes DSSE payloads into statements", () => {
    const [s] = decodeAttestations(dsse(JSON.parse(fixture("provenance-github-v1.json"))));
    expect(s?.predicateType).toBe("https://slsa.dev/provenance/v1");
  });
});

describe("parseCosignVerify", () => {
  it("reads the keyless identity and issuer", () => {
    expect(parseCosignVerify(fixture("cosign-verify.json"), DIGEST)).toEqual({
      verified: true,
      identity: "https://github.com/acme/payments/.github/workflows/build.yml@refs/heads/main",
      issuer: "https://token.actions.githubusercontent.com",
    });
  });
  it("refuses a signature for another digest", () => {
    const result = parseCosignVerify(fixture("cosign-verify.json"), `sha256:${"f".repeat(64)}`);
    expect(result.verified).toBe(false);
  });
});

describe("parseProvenance", () => {
  it("reads a GitHub Actions SLSA v1 statement as a CI build", () => {
    const [s] = decodeAttestations(dsse(JSON.parse(fixture("provenance-github-v1.json"))));
    expect(parseProvenance(s!, DEFAULT_CI_BUILDERS)).toEqual({
      verified: true,
      origin: "ci",
      builderId: "https://github.com/actions/runner/github-hosted",
      sourceRepo: "https://github.com/acme/payments",
      sourceRef: "refs/heads/main",
    });
  });
  it("reads a self-managed GitLab SLSA v0.2 statement", () => {
    const [s] = decodeAttestations(dsse(JSON.parse(fixture("provenance-gitlab-v02.json"))));
    expect(parseProvenance(s!, DEFAULT_CI_BUILDERS)).toMatchObject({
      origin: "ci",
      sourceRepo: "https://gitlab.example.com/acme/payments",
      sourceRef: "refs/heads/main",
    });
  });
  it("classifies builders", () => {
    expect(classifyOrigin("https://bitbucket.org/acme/payments/pipelines", DEFAULT_CI_BUILDERS)).toBe("ci");
    expect(classifyOrigin("https://app.harness.io/ng/account/x", DEFAULT_CI_BUILDERS)).toBe("ci");
    expect(classifyOrigin("https://launchpad.dev/builders/workstation", DEFAULT_CI_BUILDERS)).toBe("local");
    expect(classifyOrigin(undefined, DEFAULT_CI_BUILDERS)).toBe("unknown");
    expect(classifyOrigin("https://github.example.com/actions/runner", ["^https://github\\.example\\.com/actions/runner"])).toBe("ci");
  });
});

describe("SBOM", () => {
  it("counts nested CycloneDX components and SPDX packages", () => {
    expect(describeSbom(JSON.parse(fixture("syft-cyclonedx.json")))).toEqual({ format: "cyclonedx", components: 4 });
    expect(describeSbom(JSON.parse(fixture("spdx.json")))).toEqual({ format: "spdx", components: 2 });
    expect(describeSbom({ hello: "world" })).toBeUndefined();
  });
  it("takes an SBOM from an attestation, including the legacy Data wrapper", () => {
    const bom = JSON.parse(fixture("syft-cyclonedx.json"));
    const direct = sbomFromAttestations(dsse(statement(CYCLONEDX_PREDICATE, bom)), DIGEST);
    expect(direct?.evidence).toEqual({ present: true, format: "cyclonedx", components: 4, source: "attestation" });
    const wrapped = sbomFromAttestations(
      dsse(statement(CYCLONEDX_PREDICATE, { Data: JSON.stringify(bom), Timestamp: "2026-12-08T00:00:00Z" })),
      DIGEST,
    );
    expect(wrapped?.evidence.components).toBe(4);
    expect(sbomFromAttestations(dsse(statement(CYCLONEDX_PREDICATE, bom, `sha256:${"f".repeat(64)}`)), DIGEST)).toBeUndefined();
  });
  it("reads syft output and rejects garbage", () => {
    expect(sbomFromSyft(fixture("syft-cyclonedx.json")).evidence.source).toBe("generated");
    expect(sbomFromSyft("not json").evidence.present).toBe(false);
  });
});

describe("vulnerability reports", () => {
  it("normalizes trivy, deduping repeated findings", () => {
    const v = parseTrivy(fixture("trivy.json"));
    expect(v.counts).toEqual({ critical: 1, high: 1, medium: 1, low: 0, unknown: 1 });
    expect(v.fixable).toEqual({ critical: 1, high: 0, medium: 1, low: 0, unknown: 0 });
    expect(v.findings.find((f) => f.id === "CVE-2026-1001")).toEqual({
      id: "CVE-2026-1001",
      aliases: ["ALPINE-2026-17"],
      severity: "critical",
      package: "openssl",
      version: "3.5.1-r0",
      fixedIn: "3.5.2-r0",
    });
  });
  it("normalizes grype, keeping aliases and only fixed states as fixable", () => {
    const v = parseGrype(fixture("grype.json"));
    expect(v.counts).toEqual({ critical: 1, high: 1, medium: 1, low: 1, unknown: 0 });
    expect(v.fixable).toEqual({ critical: 1, high: 0, medium: 1, low: 0, unknown: 0 });
    expect(v.findings.find((f) => f.id === "GHSA-xxxx-yyyy-zzzz")?.aliases).toEqual(["CVE-2026-1004"]);
    expect(v.findings.find((f) => f.id === "CVE-2026-1001")?.aliases).toEqual([]);
  });
  it("maps severities", () => {
    expect(normalizeSeverity("Negligible")).toBe("low");
    expect(normalizeSeverity("CRITICAL")).toBe("critical");
    expect(normalizeSeverity(undefined)).toBe("unknown");
  });
});

describe("metrics and policy attestations", () => {
  it("keeps numeric metrics under known prefixes only", () => {
    const statements = decodeAttestations(
      dsse(
        statement(METRICS_PREDICATE, {
          metrics: { "quality.coverage_pct": 81.5, "quality.tests_failed": 0, "reliability.startup_seconds": 4, junk: 1, "quality.name": "x", "quality.nan": null },
        }),
        statement(METRICS_PREDICATE, { metrics: { "quality.coverage_pct": 99 } }, `sha256:${"f".repeat(64)}`),
      ),
    );
    expect(parseMetrics(statements, DIGEST)).toEqual({
      "quality.coverage_pct": 81.5,
      "quality.tests_failed": 0,
      "reliability.startup_seconds": 4,
    });
  });
  it("reads policy results, letting a failure win over a pass for the same rule", () => {
    const statements = decodeAttestations(
      dsse(
        statement(POLICY_PREDICATE, { results: [{ id: "no-root", passed: true }, { id: "bad" }] }),
        statement(POLICY_PREDICATE, { results: [{ id: "no-root", passed: false, message: "runs as uid 0" }, { id: "probes", category: "reliability", passed: true }] }),
      ),
    );
    expect(parsePolicy(statements, DIGEST)).toEqual([
      { id: "no-root", category: "security", passed: false, message: "runs as uid 0" },
      { id: "probes", category: "reliability", passed: true },
    ]);
  });
});

describe("base image annotations", () => {
  it("reads name and digest", () => {
    expect(baseFromAnnotations(JSON.parse(fixture("crane-manifest.json")).annotations)).toEqual({
      ref: "docker.io/library/node:26-alpine",
      digest: `sha256:${"b".repeat(64)}`,
    });
    expect(baseFromAnnotations({})).toBeUndefined();
  });
});
