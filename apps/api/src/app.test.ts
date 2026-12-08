import { type Connection, createRepository } from "@launchpad/db";
import { createTestDatabase } from "@launchpad/db/testing";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

let conn: Connection;
let app: FastifyInstance;

beforeEach(async () => {
  conn = await createTestDatabase();
  app = buildApp({ repo: createRepository(conn.db) });
});

afterEach(async () => {
  await app.close();
  await conn.close();
});

async function post(url: string, payload: object) {
  const res = await app.inject({ method: "POST", url, payload });
  return { status: res.statusCode, body: res.json() };
}

async function seedTeam() {
  const company = await post("/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await post("/api/v1/org-units", { kind: "department", slug: "eng", name: "Engineering", parentId: company.body.id });
  const team = await post("/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: dept.body.id });
  await post("/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  return team.body.id as string;
}

describe("REST API", () => {
  it("reports health", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("serves default and custom branding", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/branding" });
    expect(res.json()).toMatchObject({ productName: "Agentic Launchpad" });

    const custom = buildApp({
      repo: createRepository(conn.db),
      branding: { productName: "Acme Deploy", shortName: "Acme", accent: {}, poweredBy: true },
    });
    const branded = await custom.inject({ method: "GET", url: "/api/v1/branding" });
    expect(branded.json()).toMatchObject({ productName: "Acme Deploy", poweredBy: true });
    await custom.close();
  });

  it("creates a project with four environments and audits it", async () => {
    const teamId = await seedTeam();
    const created = await post("/api/v1/projects", {
      slug: "orders-api",
      name: "Orders API",
      teamId,
      costCenter: "CC-1042",
      repoUrl: "https://github.com/example/orders-api",
    });
    expect(created.status).toBe(201);

    const fetched = await app.inject({ method: "GET", url: `/api/v1/projects/${created.body.id}` });
    expect(fetched.json().environments.map((e: { tier: string }) => e.tier)).toEqual(["dev", "test", "stage", "prod"]);

    const audit = await app.inject({ method: "GET", url: `/api/v1/audit?resourceType=project&resourceId=${created.body.id}` });
    expect(audit.json().items[0]).toMatchObject({ action: "project.create", actorType: "anonymous" });
  });

  it("maps domain errors to HTTP status codes", async () => {
    const teamId = await seedTeam();
    const input = { slug: "orders-api", name: "Orders API", teamId, costCenter: "CC-1042", repoUrl: "https://github.com/example/x" };
    expect((await post("/api/v1/projects", { ...input, costCenter: "NOPE" })).status).toBe(404);
    expect((await post("/api/v1/projects", input)).status).toBe(201);
    expect((await post("/api/v1/projects", input)).status).toBe(409);
    expect((await post("/api/v1/projects", { slug: "Bad Slug" })).status).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/v1/projects/not-a-uuid" })).statusCode).toBe(404);
  });
});
