import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryGitOpsWriter } from "../deploy/gitops.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "../test-utils.js";

let t: TestApp;
let cookie: string;

beforeEach(async () => {
  t = await createTestApp({}, { gitops: new MemoryGitOpsWriter() });
  cookie = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

async function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function seedProject(): Promise<{ projectId: string; teamId: string }> {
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
  return { projectId: project.body.id, teamId: team.body.id };
}

const GiB = 1024 ** 3;

/** A cluster with CPU requests at cpuRequested of 40 cores. */
function report(cluster: string, cpuRequested = 1_000, observedAt = new Date().toISOString()) {
  const cpu = { capacity: 40_000, allocatable: 40_000, requested: cpuRequested, limits: 12_000, used: 4_000 };
  const memory = { capacity: 256 * GiB, allocatable: 256 * GiB, requested: 20 * GiB, limits: 30 * GiB, used: 10 * GiB };
  const pods = { capacity: 330, allocatable: 330, requested: 40, limits: 0 };
  return {
    cluster,
    agentVersion: "v0.1.0",
    observedAt,
    environments: [],
    capacity: {
      observedAt,
      source: "metrics-server",
      poolLabel: "node.kubernetes.io/pool",
      totals: { cpu, memory, pods },
      nodes: [],
      pools: [
        {
          name: "workers",
          nodes: 2,
          readyNodes: 2,
          cordonedNodes: 0,
          resources: { cpu, memory, pods },
          largestNode: { cpu: 10_000, memory: 64 * GiB, pods: 110 },
        },
      ],
      storageClasses: [],
      quota: [],
      pending: { total: 0, byReason: {}, byNamespace: {} },
    },
    components: {
      observedAt,
      kubernetesVersion: "v1.35.1+rke2r1",
      distribution: "rke2",
      components: [
        { name: "fleet-agent", namespace: "cattle-fleet-system", installed: true, ready: true, version: "v0.14.1" },
        { name: "metrics-server", namespace: "kube-system", installed: true, ready: true, version: "v0.8.0" },
      ],
    },
  };
}

async function registerCluster(name: string, cpuRequested = 1_000): Promise<string> {
  const created = await call("POST", "/api/v1/clusters", { name, baseDomain: "apps.example.internal" });
  expect(created.status).toBe(201);
  const token: string = created.body.token;
  expect((await call("POST", `/api/v1/clusters/${name}/status`, report(name, cpuRequested), { authorization: `Bearer ${token}` })).status).toBe(202);
  return token;
}

const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    replicas: 2
    resources: { cpu: 500m, memory: 512Mi }
placement:
  requires: [region-eu]
`;

describe("cost-aware placement", () => {
  it("prices every cluster at its own rates and recommends the cheapest one with room and the traits", async () => {
    const { projectId } = await seedProject();
    await registerCluster("onprem-a");
    await registerCluster("cloud-b");
    await registerCluster("cloud-full", 39_000);

    expect((await call("PUT", "/api/v1/clusters/cloud-b/placement", { costRates: { cpuCoreHour: 0.01, memoryGiBHour: 0.001, storageGiBMonth: 0.02 }, traits: ["region-eu", "gpu", "region-eu"] })).body.cluster).toMatchObject({ traits: ["gpu", "region-eu"] });
    await call("PUT", "/api/v1/clusters/cloud-full/placement", { costRates: { cpuCoreHour: 0.001, memoryGiBHour: 0.0001, storageGiBMonth: 0.01 }, traits: ["region-eu"] });
    await call("PUT", "/api/v1/clusters/onprem-a/placement", { traits: ["region-us"] });
    expect((await call("PUT", "/api/v1/clusters/onprem-a/placement", { traits: ["EU West"] })).status).toBe(400);

    const all = await call("POST", "/api/v1/placement/check", { projectId, tier: "dev" });
    expect(all.status).toBe(200);
    // cloud-b is cheaper than the company default prices onprem-a uses; cloud-full is cheapest but has no room.
    expect(all.body.recommended).toBe("cloud-b");
    const byName = Object.fromEntries(all.body.fits.map((f: { cluster: string }) => [f.cluster, f]));
    expect(byName["cloud-b"]).toMatchObject({ clusterRates: true, traits: ["gpu", "region-eu"], missingTraits: [] });
    expect(byName["onprem-a"].clusterRates).toBe(false);
    expect(byName["cloud-b"].monthlyCost).toBeLessThan(byName["onprem-a"].monthlyCost);
    expect(byName["cloud-full"].result).not.toBe("fits");

    // The spec's placement.requires leaves out the cluster without region-eu.
    const eu = await call("POST", "/api/v1/placement/check", { projectId, tier: "dev", spec: SPEC });
    expect(eu.body).toMatchObject({ recommended: "cloud-b", requires: ["region-eu"] });
    expect(eu.body.fits.at(-1)).toMatchObject({ cluster: "onprem-a", missingTraits: ["region-eu"] });

    // Checking the more expensive cluster names the cheaper one.
    const here = await call("POST", "/api/v1/placement/check", { projectId, tier: "dev", cluster: "onprem-a" });
    expect(here.body.cheaper).toMatchObject({ cluster: "cloud-b" });

    const audit = await call("GET", "/api/v1/audit?action=cluster.placement.update");
    expect(JSON.stringify(audit.body)).toContain("cloud-b");
  });

  it("refuses to deploy an app to a cluster without the traits it requires", async () => {
    const { projectId } = await seedProject();
    await registerCluster("onprem-a");
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "onprem-a" });
    const refused = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "cluster_traits_missing", missingTraits: ["region-eu"], cluster: "onprem-a" });
  });

  it("lets only platform admins set cluster prices and traits", async () => {
    await registerCluster("onprem-a");
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    const res = await t.app.inject({ method: "PUT", url: "/api/v1/clusters/onprem-a/placement", payload: { traits: ["gpu"] }, headers: { cookie: dev.cookie } });
    expect(res.statusCode).toBe(403);
  });
});
