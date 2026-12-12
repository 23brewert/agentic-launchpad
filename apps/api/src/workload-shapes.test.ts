import { createDeploymentRunRepository, createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryGitOpsWriter } from "./deploy/gitops.js";
import { createTestApp, signInAsAdmin, type TestApp } from "./test-utils.js";

const D = (c: string) => "sha256:" + c.repeat(64);

let t: TestApp;
let cookie: string;
let teamId: string;
const ids: Record<string, string> = {};

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function admit(projectId: string, ref: string, digest: string) {
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref, digest });
  await gates.recordPromotion(actor, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
}

async function project(slug: string, cluster = "rke2-dev") {
  const id = (await call("POST", "/api/v1/projects", { slug, name: slug, teamId, costCenter: "CC-7", repoUrl: `https://git.example.com/acme/${slug}` })).body.id;
  await call("PUT", `/api/v1/projects/${id}/environments/dev/cluster`, { cluster });
  ids[slug] = id;
  return id;
}

beforeEach(async () => {
  t = await createTestApp({}, { gitops: new MemoryGitOpsWriter() });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  teamId = (await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id })).body.id;
  await call("POST", "/api/v1/cost-centers", { code: "CC-7", name: "Payments", ownerUnitId: dept.body.id });
  await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal", ingressClassName: "traefik" });
  await call("POST", "/api/v1/clusters", { name: "rke2-other", baseDomain: "other.example.internal" });
});

afterEach(async () => {
  await t.close();
});

describe("workload shapes", () => {
  const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    ports: [{ name: syslog, port: 5514, protocol: UDP, public: true }]
    sidecars: [{ name: proxy, image: ghcr.io/example/proxy }]
jobs:
  - { name: nightly, image: ghcr.io/example/shop-jobs, schedule: "@daily" }
`;

  it("needs every image admitted, and load balancers allowed on the cluster", async () => {
    const id = await project("shop");
    await admit(id, "ghcr.io/example/shop-api:1.0.0", D("a"));
    const missing = await call("POST", `/api/v1/projects/${id}/environments/dev/deploy`, { spec: SPEC });
    expect(missing.status).toBe(409);
    expect(missing.body).toMatchObject({ error: "images_not_admitted", services: ["api/proxy", "nightly"] });

    await admit(id, "ghcr.io/example/proxy:2.0.0", D("b"));
    await admit(id, "ghcr.io/example/shop-jobs:1.0.0", D("c"));
    const noLb = await call("POST", `/api/v1/projects/${id}/environments/dev/deploy`, { spec: SPEC });
    expect(noLb.status).toBe(422);
    expect(noLb.body.error).toBe("load_balancers_not_allowed");

    const net = await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressNamespaces: null, monitoringNamespaces: null, loadBalancers: true });
    expect(net.body.cluster.loadBalancers).toBe(true);
    const policy = await call("GET", "/api/v1/policy");
    expect(policy.body.routing.clusters.find((c: { name: string }) => c.name === "rke2-dev")).toMatchObject({ loadBalancers: true, stripPath: true });
    const ok = await call("POST", `/api/v1/projects/${id}/environments/dev/deploy`, { spec: SPEC });
    expect(ok.status).toBe(201);
    expect(ok.body.images).toMatchObject({ "api/proxy": `ghcr.io/example/proxy:2.0.0@${D("b")}`, nightly: `ghcr.io/example/shop-jobs:1.0.0@${D("c")}` });
  });

  it("uses another project's PostgreSQL only once the owner shares it, on the same cluster", async () => {
    const owner = await project("orders");
    const consumer = await project("billing");
    await admit(owner, "ghcr.io/example/orders:1.0.0", D("a"));
    await admit(consumer, "ghcr.io/example/billing:1.0.0", D("b"));
    const consumerSpec = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: billing }
services:
  - { name: web, image: ghcr.io/example/billing, port: 8080, uses: [orders] }
dependencies:
  - { name: orders, kind: postgres, from: { project: orders, dependency: orders-db } }
`;
    const ownerSpec = (share: string[]) => `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: orders }
services:
  - { name: api, image: ghcr.io/example/orders, port: 8080, uses: [orders-db] }
dependencies:
  - { name: orders-db, kind: postgres, shareWith: [${share.join(", ")}] }
`;
    const early = await call("POST", `/api/v1/projects/${consumer}/environments/dev/deploy`, { spec: consumerSpec });
    expect(early.status).toBe(409);
    expect(early.body.error).toBe("dependency_not_shared");
    expect(early.body.message).toMatch(/has not deployed dev yet/);

    expect((await call("POST", `/api/v1/projects/${owner}/environments/dev/deploy`, { spec: ownerSpec([]) })).status).toBe(201);
    await markSucceeded(owner);
    const notShared = await call("POST", `/api/v1/projects/${consumer}/environments/dev/deploy`, { spec: consumerSpec });
    expect(notShared.body.message).toMatch(/does not share "orders-db" with billing/);

    expect((await call("POST", `/api/v1/projects/${owner}/environments/dev/deploy`, { spec: ownerSpec(["billing"]) })).status).toBe(201);
    await markSucceeded(owner);
    const ok = await call("POST", `/api/v1/projects/${consumer}/environments/dev/deploy`, { spec: consumerSpec });
    expect(ok.status).toBe(201);

    await call("PUT", `/api/v1/projects/${consumer}/environments/dev/cluster`, { cluster: "rke2-other" });
    const elsewhere = await call("POST", `/api/v1/projects/${consumer}/environments/dev/deploy`, { spec: consumerSpec });
    expect(elsewhere.body.message).toMatch(/both must be on the same cluster/);
  });
});

/** Deploys finish when the agent reports the rollout; mark the newest run done instead. */
async function markSucceeded(projectId: string) {
  const runs = createDeploymentRunRepository(t.conn.db);
  const [run] = await runs.list({ projectIds: [projectId] });
  await runs.finish(run!.id, "succeeded");
}
