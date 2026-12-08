import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.js";
import { createRbacRepository, type RbacRepository } from "./rbac-repository.js";
import { type Actor, createRepository, type Repository } from "./repository.js";
import { createTestDatabase } from "./testing.js";

const admin: Actor = { type: "user", id: "admin" };
let conn: Connection;
let repo: Repository;
let rbac: RbacRepository;
let ids: { company: string; eng: string; payments: string; search: string; orders: string; ranker: string };

beforeEach(async () => {
  conn = await createTestDatabase();
  repo = createRepository(conn.db);
  rbac = createRbacRepository(conn.db);
  const company = await repo.createOrgUnit(admin, { kind: "company", slug: "acme", name: "Acme" });
  const eng = await repo.createOrgUnit(admin, { kind: "department", slug: "eng", name: "Eng", parentId: company.id });
  const payments = await repo.createOrgUnit(admin, { kind: "team", slug: "payments", name: "Payments", parentId: eng.id });
  const search = await repo.createOrgUnit(admin, { kind: "team", slug: "search", name: "Search", parentId: eng.id });
  await repo.createCostCenter(admin, { code: "CC-1", name: "Eng", ownerUnitId: eng.id });
  const base = { costCenter: "CC-1", repoUrl: "https://github.com/x/y" };
  const orders = await repo.createProject(admin, { ...base, slug: "orders", name: "Orders", teamId: payments.id });
  const ranker = await repo.createProject(admin, { ...base, slug: "ranker", name: "Ranker", teamId: search.id });
  ids = { company: company.id, eng: eng.id, payments: payments.id, search: search.id, orders: orders.id, ranker: ranker.id };
});

afterEach(async () => {
  await conn.close();
});

describe("rbac", () => {
  it("denies everything without a binding", async () => {
    const nobody = { userId: "u1", groups: [] };
    expect(await rbac.can(nobody, "project.read", { type: "project", id: ids.orders })).toBe(false);
    expect(await rbac.readableProjects(nobody)).toEqual([]);
  });

  it("inherits a team binding down to its projects only", async () => {
    await rbac.createBinding(admin, { subjectType: "user", subject: "u1", role: "developer", scopeType: "org_unit", scopeId: ids.payments });
    const dev = { userId: "u1", groups: [] };
    expect(await rbac.can(dev, "project.deploy", { type: "project", id: ids.orders })).toBe(true);
    expect(await rbac.can(dev, "promotion.approve", { type: "project", id: ids.orders })).toBe(false);
    expect(await rbac.can(dev, "project.read", { type: "project", id: ids.ranker })).toBe(false);
    expect(await rbac.readableProjects(dev)).toEqual([ids.orders]);
  });

  it("applies IdP group bindings at the department", async () => {
    await rbac.createBinding(admin, { subjectType: "group", subject: "eng-viewers", role: "viewer", scopeType: "org_unit", scopeId: ids.eng });
    const viewer = { userId: "u2", groups: ["eng-viewers"] };
    expect((await rbac.readableProjects(viewer) as string[]).sort()).toEqual([ids.orders, ids.ranker].sort());
    expect(await rbac.can(viewer, "project.update", { type: "project", id: ids.orders })).toBe(false);
  });

  it("gives global platform admins everything", async () => {
    await rbac.ensureBinding({ subjectType: "user", subject: "root", role: "platform_admin" });
    await rbac.ensureBinding({ subjectType: "user", subject: "root", role: "platform_admin" });
    const root = { userId: "root", groups: [] };
    expect(await rbac.can(root, "role_binding.manage", { type: "global" })).toBe(true);
    expect(await rbac.readableProjects(root)).toBe("all");
    expect((await rbac.listBindings()).filter((b) => b.subject === "root")).toHaveLength(1);
  });

  it("rejects duplicate bindings and unknown scopes", async () => {
    const input = { subjectType: "user" as const, subject: "u1", role: "viewer" as const, scopeType: "project" as const, scopeId: ids.orders };
    await rbac.createBinding(admin, input);
    await expect(rbac.createBinding(admin, input)).rejects.toThrow(/already exists/);
    await expect(
      rbac.createBinding(admin, { ...input, scopeId: "00000000-0000-4000-8000-000000000000" }),
    ).rejects.toThrow(/not found/);
  });
});
