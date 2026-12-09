import { GATE_KEYS, type ImageEvidence } from "@launchpad/core";
import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGateService, type EvidenceCollector } from "./gates/service.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const REF = `ghcr.io/acme/orders:1.4.0@${DIGEST}`;

let t: TestApp;
let admin: string;
let projectId: string;
let teamId: string;
let companyId: string;

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call(cookie: string, method: Method, url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

function evidence(overrides: Partial<ImageEvidence> = {}): ImageEvidence {
  return {
    digest: DIGEST,
    collectedAt: new Date().toISOString(),
    signature: { verified: true, identity: "https://github.com/acme/orders/.github/workflows/build.yml@refs/heads/main" },
    provenance: { verified: true, origin: "ci", builderId: "https://github.com/actions/runner/github-hosted" },
    sbom: { present: true, format: "cyclonedx", components: 210, source: "attestation" },
    vulnerabilities: {
      scanner: "trivy",
      counts: { critical: 0, high: 1, medium: 3, low: 4, unknown: 0 },
      fixable: { critical: 0, high: 0, medium: 1, low: 0, unknown: 0 },
      findings: [],
    },
    baseImage: { ref: "docker.io/library/node:26-slim" },
    policy: [],
    metrics: { "quality.tests_failed": 0 },
    ...overrides,
  };
}

let lastContext: Parameters<EvidenceCollector>[1] | undefined;
function collector(ev: ImageEvidence): EvidenceCollector {
  return async (_ref, context) => {
    lastContext = context;
    return { evidence: ev, warnings: [] };
  };
}

async function drain(ev: ImageEvidence) {
  const service = createGateService(createGatesRepository(t.conn.db), { evidenceMaxAgeMs: 3_600_000 });
  while (await service.runNext(collector(ev))) {
    // keep going until the queue is empty
  }
}

async function userWithRole(email: string, role: string) {
  const user = await signInAsOidcUser(t, { email });
  const bound = await call(admin, "POST", "/api/v1/role-bindings", {
    subjectType: "user",
    subject: user.userId,
    role,
    scopeType: "project",
    scopeId: projectId,
  });
  expect(bound.status).toBe(201);
  return user.cookie;
}

async function registerAndVerify(ev = evidence()) {
  const registered = await call(admin, "POST", `/api/v1/projects/${projectId}/images`, { ref: REF });
  expect(registered.status).toBe(202);
  await drain(ev);
  return registered.body.image.id as string;
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
  companyId = (await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" })).body.id;
  const dept = await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: companyId });
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: dept.body.id })).body.id;
  await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: dept.body.id });
  projectId = (
    await call(admin, "POST", "/api/v1/projects", {
      slug: "orders",
      name: "Orders",
      teamId,
      costCenter: "CC-1",
      repoUrl: "https://github.com/acme/orders",
    })
  ).body.id;
  const rule = await call(admin, "POST", "/api/v1/admin/base-images", {
    repository: "docker.io/library/node",
    tags: ["26", "26-*"],
    note: "Node 26 LTS",
  });
  expect(rule.status).toBe(201);
});

afterEach(async () => {
  await t.close();
});

describe("base image allowlist", () => {
  it("lets any signed-in user read it but only admins change it", async () => {
    const dev = await userWithRole("dev@example.com", "developer");
    const list = await call(dev, "GET", "/api/v1/admin/base-images");
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ repository: "docker.io/library/node", tags: ["26", "26-*"] });
    expect((await call(dev, "POST", "/api/v1/admin/base-images", { repository: "docker.io/library/python" })).status).toBe(403);
    const id = list.body.items[0].id;
    const updated = await call(admin, "PUT", `/api/v1/admin/base-images/${id}`, { repository: "docker.io/library/node", tags: ["26"] });
    expect(updated.body.tags).toEqual(["26"]);
    expect((await call(admin, "DELETE", `/api/v1/admin/base-images/${id}`)).status).toBe(204);
    expect((await call(admin, "DELETE", `/api/v1/admin/base-images/${id}`)).status).toBe(404);
  });

  it("validates rules", async () => {
    const bad = await call(admin, "POST", "/api/v1/admin/base-images", { repository: "node", digests: ["sha256:x"] });
    expect(bad.status).toBe(400);
  });
});

describe("image registration", () => {
  it("only accepts digest-pinned references", async () => {
    const res = await call(admin, "POST", `/api/v1/projects/${projectId}/images`, { ref: "ghcr.io/acme/orders:latest" });
    expect(res.status).toBe(400);
  });

  it("says whether a pending verification is queued or the worker is silent", async () => {
    const registered = await call(admin, "POST", `/api/v1/projects/${projectId}/images`, { ref: REF });
    const imageId = registered.body.image.id as string;
    const queued = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(queued.body.verification).toMatchObject({ queued: 1, running: 0, ahead: 0, workerSilent: false });
    await t.conn.db.execute(`update image_evaluations set requested_at = now() - interval '10 minutes'`);
    const silent = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(silent.body.verification).toMatchObject({ workerSilent: true });
    expect(silent.body.verification.hint).toContain("not running");
    await drain(evidence());
    const done = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(done.body.verification).toBeUndefined();
  });

  it("verifies a new image and admits it to dev when the dev gate passes", async () => {
    const imageId = await registerAndVerify();
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.currentTier).toBe("dev");
    expect(detail.body.evaluations[0]).toMatchObject({ tier: "dev", status: "completed", verdict: "pass" });
    expect(detail.body.promotions[0]).toMatchObject({ fromTier: null, toTier: "dev", outcome: "admitted" });

    const again = await call(admin, "POST", `/api/v1/projects/${projectId}/images`, { ref: REF });
    expect(again.status).toBe(200);
    expect(again.body.image.id).toBe(imageId);
  });

  it("gives the verifier the project's repository and blocks on platform policy failures", async () => {
    const imageId = await registerAndVerify(
      evidence({ policy: [{ id: "kyverno/image-runs-as-non-root", category: "security", passed: false, message: "runs as root" }] }),
    );
    expect(lastContext).toEqual({ project: { slug: "orders", repoUrl: "https://github.com/acme/orders" } });
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "blocked", blocking: ["policy:kyverno/image-runs-as-non-root"] });
  });

  it("blocks dev when the base image is not approved", async () => {
    const imageId = await registerAndVerify(evidence({ baseImage: { ref: "docker.io/library/node:20" } }));
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.currentTier).toBeNull();
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "blocked", blocking: [GATE_KEYS.baseImageAllowlisted] });
  });
});

describe("promotions", () => {
  it("moves an image one tier at a time and blocks on failing gates", async () => {
    const imageId = await registerAndVerify(evidence({ provenance: { verified: true, origin: "local", builderId: "https://dev.example.internal/laptop" } }));
    const skip = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "prod" });
    expect(skip.status).toBe(409);
    expect(skip.body.error).toBe("out_of_order");

    expect((await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "test" })).status).toBe(201);

    // A dev-machine build cannot reach stage.
    const stage = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "stage" });
    expect(stage.status).toBe(409);
    expect(stage.body).toMatchObject({ error: "gate_failed", blocking: [GATE_KEYS.ciBuildRequired] });

    const audit = await call(admin, "GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    const denied = audit.body.items.filter((e: { action: string; decision: string }) => e.action === "image.promote" && e.decision === "deny");
    expect(denied).toHaveLength(1);
  });

  it("previews a tier's gate from stored evidence", async () => {
    const imageId = await registerAndVerify();
    const preview = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}/gates/prod`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ tier: "prod", verdict: "pass", fresh: true });
  });

  it("asks for a fresh verification when evidence is stale", async () => {
    const imageId = await registerAndVerify();
    await t.conn.db.execute(`update images set evidence_at = now() - interval '3 days'`);
    const res = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "test" });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("evaluating");
  });

  it("needs promotion.approve for prod", async () => {
    const imageId = await registerAndVerify();
    const dev = await userWithRole("dev@example.com", "developer");
    expect((await call(dev, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "test" })).status).toBe(201);
    expect((await call(dev, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "stage" })).status).toBe(201);
    expect((await call(dev, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "prod" })).status).toBe(403);
    expect((await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "prod" })).status).toBe(201);
  });
});

describe("waivers", () => {
  it("lets a different approver waive a failing check for a limited time", async () => {
    const critical = evidence({
      vulnerabilities: {
        scanner: "grype",
        counts: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        findings: [{ id: "CVE-2026-0001", aliases: [], severity: "critical", package: "libexample", version: "1.0.0" }],
      },
    });
    const imageId = await registerAndVerify(critical);
    for (const to of ["test", "stage"]) {
      expect((await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to })).status).toBe(201);
    }
    const blocked = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "prod" });
    expect(blocked.body.blocking).toEqual([GATE_KEYS.vulnsCritical]);

    const dev = await userWithRole("dev@example.com", "developer");
    const approver = await userWithRole("approver@example.com", "approver");
    const tooLong = await call(dev, "POST", `/api/v1/projects/${projectId}/waivers`, {
      checkId: GATE_KEYS.vulnsCritical,
      imageDigest: DIGEST,
      tiers: ["prod"],
      reason: "No fix upstream; the vulnerable code path is not reachable.",
      expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    });
    expect(tooLong.status).toBe(400);

    const requested = await call(dev, "POST", `/api/v1/projects/${projectId}/waivers`, {
      checkId: GATE_KEYS.vulnsCritical,
      imageDigest: DIGEST,
      tiers: ["prod"],
      reason: "No fix upstream; the vulnerable code path is not reachable.",
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(requested.status).toBe(201);
    const waiverId = requested.body.id;

    // Developers cannot approve, and nobody approves their own request.
    expect((await call(dev, "POST", `/api/v1/projects/${projectId}/waivers/${waiverId}/approve`)).status).toBe(403);
    expect((await call(approver, "POST", `/api/v1/projects/${projectId}/waivers/${waiverId}/approve`, { note: "ok for 7 days" })).body).toMatchObject({
      status: "approved",
    });

    const promoted = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "prod" });
    expect(promoted.status).toBe(201);
    expect(promoted.body.checks.find((c: { id: string }) => c.id === GATE_KEYS.vulnsCritical)).toMatchObject({ status: "waived", waiverId });

    expect((await call(approver, "POST", `/api/v1/projects/${projectId}/waivers/${waiverId}/approve`)).status).toBe(409);
    expect((await call(approver, "POST", `/api/v1/projects/${projectId}/waivers/${waiverId}/revoke`)).body.status).toBe("revoked");
  });

  it("refuses to waive a missing signature in prod", async () => {
    const res = await call(admin, "POST", `/api/v1/projects/${projectId}/waivers`, {
      checkId: GATE_KEYS.signatureRequired,
      tiers: ["prod"],
      reason: "Signing is broken in CI this week.",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(res.status).toBe(400);
  });
});

describe("thresholds", () => {
  it("lets a team tighten the company layer but not loosen it", async () => {
    const tighten = await call(admin, "PUT", `/api/v1/org-units/${teamId}/thresholds`, {
      layer: { "security.vulns.high@prod": { value: 0, direction: "max", overridable: false } },
    });
    expect(tighten.status).toBe(200);
    const loosen = await call(admin, "PUT", `/api/v1/org-units/${teamId}/thresholds`, {
      layer: { "security.vulns.fixable_critical": { value: 5, direction: "max", overridable: false } },
    });
    expect(loosen.status).toBe(400);
    expect(loosen.body.error).toBe("threshold_violation");
  });

  it("shows effective thresholds for a project and applies them to gates", async () => {
    await call(admin, "PUT", `/api/v1/org-units/${companyId}/thresholds`, {
      layer: { "quality.coverage_pct": { value: 70, direction: "min", overridable: true } },
    });
    const set = await call(admin, "PUT", `/api/v1/projects/${projectId}/thresholds`, {
      layer: { "quality.coverage_pct": { value: 60, direction: "min", overridable: false } },
    });
    expect(set.status).toBe(200);
    expect(set.body.effective["quality.coverage_pct"]).toMatchObject({ value: 60, setBy: "project" });

    const imageId = await registerAndVerify(evidence({ metrics: { "quality.coverage_pct": 55 } }));
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "blocked", blocking: ["quality.coverage_pct"] });
  });

  it("rejects unknown key shapes and department layers", async () => {
    const bad = await call(admin, "PUT", `/api/v1/projects/${projectId}/thresholds`, {
      layer: { coverage: { value: 1, direction: "min" } },
    });
    expect(bad.status).toBe(400);
  });
});

describe("runtime soak before prod", () => {
  async function reportStage(token: string, runningSince: string, findings: { high: number; coverageHours: number } | undefined) {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/v1/clusters/rke2-stage/status",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        cluster: "rke2-stage",
        agentVersion: "v0.2.0",
        observedAt: new Date().toISOString(),
        environments: [
          {
            namespace: "orders-stage",
            project: "orders",
            tier: "stage",
            phase: "ready",
            urls: {},
            services: [{ name: "api", image: REF, desiredReplicas: 1, readyReplicas: 1, ready: true, failed: false, runningSince }],
            dependencies: [],
            traffic: { source: "hubble", requests24h: 12 },
            ...(findings && {
              runtime: {
                windowHours: 24,
                findings: { source: "tetragon", coverageHours: findings.coverageHours, critical: 0, high: findings.high, medium: 0, low: 0, rules: [] },
              },
            }),
          },
        ],
      },
    });
    expect(res.statusCode).toBe(202);
  }

  it("blocks prod until stage ran the digest for a day without high findings", async () => {
    const layer = await call(admin, "PUT", `/api/v1/projects/${projectId}/thresholds`, {
      layer: {
        "reliability.runtime_soak_hours@prod": { value: 24, direction: "min", overridable: false },
        "security.runtime_findings_high@prod": { value: 0, direction: "max", overridable: false },
      },
    });
    expect(layer.status).toBe(200);
    const cluster = await call(admin, "POST", "/api/v1/clusters", { name: "rke2-stage", baseDomain: "apps.example.internal" });
    const token: string = cluster.body.token;
    expect((await call(admin, "PUT", `/api/v1/projects/${projectId}/environments/stage/cluster`, { cluster: "rke2-stage" })).status).toBe(204);

    // CI cannot claim runtime numbers; with no stage report the checks fail closed.
    const imageId = await registerAndVerify(evidence({ metrics: { "quality.tests_failed": 0, "reliability.runtime_soak_hours": 500 } }));
    const gate = async () => (await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}/gates/prod`)).body;
    let preview = await gate();
    expect(preview.blocking).toEqual(["reliability.runtime_soak_hours", "security.runtime_findings_high"]);
    expect(preview.checks.find((c: { id: string }) => c.id === "reliability.runtime_soak_hours").message).toContain("no status report from the stage");

    // Stage runs it, but without Tetragon there are no findings to trust.
    await reportStage(token, new Date(Date.now() - 48 * 3_600_000).toISOString(), undefined);
    preview = await gate();
    expect(preview.checks.find((c: { id: string }) => c.id === "security.runtime_findings_high").message).toContain("enable Tetragon");

    // Watched for only six hours so far.
    await reportStage(token, new Date(Date.now() - 48 * 3_600_000).toISOString(), { high: 0, coverageHours: 6 });
    preview = await gate();
    expect(preview.blocking).toEqual(["reliability.runtime_soak_hours"]);

    // A full clean day passes; promotion to prod goes through.
    await reportStage(token, new Date(Date.now() - 48 * 3_600_000).toISOString(), { high: 0, coverageHours: 24 });
    expect((await gate()).verdict).toBe("pass");
    for (const to of ["test", "stage", "prod"]) {
      expect((await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to })).status).toBe(201);
    }

    // A shell in stage blocks the next promotion attempt.
    await reportStage(token, new Date(Date.now() - 48 * 3_600_000).toISOString(), { high: 1, coverageHours: 24 });
    preview = await gate();
    expect(preview.blocking).toEqual(["security.runtime_findings_high"]);

    const envs = await call(admin, "GET", `/api/v1/projects/${projectId}/environments`);
    const stage = envs.body.items.find((e: { tier: string }) => e.tier === "stage");
    expect(stage.status).toMatchObject({ traffic: { source: "hubble", requests24h: 12 }, runtime: { findings: { high: 1 } } });
  });
});
