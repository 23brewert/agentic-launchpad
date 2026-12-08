import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.js";
import { type Actor, createRepository, DomainError, type Repository } from "./repository.js";
import { createTestDatabase } from "./testing.js";

const admin: Actor = { type: "user", id: "admin@example.com" };
let conn: Connection;
let repo: Repository;

async function seedTeam() {
  const company = await repo.createOrgUnit(admin, { kind: "company", slug: "acme", name: "Acme" });
  const dept = await repo.createOrgUnit(admin, { kind: "department", slug: "eng", name: "Engineering", parentId: company.id });
  const team = await repo.createOrgUnit(admin, { kind: "team", slug: "payments", name: "Payments", parentId: dept.id });
  await repo.createCostCenter(admin, { code: "CC-1042", name: "Payments", ownerUnitId: dept.id });
  return { company, dept, team };
}

beforeEach(async () => {
  conn = await createTestDatabase();
  repo = createRepository(conn.db);
});

afterEach(async () => {
  await conn.close();
});

describe("org tree", () => {
  it("enforces company > department > team", async () => {
    const { company, team } = await seedTeam();
    await expect(
      repo.createOrgUnit(admin, { kind: "team", slug: "x", name: "X", parentId: company.id }),
    ).rejects.toThrow(/must sit under a department/);
    await expect(
      repo.createOrgUnit(admin, { kind: "department", slug: "y", name: "Y", parentId: team.id }),
    ).rejects.toThrow(/must sit under a company/);
  });

  it("allows only one company", async () => {
    await seedTeam();
    await expect(repo.createOrgUnit(admin, { kind: "company", slug: "other", name: "Other" })).rejects.toThrow(
      DomainError,
    );
  });
});

describe("projects", () => {
  it("creates four environments and an audit event", async () => {
    const { team } = await seedTeam();
    const project = await repo.createProject(admin, {
      slug: "orders-api",
      name: "Orders API",
      teamId: team.id,
      costCenter: "CC-1042",
      repoUrl: "https://github.com/example/orders-api",
    });
    expect(project.environments.map((e) => e.tier).sort()).toEqual(["dev", "prod", "stage", "test"]);

    const fetched = await repo.getProject(project.id);
    expect(fetched?.environments.map((e) => e.namespace)).toEqual([
      "orders-api-dev",
      "orders-api-test",
      "orders-api-stage",
      "orders-api-prod",
    ]);

    const audit = await repo.listAudit("project", project.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "project.create", actor: "admin@example.com", decision: "allow" });
  });

  it("rejects unknown cost centers and duplicate slugs", async () => {
    const { team } = await seedTeam();
    const input = {
      slug: "orders-api",
      name: "Orders API",
      teamId: team.id,
      costCenter: "CC-1042",
      repoUrl: "https://github.com/example/orders-api",
    };
    await expect(repo.createProject(admin, { ...input, costCenter: "CC-9999" })).rejects.toThrow(/not found/);
    await repo.createProject(admin, input);
    await expect(repo.createProject(admin, input)).rejects.toThrow(/already exists/);
  });
});

describe("audit log", () => {
  it("is append-only", async () => {
    await seedTeam();
    const failure = (query: Promise<unknown>) =>
      query.then(
        () => "succeeded",
        (error: Error & { cause?: Error }) => error.cause?.message ?? error.message,
      );
    expect(await failure(conn.db.execute(sql`delete from audit_events`))).toMatch(/append-only/);
    expect(await failure(conn.db.execute(sql`update audit_events set actor = 'x'`))).toMatch(/append-only/);
  });
});
