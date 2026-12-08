import { LAUNCHPAD_VERSION } from "@launchpad/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "../test-utils.js";

let t: TestApp;
let cookie: string;

beforeEach(async () => {
  t = await createTestApp();
  cookie = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function seedProject(): Promise<string> {
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "pay", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  const project = await call("POST", "/api/v1/projects", {
    slug: "shop",
    name: "Shop",
    teamId: team.body.id,
    costCenter: "CC-1042",
    repoUrl: "https://git.example.com/acme/shop",
  });
  expect(project.status).toBe(201);
  return project.body.id;
}

function report(cluster: string, observedAt = new Date().toISOString()) {
  return {
    cluster,
    agentVersion: "v0.1.0",
    observedAt,
    environments: [
      {
        namespace: "shop-dev",
        project: "shop",
        tier: "dev",
        phase: "ready",
        urls: { web: "https://web-shop-dev.apps.example.internal/" },
        services: [
          { name: "web", image: "ghcr.io/example/web@sha256:abc", desiredReplicas: 1, readyReplicas: 1, ready: true, failed: false },
        ],
        dependencies: [{ name: "db", kind: "postgres", ready: true, message: "Cluster in healthy state" }],
      },
      { namespace: "other-dev", project: "other", tier: "dev", phase: "ready", urls: {}, services: [], dependencies: [] },
    ],
  };
}

describe("clusters and environment status", () => {
  it("registers a cluster, places an environment and shows the agent's status", async () => {
    const projectId = await seedProject();
    const created = await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" });
    expect(created.status).toBe(201);
    const token: string = created.body.token;
    expect(token).toMatch(/^lp_ca_/);
    expect(created.body.cluster).not.toHaveProperty("tokenHash");

    const listed = await call("GET", "/api/v1/clusters");
    expect(listed.body.items.map((c: { name: string }) => c.name)).toEqual(["rke2-dev"]);

    expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" })).status).toBe(204);
    expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "nope" })).status).toBe(404);

    const agent = { authorization: `Bearer ${token}` };
    const sent = await call("POST", "/api/v1/clusters/rke2-dev/status", report("rke2-dev"), agent);
    expect(sent).toEqual({
      status: 202,
      body: { stored: 1, ignored: ["other-dev"], agent: { compatibility: "supported", controlPlaneVersion: LAUNCHPAD_VERSION } },
    });
    expect((await call("GET", "/api/v1/clusters")).body.items[0]).toMatchObject({ agentVersion: "v0.1.0", agentCompatibility: "supported" });

    // An agent newer than the control plane still reports, and is told to wait for the control plane.
    const ahead = await call("POST", "/api/v1/clusters/rke2-dev/status", { ...report("rke2-dev"), agentVersion: "v99.0.0" }, agent);
    expect(ahead.body.agent.compatibility).toBe("ahead");
    expect((await call("GET", "/api/v1/clusters")).body.items[0].agentCompatibility).toBe("ahead");
    await call("POST", "/api/v1/clusters/rke2-dev/status", report("rke2-dev"), agent);

    const envs = await call("GET", `/api/v1/projects/${projectId}/environments`);
    expect(envs.status).toBe(200);
    expect(envs.body.items.map((e: { tier: string }) => e.tier)).toEqual(["dev", "test", "stage", "prod"]);
    const dev = envs.body.items[0];
    expect(dev).toMatchObject({
      namespace: "shop-dev",
      cluster: { name: "rke2-dev", baseDomain: "apps.example.internal" },
      status: {
        phase: "ready",
        stale: false,
        urls: { web: "https://web-shop-dev.apps.example.internal/" },
        services: [{ name: "web", readyReplicas: 1 }],
        dependencies: [{ name: "db", kind: "postgres", ready: true }],
      },
    });
    expect(envs.body.items[1]).toMatchObject({ tier: "test", cluster: null, status: null });
  });

  it("serves each environment's connection map from the agent's flows", async () => {
    const projectId = await seedProject();
    const token = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
    const agent = { authorization: `Bearer ${token}` };

    expect((await call("GET", `/api/v1/projects/${projectId}/environments/dev/connections`)).body).toMatchObject({ available: false, reason: "not_reporting" });
    await call("POST", "/api/v1/clusters/rke2-dev/status", report("rke2-dev"), agent);
    expect((await call("GET", `/api/v1/projects/${projectId}/environments/dev/connections`)).body).toMatchObject({ available: false, reason: "not_enabled" });

    const at = new Date().toISOString();
    const withFlows = report("rke2-dev");
    Object.assign(withFlows.environments[0]!, {
      connections: {
        source: "hubble-relay",
        coverageHours: 3,
        live: true,
        truncated: false,
        items: [
          { from: { kind: "workload", namespace: "shop-dev", name: "web" }, to: { kind: "workload", namespace: "shop-dev", name: "db" }, protocol: "TCP", port: 5432, flows: 20, dropped: 0, firstSeenAt: at, lastSeenAt: at },
          { from: { kind: "workload", namespace: "shop-dev", name: "web" }, to: { kind: "external", name: "203.0.113.9", ip: "203.0.113.9" }, protocol: "TCP", port: 22, flows: 0, dropped: 4, firstSeenAt: at, lastSeenAt: at },
        ],
      },
    });
    expect((await call("POST", "/api/v1/clusters/rke2-dev/status", withFlows, agent)).status).toBe(202);

    const map = await call("GET", `/api/v1/projects/${projectId}/environments/dev/connections`);
    expect(map.status).toBe(200);
    expect(map.body).toMatchObject({ available: true, live: true, coverageHours: 3, namespace: "shop-dev", summary: { connections: 2, external: 1, dropped: 1, flagged: 1 } });
    expect(map.body.edges.find((e: { port: number }) => e.port === 5432).traffic).toMatchObject({ type: "postgres", guessed: true });
    expect(map.body.edges.find((e: { port: number }) => e.port === 22).flags.map((f: { code: string }) => f.code)).toEqual(["denied", "remote_admin"]);

    const envs = await call("GET", `/api/v1/projects/${projectId}/environments`);
    expect(envs.body.items[0].status.connections).toEqual({ live: true, count: 2, dropped: 1 });
    expect((await call("GET", `/api/v1/projects/${projectId}/environments/nope/connections`)).status).toBe(404);
  });

  it("authenticates the agent by its own token and cluster", async () => {
    const a = await call("POST", "/api/v1/clusters", { name: "rke2-a", baseDomain: "a.example.com" });
    await call("POST", "/api/v1/clusters", { name: "rke2-b", baseDomain: "b.example.com" });
    const agent = { authorization: `Bearer ${a.body.token}` };

    expect((await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-a"), {})).status).toBe(401);
    expect((await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-a"), { cookie })).status).toBe(401);
    expect(
      (await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-a"), { authorization: "Bearer lp_ca_wrong" })).status,
    ).toBe(401);
    // A cluster cannot report for another cluster.
    expect((await call("POST", "/api/v1/clusters/rke2-b/status", report("rke2-b"), agent)).status).toBe(403);
    expect((await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-b"), agent)).status).toBe(400);
    expect((await call("POST", "/api/v1/clusters/rke2-a/status", { cluster: "rke2-a" }, agent)).status).toBe(400);

    // Rotation retires the old token.
    const rotated = await call("POST", "/api/v1/clusters/rke2-a/token");
    expect((await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-a"), agent)).status).toBe(401);
    const fresh = { authorization: `Bearer ${rotated.body.token}` };
    expect((await call("POST", "/api/v1/clusters/rke2-a/status", report("rke2-a"), fresh)).status).toBe(202);
  });

  it("limits cluster management to platform admins", async () => {
    const projectId = await seedProject();
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    expect((await call("GET", "/api/v1/clusters", undefined, { cookie: dev.cookie })).status).toBe(403);
    expect(
      (await call("POST", "/api/v1/clusters", { name: "x", baseDomain: "x.example.com" }, { cookie: dev.cookie })).status,
    ).toBe(403);
    expect((await call("GET", `/api/v1/projects/${projectId}/environments`, undefined, { cookie: dev.cookie })).status).toBe(403);
    expect((await call("GET", "/api/v1/clusters", undefined, {})).status).toBe(401);
  });

  it("validates cluster input", async () => {
    expect((await call("POST", "/api/v1/clusters", { name: "Bad Name", baseDomain: "apps.example.com" })).status).toBe(400);
    expect((await call("POST", "/api/v1/clusters", { name: "ok", baseDomain: "not a domain" })).status).toBe(400);
    await call("POST", "/api/v1/clusters", { name: "dup", baseDomain: "apps.example.com" });
    expect((await call("POST", "/api/v1/clusters", { name: "dup", baseDomain: "apps.example.com" })).status).toBe(409);
  });
});
