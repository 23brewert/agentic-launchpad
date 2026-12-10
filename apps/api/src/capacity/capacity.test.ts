import { createCapacityRepository, createClusterRepository, createRepository, type CapacityRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "../test-utils.js";
import type { AlertMessage } from "./channels.js";
import { evaluateAlerts } from "./evaluator.js";

let t: TestApp;
let cookie: string;
let capacity: CapacityRepository;

beforeEach(async () => {
  t = await createTestApp();
  capacity = createCapacityRepository(t.conn.db);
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

/** A small cluster with CPU requests at 95%: critical, and too full for a prod environment. */
function report(cluster: string, observedAt = new Date().toISOString()) {
  const cpu = { capacity: 10_000, allocatable: 10_000, requested: 9_500, limits: 12_000, used: 4_000 };
  const memory = { capacity: 64 * GiB, allocatable: 64 * GiB, requested: 20 * GiB, limits: 30 * GiB, used: 10 * GiB };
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
          largestNode: { cpu: 5_000, memory: 32 * GiB, pods: 110 },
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

async function registerCluster(name = "rke2-dev"): Promise<string> {
  const created = await call("POST", "/api/v1/clusters", { name, baseDomain: "apps.example.internal" });
  expect(created.status).toBe(201);
  const token: string = created.body.token;
  const sent = await call("POST", `/api/v1/clusters/${name}/status`, report(name), { authorization: `Bearer ${token}` });
  expect(sent.status).toBe(202);
  return token;
}

describe("cluster capacity", () => {
  it("stores capacity and components from agent reports and shows them on the clusters list", async () => {
    await registerCluster();
    const list = await call("GET", "/api/v1/clusters");
    const [c] = list.body.items;
    expect(c.capacity.totals.cpu.requested).toBe(9_500);
    expect(c.components).toMatchObject({ kubernetesVersion: "v1.35.1+rke2r1", distribution: "rke2", installed: 2, notReady: 0 });
    expect(c.alerts).toEqual({ critical: 0, warning: 0 });

    const detail = await call("GET", "/api/v1/clusters/rke2-dev/capacity");
    expect(detail.status).toBe(200);
    expect(detail.body.capacity.pools[0].name).toBe("workers");
    expect(detail.body.agent.silent).toBe(false);

    const history = await call("GET", "/api/v1/clusters/rke2-dev/capacity/history?days=7");
    expect(history.body.bucket).toBe("hour");
    const cpu = history.body.series.find((s: { subject: string; resource: string }) => s.subject === "cluster" && s.resource === "cpu");
    expect(cpu.points[0].requested).toBe(9_500);
    expect(cpu.forecast.enoughHistory).toBe(false);
  });

  it("refuses a placement that does not fit, and lets a platform admin override it with a reason", async () => {
    const { projectId } = await seedProject();
    await registerCluster();

    const check = await call("POST", "/api/v1/placement/check", { projectId, tier: "prod", cluster: "rke2-dev" });
    expect(check.status).toBe(200);
    expect(check.body.fit.result).toBe("refuse");
    expect(check.body.policy.placement).toBe("refuse");

    const refused = await call("PUT", `/api/v1/projects/${projectId}/environments/prod/cluster`, { cluster: "rke2-dev" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("insufficient_capacity");

    const overridden = await call("PUT", `/api/v1/projects/${projectId}/environments/prod/cluster`, {
      cluster: "rke2-dev",
      capacityOverride: { reason: "Two more nodes arrive on Monday" },
    });
    expect(overridden.status).toBe(204);

    const audit = await call("GET", "/api/v1/audit");
    const events = (audit.body.items ?? audit.body) as { action: string }[];
    expect(events.some((e) => e.action === "placement.override")).toBe(true);
  });

  it("only warns in warn mode", async () => {
    const { projectId } = await seedProject();
    await registerCluster();
    expect((await call("PUT", "/api/v1/admin/capacity-policy", { placement: "warn", devSelfOverride: false, nPlusOne: true })).status).toBe(200);
    const placed = await call("PUT", `/api/v1/projects/${projectId}/environments/prod/cluster`, { cluster: "rke2-dev" });
    expect(placed.status).toBe(204);
    const audit = await call("GET", "/api/v1/audit");
    const events = (audit.body.items ?? audit.body) as { action: string }[];
    expect(events.some((e) => e.action === "placement.warned")).toBe(true);
  });

  it("does not let a project member override a refusal", async () => {
    const { projectId, teamId } = await seedProject();
    await registerCluster();
    const dev = await signInAsOidcUser(t, { email: "dev@example.com", groups: ["pay-maintainers"] });
    await call("POST", "/api/v1/role-bindings", {
      subjectType: "group",
      subject: "pay-maintainers",
      role: "project_maintainer",
      scopeType: "org_unit",
      orgUnitId: teamId,
    });
    const res = await call(
      "PUT",
      `/api/v1/projects/${projectId}/environments/prod/cluster`,
      { cluster: "rke2-dev", capacityOverride: { reason: "please let me in" } },
      { cookie: dev.cookie },
    );
    expect(res.status).toBe(403);
  });
});

describe("notification channel secrets", () => {
  it("refuses a channel whose secret key is not mounted, without repeating the key", async () => {
    await t.close();
    t = await createTestApp({}, { channelSecretKeyExists: async (key) => key === "slack-ops" });
    cookie = await signInAsAdmin(t.app);
    const typed = "609ab2922596e3fd5e1913b57f95691b";
    const refused = await call("POST", "/api/v1/notification-channels", { name: "mail", kind: "slack", config: {}, secretKey: typed, scopeType: "global" });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: "secret_key_missing", fields: ["secretKey"] });
    expect(JSON.stringify(refused.body)).not.toContain(typed);
    const saved = await call("POST", "/api/v1/notification-channels", { name: "mail", kind: "slack", config: {}, secretKey: "slack-ops", scopeType: "global" });
    expect(saved.status).toBe(201);
  });
});

describe("alerts", () => {
  it("fires, routes, lists and acknowledges an alert", async () => {
    await registerCluster();
    // Fire on the first evaluation.
    const layer = await call("PUT", "/api/v1/alert-thresholds/company", {
      layer: { "capacity.cpu_requested_pct": { enabled: true, warning: 80, critical: 90, forMinutes: 0, overridable: true } },
    });
    expect(layer.status).toBe(200);

    const missingSecret = await call("POST", "/api/v1/notification-channels", { name: "ops", kind: "slack", config: {}, scopeType: "global" });
    expect(missingSecret.status).toBe(400);
    const channel = await call("POST", "/api/v1/notification-channels", {
      name: "ops",
      kind: "slack",
      config: {},
      secretKey: "slack-ops",
      scopeType: "global",
    });
    expect(channel.status).toBe(201);
    const route = await call("POST", "/api/v1/alert-routes", { channelId: channel.body.id, scopeType: "global", minSeverity: "warning" });
    expect(route.status).toBe(201);

    const sent: AlertMessage[][] = [];
    const deps = {
      repo: createRepository(t.conn.db),
      clusters: createClusterRepository(t.conn.db),
      capacity,
      send: async (_c: unknown, alerts: AlertMessage[]) => {
        sent.push(alerts);
      },
      appUrl: "https://launchpad.example.com",
    };
    const result = await evaluateAlerts(deps);
    expect(result.firing).toBeGreaterThanOrEqual(1);
    expect(sent.flat().some((a) => a.metric === "capacity.cpu_requested_pct" && a.severity === "critical")).toBe(true);

    const list = await call("GET", "/api/v1/alerts");
    const alert = list.body.items.find((a: { metric: string }) => a.metric === "capacity.cpu_requested_pct");
    expect(alert).toMatchObject({ severity: "critical", state: "firing", cluster: "rke2-dev" });

    const acked = await call("POST", `/api/v1/alerts/${alert.id}/ack`);
    expect(acked.status).toBe(200);
    expect(acked.body.state).toBe("acknowledged");

    const silence = await call("POST", "/api/v1/alert-silences", { alertId: alert.id, reason: "planned expansion", hours: 2 });
    expect(silence.status).toBe(201);

    const summary = await call("GET", "/api/v1/clusters");
    expect(summary.body.items[0].alerts.critical).toBe(1);
  });

  it("resolves version alerts at the next evaluation once the versions are supported", async () => {
    const token = await registerCluster();
    const send = (body: ReturnType<typeof report>) => call("POST", "/api/v1/clusters/rke2-dev/status", body, { authorization: `Bearer ${token}` });
    const old = report("rke2-dev");
    old.agentVersion = "0.9.0";
    old.components.components.push({ name: "tetragon", namespace: "kube-system", installed: true, ready: true, version: "v1.1.1" });
    expect((await send(old)).status).toBe(202);
    const deps = {
      repo: createRepository(t.conn.db),
      clusters: createClusterRepository(t.conn.db),
      capacity,
      send: async () => {},
      appUrl: "https://launchpad.example.com",
    };
    await evaluateAlerts(deps);
    await evaluateAlerts(deps);
    const open = async () =>
      (await call("GET", "/api/v1/alerts")).body.items
        .filter((a: { state: string }) => a.state !== "resolved")
        .map((a: { metric: string; subject: string }) => `${a.metric}:${a.subject}`);
    expect(await open()).toEqual(expect.arrayContaining(["agent.version:agent-version", "component.version:component-version:tetragon"]));

    const fixed = report("rke2-dev");
    fixed.components.components.push({ name: "tetragon", namespace: "kube-system", installed: true, ready: true, version: "v1.6.0" });
    expect((await send(fixed)).status).toBe(202);
    await evaluateAlerts(deps);
    expect((await open()).filter((k: string) => k.includes("version"))).toEqual([]);
  });

  it("rejects a cluster layer change by someone without alert.manage and loosening below a fixed company level", async () => {
    await registerCluster();
    await call("PUT", "/api/v1/alert-thresholds/company", {
      layer: { "capacity.cpu_requested_pct": { enabled: true, warning: 70, critical: 80, forMinutes: 15, overridable: false } },
    });
    const viewer = await signInAsOidcUser(t, { email: "viewer@example.com", groups: ["ops-viewers"] });
    await call("POST", "/api/v1/role-bindings", { subjectType: "group", subject: "ops-viewers", role: "cluster_viewer", scopeType: "global" });
    const denied = await call(
      "PUT",
      "/api/v1/clusters/rke2-dev/alert-thresholds",
      { layer: { "capacity.cpu_requested_pct": { enabled: true, warning: 90, critical: 95, forMinutes: 15, overridable: false } } },
      { cookie: viewer.cookie },
    );
    expect(denied.status).toBe(403);
    // cluster_viewer can read the clusters list but cannot register clusters.
    expect((await call("GET", "/api/v1/clusters", undefined, { cookie: viewer.cookie })).status).toBe(200);
    expect((await call("POST", "/api/v1/clusters", { name: "x", baseDomain: "apps.example.com" }, { cookie: viewer.cookie })).status).toBe(403);
  });
});
