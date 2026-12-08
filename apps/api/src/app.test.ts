import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

describe("REST API", () => {
  it("reports health", async () => {
    const res = await buildApp().inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("serves default and custom branding", async () => {
    const res = await buildApp().inject({ method: "GET", url: "/api/v1/branding" });
    expect(res.json()).toMatchObject({ productName: "Agentic Launchpad" });

    const custom = buildApp({
      branding: { productName: "Acme Deploy", shortName: "Acme", accent: {}, poweredBy: true },
    });
    const branded = await custom.inject({ method: "GET", url: "/api/v1/branding" });
    expect(branded.json()).toMatchObject({ productName: "Acme Deploy", poweredBy: true });
  });

  it("creates and fetches a project", async () => {
    const app = buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: {
        slug: "orders-api",
        name: "Orders API",
        teamId: randomUUID(),
        costCenter: "CC-1042",
        repoUrl: "https://github.com/example/orders-api",
      },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();

    const fetched = await app.inject({ method: "GET", url: `/api/v1/projects/${id}` });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toMatchObject({ slug: "orders-api", costCenter: "CC-1042" });
  });

  it("rejects an invalid project", async () => {
    const res = await buildApp().inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { slug: "Bad Slug" },
    });
    expect(res.statusCode).toBe(400);
  });
});
