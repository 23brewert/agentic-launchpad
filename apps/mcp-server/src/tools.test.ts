import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { ApiClient, ApiResult } from "./api-client.js";
import { createMcpServer } from "./server.js";

const TEAM = "6f1c1c55-1c6b-4c39-9d3e-0f0d2a2b8a11";

function fakeApi(routes: Record<string, ApiResult>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const api: ApiClient = {
    get: async (path) => {
      calls.push({ method: "GET", path });
      return routes[`GET ${path}`] ?? { status: 404, body: { error: "not_found" } };
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body });
      return routes[`POST ${path}`] ?? { status: 404, body: { error: "not_found" } };
    },
    put: async (path, body) => {
      calls.push({ method: "PUT", path, body });
      return routes[`PUT ${path}`] ?? { status: 404, body: { error: "not_found" } };
    },
  };
  return { api, calls };
}

async function connect(api: ApiClient) {
  const server = createMcpServer([], api);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const text = (result: unknown) => ((result as { content: Array<{ text: string }> }).content)[0]!.text;

describe("project tools", () => {
  it("advertises the project tools and workflow instructions", async () => {
    const client = await connect(fakeApi({}).api);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["whoami", "list_org_units", "list_cost_centers", "list_projects", "get_project", "create_project", "create_org_unit", "create_cost_center", "get_policy", "get_service_catalog", "validate_config", "check_compliance", "register_image", "list_images", "get_image", "get_gate_status", "promote", "get_environments", "deploy", "get_costs", "get_budget_status", "get_renovate_config", "get_lifecycle", "renew_project", "wake_environment", "list_secret_stores", "get_connections", "get_cluster_headroom", "check_placement", "list_alerts", "get_cluster_health", "list_company_environments", "add_environment", "check_repo_access", "estimate_cost", "place_environment", "control_rollout"]),
    );
    expect(client.getInstructions()).toContain("any language or runtime");
  });

  it("filters org units by kind", async () => {
    const { api } = fakeApi({
      "GET /api/v1/org-units": {
        status: 200,
        body: { items: [{ id: "c", kind: "company" }, { id: TEAM, kind: "team" }] },
      },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "list_org_units", arguments: { kind: "team" } });
    expect(JSON.parse(text(result))).toEqual([{ id: TEAM, kind: "team" }]);
  });

  it("creates a project through the API with the given fields", async () => {
    const input = {
      slug: "orders-api",
      name: "Orders API",
      teamId: TEAM,
      costCenter: "CC-1042",
      repoUrl: "https://github.com/example/orders-api",
    };
    const { api, calls } = fakeApi({ "POST /api/v1/projects": { status: 201, body: { id: "p1", ...input } } });
    const client = await connect(api);
    const result = await client.callTool({ name: "create_project", arguments: input });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ method: "POST", path: "/api/v1/projects", body: input }]);
  });

  it("lets an org admin set up a team and cost center on a new install", async () => {
    const unit = { kind: "team", slug: "payments", name: "Payments", parentId: TEAM };
    const cc = { code: "CC-1042", name: "Payments", ownerUnitId: TEAM };
    const { api, calls } = fakeApi({
      "POST /api/v1/org-units": { status: 201, body: { id: "u1", ...unit } },
      "POST /api/v1/cost-centers": { status: 201, body: { id: "c1", ...cc } },
    });
    const client = await connect(api);
    expect((await client.callTool({ name: "create_org_unit", arguments: unit })).isError).toBeFalsy();
    expect((await client.callTool({ name: "create_cost_center", arguments: cc })).isError).toBeFalsy();
    expect(calls).toEqual([
      { method: "POST", path: "/api/v1/org-units", body: unit },
      { method: "POST", path: "/api/v1/cost-centers", body: cc },
    ]);
  });

  it("sends files to the compliance check and merges project thresholds into policy", async () => {
    const files = { Dockerfile: "FROM python:3.14-slim\n", "launchpad.yaml": "kind: App\n" };
    const { api, calls } = fakeApi({
      "POST /api/v1/compliance/check": { status: 200, body: { compliant: false, findings: [] } },
      "GET /api/v1/policy": { status: 200, body: { rules: [] } },
      [`GET /api/v1/projects/${TEAM}/thresholds`]: { status: 200, body: { prod: {} } },
    });
    const client = await connect(api);
    expect((await client.callTool({ name: "check_compliance", arguments: { files } })).isError).toBeFalsy();
    const policy = await client.callTool({ name: "get_policy", arguments: { projectId: TEAM } });
    expect(JSON.parse(text(policy))).toEqual({ rules: [], thresholds: { prod: {} } });
    expect(calls[0]).toEqual({ method: "POST", path: "/api/v1/compliance/check", body: { files } });
  });

  it("returns failing gate checks so the agent can fix them", async () => {
    const IMAGE = "22222222-2222-4222-8222-222222222222";
    const blocking = [{ id: "security.signature_required", status: "fail", message: "signature not verified" }];
    const { api, calls } = fakeApi({
      [`POST /api/v1/projects/${TEAM}/promotions`]: {
        status: 409,
        body: { error: "gate_failed", message: "promotion to dev blocked by 1 failing check(s)", blocking },
      },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "promote", arguments: { projectId: TEAM, imageId: IMAGE, to: "dev" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("blocked by 1 failing check");
    expect(text(result)).toContain("security.signature_required");
    expect(calls).toEqual([{ method: "POST", path: `/api/v1/projects/${TEAM}/promotions`, body: { imageId: IMAGE, to: "dev" } }]);
  });

  it("deploys launchpad.yaml to one environment", async () => {
    const { api, calls } = fakeApi({
      [`POST /api/v1/projects/${TEAM}/environments/dev/deploy`]: { status: 201, body: { commit: "abc" } },
    });
    const client = await connect(api);
    const spec = "apiVersion: launchpad/v1alpha1\n";
    expect((await client.callTool({ name: "deploy", arguments: { projectId: TEAM, tier: "dev", spec } })).isError).toBeFalsy();
    expect(calls[0]).toEqual({ method: "POST", path: `/api/v1/projects/${TEAM}/environments/dev/deploy`, body: { spec } });
  });

  it("returns traffic and runtime findings with each environment", async () => {
    const projectId = "0d6c2b8e-5f41-4a8e-9d7b-2a4f7c1e9b10";
    const stage = {
      tier: "stage",
      namespace: "shop-stage",
      cluster: { name: "rke2-stage", baseDomain: "apps.example.internal" },
      status: {
        phase: "ready",
        stale: false,
        traffic: { source: "hubble", requests24h: 12 },
        runtime: { windowHours: 24, findings: { source: "tetragon", coverageHours: 24, critical: 0, high: 1, medium: 0, low: 0, rules: [{ policy: "launchpad-shell-exec", severity: "high", count: 1 }] } },
      },
    };
    const { api } = fakeApi({ [`GET /api/v1/projects/${projectId}/environments`]: { status: 200, body: { items: [stage] } } });
    const client = await connect(api);
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "get_environments")?.description).toContain("runtime_soak_hours");
    const result = await client.callTool({ name: "get_environments", arguments: { projectId } });
    const body = JSON.parse(text(result));
    expect(body.items[0].status.runtime.findings.rules[0].policy).toBe("launchpad-shell-exec");
    expect(body.items[0].status.traffic.requests24h).toBe(12);
  });

  it("explains a permission denial instead of failing silently", async () => {
    const { api } = fakeApi({ "POST /api/v1/projects": { status: 403, body: { error: "forbidden", action: "project.create" } } });
    const client = await connect(api);
    const result = await client.callTool({
      name: "create_project",
      arguments: { slug: "x-api", name: "X", teamId: TEAM, costCenter: "CC", repoUrl: "https://github.com/example/x" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("project.create");
  });

  it("rejects invalid input before calling the API", async () => {
    const { api, calls } = fakeApi({});
    const client = await connect(api);
    const result = await client.callTool({
      name: "create_project",
      arguments: { slug: "Bad Slug", name: "X", teamId: "nope", costCenter: "CC", repoUrl: "not a url" },
    });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("reads spend and budget status for a project", async () => {
    const costs = {
      month: "2026-11",
      currency: "USD",
      spent: 100,
      forecast: 300,
      byTier: { prod: 100 },
      daily: [],
      overBudget: true,
      atRisk: false,
      budgets: [{ scopeType: "project", state: "over", percentUsed: 111.1 }],
    };
    const { api, calls } = fakeApi({
      [`GET /api/v1/projects/${TEAM}/costs`]: { status: 200, body: costs },
      [`GET /api/v1/projects/${TEAM}/costs?month=2026-10`]: { status: 200, body: costs },
      "GET /api/v1/costs/summary": { status: 200, body: { units: [] } },
    });
    const client = await connect(api);
    const status = await client.callTool({ name: "get_budget_status", arguments: { projectId: TEAM } });
    expect(JSON.parse(text(status))).toEqual({
      month: "2026-11",
      currency: "USD",
      spent: 100,
      forecast: 300,
      overBudget: true,
      atRisk: false,
      budgets: costs.budgets,
    });
    expect((await client.callTool({ name: "get_costs", arguments: { projectId: TEAM, month: "2026-10" } })).isError).toBeFalsy();
    expect((await client.callTool({ name: "get_costs", arguments: {} })).isError).toBeFalsy();
    expect(calls.map((c) => c.path)).toEqual([
      `/api/v1/projects/${TEAM}/costs`,
      `/api/v1/projects/${TEAM}/costs?month=2026-10`,
      "/api/v1/costs/summary",
    ]);
  });
});

describe("upgrade policy tools", () => {
  const PROJECT = "7a2b3c4d-1111-4c39-9d3e-0f0d2a2b8a11";

  it("returns the rendered renovate.json for the agent to write", async () => {
    const body = {
      path: "renovate.json",
      content: '{\n  "extends": ["config:best-practices"]\n}\n',
      config: { extends: ["config:best-practices"] },
      requiredStatusChecks: [{ key: "ci", description: "CI passes" }],
      policy: { autoMerge: "security_patches" },
      violations: [],
    };
    const { api, calls } = fakeApi({ [`GET /api/v1/projects/${PROJECT}/renovate-config`]: { status: 200, body } });
    const client = await connect(api);
    const result = await client.callTool({ name: "get_renovate_config", arguments: { projectId: PROJECT } });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(text(result));
    expect(parsed).toMatchObject({ path: "renovate.json", content: body.content, requiredStatusChecks: body.requiredStatusChecks });
    expect(parsed.config).toBeUndefined();
    expect(calls).toEqual([{ method: "GET", path: `/api/v1/projects/${PROJECT}/renovate-config` }]);
  });

  it("passes the project to check_compliance so renovate.json is checked", async () => {
    const report = { compliant: false, errors: 1, warnings: 0, findings: [{ rule: "deps.renovate_present" }], baseImages: [] };
    const { api, calls } = fakeApi({ "POST /api/v1/compliance/check": { status: 200, body: report } });
    const client = await connect(api);
    const files = { Dockerfile: "FROM scratch" };
    await client.callTool({ name: "check_compliance", arguments: { files, projectId: PROJECT } });
    await client.callTool({ name: "check_compliance", arguments: { files } });
    expect(calls.map((c) => c.body)).toEqual([{ files, projectId: PROJECT }, { files }]);
  });

  it("reads auto-teardown status, renews and wakes through the API", async () => {
    const { api, calls } = fakeApi({
      [`GET /api/v1/projects/${PROJECT}/lifecycle`]: { status: 200, body: { renewal: { enabled: true }, environments: [] } },
      [`POST /api/v1/projects/${PROJECT}/renew`]: { status: 200, body: { woken: ["dev"] } },
      [`POST /api/v1/projects/${PROJECT}/environments/dev/wake`]: { status: 409, body: { error: "not_hibernated", message: "dev is not hibernated" } },
    });
    const client = await connect(api);
    expect((await client.callTool({ name: "get_lifecycle", arguments: { projectId: PROJECT } })).isError).toBeFalsy();
    expect(JSON.parse(text(await client.callTool({ name: "renew_project", arguments: { projectId: PROJECT, note: "still used" } })))).toEqual({ woken: ["dev"] });
    const woke = await client.callTool({ name: "wake_environment", arguments: { projectId: PROJECT, tier: "dev" } });
    expect(woke.isError).toBe(true);
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["GET", `/api/v1/projects/${PROJECT}/lifecycle`, undefined],
      ["POST", `/api/v1/projects/${PROJECT}/renew`, { note: "still used" }],
      ["POST", `/api/v1/projects/${PROJECT}/environments/dev/wake`, {}],
    ]);
  });

  it("lists the secret stores a project may use", async () => {
    const { api, calls } = fakeApi({
      [`GET /api/v1/projects/${PROJECT}/secret-stores`]: { status: 200, body: { stores: [{ name: "corp-vault" }], example: "secrets:" } },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "list_secret_stores", arguments: { projectId: PROJECT } });
    expect(JSON.parse(text(result)).stores).toEqual([{ name: "corp-vault" }]);
    expect(calls.map((c) => [c.method, c.path])).toEqual([["GET", `/api/v1/projects/${PROJECT}/secret-stores`]]);
  });

  it("rechecks a project's source repository", async () => {
    const { api, calls } = fakeApi({
      [`POST /api/v1/projects/${PROJECT}/repo-check`]: { status: 200, body: { repoAccess: { status: "accessible", visibility: "private" } } },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "check_repo_access", arguments: { projectId: PROJECT } });
    expect(JSON.parse(text(result)).repoAccess.status).toBe("accessible");
    expect(calls.map((c) => [c.method, c.path])).toEqual([["POST", `/api/v1/projects/${PROJECT}/repo-check`]]);
  });

  it("reads an environment's connection map", async () => {
    const { api, calls } = fakeApi({
      [`GET /api/v1/projects/${PROJECT}/environments/stage/connections`]: { status: 200, body: { available: true, edges: [] } },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "get_connections", arguments: { projectId: PROJECT, tier: "stage" } });
    expect(JSON.parse(text(result)).available).toBe(true);
    expect(calls.map((c) => c.path)).toEqual([`/api/v1/projects/${PROJECT}/environments/stage/connections`]);
  });

  it("checks placement and reads cluster health and alerts", async () => {
    const { api, calls } = fakeApi({
      "POST /api/v1/placement/check": { status: 200, body: { fits: [{ cluster: "rke2-dev", result: "fits" }] } },
      "GET /api/v1/clusters/rke2-dev/capacity": { status: 200, body: { cluster: "rke2-dev" } },
      "GET /api/v1/alerts?cluster=rke2-dev": { status: 200, body: { items: [] } },
      "GET /api/v1/clusters/headroom": { status: 200, body: { items: [] } },
    });
    const client = await connect(api);
    const fit = await client.callTool({ name: "check_placement", arguments: { projectId: PROJECT, tier: "dev" } });
    expect(JSON.parse(text(fit)).fits[0].result).toBe("fits");
    await client.callTool({ name: "get_cluster_health", arguments: { cluster: "rke2-dev" } });
    await client.callTool({ name: "list_alerts", arguments: { cluster: "rke2-dev" } });
    await client.callTool({ name: "get_cluster_headroom", arguments: {} });
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["POST", "/api/v1/placement/check"],
      ["GET", "/api/v1/clusters/rke2-dev/capacity"],
      ["GET", "/api/v1/alerts?cluster=rke2-dev"],
      ["GET", "/api/v1/clusters/headroom"],
    ]);
  });
});

describe("launchpad.yaml reference", () => {
  it("serves the reference, examples and schema without calling the API", async () => {
    const { api, calls } = fakeApi({});
    const client = await connect(api);
    const all = await client.callTool({ name: "get_config_reference", arguments: {} });
    const parts = (all as { content: Array<{ text: string }> }).content.map((c) => c.text);
    expect(parts[0]).toContain("## Routing between services");
    expect(parts.some((p) => p.includes("## Example: fullstack") && p.includes("path: /api"))).toBe(true);
    const schema = JSON.parse(text(await client.callTool({ name: "get_config_reference", arguments: { part: "schema" } })));
    expect(schema.required).toContain("services");
    const resource = await client.readResource({ uri: "launchpad://config/reference" });
    expect((resource.contents[0] as { text: string }).text).toContain("LAUNCHPAD_<NAME>_URL");
    expect(calls).toEqual([]);
    expect(client.getInstructions()).toContain("get_config_reference");
  });
});

describe("company context tools", () => {
  const DOC = "0b6c2a6e-7f1d-4a55-9a43-3d2f6b9c1e01";
  const PROJ = "1c7d3b7f-8a2e-4b66-8b54-4e3a7c0d2f12";

  it("lists the project's documents and reads one with its header", async () => {
    const { api, calls } = fakeApi({
      [`GET /api/v1/projects/${PROJ}/context`]: { status: 200, body: { documents: [{ id: DOC, title: "Security rules", priority: "required" }], required: [{ id: DOC }] } },
      [`GET /api/v1/context-documents/${DOC}?projectId=${PROJ}`]: {
        status: 200,
        body: { title: "Security rules", version: 3, latestVersion: 3, priority: "required", category: "security", scopeName: "Company", body: "- Never log tokens." },
      },
      "GET /api/v1/context": { status: 200, body: { documents: [{ id: DOC, title: "Security rules", summary: "Rules for every service." }] } },
      [`GET /api/v1/context-documents/${DOC}`]: { status: 200, body: { body: "- Never log tokens." } },
    });
    const client = await connect(api);
    expect(client.getInstructions()).toContain("list_company_context");
    const list = await client.callTool({ name: "list_company_context", arguments: { projectId: PROJ } });
    expect(JSON.parse(text(list)).required).toHaveLength(1);
    const one = await client.callTool({ name: "get_context_document", arguments: { id: DOC, projectId: PROJ } });
    expect(text(one)).toContain("# Security rules");
    expect(text(one)).toContain("Version 3, required, security, from Company.");
    expect(text(one)).toContain("Never log tokens");
    expect(calls.map((c) => c.path)).toContain(`/api/v1/context-documents/${DOC}?projectId=${PROJ}`);

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain(`launchpad://context/${DOC}`);
    const read = await client.readResource({ uri: `launchpad://context/${DOC}` });
    expect((read.contents[0] as { text: string }).text).toContain("Never log tokens");
  });
});

describe("placement and release tools", () => {
  const PROJECT_ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

  it("places an environment and passes on a capacity refusal", async () => {
    const { api, calls } = fakeApi({
      [`PUT /api/v1/projects/${PROJECT_ID}/environments/dev/cluster`]: { status: 204, body: null },
      [`PUT /api/v1/projects/${PROJECT_ID}/environments/prod/cluster`]: { status: 409, body: { error: "capacity_refused", message: "rke2-a is too full", alternatives: ["rke2-b"] } },
    });
    const client = await connect(api);
    const placed = await client.callTool({ name: "place_environment", arguments: { projectId: PROJECT_ID, tier: "dev", cluster: "rke2-b" } });
    expect(JSON.parse(text(placed))).toEqual({ placed: true, environment: "dev", cluster: "rke2-b" });
    expect(calls[0]).toEqual({ method: "PUT", path: `/api/v1/projects/${PROJECT_ID}/environments/dev/cluster`, body: { cluster: "rke2-b" } });
    const refused = await client.callTool({ name: "place_environment", arguments: { projectId: PROJECT_ID, tier: "prod", cluster: "rke2-a" } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("too full");
  });

  it("promotes or aborts a release through the API", async () => {
    const { api, calls } = fakeApi({
      [`POST /api/v1/projects/${PROJECT_ID}/environments/stage/rollouts/web/abort`]: { status: 200, body: { done: true } },
    });
    const client = await connect(api);
    const result = await client.callTool({ name: "control_rollout", arguments: { projectId: PROJECT_ID, tier: "stage", service: "web", action: "abort" } });
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ method: "POST", path: `/api/v1/projects/${PROJECT_ID}/environments/stage/rollouts/web/abort` });
  });
});
