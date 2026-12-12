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
      expect(item.kind).toBe("rollout");
      const done = await call("POST", `/api/v1/clusters/rke2-dev/agent/requests/${item.id}`, answer(item.request), agent);
      expect(done.status).toBe(204);
      return item.request as Record<string, unknown>;
    }
  }
  throw new Error("no request arrived");
}

describe("canary and blue-green controls", () => {
  it("asks the cluster agent to promote and abort, and audits both", async () => {
    const { projectId, agent } = await seed();
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/rollouts/web/promote`)).status).toBe(409);
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });

    const [promoted, asked] = await Promise.all([
      call("POST", `/api/v1/projects/${projectId}/environments/dev/rollouts/web/promote`),
      answerOnce(agent, () => ({ result: { done: true } })),
    ]);
    expect(asked).toEqual({ namespace: "shop-dev", service: "web", action: "promote" });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toEqual({ environment: "dev", service: "web", action: "promote", done: true });

    const [aborted] = await Promise.all([
      call("POST", `/api/v1/projects/${projectId}/environments/dev/rollouts/web/abort`),
      answerOnce(agent, () => ({ error: "rollout web not found in shop-dev" })),
    ]);
    expect(aborted.status).toBe(502);
    expect(aborted.body.message).toContain("not found");

    const audit = await call("GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    const actions = audit.body.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["rollout.promote", "rollout.abort"]));
  });

  it("rejects unknown actions and bad service names, and needs deploy rights", async () => {
    const { projectId } = await seed();
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/rollouts/web/skip`)).status).toBe(404);
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/rollouts/Web_1/abort`)).status).toBe(404);
    const viewer = await signInAsOidcUser(t, { email: "viewer@example.com" });
    const res = await t.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/environments/dev/rollouts/web/abort`, headers: { cookie: viewer.cookie } });
    expect(res.statusCode).toBe(403);
  });
});
