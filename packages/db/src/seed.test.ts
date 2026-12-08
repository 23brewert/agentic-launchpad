import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.js";
import { createRbacRepository, type RbacRepository } from "./rbac-repository.js";
import { createRepository, type Repository } from "./repository.js";
import { seedDemoData } from "./seed.js";
import { createGatesRepository } from "./gates-repository.js";
import { createSettingsRepository } from "./settings-repository.js";
import { createTestDatabase } from "./testing.js";

let conn: Connection;
let repo: Repository;
let rbac: RbacRepository;

beforeEach(async () => {
  conn = await createTestDatabase();
  repo = createRepository(conn.db);
  rbac = createRbacRepository(conn.db);
});

afterEach(async () => {
  await conn.close();
});

describe("seedDemoData", () => {
  it("fills an empty install with an org tree, cost centers, projects and group bindings", async () => {
    expect(await seedDemoData(repo, rbac)).toBe(true);
    const units = await repo.listOrgUnits();
    expect(units.filter((u) => u.kind === "company")).toHaveLength(1);
    expect(units.filter((u) => u.kind === "department").length).toBeGreaterThanOrEqual(3);
    expect((await repo.listCostCenters()).map((c) => c.code)).toEqual(["CC-1000", "CC-2000", "CC-3000"]);
    const projects = await repo.listProjects();
    expect(projects.length).toBeGreaterThanOrEqual(4);
    const checkout = await repo.getProject(projects.find((p) => p.slug === "checkout-api")!.id);
    expect(checkout?.environments.map((e) => e.tier)).toEqual(["dev", "test", "stage", "prod"]);
    const payments = units.find((u) => u.slug === "payments")!;
    expect(await rbac.can({ userId: "x", groups: ["launchpad-payments-devs"] }, "project.deploy", { type: "project", id: checkout!.id })).toBe(true);
    expect(await rbac.can({ userId: "x", groups: ["launchpad-payments-devs"] }, "project.create", { type: "org_unit", id: payments.id })).toBe(false);
  });

  it("adds example registry mirrors when given the settings repository", async () => {
    const settings = createSettingsRepository(conn.db);
    await seedDemoData(repo, rbac, settings);
    expect((await settings.listMirrors()).map((m) => m.upstream).sort()).toEqual(["docker.io", "ghcr.io"]);
  });

  it("adds example approved base images when given the gates repository", async () => {
    const gates = createGatesRepository(conn.db);
    await seedDemoData(repo, rbac, createSettingsRepository(conn.db), gates);
    const rules = await gates.listBaseImageRules();
    expect(rules.map((r) => r.repository)).toContain("docker.io/library/node");
  });

  it("leaves an install that already has a company alone", async () => {
    await repo.createOrgUnit({ type: "user", id: "a" }, { kind: "company", slug: "acme", name: "Acme" });
    expect(await seedDemoData(repo, rbac)).toBe(false);
    expect(await repo.listProjects()).toEqual([]);
  });
});
