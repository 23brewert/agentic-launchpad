import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClusterRepository } from "./cluster-repository.js";
import type { Connection } from "./client.js";
import { type CostRepository, createCostRepository, type NamespaceDayCost } from "./cost-repository.js";
import { createRepository } from "./repository.js";
import { createTestDatabase } from "./testing.js";

const actor = { type: "user" as const, id: "admin@example.com" };

function cost(namespace: string, day: string, totalCost: number): NamespaceDayCost {
  return { namespace, day, cpuCost: totalCost / 2, ramCost: totalCost / 2, gpuCost: 0, pvCost: 0, networkCost: 0, otherCost: 0, totalCost };
}

describe("cost repository", () => {
  let conn: Connection;
  let costs: CostRepository;
  let projectId: string;
  let teamId: string;

  beforeEach(async () => {
    conn = await createTestDatabase();
    const repo = createRepository(conn.db);
    const clusters = createClusterRepository(conn.db);
    costs = createCostRepository(conn.db);
    const company = await repo.createOrgUnit(actor, { kind: "company", slug: "acme", name: "Acme" });
    const dept = await repo.createOrgUnit(actor, { kind: "department", slug: "eng", name: "Eng", parentId: company.id });
    const team = await repo.createOrgUnit(actor, { kind: "team", slug: "pay", name: "Pay", parentId: dept.id });
    teamId = team.id;
    const cc = await repo.createCostCenter(actor, { code: "CC-1", name: "Payments", ownerUnitId: team.id });
    const project = await repo.createProject(actor, {
      slug: "shop",
      name: "Shop",
      teamId: team.id,
      costCenter: cc.code,
      repoUrl: "https://git.example.com/acme/shop",
    });
    projectId = project.id;
    await clusters.createCluster(actor, { name: "rke2-dev", baseDomain: "apps.example.internal", tokenHash: "h1" });
    await clusters.placeEnvironment(actor, project.environments.find((e) => e.tier === "dev")!.id, "rke2-dev");
  });
  afterEach(async () => conn.close());

  it("attributes only namespaces placed on the cluster and upserts a day", async () => {
    await costs.setOpencostUrl(actor, "rke2-dev", "http://opencost.example.internal:9003");
    expect(await costs.clustersWithOpencost()).toEqual([{ name: "rke2-dev", opencostUrl: "http://opencost.example.internal:9003" }]);

    const first = await costs.recordClusterCosts("rke2-dev", [
      cost("shop-dev", "2026-11-01", 1),
      cost("shop-prod", "2026-11-01", 50),
      cost("kube-system", "2026-11-01", 3),
    ]);
    expect(first.stored).toBe(1);
    expect(first.unattributed.map((u) => u.namespace)).toEqual(["shop-prod", "kube-system"]);

    // The same day again (it was partial) replaces the row.
    await costs.recordClusterCosts("rke2-dev", [cost("shop-dev", "2026-11-01", 2), cost("shop-dev", "2026-11-02", 4)]);
    expect(await costs.spendByProjectTier("2026-11-01", "2026-12-01")).toEqual([{ projectId, tier: "dev", cost: 6 }]);
    expect(await costs.lastCollectedDay("rke2-dev")).toBe("2026-11-02");
    expect((await costs.projectDaily(projectId, "2026-11-01", "2026-12-01")).map((d) => d.totalCost)).toEqual([2, 4]);
  });

  it("keeps one budget per scope and audits changes", async () => {
    const budget = await costs.createBudget(actor, { scopeType: "org_unit", scopeId: teamId, amount: 1500.5, currency: "USD", thresholds: [80, 100] });
    expect(budget.amount).toBe(1500.5);
    await expect(
      costs.createBudget(actor, { scopeType: "org_unit", scopeId: teamId, amount: 1, currency: "USD", thresholds: [100] }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await costs.updateBudget(actor, budget.id, { amount: 2000 })).amount).toBe(2000);
    await costs.deleteBudget(actor, budget.id);
    expect(await costs.listBudgets()).toEqual([]);
  });

  it("hands the collector lease to one holder at a time", async () => {
    expect(await costs.tryLease("a", 60_000)).toBe(true);
    expect(await costs.tryLease("b", 60_000)).toBe(false);
    expect(await costs.tryLease("a", 60_000)).toBe(true);
    expect(await costs.tryLease("a", -1)).toBe(true);
    expect(await costs.tryLease("b", 60_000)).toBe(true);
  });
});
