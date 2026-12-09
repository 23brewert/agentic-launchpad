import { describe, expect, it } from "vitest";
import { METRICS_PREDICATE, POLICY_PREDICATE } from "./attestations.js";
import type { VerifierConfigInput } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { CYCLONEDX_PREDICATE } from "./sbom.js";
import { BASE_DIGEST, DIGEST, dsse, fail, fakeRunner, fixture, ok, statement } from "./test-helpers.js";

const REF = `ghcr.io/acme/payments:1.4.0@${DIGEST}`;
const PINNED = `ghcr.io/acme/payments@${DIGEST}`;
const NOW = () => new Date("2026-12-08T00:00:00Z");

const CONFIG: VerifierConfigInput = {
  trust: [
    { kind: "keyless", identityRegexp: "^https://gitlab\\.example\\.com/", issuer: "https://gitlab.example.com" },
    { kind: "keyless", identityRegexp: "^https://github\\.com/acme/", issuer: "https://token.actions.githubusercontent.com" },
  ],
};

function typeOf(args: readonly string[]): string | undefined {
  const i = args.indexOf("--type");
  return i >= 0 ? args[i + 1] : undefined;
}

const github = (args: readonly string[]) => args.includes("^https://github\\.com/acme/");

function healthyCosign(args: readonly string[]) {
  if (!github(args)) return fail("Error: no matching signatures: none of the expected identities matched");
  if (args[0] === "verify") return ok(fixture("cosign-verify.json"));
  switch (typeOf(args)) {
    case "slsaprovenance1":
      return ok(dsse(JSON.parse(fixture("provenance-github-v1.json"))));
    case "cyclonedx":
      return ok(dsse(statement(CYCLONEDX_PREDICATE, JSON.parse(fixture("syft-cyclonedx.json")))));
    case METRICS_PREDICATE:
      return ok(dsse(statement(METRICS_PREDICATE, { metrics: { "quality.coverage_pct": 84, "quality.tests_failed": 0 } })));
    case POLICY_PREDICATE:
      return ok(dsse(statement(POLICY_PREDICATE, { results: [{ id: "no-root", passed: true }] })));
    default:
      return fail("Error: none of the attestations matched the predicate type");
  }
}

function crane(args: readonly string[]) {
  if (args[1] === PINNED) return ok(fixture("crane-index.json"));
  if (args[1] === `ghcr.io/acme/payments@sha256:${"e".repeat(64)}`) return ok(fixture("crane-manifest.json"));
  return fail("Error: MANIFEST_UNKNOWN");
}

describe("collectEvidence", () => {
  it("collects every fact for a signed CI build and scans the attested SBOM", async () => {
    const runner = fakeRunner({ cosign: healthyCosign, crane, trivy: () => ok(fixture("trivy.json")) });
    const { evidence, warnings } = await collectEvidence(REF, CONFIG, runner, NOW);
    expect(warnings).toEqual([]);
    expect(evidence).toMatchObject({
      digest: DIGEST,
      collectedAt: "2026-12-08T00:00:00.000Z",
      signature: { verified: true, issuer: "https://token.actions.githubusercontent.com" },
      provenance: { verified: true, origin: "ci", sourceRepo: "https://github.com/acme/payments" },
      sbom: { present: true, format: "cyclonedx", components: 4, source: "attestation" },
      vulnerabilities: { scanner: "trivy", counts: { critical: 1 } },
      baseImage: { ref: "docker.io/library/node:26-alpine", digest: BASE_DIGEST },
      policy: [{ id: "no-root", passed: true, category: "security" }],
      metrics: { "quality.coverage_pct": 84, "quality.tests_failed": 0 },
    });
    // Every tool sees the digest, never the tag, and never a shell.
    for (const call of runner.calls) {
      expect(call.args.join(" ")).not.toContain(":1.4.0");
    }
    expect(runner.calls.some((c) => c.command === "syft")).toBe(false);
    const scan = runner.calls.find((c) => c.command === "trivy")!;
    expect(scan.args.slice(0, 2)).toEqual(["sbom", "--format"]);
  });

  it("falls back to syft and grype when no SBOM is attested", async () => {
    const cosign = (args: readonly string[]) => (typeOf(args) === "cyclonedx" || typeOf(args) === "spdxjson" ? fail("Error: no attestations") : healthyCosign(args));
    const runner = fakeRunner({ cosign, crane, syft: () => ok(fixture("syft-cyclonedx.json")), grype: () => ok(fixture("grype.json")) });
    const { evidence } = await collectEvidence(REF, { ...CONFIG, scanner: "grype" }, runner, NOW);
    expect(evidence.sbom).toMatchObject({ present: true, source: "generated" });
    expect(evidence.vulnerabilities?.scanner).toBe("grype");
    const syft = runner.calls.find((c) => c.command === "syft")!;
    expect(syft.args).toContain(`registry:${PINNED}`);
  });

  it("records failures as unverified evidence instead of throwing", async () => {
    const runner = fakeRunner({
      cosign: () => fail("Error: no matching signatures"),
      syft: () => fail("Error: unable to pull image: unauthorized"),
      crane: () => fail("Error: UNAUTHORIZED"),
    });
    const { evidence, warnings } = await collectEvidence(REF, CONFIG, runner, NOW);
    expect(evidence.signature).toMatchObject({ verified: false });
    expect(evidence.signature.error).toMatch(/^Error: no matching signatures; trusted signers: (keyless identity matching|key )/);
    expect(evidence.provenance).toMatchObject({ verified: false, origin: "unknown" });
    expect(evidence.sbom).toEqual({ present: false });
    expect(evidence.vulnerabilities).toBeUndefined();
    expect(evidence.baseImage).toEqual({});
    expect(evidence.metrics).toEqual({});
    expect(warnings).toEqual([
      expect.stringMatching(/^signature: Error: no matching signatures; trusted signers: /),
      "provenance: no verified SLSA provenance attestation for this digest",
      "sbom: Error: unable to pull image: unauthorized",
      "scan: skipped because no SBOM was available",
    ]);
  });

  it("leaves vulnerabilities unset when the scanner fails or prints garbage", async () => {
    const broken = fakeRunner({ cosign: healthyCosign, crane, trivy: () => fail("FATAL\nError: DB download failed") });
    const a = await collectEvidence(REF, CONFIG, broken, NOW);
    expect(a.evidence.vulnerabilities).toBeUndefined();
    expect(a.warnings).toEqual(["scan: Error: DB download failed"]);
    const garbage = fakeRunner({ cosign: healthyCosign, crane, trivy: () => ok("<html>") });
    const b = await collectEvidence(REF, CONFIG, garbage, NOW);
    expect(b.evidence.vulnerabilities).toBeUndefined();
    expect(b.warnings[0]).toMatch(/^scan: scan output could not be read/);
  });

  it("reads the base image from Dockerfile labels when the manifest has no annotations", async () => {
    const plain = (args: readonly string[]) => {
      if (args[0] === "manifest") return ok(JSON.stringify({ mediaType: "application/vnd.oci.image.manifest.v1+json" }));
      if (args[0] === "config") {
        return ok(JSON.stringify({ os: "linux", architecture: "amd64", config: { Labels: { "org.opencontainers.image.base.name": "cgr.dev/chainguard/node:latest" } } }));
      }
      return fail("Error: MANIFEST_UNKNOWN");
    };
    const runner = fakeRunner({ cosign: healthyCosign, crane: plain, trivy: () => ok(fixture("trivy.json")) });
    const { evidence } = await collectEvidence(REF, CONFIG, runner, NOW);
    expect(evidence.baseImage).toEqual({ ref: "cgr.dev/chainguard/node:latest" });
  });

  it("refuses references that are not pinned by digest", async () => {
    await expect(collectEvidence("ghcr.io/acme/payments:latest", CONFIG, fakeRunner({}), NOW)).rejects.toThrow(/pinned by digest/);
  });
});
