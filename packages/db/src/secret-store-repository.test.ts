import { SecretStoreInput, type SecretStoreScope } from "@launchpad/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.js";
import { createRepository } from "./repository.js";
import { createSecretStoreRepository, type SecretStoreRepository } from "./secret-store-repository.js";
import { createTestDatabase } from "./testing.js";

const actor = { type: "user" as const, id: "admin@example.com" };

function input(name: string, scope: SecretStoreScope) {
  return SecretStoreInput.parse({
    name,
    provider: "vault",
    config: { server: "https://vault.example.internal" },
    auth: { method: "token", secretName: "vault-token" },
    scope,
  });
}

describe("secret store repository", () => {
  let conn: Connection;
  let stores: SecretStoreRepository;
  let ids: { dept: string; team: string; other: string; project: string; otherProject: string };

  beforeEach(async () => {
    conn = await createTestDatabase();
    const repo = createRepository(conn.db);
    stores = createSecretStoreRepository(conn.db);
    const company = await repo.createOrgUnit(actor, { kind: "company", slug: "acme", name: "Acme" });
    const dept = await repo.createOrgUnit(actor, { kind: "department", slug: "eng", name: "Eng", parentId: company.id });
    const team = await repo.createOrgUnit(actor, { kind: "team", slug: "pay", name: "Pay", parentId: dept.id });
    const other = await repo.createOrgUnit(actor, { kind: "team", slug: "ops", name: "Ops", parentId: dept.id });
    const cc = await repo.createCostCenter(actor, { code: "CC-1", name: "Payments", ownerUnitId: team.id });
    const project = await repo.createProject(actor, { slug: "shop", name: "Shop", teamId: team.id, costCenter: cc.code, repoUrl: "https://git.example.com/acme/shop" });
    const otherProject = await repo.createProject(actor, { slug: "tools", name: "Tools", teamId: other.id, costCenter: cc.code, repoUrl: "https://git.example.com/acme/tools" });
    ids = { dept: dept.id, team: team.id, other: other.id, project: project.id, otherProject: otherProject.id };
  });

  afterEach(async () => {
    await conn.close();
  });

  it("gives a project the global stores, its org units' stores and its own", async () => {
    await stores.create(actor, input("corp", { type: "global" }));
    await stores.create(actor, input("eng", { type: "org_unit", id: ids.dept }));
    await stores.create(actor, input("ops", { type: "org_unit", id: ids.other }));
    await stores.create(actor, input("shop-only", { type: "project", id: ids.project }));
    await stores.create(actor, input("tools-only", { type: "project", id: ids.otherProject }));
    expect((await stores.forProject(ids.project)).map((s) => s.name)).toEqual(["corp", "eng", "shop-only"]);
    expect((await stores.forProject(ids.otherProject)).map((s) => s.name)).toEqual(["corp", "eng", "ops", "tools-only"]);
  });

  it("round-trips a store, rejects duplicate names and audits each change", async () => {
    const created = await stores.create(actor, input("corp", { type: "global" }));
    expect(created.scope).toEqual({ type: "global" });
    expect(created.auth).toEqual({ method: "token", secretName: "vault-token", params: {} });
    await expect(stores.create(actor, input("corp", { type: "global" }))).rejects.toMatchObject({ code: "conflict" });
    const updated = await stores.update(actor, created.id, { ...input("corp", { type: "org_unit", id: ids.team }), keyPrefix: "apps/{project}/" });
    expect(updated.scope).toEqual({ type: "org_unit", id: ids.team });
    expect(updated.keyPrefix).toBe("apps/{project}/");
    expect(await stores.remove(actor, created.id)).toBe(true);
    expect(await stores.get(created.id)).toBeUndefined();
    const audit = (await conn.db.execute("select action from audit_events where resource_type = 'secret_store' order by id")) as unknown as {
      rows: { action: string }[];
    };
    expect(audit.rows.map((r) => r.action)).toEqual(["secret_store.create", "secret_store.update", "secret_store.delete"]);
  });

  it("refuses a scope that does not exist", async () => {
    await expect(stores.create(actor, input("x", { type: "project", id: "00000000-0000-4000-8000-000000000000" }))).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
