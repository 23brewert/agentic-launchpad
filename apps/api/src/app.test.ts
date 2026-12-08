import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, type TestApp } from "./test-utils.js";

let t: TestApp;
let cookie: string;

beforeEach(async () => {
  t = await createTestApp();
  cookie = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

async function post(url: string, payload: object) {
  const res = await t.app.inject({ method: "POST", url, payload, headers: { cookie } });
  return { status: res.statusCode, body: res.json() };
}

async function get(url: string) {
  return t.app.inject({ method: "GET", url, headers: { cookie } });
}

async function seedTeam() {
  const company = await post("/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await post("/api/v1/org-units", { kind: "department", slug: "eng", name: "Engineering", parentId: company.body.id });
  const team = await post("/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: dept.body.id });
  await post("/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  return team.body.id as string;
}

describe("REST API", () => {
  it("reports health and public branding without a session", async () => {
    expect((await t.app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ status: "ok" });
    const branding = await t.app.inject({ method: "GET", url: "/api/v1/branding" });
    expect(branding.json()).toMatchObject({ productName: "Agentic Launchpad" });
  });

  it("tells signed-in users where the MCP server is", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/v1/connect" })).statusCode).toBe(401);
    expect((await get("/api/v1/connect")).json()).toEqual({
      mcpUrl: "http://localhost:5173/mcp",
      serverName: "launchpad",
      oauth: false,
    });
  });

  it("rejects API calls without a session", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/v1/projects" });
    expect(res.statusCode).toBe(401);
  });

  it("creates a project with four environments and audits who did it", async () => {
    const teamId = await seedTeam();
    const created = await post("/api/v1/projects", {
      slug: "orders-api",
      name: "Orders API",
      teamId,
      costCenter: "CC-1042",
      repoUrl: "https://github.com/example/orders-api",
    });
    expect(created.status).toBe(201);

    const fetched = await get(`/api/v1/projects/${created.body.id}`);
    expect(fetched.json().environments.map((e: { tier: string }) => e.tier)).toEqual(["dev", "test", "stage", "prod"]);

    const audit = await get(`/api/v1/audit?resourceType=project&resourceId=${created.body.id}`);
    expect(audit.json().items[0]).toMatchObject({ action: "project.create", actorType: "user", actor: "admin@example.com" });
  });

  it("maps domain errors to HTTP status codes", async () => {
    const teamId = await seedTeam();
    const input = { slug: "orders-api", name: "Orders API", teamId, costCenter: "CC-1042", repoUrl: "https://github.com/example/x" };
    expect((await post("/api/v1/projects", { ...input, costCenter: "NOPE" })).status).toBe(404);
    expect((await post("/api/v1/projects", input)).status).toBe(201);
    expect((await post("/api/v1/projects", input)).status).toBe(409);
    expect((await post("/api/v1/projects", { slug: "Bad Slug" })).status).toBe(400);
    expect((await get("/api/v1/projects/not-a-uuid")).statusCode).toBe(404);
  });
});
