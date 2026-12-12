import type { ImageEvidence } from "@launchpad/core";
import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGateService } from "./gates/service.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const DIGEST = `sha256:${"e".repeat(64)}`;
const REF = `ghcr.io/acme/orders:1.4.0@${DIGEST}`;

let t: TestApp;
let admin: string;
let teamId: string;

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call(cookie: string, method: Method, url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

const CATALOG = {
  environments: [
    { name: "dev", label: "Dev", tier: "dev" },
    { name: "qa", label: "QA", tier: "test", default: false },
    { name: "sit", label: "SIT", tier: "test", default: false },
    { name: "uat", label: "UAT", tier: "stage" },
    { name: "prod", label: "Prod", tier: "prod" },
  ],
};

async function createProject(slug: string, environments?: string[]) {
  return call(admin, "POST", "/api/v1/projects", {
    slug,
    name: slug,
    teamId,
    costCenter: "CC-1",
    repoUrl: `https://github.com/acme/${slug}`,
    ...(environments ? { environments } : {}),
  });
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
  const company = (await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" })).body.id;
  const dept = await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company });
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: dept.body.id })).body.id;
  await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: dept.body.id });
});

afterEach(async () => {
  await t.close();
});

describe("company environments", () => {
  it("defaults to dev, test, stage and prod, as before", async () => {
    const catalog = await call(admin, "GET", "/api/v1/environments");
    expect(catalog.body.isDefault).toBe(true);
    expect(catalog.body.environments.map((e: { name: string }) => e.name)).toEqual(["dev", "test", "stage", "prod"]);
    const project = await createProject("orders");
    expect(project.status).toBe(201);
    expect(project.body.environments.map((e: { name: string; namespace: string }) => [e.name, e.namespace])).toEqual([
      ["dev", "orders-dev"],
      ["test", "orders-test"],
      ["stage", "orders-stage"],
      ["prod", "orders-prod"],
    ]);
  });

  it("only platform admins change the catalog, and names in use cannot be dropped", async () => {
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    expect((await call(dev.cookie, "PUT", "/api/v1/admin/environments", CATALOG)).status).toBe(403);
    expect((await call(dev.cookie, "GET", "/api/v1/environments")).status).toBe(200);

    await createProject("orders"); // uses test and stage
    const refused = await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("test is used by 1 project(s)");

    const inOrder = (
      list: { name: string; tier: string; label: string; default?: boolean }[],
    ) => ({ environments: list });
    const kept = inOrder([
      CATALOG.environments[0]!,
      { name: "test", label: "Test", tier: "test", default: false },
      ...CATALOG.environments.slice(1, 4),
      { name: "stage", label: "Stage", tier: "stage", default: false },
      ...CATALOG.environments.slice(4),
    ]);
    expect(
      (await call(admin, "PUT", "/api/v1/admin/environments", kept)).status,
    ).toBe(200);
    // A level's own name stays on its level.
    const renamed = { environments: kept.environments.map((e) => (e.name === "stage" ? { ...e, tier: "test" } : e)) };
    expect((await call(admin, "PUT", "/api/v1/admin/environments", renamed)).status).toBe(400);
    await createProject("billing", ["uat"]);
    const moved = {
      environments: kept.environments.map((e) =>
        e.name === "uat" ? { ...e, tier: "test", default: false } : e,
      ),
    };
    expect(
      (await call(admin, "PUT", "/api/v1/admin/environments", moved)).body
        .message,
    ).toContain("cannot move");
    // Levels cannot go backwards along the list.
    const backwards = {
      environments: [
        ...kept.environments.filter((e) => e.name !== "qa"),
        { name: "qa", label: "QA", tier: "test", default: false },
      ],
    };
    const refusedOrder = await call(
      admin,
      "PUT",
      "/api/v1/admin/environments",
      backwards,
    );
    expect(refusedOrder.status).toBe(400);
    expect(JSON.stringify(refusedOrder.body)).toContain("cannot go backwards");
    // Several defaults on one level are fine.
    const twoDefaults = {
      environments: kept.environments.map((e) =>
        e.tier === "test" ? { ...e, default: true } : e,
      ),
    };
    expect(
      (await call(admin, "PUT", "/api/v1/admin/environments", twoDefaults))
        .status,
    ).toBe(200);
  });

  it("projects take the defaults or choose any number, several on one level", async () => {
    expect(
      (await call(admin, "PUT", "/api/v1/admin/environments", CATALOG)).status,
    ).toBe(200);
    const defaults = await createProject("orders");
    expect(defaults.body.environments.map((e: { name: string; label: string; tier: string }) => [e.name, e.label, e.tier])).toEqual([
      ["dev", "Dev", "dev"],
      ["uat", "UAT", "stage"],
      ["prod", "Prod", "prod"],
    ]);
    // Chosen in any order, kept in the company's order.
    const chosen = await createProject("billing", ["prod", "sit", "dev", "qa"]);
    expect(chosen.status).toBe(201);
    expect(
      chosen.body.environments.map((e: { name: string; namespace: string }) => [
        e.name,
        e.namespace,
      ]),
    ).toEqual([
      ["dev", "billing-dev"],
      ["qa", "billing-qa"],
      ["sit", "billing-sit"],
      ["prod", "billing-prod"],
    ]);
    const unknown = await createProject("search", ["dev", "perf"]);
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toContain("unknown environment perf");
  });

  it("addresses each of several environments on one level by name", async () => {
    await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    const project = (await createProject("orders", ["qa", "sit", "prod"])).body;
    await call(admin, "POST", "/api/v1/clusters", { name: "rke2-a", baseDomain: "apps.example.internal" });
    expect((await call(admin, "PUT", `/api/v1/projects/${project.id}/environments/sit/cluster`, { cluster: "rke2-a" })).status).toBe(204);
    const envs = (await call(admin, "GET", `/api/v1/projects/${project.id}/environments`)).body.items;
    expect(envs.map((e: { name: string; cluster: { name: string } | null }) => [e.name, e.cluster?.name ?? null])).toEqual([
      ["qa", null],
      ["sit", "rke2-a"],
      ["prod", null],
    ]);
    expect((await call(admin, "GET", `/api/v1/projects/${project.id}/environments/sit/inputs`)).status).toBe(200);
    expect((await call(admin, "GET", `/api/v1/projects/${project.id}/environments/test/inputs`)).status).toBe(404);
    const fit = await call(admin, "POST", "/api/v1/placement/check", { projectId: project.id, tier: "sit", cluster: "rke2-a" });
    expect(fit.status).toBe(200);
  });

  it("reorders projects when the company changes the order", async () => {
    await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    const project = (
      await createProject("orders", ["dev", "qa", "sit", "prod"])
    ).body;
    const swapped = {
      environments: CATALOG.environments.map((e) =>
        e.name === "qa"
          ? CATALOG.environments[2]!
          : e.name === "sit"
            ? CATALOG.environments[1]!
            : e,
      ),
    };
    expect(
      (await call(admin, "PUT", "/api/v1/admin/environments", swapped)).status,
    ).toBe(200);
    const after = await call(admin, "GET", `/api/v1/projects/${project.id}`);
    expect(
      after.body.environments.map((e: { name: string }) => e.name),
    ).toEqual(["dev", "sit", "qa", "prod"]);
  });

  it("refuses namespaces that are too long or that another project already has", async () => {
    const catalog = {
      environments: [
        { name: "dev", label: "Dev", tier: "dev" },
        { name: "qa-x", label: "QA X", tier: "test", default: false },
        { name: "x", label: "X", tier: "stage", default: false },
        { name: "prod", label: "Prod", tier: "prod" },
      ],
    };
    expect((await call(admin, "PUT", "/api/v1/admin/environments", catalog)).status).toBe(200);
    // app + qa-x and app-qa + x both make app-qa-x.
    expect((await createProject("app", ["dev", "qa-x"])).status).toBe(201);
    const clash = await createProject("app-qa", ["x"]);
    expect(clash.status).toBe(409);
    expect(clash.body.message).toContain("namespace app-qa-x is already used by another project");
    const other = (await createProject("app-qa", ["dev"])).body;
    const added = await call(admin, "POST", `/api/v1/projects/${other.id}/environments`, { name: "x" });
    expect(added.status).toBe(409);
    // Slugs stop at 30 characters, the app name limit, so <slug>-<environment> stays under 63.
    const long = await createProject("a".repeat(60), ["prod"]);
    expect(long.status).toBe(400);
    expect(JSON.stringify(long.body)).toContain("at most 30 characters");
    expect((await createProject("1app", ["prod"])).status).toBe(400);
  });

  it("adds and removes a project's environments", async () => {
    await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    const project = (await createProject("orders", ["dev", "prod"])).body;
    const added = await call(admin, "POST", `/api/v1/projects/${project.id}/environments`, { name: "qa" });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ name: "qa", label: "QA", tier: "test", namespace: "orders-qa" });
    expect((await call(admin, "POST", `/api/v1/projects/${project.id}/environments`, { name: "qa" })).status).toBe(409);
    expect((await call(admin, "GET", `/api/v1/projects/${project.id}`)).body.environments.map((e: { name: string }) => e.name)).toEqual([
      "dev",
      "qa",
      "prod",
    ]);
    expect((await call(admin, "DELETE", `/api/v1/projects/${project.id}/environments/${added.body.id}`)).status).toBe(204);
    const [dev, prod] = (await call(admin, "GET", `/api/v1/projects/${project.id}`)).body.environments;
    expect((await call(admin, "DELETE", `/api/v1/projects/${project.id}/environments/${dev.id}`)).status).toBe(204);
    expect((await call(admin, "DELETE", `/api/v1/projects/${project.id}/environments/${prod.id}`)).status).toBe(400);
  });
});

describe("promotion with fewer environments", () => {
  const evidence = (): ImageEvidence => ({
    digest: DIGEST,
    collectedAt: new Date().toISOString(),
    signature: { verified: true, identity: "https://github.com/acme/orders/.github/workflows/build.yml@refs/heads/main" },
    provenance: { verified: true, origin: "ci", builderId: "https://github.com/actions/runner/github-hosted" },
    sbom: { present: true, format: "cyclonedx", components: 10, source: "attestation" },
    vulnerabilities: {
      scanner: "trivy",
      counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      fixable: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      findings: [],
    },
    baseImage: { ref: "docker.io/library/node:26-slim" },
    policy: [],
    metrics: { "quality.tests_failed": 0 },
  });

  it("skips to the next environment the project has, by name or level", async () => {
    await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    await call(admin, "POST", "/api/v1/admin/base-images", { repository: "docker.io/library/node", tags: ["26-*"] });
    const project = (await createProject("orders", ["qa", "uat"])).body;
    const registered = await call(admin, "POST", `/api/v1/projects/${project.id}/images`, { ref: REF });
    // No dev environment: the first gate is qa's level, test.
    expect(registered.body.evaluation.tier).toBe("test");
    const service = createGateService(createGatesRepository(t.conn.db), { evidenceMaxAgeMs: 3_600_000 });
    while (await service.runNext(async () => ({ evidence: evidence(), warnings: [] }))) {
      // drain
    }
    const imageId = registered.body.image.id;
    expect(await createGatesRepository(t.conn.db).currentTier(imageId)).toBe("test");

    const toProd = await call(admin, "POST", `/api/v1/projects/${project.id}/promotions`, { imageId, to: "prod" });
    expect(toProd.body).toMatchObject({ error: "out_of_order", message: expect.stringContaining("has no prod environment") });
    const preview = await call(admin, "GET", `/api/v1/projects/${project.id}/images/${imageId}/gates/uat`);
    expect(preview.status).toBe(200);
    const toUat = await call(admin, "POST", `/api/v1/projects/${project.id}/promotions`, { imageId, to: "uat" });
    expect(toUat.body.error).not.toBe("out_of_order");
    expect([200, 201, 409]).toContain(toUat.status);
  });

  it("promotes through several environments on one level by name", async () => {
    await call(admin, "PUT", "/api/v1/admin/environments", CATALOG);
    await call(admin, "POST", "/api/v1/admin/base-images", {
      repository: "docker.io/library/node",
      tags: ["26-*"],
    });
    const project = (await createProject("orders", ["qa", "sit", "prod"])).body;
    const registered = await call(
      admin,
      "POST",
      `/api/v1/projects/${project.id}/images`,
      { ref: REF },
    );
    expect(registered.body.evaluation.tier).toBe("test");
    const repo = createGatesRepository(t.conn.db);
    const service = createGateService(repo, { evidenceMaxAgeMs: 3_600_000 });
    while (
      await service.runNext(async () => ({
        evidence: evidence(),
        warnings: [],
      }))
    ) {
      // drain
    }
    const imageId = registered.body.image.id;
    expect((await repo.currentEnvironment(imageId))?.name).toBe("qa");

    const byLevel = await call(
      admin,
      "POST",
      `/api/v1/projects/${project.id}/promotions`,
      { imageId, to: "test" },
    );
    expect(byLevel.status).toBe(409);
    expect(byLevel.body.message).toContain("several test environments");
    const skip = await call(
      admin,
      "POST",
      `/api/v1/projects/${project.id}/promotions`,
      { imageId, to: "prod" },
    );
    expect(skip.body.message).toContain("it can only move to sit");
    const toSit = await call(
      admin,
      "POST",
      `/api/v1/projects/${project.id}/promotions`,
      { imageId, to: "sit" },
    );
    expect(toSit.status).toBe(201);
    expect(toSit.body.promotion).toMatchObject({
      fromEnvironment: "qa",
      toEnvironment: "sit",
      toTier: "test",
    });
    expect((await repo.currentEnvironment(imageId))?.name).toBe("sit");
    const detail = await call(
      admin,
      "GET",
      `/api/v1/projects/${project.id}/images/${imageId}`,
    );
    expect(detail.body.currentEnvironment).toBe("sit");
  });
});
