import { DEFAULT_UPGRADE_POLICY } from "@launchpad/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.js";
import { createRepository } from "./repository.js";
import { createSettingsRepository } from "./settings-repository.js";
import { companyPolicyFrom, createUpgradePolicyRepository, type UpgradePolicyRepository } from "./upgrade-policy-repository.js";
import { createTestDatabase } from "./testing.js";

const actor = { type: "user" as const, id: "admin@example.com" };

describe("upgrade policy repository", () => {
  let conn: Connection;
  let policies: UpgradePolicyRepository;
  let projectId: string;
  let teamId: string;
  let deptId: string;

  beforeEach(async () => {
    conn = await createTestDatabase();
    const repo = createRepository(conn.db);
    policies = createUpgradePolicyRepository(conn.db);
    const company = await repo.createOrgUnit(actor, { kind: "company", slug: "acme", name: "Acme" });
    const dept = await repo.createOrgUnit(actor, { kind: "department", slug: "eng", name: "Eng", parentId: company.id });
    const team = await repo.createOrgUnit(actor, { kind: "team", slug: "pay", name: "Pay", parentId: dept.id });
    deptId = dept.id;
    teamId = team.id;
    const cc = await repo.createCostCenter(actor, { code: "CC-1", name: "Payments", ownerUnitId: team.id });
    const project = await repo.createProject(actor, { slug: "shop", name: "Shop", teamId, costCenter: cc.code, repoUrl: "https://git.example.com/acme/shop" });
    projectId = project.id;
  });
  afterEach(async () => conn.close());

  it("reads the company policy from settings, with default overridable fields for older documents", async () => {
    expect(companyPolicyFrom(undefined)).toMatchObject({ isDefault: true, overridable: ["schedule", "grouping"] });
    const settings = createSettingsRepository(conn.db);
    await settings.putSetting(actor, "upgrade_policy", { ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 5, overridable: ["releaseAgeDays"] });
    const layers = await policies.layersForProject(projectId);
    expect(layers.company.policy.releaseAgeDays).toBe(5);
    expect(layers.company.overridable).toEqual(["releaseAgeDays"]);
    expect(layers.team).toBeUndefined();
  });

  it("stores, replaces and removes team and project layers, with audit events", async () => {
    await policies.setLayer(actor, { scope: "team", orgUnitId: teamId }, { values: { releaseAgeDays: 7 }, overridable: [] });
    await policies.setLayer(actor, { scope: "project", projectId }, { values: { autoMerge: "off" }, overridable: [] });
    await policies.setLayer(actor, { scope: "project", projectId }, { values: { graceDays: 1 }, overridable: [] });
    const layers = await policies.layersForProject(projectId);
    expect(layers.team).toEqual({ values: { releaseAgeDays: 7 }, overridable: [] });
    expect(layers.project).toEqual({ values: { graceDays: 1 }, overridable: [] });

    await policies.deleteLayer(actor, { scope: "project", projectId });
    expect((await policies.layersForProject(projectId)).project).toBeUndefined();

    const audit = await createRepository(conn.db).listAudit("project", projectId);
    expect(audit.map((e) => e.action)).toEqual(expect.arrayContaining(["upgrade_policy.set", "upgrade_policy.reset"]));
  });

  it("only takes team overrides on teams", async () => {
    await expect(policies.setLayer(actor, { scope: "team", orgUnitId: deptId }, { values: {}, overridable: [] })).rejects.toThrow(/team or a project/);
  });
});
