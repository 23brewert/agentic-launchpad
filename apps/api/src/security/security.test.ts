import { createGatesRepository, createOAuthRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomToken, sha256 } from "../auth/crypto.js";
import { MemoryGitOpsWriter } from "../deploy/gitops.js";
import { ADMIN_EMAIL, createTestApp, signInAsAdmin, type TestApp } from "../test-utils.js";

const DIGEST = "sha256:" + "c".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    inputEnv:
      PARTNER_ACCOUNT: partner-account
inputs:
  - name: partner-account
    description: Account id the payment partner gave this environment
    example: acct_123
`;

let t: TestApp;
let cookie: string;
let agent: string;
let projectId: string;
let gitops: MemoryGitOpsWriter;
let clusterToken: string;

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body && res.headers["content-type"]?.toString().startsWith("application/json") ? res.json() : res.body, headers: res.headers };
}
const asAgent = (tool?: string) => ({ authorization: `Bearer ${agent}`, ...(tool ? { "x-launchpad-mcp-tool": tool } : {}) });

/** An OAuth access token for the local admin, as if an agent had signed in through the MCP server. */
async function agentToken(): Promise<string> {
  const oauth = createOAuthRepository(t.conn.db);
  const user = (await t.authRepo.findLocalUser(ADMIN_EMAIL))!;
  await oauth.upsertClient({ clientId: "test-agent", clientName: "Test agent", redirectUris: ["http://127.0.0.1/cb"], source: "dynamic" });
  const grant = await oauth.createGrantWithCode({
    userId: user.id,
    clientId: "test-agent",
    resource: "http://localhost:5173/mcp",
    scope: "launchpad",
    codeHash: sha256(randomToken()),
    redirectUri: "http://127.0.0.1/cb",
    codeChallenge: "x".repeat(43),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const token = `lp_at_${randomToken()}`;
  await oauth.issueTokens({
    grantId: grant.id,
    accessHash: sha256(token),
    accessExpiresAt: new Date(Date.now() + 3_600_000),
    refreshHash: sha256(randomToken()),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
  });
  return token;
}

/** Another signed-in session for the local admin (MFA is already enrolled). */
async function adminSession(): Promise<string> {
  const user = (await t.authRepo.findLocalUser(ADMIN_EMAIL))!;
  const token = randomToken();
  await t.authRepo.createSession({ tokenHash: sha256(token), userId: user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerified: true });
  return `lp_session=${token}`;
}

beforeEach(async () => {
  gitops = new MemoryGitOpsWriter();
  t = await createTestApp({}, { gitops });
  cookie = await signInAsAdmin(t.app);
  agent = await agentToken();
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId: team.body.id, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  clusterToken = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
  await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
  const gates = createGatesRepository(t.conn.db);
  const system = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(system, { projectId, ref: "ghcr.io/example/shop-api:1.0.0", digest: DIGEST });
  await gates.recordPromotion(system, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
});

afterEach(async () => {
  await t.close();
});

describe("hardening", () => {
  it("sets security headers and refuses cross-site writes on cookie sessions", async () => {
    const res = await call("GET", "/api/v1/me");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    const cross = await call("POST", "/api/v1/org-units", { kind: "team", slug: "x", name: "X" }, { cookie, origin: "https://evil.example.com" });
    expect(cross.status).toBe(403);
    expect(cross.body.error).toBe("cross_site_request");
    const site = await call("POST", "/auth/logout", undefined, { cookie, "sec-fetch-site": "cross-site" });
    expect(site.status).toBe(403);
  });

  it("limits requests per user", async () => {
    await t.close();
    t = await createTestApp({}, { rateLimitPerMinute: 3 });
    cookie = await signInAsAdmin(t.app);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await call("GET", "/api/v1/me")).status);
    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it("signs out idle sessions and everywhere", async () => {
    expect((await call("GET", "/api/v1/me")).status).toBe(200);
    await t.conn.db.execute("update sessions set last_seen_at = now() - interval '2 hours'");
    const idle = await call("GET", "/api/v1/me");
    expect(idle.status).toBe(401);
    expect(idle.body.error).toBe("session_idle");

    cookie = await adminSession();
    const other = await adminSession();
    const all = await call("POST", "/auth/logout-all");
    expect(all.body.sessions).toBeGreaterThanOrEqual(2);
    expect((await call("GET", "/api/v1/me", undefined, { cookie: other })).status).toBe(401);
  });
});

describe("agent guardrails", () => {
  it("keeps human-only actions away from agents and audits every call", async () => {
    const res = await call("POST", "/api/v1/clusters", { name: "rke2-x", baseDomain: "x.example.internal" }, asAgent("register_cluster"));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_only");

    await call("GET", "/api/v1/projects", undefined, asAgent("list_projects"));
    const rows = await t.conn.db.execute("select actor_type, action, decision from audit_events where actor_type = 'agent' order by id");
    const actions = (rows as unknown as { rows: { action: string; decision: string }[] }).rows ?? (rows as unknown as { action: string; decision: string }[]);
    expect(actions.map((r) => `${r.action}:${r.decision}`)).toEqual(expect.arrayContaining(["mcp.register_cluster:deny", "mcp.list_projects:allow", "cluster.manage:deny"]));
  });

  it("has a kill switch and can end every agent session", async () => {
    expect((await call("GET", "/api/v1/projects", undefined, asAgent())).status).toBe(200);
    const paused = await call("PUT", "/api/v1/admin/agent-policy", { enabled: false, pausedReason: "incident review" });
    expect(paused.status).toBe(200);
    const blocked = await call("GET", "/api/v1/projects", undefined, asAgent());
    expect(blocked.status).toBe(403);
    expect(blocked.body.message).toContain("incident review");
    // Agents cannot turn themselves back on.
    expect((await call("PUT", "/api/v1/admin/agent-policy", { enabled: true }, asAgent())).status).toBe(403);
    await call("PUT", "/api/v1/admin/agent-policy", { enabled: true });
    expect((await call("GET", "/api/v1/projects", undefined, asAgent())).status).toBe(200);

    expect((await call("PUT", "/api/v1/admin/agent-policy", { ratePerMinute: 0 })).status).toBe(400);
    const revoked = await call("POST", "/api/v1/admin/agent-tokens/revoke-all");
    expect(revoked.body.revoked).toBe(1);
    expect((await call("GET", "/api/v1/projects", undefined, asAgent())).status).toBe(401);
  });

  it("waits for inputs, then holds an agent's deploy for a person to approve", async () => {
    // Inputs first: the deploy names what is missing and the agent cannot fill it in.
    const missing = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC }, asAgent("deploy"));
    expect(missing.status).toBe(409);
    expect(missing.body.error).toBe("inputs_required");
    expect(missing.body.inputs.map((i: { name: string }) => i.name)).toEqual(["partner-account"]);
    const envs = await call("GET", `/api/v1/projects/${projectId}/environments`);
    expect(envs.body.items[0].inputsMissing).toEqual([expect.objectContaining({ name: "partner-account" })]);
    expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/inputs`, { values: { "partner-account": "acct_9" } }, asAgent())).status).toBe(403);
    expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/inputs`, { values: { other: "x" } })).status).toBe(400);
    expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/inputs`, { values: { "partner-account": "acct_9" } })).status).toBe(204);

    // Dev needs approval in this policy; the user the agent acts for cannot approve.
    await call("PUT", "/api/v1/admin/agent-policy", { requireApprovalTiers: ["dev"] });
    const held = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC }, asAgent("deploy"));
    expect(held.status).toBe(202);
    expect(gitops.commits).toHaveLength(0);
    const id = held.body.approval.id;
    expect((await call("GET", "/api/v1/agent-approvals?state=pending")).body.items.map((a: { id: string }) => a.id)).toEqual([id]);
    expect((await call("POST", `/api/v1/agent-approvals/${id}/approve`, {}, asAgent())).status).toBe(403);
    const self = await call("POST", `/api/v1/agent-approvals/${id}/approve`, {});
    expect(self.status).toBe(403);

    // A single-person install turns separate approvers off.
    await call("PUT", "/api/v1/admin/agent-policy", { separateApprover: false });
    const approved = await call("POST", `/api/v1/agent-approvals/${id}/approve`, { reason: "reviewed" });
    expect(approved.status).toBe(201);
    expect(approved.body.approvalId).toBe(id);
    expect(gitops.commits[0]!.message).toContain(`Approved request ${id}`);
    expect(gitops.files.get("projects/shop/dev/manifests.yaml")).toContain("acct_9");
    const done = await call("GET", `/api/v1/agent-approvals/${id}`);
    expect(done.body).toMatchObject({ state: "executed", decidedBy: ADMIN_EMAIL, reason: "reviewed" });
    expect((await call("POST", `/api/v1/agent-approvals/${id}/approve`, {})).status).toBe(409);
  });

  it("refuses capacity overrides from agents", async () => {
    const res = await call(
      "POST",
      `/api/v1/projects/${projectId}/environments/dev/deploy`,
      { spec: SPEC, capacityOverride: { reason: "trust me, it fits" } },
      asAgent(),
    );
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("human_only");
  });
});

describe("secrets readiness", () => {
  it("shows an environment waiting for secret values the cluster could not read", async () => {
    const report = await call(
      "POST",
      "/api/v1/clusters/rke2-dev/status",
      {
        cluster: "rke2-dev",
        agentVersion: "v0.1.0",
        observedAt: new Date().toISOString(),
        environments: [
          {
            namespace: "shop-dev",
            project: "shop",
            tier: "dev",
            phase: "degraded",
            urls: {},
            services: [],
            dependencies: [],
            secrets: [
              { name: "db-credentials", ready: true },
              { name: "stripe", ready: false, reason: "SecretSyncedError", message: "key not found in store" },
            ],
          },
        ],
      },
      { authorization: `Bearer ${clusterToken}` },
    );
    expect(report.status).toBeLessThan(300);
    const env = (await call("GET", `/api/v1/projects/${projectId}/environments`)).body.items[0];
    expect(env.waitingForSecrets).toBe(true);
    expect(env.status.secrets).toEqual(expect.arrayContaining([expect.objectContaining({ name: "stripe", ready: false })]));
  });
});

describe("audit", () => {
  it("exports a hash-chained log and verifies it", async () => {
    const jsonl = await call("GET", "/api/v1/audit/export?format=jsonl");
    expect(jsonl.status).toBe(200);
    expect(jsonl.headers["content-disposition"]).toMatch(/launchpad-audit-.*\.jsonl/);
    const lines = (jsonl.body as string).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBeGreaterThan(3);
    for (let i = 1; i < lines.length; i++) expect(lines[i].prev_hash).toBe(lines[i - 1].hash);

    const csv = await call("GET", "/api/v1/audit/export?format=csv");
    expect((csv.body as string).split("\n")[0]).toBe("id,chain_seq,at,actor_type,actor,action,resource_type,resource_id,decision,detail,prev_hash,hash");

    const verify = await call("GET", "/api/v1/audit/verify");
    expect(verify.body).toMatchObject({ ok: true, problems: [] });
    expect((await call("GET", "/api/v1/audit/export?from=yesterday")).status).toBe(400);
  });
});
