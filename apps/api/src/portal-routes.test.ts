import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let admin: string;
let deptId: string;
let teamId: string;
let projectId: string;

async function call(cookie: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
  const company = await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  deptId = (await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id })).body.id;
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: deptId })).body.id;
  await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: deptId });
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

describe("portal routes", () => {
  it("returns the caller's own bindings, including group ones", async () => {
    await call(admin, "POST", "/api/v1/role-bindings", {
      subjectType: "group",
      subject: "payments-devs",
      role: "developer",
      scopeType: "org_unit",
      scopeId: teamId,
    });
    const { cookie } = await signInAsOidcUser(t, { email: "dev@example.com", groups: ["payments-devs"] });
    const mine = await call(cookie, "GET", "/api/v1/me/bindings");
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((b: { role: string }) => b.role)).toEqual(["developer"]);
  });

  it("renames an org unit for an admin and audits it, but not for a developer", async () => {
    const renamed = await call(admin, "PATCH", `/api/v1/org-units/${teamId}`, { name: "Payments Core" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe("Payments Core");
    expect(renamed.body.slug).toBe("payments");
    const audit = await call(admin, "GET", `/api/v1/audit?resourceType=org_unit&resourceId=${teamId}`);
    expect(audit.body.items.map((e: { action: string }) => e.action)).toContain("org_unit.rename");

    const { cookie } = await signInAsOidcUser(t, { email: "nobody@example.com" });
    expect((await call(cookie, "PATCH", `/api/v1/org-units/${teamId}`, { name: "x" })).status).toBe(403);
    expect((await call(admin, "PATCH", `/api/v1/org-units/${teamId}`, { name: "" })).status).toBe(400);
    expect((await call(admin, "PATCH", "/api/v1/org-units/not-a-uuid", { name: "x" })).status).toBe(404);
  });

  it("lists who has access to a project, including inherited bindings", async () => {
    await call(admin, "POST", "/api/v1/role-bindings", {
      subjectType: "group",
      subject: "eng-leads",
      role: "org_unit_admin",
      scopeType: "org_unit",
      scopeId: deptId,
    });
    const access = await call(admin, "GET", `/api/v1/projects/${projectId}/role-bindings`);
    expect(access.status).toBe(200);
    const subjects = access.body.items.map((b: { subject: string }) => b.subject);
    expect(subjects).toContain("eng-leads");

    const { cookie } = await signInAsOidcUser(t, { email: "nobody@example.com" });
    expect((await call(cookie, "GET", `/api/v1/projects/${projectId}/role-bindings`)).status).toBe(403);
  });
});
