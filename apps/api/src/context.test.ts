import { createOAuthRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomToken, sha256 } from "./auth/crypto.js";
import { ADMIN_EMAIL, createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let cookie: string;
let projectId: string;
let otherProjectId: string;
let deptId: string;
let teamId: string;

async function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

const doc = (over: object = {}) => ({
  slug: "security-rules",
  title: "Security rules",
  category: "security",
  priority: "required",
  summary: "Rules every service follows: secrets, auth, logging.",
  body: "# Security rules\n\n- Never log tokens.\n",
  scope: { type: "global" },
  ...over,
});

beforeEach(async () => {
  t = await createTestApp();
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  deptId = (await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id })).body.id;
  teamId = (await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: deptId })).body.id;
  const otherTeam = (await call("POST", "/api/v1/org-units", { kind: "team", slug: "growth", name: "Growth", parentId: deptId })).body.id;
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: deptId });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  otherProjectId = (
    await call("POST", "/api/v1/projects", { slug: "ads", name: "Ads", teamId: otherTeam, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/ads" })
  ).body.id;
});

afterEach(async () => {
  await t.close();
});

describe("company context", () => {
  it("creates, versions, reads old versions and deletes, with an audit trail", async () => {
    expect((await call("POST", "/api/v1/context-documents", doc({ slug: "Bad Slug" }))).status).toBe(400);
    const created = await call("POST", "/api/v1/context-documents", doc());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ version: 1, scopeName: "Company", priority: "required" });
    expect((await call("POST", "/api/v1/context-documents", doc())).status).toBe(409);

    const id = created.body.id;
    const same = await call("PUT", `/api/v1/context-documents/${id}`, doc());
    expect(same.body.version).toBe(1);
    const v2 = await call("PUT", `/api/v1/context-documents/${id}`, doc({ body: "# Security rules\n\n- Never log tokens.\n- Use TLS.\n", changeNote: "TLS rule" }));
    expect(v2.body.version).toBe(2);

    const versions = await call("GET", `/api/v1/context-documents/${id}/versions`);
    expect(versions.body.versions.map((v: { version: number; changeNote: string }) => [v.version, v.changeNote])).toEqual([
      [2, "TLS rule"],
      [1, "Created"],
    ]);
    const old = await call("GET", `/api/v1/context-documents/${id}?version=1`);
    expect(old.body).toMatchObject({ version: 1, latestVersion: 2 });
    expect(old.body.body).not.toContain("TLS");
    expect((await call("GET", `/api/v1/context-documents/${id}?version=9`)).status).toBe(404);

    expect((await call("DELETE", `/api/v1/context-documents/${id}`)).status).toBe(204);
    expect((await call("GET", `/api/v1/context-documents/${id}`)).status).toBe(404);
    const rows = (await t.conn.db.execute("select action from audit_events where resource_type = 'context_document' order by id")) as unknown as {
      rows: { action: string }[];
    };
    expect(rows.rows.map((r) => r.action)).toEqual(["context.create", "context.update", "context.delete"]);
  });

  it("gives a project the company's, its org units' and its own documents, broadest first", async () => {
    await call("POST", "/api/v1/context-documents", doc({ slug: "style", title: "Writing style", category: "language", priority: "reference" }));
    await call("POST", "/api/v1/context-documents", doc());
    await call("POST", "/api/v1/context-documents", doc({ slug: "eng-standards", title: "Engineering standards", category: "engineering", scope: { type: "org_unit", id: deptId } }));
    await call("POST", "/api/v1/context-documents", doc({ slug: "pci", title: "PCI notes", scope: { type: "org_unit", id: teamId } }));
    await call("POST", "/api/v1/context-documents", doc({ slug: "shop-ui", title: "Shop UI", category: "design", scope: { type: "project", id: projectId } }));
    await call("POST", "/api/v1/context-documents", doc({ slug: "ads-ui", title: "Ads UI", category: "design", scope: { type: "project", id: otherProjectId } }));

    const res = await call("GET", `/api/v1/projects/${projectId}/context`);
    expect(res.status).toBe(200);
    expect(res.body.documents.map((d: { title: string }) => d.title)).toEqual(["Security rules", "Writing style", "Engineering standards", "PCI notes", "Shop UI"]);
    expect(res.body.required).toHaveLength(4);
    expect(res.body.guidance).toContain("required");
    expect(res.body.documents[0].body).toBeUndefined();
    const withBody = await call("GET", `/api/v1/projects/${projectId}/context?include=body`);
    expect(withBody.body.documents[0].body).toContain("Never log tokens");

    const company = await call("GET", "/api/v1/context");
    expect(company.body.documents.map((d: { title: string }) => d.title)).toEqual(["Security rules", "Writing style"]);
  });

  it("needs context.manage at the scope, lets developers read what applies to their project, and keeps agents read-only", async () => {
    const team = await call("POST", "/api/v1/context-documents", doc({ slug: "pci", title: "PCI notes", scope: { type: "org_unit", id: teamId } }));
    await call("POST", "/api/v1/context-documents", doc({ slug: "ads-ui", title: "Ads UI", scope: { type: "project", id: otherProjectId } }));

    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: dev.userId, role: "developer", scopeType: "project", scopeId: projectId });
    const asDev = { cookie: dev.cookie };
    expect((await call("POST", "/api/v1/context-documents", doc({ scope: { type: "project", id: projectId } }), asDev)).status).toBe(403);
    // The team document reaches the developer through the project, not directly.
    expect((await call("GET", `/api/v1/context-documents/${team.body.id}`, undefined, asDev)).status).toBe(404);
    expect((await call("GET", `/api/v1/context-documents/${team.body.id}?projectId=${projectId}`, undefined, asDev)).status).toBe(200);
    expect((await call("GET", `/api/v1/projects/${projectId}/context`, undefined, asDev)).body.documents.map((d: { title: string }) => d.title)).toEqual([
      "PCI notes",
    ]);
    expect((await call("GET", "/api/v1/context-documents", undefined, asDev)).body.documents).toEqual([]);

    const maintainer = await signInAsOidcUser(t, { email: "lead@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: maintainer.userId, role: "project_maintainer", scopeType: "project", scopeId: projectId });
    const asLead = { cookie: maintainer.cookie };
    const own = await call("POST", "/api/v1/context-documents", doc({ slug: "shop-ui", scope: { type: "project", id: projectId } }), asLead);
    expect(own.status).toBe(201);
    expect((await call("POST", "/api/v1/context-documents", doc({ slug: "company-wide" }), asLead)).status).toBe(403);
    // Moving it to the company needs the right there too.
    expect((await call("PUT", `/api/v1/context-documents/${own.body.id}`, doc({ slug: "shop-ui" }), asLead)).status).toBe(403);

    const agent = await agentToken();
    const asAgent = { authorization: `Bearer ${agent}`, "x-launchpad-mcp-tool": "test" };
    const refused = await call("POST", "/api/v1/context-documents", doc({ slug: "agent-wrote" }), asAgent);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("human_only");
    expect((await call("GET", `/api/v1/projects/${projectId}/context`, undefined, asAgent)).status).toBe(200);
  });
});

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
