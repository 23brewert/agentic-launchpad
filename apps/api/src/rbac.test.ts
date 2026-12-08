import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let admin: string;
let teamId: string;
let otherTeamId: string;
let projectId: string;

async function call(cookie: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
  const company = await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: dept.body.id })).body.id;
  otherTeamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "search", name: "Search", parentId: dept.body.id })).body.id;
  await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: dept.body.id });
  projectId = (
    await call(admin, "POST", "/api/v1/projects", {
      slug: "orders",
      name: "Orders",
      teamId,
      costCenter: "CC-1",
      repoUrl: "https://github.com/x/orders",
    })
  ).body.id;
});

afterEach(async () => {
  await t.close();
});

describe("RBAC on the API", () => {
  it("gives a signed-in user with no roles nothing", async () => {
    const { cookie } = await signInAsOidcUser(t, { email: "new@example.com" });
    expect((await call(cookie, "GET", "/api/v1/projects")).body.items).toEqual([]);
    expect((await call(cookie, "GET", `/api/v1/projects/${projectId}`)).status).toBe(403);
    expect((await call(cookie, "GET", "/api/v1/audit")).status).toBe(403);
  });

  it("lets a team developer see their projects but not create or grant", async () => {
    const { cookie, userId } = await signInAsOidcUser(t, { email: "dev@example.com" });
    const bound = await call(admin, "POST", "/api/v1/role-bindings", {
      subjectType: "user",
      subject: userId,
      role: "developer",
      scopeType: "org_unit",
      scopeId: teamId,
    });
    expect(bound.status).toBe(201);

    expect((await call(cookie, "GET", "/api/v1/projects")).body.items.map((p: { slug: string }) => p.slug)).toEqual(["orders"]);
    expect((await call(cookie, "GET", `/api/v1/projects/${projectId}`)).status).toBe(200);
    const create = await call(cookie, "POST", "/api/v1/projects", {
      slug: "sneaky",
      name: "Sneaky",
      teamId,
      costCenter: "CC-1",
      repoUrl: "https://github.com/x/sneaky",
    });
    expect(create.status).toBe(403);
    const grant = await call(cookie, "POST", "/api/v1/role-bindings", {
      subjectType: "user",
      subject: userId,
      role: "org_unit_admin",
      scopeType: "org_unit",
      scopeId: teamId,
    });
    expect(grant.status).toBe(403);
  });

  it("maps IdP groups to roles and keeps team admins inside their team", async () => {
    await call(admin, "POST", "/api/v1/role-bindings", {
      subjectType: "group",
      subject: "payments-admins",
      role: "org_unit_admin",
      scopeType: "org_unit",
      scopeId: teamId,
    });
    const { cookie } = await signInAsOidcUser(t, { email: "lead@example.com", groups: ["payments-admins"] });
    const base = { costCenter: "CC-1", repoUrl: "https://github.com/x/y" };
    expect((await call(cookie, "POST", "/api/v1/projects", { ...base, slug: "refunds", name: "Refunds", teamId })).status).toBe(201);
    expect(
      (await call(cookie, "POST", "/api/v1/projects", { ...base, slug: "ranker", name: "Ranker", teamId: otherTeamId })).status,
    ).toBe(403);
    expect(
      (await call(cookie, "POST", "/api/v1/role-bindings", { subjectType: "group", subject: "x", role: "platform_admin", scopeType: "global" }))
        .status,
    ).toBe(403);
  });

  it("audits denied requests", async () => {
    const { cookie } = await signInAsOidcUser(t, { email: "curious@example.com" });
    await call(cookie, "GET", `/api/v1/projects/${projectId}`);
    const audit = await call(admin, "GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    expect(audit.body.items).toContainEqual(
      expect.objectContaining({ actor: "curious@example.com", action: "project.read", decision: "deny" }),
    );
  });

  it("lets platform admins revoke bindings", async () => {
    const { cookie, userId } = await signInAsOidcUser(t, { email: "temp@example.com" });
    const bound = await call(admin, "POST", "/api/v1/role-bindings", {
      subjectType: "user",
      subject: userId,
      role: "viewer",
      scopeType: "project",
      scopeId: projectId,
    });
    expect((await call(cookie, "GET", `/api/v1/projects/${projectId}`)).status).toBe(200);
    expect((await call(admin, "DELETE", `/api/v1/role-bindings/${bound.body.id}`)).status).toBe(204);
    expect((await call(cookie, "GET", `/api/v1/projects/${projectId}`)).status).toBe(403);
  });
});
