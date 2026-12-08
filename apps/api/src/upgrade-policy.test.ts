import { DEFAULT_UPGRADE_POLICY, GATE_KEYS, type ImageEvidence, renderRenovateConfig } from "@launchpad/core";
import { createGatesRepository, createUpgradePolicyRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upgradePolicySource } from "./app.js";
import { createGateService } from "./gates/service.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const DIGEST = `sha256:${"d".repeat(64)}`;
const REF = `ghcr.io/acme/orders:1.5.0@${DIGEST}`;

let t: TestApp;
let admin: string;
let projectId: string;
let teamId: string;
let deptId: string;

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call(cookie: string, method: Method, url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function bind(email: string, role: string, scopeType: "project" | "org_unit", scopeId: string) {
  const user = await signInAsOidcUser(t, { email });
  const bound = await call(admin, "POST", "/api/v1/role-bindings", { subjectType: "user", subject: user.userId, role, scopeType, scopeId });
  expect(bound.status).toBe(201);
  return user.cookie;
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
  const companyId = (await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" })).body.id;
  deptId = (await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: companyId })).body.id;
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: deptId })).body.id;
  await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: deptId });
  projectId = (
    await call(admin, "POST", "/api/v1/projects", { slug: "orders", name: "Orders", teamId, costCenter: "CC-1", repoUrl: "https://github.com/acme/orders" })
  ).body.id;
});

afterEach(async () => {
  await t.close();
});

describe("upgrade policy layers", () => {
  it("lets a team and a project tighten the company policy, and shows where each field comes from", async () => {
    const team = await call(admin, "PUT", `/api/v1/org-units/${teamId}/upgrade-policy`, { values: { releaseAgeDays: 7 } });
    expect(team.status).toBe(200);
    expect(team.body.effective.policy.releaseAgeDays).toBe(7);

    const project = await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { autoMerge: "off" } });
    expect(project.status).toBe(200);
    expect(project.body.policy).toMatchObject({ releaseAgeDays: 7, autoMerge: "off" });
    expect(project.body.fields.releaseAgeDays.setBy).toBe("team");
    expect(project.body.fields.autoMerge.setBy).toBe("project");
    expect(project.body.layers.project).toEqual({ values: { autoMerge: "off" }, overridable: [] });

    const audit = await call(admin, "GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    expect(audit.body.items.map((e: { action: string }) => e.action)).toContain("upgrade_policy.set");

    expect((await call(admin, "DELETE", `/api/v1/projects/${projectId}/upgrade-policy`)).status).toBe(204);
    const after = await call(admin, "GET", `/api/v1/projects/${projectId}/upgrade-policy`);
    expect(after.body.policy.autoMerge).toBe(DEFAULT_UPGRADE_POLICY.autoMerge);
    expect(after.body.layers.project).toBeUndefined();
  });

  it("refuses to loosen what the company did not mark overridable, until it does", async () => {
    const loosen = await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { releaseAgeDays: 0 } });
    expect(loosen.status).toBe(400);
    expect(loosen.body.error).toBe("upgrade_policy_violation");
    expect(loosen.body.violations[0]).toMatchObject({ field: "releaseAgeDays", level: "project" });

    const company = await call(admin, "PUT", "/api/v1/admin/upgrade-policy", { ...DEFAULT_UPGRADE_POLICY, overridable: ["releaseAgeDays"] });
    expect(company.body.overridable).toEqual(["releaseAgeDays"]);
    expect((await call(admin, "GET", "/api/v1/admin/upgrade-policy")).body.overridable).toEqual(["releaseAgeDays"]);
    expect((await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { releaseAgeDays: 0 } })).status).toBe(200);

    // Saving the company policy without the list keeps it.
    await call(admin, "PUT", "/api/v1/admin/upgrade-policy", { ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 4 });
    expect((await call(admin, "GET", "/api/v1/admin/upgrade-policy")).body.overridable).toEqual(["releaseAgeDays"]);
  });

  it("takes overrides only on teams and projects, from people who manage thresholds there", async () => {
    expect((await call(admin, "PUT", `/api/v1/org-units/${deptId}/upgrade-policy`, { values: {} })).status).toBe(400);
    expect((await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { automerge: true } })).status).toBe(400);
    const dev = await bind("dev@example.com", "developer", "project", projectId);
    expect((await call(dev, "GET", `/api/v1/projects/${projectId}/upgrade-policy`)).status).toBe(200);
    expect((await call(dev, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { releaseAgeDays: 9 } })).status).toBe(403);
    const maintainer = await bind("lead@example.com", "project_maintainer", "project", projectId);
    expect((await call(maintainer, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { releaseAgeDays: 9 } })).status).toBe(200);
    expect((await call(maintainer, "PUT", `/api/v1/org-units/${teamId}/upgrade-policy`, { values: { releaseAgeDays: 9 } })).status).toBe(403);
  });
});

describe("renovate config", () => {
  it("renders the effective policy and the compliance check compares the repository's file with it", async () => {
    await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { releaseAgeDays: 5 } });
    const rendered = await call(admin, "GET", `/api/v1/projects/${projectId}/renovate-config`);
    expect(rendered.status).toBe(200);
    expect(rendered.body.path).toBe("renovate.json");
    expect(rendered.body.config.minimumReleaseAge).toBe("5 days");
    expect(JSON.parse(rendered.body.content)).toEqual(renderRenovateConfig({ ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 5 }));
    expect(rendered.body.requiredStatusChecks.map((c: { key: string }) => c.key)).toEqual(["ci", "gates", "imageScan"]);

    const good = await call(admin, "POST", "/api/v1/compliance/check", { projectId, files: { "renovate.json": rendered.body.content } });
    expect(good.body.findings.filter((f: { rule: string }) => f.rule.startsWith("deps."))).toEqual([]);

    const stale = JSON.stringify(renderRenovateConfig(DEFAULT_UPGRADE_POLICY));
    const drift = await call(admin, "POST", "/api/v1/compliance/check", { projectId, files: { "renovate.json": stale } });
    expect(drift.body.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: "deps.renovate_policy", severity: "error", message: expect.stringContaining("minimumReleaseAge") })]),
    );

    // Without a project, nothing about Renovate is checked.
    const plain = await call(admin, "POST", "/api/v1/compliance/check", { files: {} });
    expect(plain.body.findings.some((f: { rule: string }) => f.rule.startsWith("deps."))).toBe(false);
  });

  it("needs read access to the project", async () => {
    const outsider = (await signInAsOidcUser(t, { email: "outsider@example.com" })).cookie;
    expect((await call(outsider, "GET", `/api/v1/projects/${projectId}/renovate-config`)).status).toBe(403);
    expect((await call(outsider, "POST", "/api/v1/compliance/check", { projectId, files: {} })).status).toBe(403);
    expect((await call(admin, "POST", "/api/v1/compliance/check", { projectId: "00000000-0000-4000-8000-000000000000", files: {} })).status).toBe(404);
  });
});

describe("known compromised packages at the gate", () => {
  const malicious: ImageEvidence = {
    digest: DIGEST,
    collectedAt: new Date().toISOString(),
    signature: { verified: true, identity: "https://github.com/acme/orders/.github/workflows/build.yml@refs/heads/main" },
    provenance: { verified: true, origin: "ci", builderId: "https://github.com/actions/runner/github-hosted" },
    sbom: { present: true, format: "cyclonedx", components: 210, source: "attestation" },
    vulnerabilities: {
      scanner: "grype",
      counts: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
      fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      findings: [{ id: "MAL-2026-4242", aliases: [], severity: "critical", package: "colorz-js", version: "1.0.9" }],
    },
    baseImage: { ref: "docker.io/library/node:26-slim" },
    policy: [],
    metrics: { "quality.tests_failed": 0 },
  };

  async function registerAndVerify() {
    expect((await call(admin, "POST", "/api/v1/admin/base-images", { repository: "docker.io/library/node", tags: ["26-*"] })).status).toBe(201);
    const registered = await call(admin, "POST", `/api/v1/projects/${projectId}/images`, { ref: REF });
    const service = createGateService(createGatesRepository(t.conn.db), {
      evidenceMaxAgeMs: 3_600_000,
      upgradePolicy: upgradePolicySource(createUpgradePolicyRepository(t.conn.db)),
    });
    while (await service.runNext(async () => ({ evidence: malicious, warnings: [] }))) {
      // drain the queue
    }
    return registered.body.image.id as string;
  }

  it("blocks admission and promotion by default", async () => {
    const imageId = await registerAndVerify();
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "blocked", blocking: [GATE_KEYS.knownCompromised] });
    const preview = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}/gates/test`);
    expect(preview.body.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: GATE_KEYS.knownCompromised, status: "fail" })]));
  });

  it("only warns when the company chose fix PRs only", async () => {
    await call(admin, "PUT", "/api/v1/admin/upgrade-policy", { ...DEFAULT_UPGRADE_POLICY, compromisedResponse: "fix_pr" });
    const imageId = await registerAndVerify();
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "admitted" });
    const promoted = await call(admin, "POST", `/api/v1/projects/${projectId}/promotions`, { imageId, to: "test" });
    expect(promoted.status).toBe(201);
  });

  it("lets a project tighten the response to block", async () => {
    await call(admin, "PUT", "/api/v1/admin/upgrade-policy", { ...DEFAULT_UPGRADE_POLICY, compromisedResponse: "fix_pr" });
    expect((await call(admin, "PUT", `/api/v1/projects/${projectId}/upgrade-policy`, { values: { compromisedResponse: "fix_pr_and_out_of_policy" } })).status).toBe(200);
    const imageId = await registerAndVerify();
    const detail = await call(admin, "GET", `/api/v1/projects/${projectId}/images/${imageId}`);
    expect(detail.body.promotions[0]).toMatchObject({ outcome: "blocked" });
  });
});
