import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "../test-utils.js";
import { MemoryGitOpsWriter } from "./gitops.js";

const D1 = "sha256:" + "1".repeat(64);
const D2 = "sha256:" + "2".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
`;

let t: TestApp;
let cookie: string;
let projectId: string;
let agent: Record<string, string>;
let gitops: MemoryGitOpsWriter;

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function admit(digest: string, version: string) {
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref: `ghcr.io/example/shop-api:${version}`, digest });
  await gates.recordPromotion(actor, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
}

/** What the cluster agent reports for shop-dev. */
async function report(digest: string, ready: boolean, failed = false, extra: Record<string, unknown> = {}) {
  const res = await call(
    "POST",
    "/api/v1/clusters/rke2-dev/status",
    {
      cluster: "rke2-dev",
      agentVersion: "0.1.0",
      observedAt: new Date().toISOString(),
      environments: [
        {
          namespace: "shop-dev",
          project: "shop",
          tier: "dev",
          phase: ready ? "ready" : "progressing",
          urls: {},
          services: [
            {
              name: "api",
              image: `ghcr.io/example/shop-api@${digest}`,
              desiredReplicas: 1,
              readyReplicas: ready ? 1 : 0,
              ready,
              failed,
              ...(failed ? { message: "CrashLoopBackOff" } : {}),
              ...extra,
            },
          ],
          dependencies: [],
        },
      ],
    },
    agent,
  );
  expect(res.status).toBe(202);
}

const stepStates = (run: { steps: { name: string; state: string }[] }) => Object.fromEntries(run.steps.map((s) => [s.name, s.state]));

beforeEach(async () => {
  gitops = new MemoryGitOpsWriter();
  t = await createTestApp({}, { gitops });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "pay", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1", name: "Pay", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId: team.body.id, costCenter: "CC-1", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  const token = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
  agent = { authorization: `Bearer ${token}` };
  await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
});

afterEach(async () => {
  await t.close();
});

describe("operator check", () => {
  it("refuses a deploy whose operators the cluster lacks, with the install commands", async () => {
    await admit(D1, "1.0.0");
    const withRedis = `${SPEC}dependencies:\n  - { name: cache, kind: redis }\n`;
    const components = (apis: string[]) =>
      call(
        "POST",
        "/api/v1/clusters/rke2-dev/status",
        {
          cluster: "rke2-dev",
          agentVersion: "0.1.0",
          observedAt: new Date().toISOString(),
          environments: [],
          components: { observedAt: new Date().toISOString(), kubernetesVersion: "v1.35.1+rke2r1", distribution: "rke2", components: [], apis },
        },
        agent,
      );
    expect((await components(["v1", "apps/v1", "networking.k8s.io/v1", "policy/v1"])).status).toBe(202);
    const refused = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: withRedis });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "operators_missing", cluster: "rke2-dev", missing: [{ apiVersion: "redis.redis.opstreelabs.in/v1beta2", operator: "Redis Operator (OT-Container-Kit)" }] });
    expect(refused.body.missing[0].install).toContain("helm upgrade --install redis-operator");
    const detail = await call("GET", "/api/v1/clusters/rke2-dev/capacity");
    expect(detail.status).toBe(200);
    expect(detail.body.operators.find((o: { name: string }) => o.name === "CloudNativePG").installed).toBe(false);

    await components(["v1", "apps/v1", "networking.k8s.io/v1", "policy/v1", "redis.redis.opstreelabs.in/v1beta2"]);
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: withRedis })).status).toBe(201);
  });
});

describe("ingress class check", () => {
  it("refuses an exposed app on a cluster without the class it renders, until an admin picks one it has", async () => {
    await admit(D1, "1.0.0");
    const exposed = `${SPEC}    ingress: { path: / }\n`;
    const status = {
      cluster: "rke2-dev",
      agentVersion: "0.1.0",
      observedAt: new Date().toISOString(),
      environments: [],
      components: {
        observedAt: new Date().toISOString(),
        kubernetesVersion: "v1.35.1+rke2r1",
        distribution: "rke2",
        components: [],
        apis: ["v1", "apps/v1", "networking.k8s.io/v1", "policy/v1"],
        ingressClasses: [{ name: "nginx", controller: "k8s.io/ingress-nginx" }],
      },
    };
    expect((await call("POST", "/api/v1/clusters/rke2-dev/status", status, agent)).status).toBe(202);
    expect((await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressClassName: "traefik" })).status).toBe(200);
    const refused = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: exposed });
    expect(refused).toMatchObject({ status: 409, body: { error: "ingress_class_missing", ingressClass: "traefik", available: [{ name: "nginx" }] } });
    expect((await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressClassName: "nginx" })).body.cluster.ingressClassName).toBe("nginx");
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: exposed })).status).toBe(201);
    // Leaving the class out of a later save keeps it.
    expect((await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressNamespaces: ["traefik"] })).body.cluster.ingressClassName).toBe("nginx");
  });
});

describe("cluster network settings", () => {
  it("lets each environment's policies in from the cluster's ingress and monitoring namespaces", async () => {
    await admit(D1, "1.0.0");
    const exposed = `${SPEC}    ingress: { path: / }\n`;
    expect((await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressNamespaces: ["Traefik"] })).status).toBe(400);
    const saved = await call("PUT", "/api/v1/clusters/rke2-dev/network", { ingressNamespaces: ["traefik"], monitoringNamespaces: ["cattle-monitoring-system"] });
    expect(saved).toMatchObject({ status: 200, body: { cluster: { ingressNamespaces: ["traefik"], monitoringNamespaces: ["cattle-monitoring-system"] } } });
    expect((await call("PUT", "/api/v1/clusters/nope/network", { ingressNamespaces: ["traefik"] })).status).toBe(404);

    const deployed = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: exposed });
    expect(deployed.status).toBe(201);
    const bundle = [...gitops.files.entries()].filter(([path]) => path.startsWith("projects/shop/dev")).map(([, content]) => content).join("\n");
    expect(bundle).toMatch(/name: allow-ingress-controller[\s\S]*kubernetes.io\/metadata.name: traefik/);
    expect(bundle).toMatch(/name: allow-monitoring[\s\S]*kubernetes.io\/metadata.name: cattle-monitoring-system/);

    const audit = await call("GET", "/api/v1/audit?action=cluster.network.update");
    expect(JSON.stringify(audit.body)).toContain("cluster.network.update");
  });
});

describe("cluster HTTPS settings", () => {
  it("renders the cluster's issuer on every ingress, or plain HTTP when turned off", async () => {
    await admit(D1, "1.0.0");
    const exposed = `${SPEC}    ingress: { path: / }\n`;
    const listed = async () => (await call("GET", "/api/v1/clusters")).body.items.find((c: { name: string }) => c.name === "rke2-dev");
    expect((await listed()).effectiveTls).toEqual({ enabled: false, source: "none" });

    expect((await call("PUT", "/api/v1/clusters/rke2-dev/tls", { mode: "on", issuer: "Vault Issuer" })).status).toBe(400);
    const saved = await call("PUT", "/api/v1/clusters/rke2-dev/tls", { mode: "on", issuer: "vault-issuer" });
    expect(saved).toMatchObject({ status: 200, body: { cluster: { tls: { mode: "on", issuer: "vault-issuer", issuerKind: "ClusterIssuer", redirect: true } } } });
    expect((await listed()).effectiveTls).toEqual({ enabled: true, source: "cluster", issuer: "vault-issuer", issuerKind: "ClusterIssuer", redirect: true });

    const deployed = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: exposed });
    expect(deployed.status).toBe(201);
    expect(deployed.body.urls.api).toMatch(/^https:\/\//);
    const bundle = () => [...gitops.files.entries()].filter(([path]) => path.startsWith("projects/shop/dev")).map(([, content]) => content).join("\n");
    expect(bundle()).toContain("cert-manager.io/cluster-issuer: vault-issuer");
    expect(bundle()).toContain("secretName: api-tls");

    expect((await call("PUT", "/api/v1/clusters/rke2-dev/tls", { mode: "off" })).status).toBe(200);
    expect((await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: exposed })).body.urls.api).toMatch(/^http:\/\//);
    expect(bundle()).not.toContain("cert-manager.io");

    expect((await call("PUT", "/api/v1/clusters/rke2-dev/tls")).body.cluster.tls).toBeNull();
    const audit = await call("GET", "/api/v1/audit?action=cluster.tls.update");
    expect(JSON.stringify(audit.body)).toContain("cluster.tls.update");
  });
});

describe("deployment runs", () => {
  it("records each step and follows the rollout from the agent's reports", async () => {
    await admit(D1, "1.0.0");
    const deployed = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(deployed.status).toBe(201);
    const runId = deployed.body.runId;

    let run = (await call("GET", `/api/v1/deployments/${runId}`)).body;
    expect(run).toMatchObject({ state: "rolling_out", environment: "dev", cluster: "rke2-dev", namespace: "shop-dev", spec: SPEC });
    expect(stepStates(run)).toMatchObject({ validate: "done", inputs: "done", approval: "skipped", images: "done", render: "done", capacity: "done", commit: "done", sync: "running", rollout: "pending" });
    expect(deployed.body.applied).toBe("pending");
    const envs = async () => (await call("GET", `/api/v1/projects/${projectId}/environments`)).body.items.find((e: { name: string }) => e.name === "dev");
    expect((await envs()).gitops).toMatchObject({ gitRepo: "shop-dev", state: "unknown", commit: deployed.body.commit.sha });

    await report(D1, false, true);
    run = (await call("GET", `/api/v1/deployments/${runId}`)).body;
    expect(stepStates(run)).toMatchObject({ sync: "done", rollout: "running" });
    expect(run.steps.find((s: { name: string }) => s.name === "rollout").message).toContain("CrashLoopBackOff");

    await report(D1, true);
    run = (await call("GET", `/api/v1/deployments/${runId}`)).body;
    expect(run.state).toBe("succeeded");
    expect(stepStates(run).rollout).toBe("done");
    expect((await envs()).gitops.state).toBe("synced");

    // Deploying again changes nothing in Git; the answer says so.
    const again = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(again.body).toMatchObject({ unchanged: true, note: expect.stringContaining("Fleet tab") });
  });

  it("finishes when a canary waits for a person, and fails when it is aborted", async () => {
    await admit(D1, "1.0.0");
    const canary = { strategy: "canary", phase: "Paused", step: 1, steps: 4, weight: 20, paused: true, aborted: false };
    const first = (await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC })).body.runId;
    await report(D1, false, false, { rollout: canary });
    let run = (await call("GET", `/api/v1/deployments/${first}`)).body;
    expect(run.state).toBe("succeeded");
    expect(run.steps.find((s: { name: string }) => s.name === "rollout").message).toContain("api canary at 20%, waiting to be promoted");
    const envs = (await call("GET", `/api/v1/projects/${projectId}/environments`)).body.items;
    expect(envs.find((e: { name: string }) => e.name === "dev").status.services[0].rollout).toMatchObject({ weight: 20, paused: true });

    await admit(D2, "1.1.0");
    const second = (await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC })).body.runId;
    await report(D2, false, false, { rollout: { ...canary, phase: "Progressing", paused: false } });
    await report(D2, false, true, { rollout: { ...canary, phase: "Degraded", paused: false, aborted: true } });
    run = (await call("GET", `/api/v1/deployments/${second}`)).body;
    expect(run.state).toBe("failed");
    expect(run.error).toContain("release aborted");
  });

  it("marks a failed deploy and lets it be retried", async () => {
    const failed = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(failed.status).toBe(409);
    const [run] = (await call("GET", `/api/v1/deployments?projectId=${projectId}`)).body.items;
    expect(run).toMatchObject({ state: "failed", error: expect.stringContaining("no image admitted") });
    expect(stepStates(run)).toMatchObject({ images: "failed", render: "skipped", commit: "skipped" });

    await admit(D1, "1.0.0");
    const retried = await call("POST", `/api/v1/deployments/${run.id}/retry`);
    expect(retried.status).toBe(201);
    const retry = (await call("GET", `/api/v1/deployments/${retried.body.runId}`)).body;
    expect(retry).toMatchObject({ kind: "retry", sourceRunId: run.id, state: "rolling_out" });
  });

  it("aborts a rollout and rolls back to the last good run", async () => {
    await admit(D1, "1.0.0");
    const first = (await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC })).body;
    await report(D1, true);
    await admit(D2, "1.1.0");
    const second = (await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC })).body;
    expect(second.images.api).toContain(D2);

    const active = (await call("GET", "/api/v1/deployments?active=true")).body.items;
    expect(active.map((r: { id: string }) => r.id)).toEqual([second.runId]);
    expect(active[0].project).toMatchObject({ slug: "shop" });

    const aborted = await call("POST", `/api/v1/deployments/${second.runId}/abort`, { reason: "bad release" });
    expect(aborted.status).toBe(201);
    expect(aborted.body.images.api).toContain(D1);
    const rollback = (await call("GET", `/api/v1/deployments/${aborted.body.runId}`)).body;
    expect(rollback).toMatchObject({ kind: "rollback", sourceRunId: first.runId, state: "rolling_out" });
    expect((await call("GET", `/api/v1/deployments/${second.runId}`)).body).toMatchObject({ state: "aborted", error: "bad release" });
    expect((await call("POST", `/api/v1/deployments/${second.runId}/abort`, {})).status).toBe(409);
  });

  it("shows people only the runs of projects they can read", async () => {
    await admit(D1, "1.0.0");
    await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    const outsider = await signInAsOidcUser(t, { email: "outsider@example.com" });
    const res = await t.app.inject({ method: "GET", url: "/api/v1/deployments", headers: { cookie: outsider.cookie } });
    expect(res.json().items).toEqual([]);
  });
});
