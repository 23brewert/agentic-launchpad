import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { POLICY_PREDICATE } from "./attestations.js";
import { VerifierConfig } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { parseImageConfig } from "./image-config.js";
import { buildGateSubject, parseKyvernoReport, policyCategories, runPlatformPolicies } from "./policy.js";
import { packagesFromSbom } from "./sbom-packages.js";
import { DIGEST, dsse, fail, fakeRunner, fixture, ok, statement } from "./test-helpers.js";

const POLICIES = fileURLToPath(new URL("../../../policies/gates", import.meta.url));
const TRUST = [{ kind: "keyless" as const, identityRegexp: "^https://github\\.com/acme/", issuer: "https://token.actions.githubusercontent.com" }];
const REF = `ghcr.io/acme/payments@${DIGEST}`;

describe("parseImageConfig", () => {
  it("keeps env names, never values", () => {
    const config = parseImageConfig(
      JSON.stringify({
        os: "linux",
        architecture: "amd64",
        config: {
          User: "10001",
          ExposedPorts: { "8080/tcp": {} },
          Env: ["PATH=/usr/bin", "DB_PASSWORD=hunter2"],
          Labels: { "org.opencontainers.image.source": "https://github.com/acme/payments" },
          Healthcheck: { Test: ["CMD", "wget", "-q", "localhost:8080/healthz"] },
        },
      }),
    );
    expect(config).toEqual({
      user: "10001",
      os: "linux",
      architecture: "amd64",
      exposedPorts: ["8080/tcp"],
      envNames: ["PATH", "DB_PASSWORD"],
      labels: { "org.opencontainers.image.source": "https://github.com/acme/payments" },
      entrypoint: [],
      cmd: [],
      healthcheck: true,
    });
    expect(JSON.stringify(config)).not.toContain("hunter2");
    expect(parseImageConfig("not json")).toBeUndefined();
  });
});

describe("packagesFromSbom", () => {
  it("flattens CycloneDX and SPDX packages with licenses", () => {
    const cdx = packagesFromSbom(fixture("syft-cyclonedx.json"));
    expect(cdx.length).toBeGreaterThan(0);
    expect(cdx[0]).toHaveProperty("name");
    const spdx = packagesFromSbom(fixture("spdx.json"));
    expect(spdx.length).toBeGreaterThan(0);
    expect(packagesFromSbom(undefined)).toEqual([]);
    expect(packagesFromSbom("{")).toEqual([]);
  });
});

describe("parseKyvernoReport", () => {
  it("makes one result per policy, ignores skips and keeps categories", async () => {
    const categories = await policyCategories([POLICIES]);
    expect(categories.get("image-has-source-label")).toBe("quality");
    const results = parseKyvernoReport(fixture("kyverno-report.json"), categories);
    expect(results).toEqual([
      {
        id: "kyverno/image-has-source-label",
        category: "quality",
        passed: false,
        message: "add the label org.opencontainers.image.source with the repository URL",
      },
      {
        id: "kyverno/image-runs-as-non-root",
        category: "security",
        passed: false,
        message: "the image config could not be read, so its user is unknown",
      },
      { id: "kyverno/no-denied-licenses", category: "quality", passed: true },
    ]);
    expect(parseKyvernoReport("panic: oops", categories)).toBeUndefined();
  });
});

describe("runPlatformPolicies", () => {
  const subject = buildGateSubject(REF, {
    digest: DIGEST,
    collectedAt: "2026-12-08T00:00:00Z",
    signature: { verified: true },
    provenance: { verified: true, origin: "ci" },
    sbom: { present: false },
    baseImage: {},
  }, []);

  it("does nothing without policy directories", async () => {
    const runner = fakeRunner({});
    expect(await runPlatformPolicies(runner, VerifierConfig.parse({ trust: TRUST }), subject)).toEqual([]);
    expect(runner.calls).toHaveLength(0);
  });

  it("runs kyverno apply on the subject as JSON", async () => {
    const runner = fakeRunner({ kyverno: () => ({ exitCode: 1, stdout: fixture("kyverno-report.json"), stderr: "" }) });
    const config = VerifierConfig.parse({ trust: TRUST, policies: { dirs: [POLICIES] } });
    const results = await runPlatformPolicies(runner, config, subject);
    expect(results.map((r) => r.id)).toContain("kyverno/image-runs-as-non-root");
    const args = runner.calls[0]!.args;
    expect(args.slice(0, 2)).toEqual(["apply", POLICIES]);
    expect(args).toContain("--json");
    expect(args).toContain("--policy-report");
  });

  it("fails closed when the engine cannot run", async () => {
    const runner = fakeRunner({ kyverno: () => fail("Error: failed to load policies") });
    const config = VerifierConfig.parse({ trust: TRUST, policies: { dirs: [POLICIES] } });
    expect(await runPlatformPolicies(runner, config, subject)).toEqual([
      { id: "kyverno/engine", category: "security", passed: false, message: "Error: failed to load policies" },
    ]);
    const missing = VerifierConfig.parse({ trust: TRUST, policies: { dirs: ["/nonexistent/policies"] } });
    expect((await runPlatformPolicies(runner, missing, subject))[0]).toMatchObject({ id: "kyverno/engine", passed: false });
  });
});

describe("collectEvidence with platform policies", () => {
  it("adds platform results and drops CI results that claim the platform prefix", async () => {
    let subjectSeen: Record<string, unknown> | undefined;
    const runner = fakeRunner({
      cosign: (args) =>
        args.includes(POLICY_PREDICATE)
          ? ok(dsse(statement(POLICY_PREDICATE, { results: [{ id: "kyverno/image-runs-as-non-root", passed: true }, { id: "unit-tests", passed: true }] })))
          : fail("Error: no matching signatures"),
      crane: (args) =>
        args[0] === "config" ? ok(JSON.stringify({ config: { User: "root", Env: ["TOKEN=x"] } })) : fail("Error: MANIFEST_UNKNOWN"),
      kyverno: () => ({ exitCode: 1, stdout: fixture("kyverno-report.json"), stderr: "" }),
    });
    const { evidence, warnings } = await collectEvidence(
      REF,
      { trust: TRUST, policies: { dirs: [POLICIES] } },
      {
        async run(command, args, options) {
          if (command === "kyverno") {
            const file = args[args.indexOf("--json") + 1]!;
            subjectSeen = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8")));
          }
          return runner.run(command, args, options);
        },
      },
      () => new Date("2026-12-08T00:00:00Z"),
      { project: { slug: "payments", repoUrl: "https://github.com/acme/payments" } },
    );
    expect(evidence.config).toMatchObject({ user: "root", envNames: ["TOKEN"] });
    expect(evidence.policy.find((p) => p.id === "kyverno/image-runs-as-non-root")).toMatchObject({ passed: false });
    expect(evidence.policy.filter((p) => p.id === "kyverno/image-runs-as-non-root")).toHaveLength(1);
    expect(evidence.policy.find((p) => p.id === "unit-tests")).toMatchObject({ passed: true });
    expect(warnings).toContain("policy: ignored CI results that claim to be platform policies");
    expect(subjectSeen).toMatchObject({ kind: "ImageGateSubject", project: { slug: "payments" } });
  });
});
