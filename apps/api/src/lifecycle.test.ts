import { createGatesRepository, createLifecycleRepository, createSettingsRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryGitOpsWriter } from "./deploy/gitops.js";
import { sweep } from "./lifecycle/service.js";
import { createTestApp, signInAsAdmin, type TestApp } from "./test-utils.js";

const DIGEST = "sha256:" + "a".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    ingress: { path: / }
    uses: [db]
dependencies:
  - { name: db, kind: postgres }
`;
const DAY = 86_400_000;

let t: TestApp;
let cookie: string;
let gitops: MemoryGitOpsWriter;
let projectId: string;
let agentToken: string;
const notes: string[] = [];

async function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

function deps() {
  return {
    lifecycle: createLifecycleRepository(t.conn.db),
    settings: createSettingsRepository(t.conn.db),
    gitops,
    notify: async (text: string) => void notes.push(text),
  };
}

/** Pretend the last deploy was a month ago. */
async function deployedLongAgo() {
  await t.conn.db.execute("update environment_lifecycle set last_activity_at = now() - interval '30 days'");
  await t.conn.db.execute("update projects set created_at = now() - interval '60 days'");
}

async function report(traffic: object | undefined) {
  const res = await t.app.inject({
    method: "POST",
    url: "/api/v1/clusters/rke2-dev/status",
    headers: { authorization: `Bearer ${agentToken}` },
    payload: {
      cluster: "rke2-dev",
      agentVersion: "v0.1.0",
      observedAt: new Date().toISOString(),
      environments: [{ namespace: "shop-dev", project: "shop", tier: "dev", phase: "ready", urls: {}, services: [], dependencies: [], ...(traffic ? { traffic } : {}) }],
    },
  });
  expect(res.statusCode).toBeLessThan(300);
}

beforeEach(async () => {
  notes.length = 0;
  gitops = new MemoryGitOpsWriter();
  t = await createTestApp({}, { gitops });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId: team.body.id, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  agentToken = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
  await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref: "ghcr.io/example/shop-web:1.0.0", digest: DIGEST });
  await gates.recordPromotion(actor, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
  expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC })).status).toBe(201);
});

afterEach(async () => {
  await t.close();
});

describe("auto-teardown", () => {
  it("leaves environments alone while traffic is unknown", async () => {
    await report(undefined);
    expect(await sweep(deps(), new Date(Date.now() + 60 * DAY))).toEqual([]);
    const status = await call("GET", `/api/v1/projects/${projectId}/lifecycle`);
    expect(status.body.environments.find((e: { tier: string }) => e.tier === "dev")).toMatchObject({ deployed: true, state: "active" });
  });

  it("warns, waits out the notice, then hibernates an idle environment and keeps its data", async () => {
    await deployedLongAgo();
    await report({ source: "hubble", requests24h: 0, lastRequestAt: new Date(Date.now() - 20 * DAY).toISOString() });
    // Overdue already, but nobody was warned: it gets a full warning period first.
    const first = await sweep(deps(), new Date());
    expect(first).toEqual([expect.objectContaining({ tier: "dev", action: "warned" })]);
    expect(notes[0]).toMatch(/Shop dev will be hibernated on/);
    expect(await sweep(deps(), new Date())).toEqual([]);

    // Reports are only trusted for a day, so move the notice date instead of the clock.
    await t.conn.db.execute("update environment_lifecycle set warned_for = now() - interval '1 minute'");
    const second = await sweep(deps(), new Date());
    expect(second).toEqual([expect.objectContaining({ tier: "dev", action: "hibernated" })]);
    const manifests = gitops.files.get("projects/shop/dev/manifests.yaml")!;
    expect(manifests).toContain("replicas: 0");
    expect(manifests).toContain('cnpg.io/hibernation: "on"');
    expect(manifests).not.toContain("kind: Ingress");
    expect(gitops.commits.at(-1)!.message).toMatch(/^Hibernate shop dev/);

    const status = await call("GET", `/api/v1/projects/${projectId}/lifecycle`);
    expect(status.body.environments.find((e: { tier: string }) => e.tier === "dev")).toMatchObject({ state: "hibernated" });

    // Waking restores exactly what was deployed.
    const woke = await call("POST", `/api/v1/projects/${projectId}/environments/dev/wake`);
    expect(woke.status).toBe(200);
    expect(gitops.files.get("projects/shop/dev/manifests.yaml")).toContain("kind: Ingress");
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/wake`)).status).toBe(409);

    const audit = await call("GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    const actions = audit.body.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["environment.teardown_warning", "environment.hibernate", "environment.wake"]));
  });

  it("clears a warning when traffic comes back", async () => {
    await deployedLongAgo();
    await report({ source: "traefik", requests24h: 0, lastRequestAt: new Date(Date.now() - 20 * DAY).toISOString() });
    await sweep(deps(), new Date());
    await report({ source: "traefik", requests24h: 12 });
    expect(await sweep(deps(), new Date())).toEqual([expect.objectContaining({ action: "cleared" })]);
  });

  it("requires renewal by a project maintainer when the policy asks for it", async () => {
    const policy = (await call("GET", "/api/v1/admin/lifecycle-policy")).body.policy;
    const saved = await call("PUT", "/api/v1/admin/lifecycle-policy", { ...policy, renewal: { enabled: true, everyDays: 30, tiers: ["dev", "test", "stage"] } });
    expect(saved.status).toBe(200);
    await sweep(deps(), new Date(Date.now() + 25 * DAY));
    const hibernated = await sweep(deps(), new Date(Date.now() + 40 * DAY));
    expect(hibernated).toEqual([expect.objectContaining({ action: "hibernated", reason: expect.stringContaining("renewal:") })]);

    const renewed = await call("POST", `/api/v1/projects/${projectId}/renew`, { note: "Still used by the checkout team" });
    expect(renewed.status).toBe(200);
    expect(renewed.body.woken).toEqual(["dev"]);
    expect(gitops.commits.at(-1)!.message).toMatch(/^Wake shop dev/);
    const status = await call("GET", `/api/v1/projects/${projectId}/lifecycle`);
    expect(status.body.renewal).toMatchObject({ enabled: true, everyDays: 30, last: { note: "Still used by the checkout team" } });
  });

  it("rejects invalid policies", async () => {
    const res = await call("PUT", "/api/v1/admin/lifecycle-policy", { warnDays: 0 });
    expect(res.status).toBe(400);
  });
});
