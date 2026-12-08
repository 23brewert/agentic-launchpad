import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClusterRepository, createClusterRepository } from "./cluster-repository.js";
import type { Connection } from "./client.js";
import { type Repository, createRepository } from "./repository.js";
import { createTestDatabase } from "./testing.js";

const actor = { type: "user" as const, id: "admin@example.com" };

describe("cluster repository", () => {
  let conn: Connection;
  let repo: Repository;
  let clusters: ClusterRepository;
  let projectId: string;
  let devId: string;

  beforeEach(async () => {
    conn = await createTestDatabase();
    repo = createRepository(conn.db);
    clusters = createClusterRepository(conn.db);
    const company = await repo.createOrgUnit(actor, { kind: "company", slug: "acme", name: "Acme" });
    const dept = await repo.createOrgUnit(actor, { kind: "department", slug: "eng", name: "Eng", parentId: company.id });
    const team = await repo.createOrgUnit(actor, { kind: "team", slug: "pay", name: "Pay", parentId: dept.id });
    const cc = await repo.createCostCenter(actor, { code: "CC-1", name: "Payments", ownerUnitId: team.id });
    const project = await repo.createProject(actor, {
      slug: "shop",
      name: "Shop",
      teamId: team.id,
      costCenter: cc.code,
      repoUrl: "https://git.example.com/acme/shop",
    });
    projectId = project.id;
    devId = project.environments.find((e) => e.tier === "dev")!.id;
    await clusters.createCluster(actor, { name: "rke2-dev", baseDomain: "apps.example.internal", tokenHash: "h1" });
  });
  afterEach(async () => conn.close());

  it("never returns the token hash", async () => {
    const [listed] = await clusters.listClusters();
    expect(listed).toMatchObject({ name: "rke2-dev" });
    expect(listed).not.toHaveProperty("tokenHash");
    expect(await clusters.findByTokenHash("h1")).toMatchObject({ name: "rke2-dev" });
    expect(await clusters.findByTokenHash("nope")).toBeUndefined();
  });

  it("rejects duplicate and invalid names", async () => {
    await expect(
      clusters.createCluster(actor, { name: "rke2-dev", baseDomain: "x.example", tokenHash: "h2" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      clusters.createCluster(actor, { name: "Bad_Name", baseDomain: "x.example", tokenHash: "h3" }),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("stores reports only for environments placed on the reporting cluster", async () => {
    await clusters.placeEnvironment(actor, devId, "rke2-dev");
    const result = await clusters.recordReport("rke2-dev", {
      agentVersion: "v0.1.0",
      observedAt: new Date("2026-12-08T04:00:00Z"),
      environments: [
        { namespace: "shop-dev", phase: "ready" },
        { namespace: "shop-prod", phase: "ready" },
        { namespace: "other-dev", phase: "degraded" },
      ],
    });
    expect(result).toEqual({ stored: 1, ignored: ["shop-prod", "other-dev"] });
    const rows = await clusters.statusForProject(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ environmentId: devId, phase: "ready", clusterName: "rke2-dev" });
    expect((await clusters.getCluster("rke2-dev"))?.agentVersion).toBe("v0.1.0");
  });

  it("keeps the newest observation when reports arrive out of order", async () => {
    await clusters.placeEnvironment(actor, devId, "rke2-dev");
    const send = (at: string, phase: "ready" | "degraded") =>
      clusters.recordReport("rke2-dev", {
        agentVersion: "v",
        observedAt: new Date(at),
        environments: [{ namespace: "shop-dev", phase }],
      });
    await send("2026-12-08T04:01:00Z", "degraded");
    await send("2026-12-08T04:00:00Z", "ready");
    expect((await clusters.statusForProject(projectId))[0]?.phase).toBe("degraded");
  });

  it("drops old status when an environment moves cluster", async () => {
    await clusters.createCluster(actor, { name: "rke2-prod", baseDomain: "apps.example.com", tokenHash: "h9" });
    await clusters.placeEnvironment(actor, devId, "rke2-dev");
    await clusters.recordReport("rke2-dev", {
      agentVersion: "v",
      observedAt: new Date(),
      environments: [{ namespace: "shop-dev", phase: "ready" }],
    });
    await clusters.placeEnvironment(actor, devId, "rke2-prod");
    expect(await clusters.statusForProject(projectId)).toEqual([]);
    await expect(clusters.placeEnvironment(actor, devId, "missing")).rejects.toMatchObject({ code: "not_found" });
  });
});
