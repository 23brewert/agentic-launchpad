import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let cookie: string;

beforeEach(async () => {
  t = await createTestApp();
  cookie = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

type Method = "GET" | "POST" | "PUT";
async function call(method: Method, url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function seed() {
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "pay", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1", name: "Payments", ownerUnitId: dept.body.id });
  const project = await call("POST", "/api/v1/projects", {
    slug: "shop",
    name: "Shop",
    teamId: team.body.id,
    costCenter: "CC-1",
    repoUrl: "https://git.example.com/acme/shop",
  });
  const token: string = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
  return { projectId: project.body.id as string, agent: { authorization: `Bearer ${token}` } };
}

/** Plays the cluster agent: waits for one request and answers it. */
async function answerOnce(agent: Record<string, string>, answer: (request: Record<string, unknown>) => object) {
  for (let i = 0; i < 40; i++) {
    const work = await call("GET", "/api/v1/clusters/rke2-dev/agent/requests?wait=1", undefined, agent);
    expect(work.status).toBe(200);
    const item = work.body.items[0];
    if (item) {
      expect(item.kind).toBe("logs");
      const done = await call("POST", `/api/v1/clusters/rke2-dev/agent/requests/${item.id}`, answer(item.request), agent);
      expect(done.status).toBe(204);
      return item.request as Record<string, unknown>;
    }
  }
  throw new Error("no request arrived");
}

describe("pod logs", () => {
  it("asks the cluster agent for logs and returns what it read", async () => {
    const { projectId, agent } = await seed();
    expect((await call("GET", `/api/v1/projects/${projectId}/environments/dev/logs`)).status).toBe(409);
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });

    const [logs, asked] = await Promise.all([
      call("GET", `/api/v1/projects/${projectId}/environments/dev/logs?service=api&tailLines=50&previous=true`),
      answerOnce(agent, (request) => ({
        result: {
          namespace: request.namespace,
          collectedAt: new Date().toISOString(),
          pods: [
            {
              name: "api-7d9c-x2",
              phase: "Running",
              service: "api",
              containers: [{ name: "api", restarts: 3, lastTermination: "OOMKilled", lines: [{ time: "2026-12-10T00:00:00Z", text: "listening on 8080" }] }],
            },
          ],
          events: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container", object: "Pod/api-7d9c-x2", count: 4 }],
        },
      })),
    ]);
    expect(asked).toEqual({ namespace: "shop-dev", service: "api", tailLines: 50, previous: true });
    expect(logs.status).toBe(200);
    expect(logs.body).toMatchObject({
      environment: "dev",
      cluster: "rke2-dev",
      pods: [{ name: "api-7d9c-x2", containers: [{ restarts: 3, lastTermination: "OOMKilled", lines: [{ text: "listening on 8080" }] }] }],
      events: [{ reason: "BackOff" }],
    });

    const audit = await call("GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    expect(audit.body.items.some((e: { action: string; detail: { service?: string } }) => e.action === "logs.read" && e.detail.service === "api")).toBe(true);
  });

  it("passes on the agent's error", async () => {
    const { projectId, agent } = await seed();
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
    const [logs] = await Promise.all([
      call("GET", `/api/v1/projects/${projectId}/environments/dev/logs`),
      answerOnce(agent, () => ({ error: "namespace shop-dev is not managed by Launchpad" })),
    ]);
    expect(logs.status).toBe(502);
    expect(logs.body.message).toContain("not managed by Launchpad");
  });

  it("serves work only to the cluster's own agent, and logs only to roles that may read them", async () => {
    const { projectId } = await seed();
    expect((await call("GET", "/api/v1/clusters/rke2-dev/agent/requests", undefined, {})).status).toBe(401);
    const other = (await call("POST", "/api/v1/clusters", { name: "rke2-b", baseDomain: "b.example.internal" })).body.token;
    expect((await call("GET", "/api/v1/clusters/rke2-dev/agent/requests", undefined, { authorization: `Bearer ${other}` })).status).toBe(403);

    const viewer = await signInAsOidcUser(t, { email: "viewer@example.com" });
    const res = await t.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/environments/dev/logs`, headers: { cookie: viewer.cookie } });
    expect(res.statusCode).toBe(403);
  });
});
