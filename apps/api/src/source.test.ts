import { createOAuthRepository, type RepoAccessRecord } from "@launchpad/db";
import { afterEach, describe, expect, it } from "vitest";
import { randomToken, sha256 } from "./auth/crypto.js";
import { MemoryGitOpsWriter } from "./deploy/gitops.js";
import type { RepoAccessChecker, SourceCheckMode } from "./source/repo-access.js";
import { ADMIN_EMAIL, createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

/** Answers by URL: repositories under example/private are unreadable, ids come from the name. */
class FakeChecker implements RepoAccessChecker {
  ids: Record<string, string> = {};
  constructor(readonly mode: SourceCheckMode) {}
  async check(repoUrl: string, previous?: RepoAccessRecord | null): Promise<RepoAccessRecord> {
    const checkedAt = new Date().toISOString();
    if (repoUrl.includes("/private")) return { status: "not_found", checkedAt, via: "anonymous", message: "not found" };
    const repoId = this.ids[repoUrl] ?? "1";
    if (previous?.repoId && previous.repoId !== repoId) return { status: "changed", checkedAt, via: "anonymous", repoId, message: "replaced" };
    return { status: "accessible", checkedAt, via: "anonymous", repoId, visibility: "public", message: "ok" };
  }
}

let t: TestApp;
let cookie: string;

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function setup(mode: SourceCheckMode) {
  const checker = new FakeChecker(mode);
  const gitops = new MemoryGitOpsWriter();
  t = await createTestApp({}, { gitops, sourceCheck: checker });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1", name: "Payments", ownerUnitId: dept.body.id });
  const project = (slug: string, repoUrl: string) => call("POST", "/api/v1/projects", { slug, name: slug, teamId: team.body.id, costCenter: "CC-1", repoUrl });
  return { checker, project };
}

afterEach(async () => {
  await t.close();
});

describe("source repository access", () => {
  it("records the check in warn mode without refusing", async () => {
    const { project } = await setup("warn");
    const ok = await project("shop", "https://github.com/example/shop");
    expect(ok.status).toBe(201);
    expect(ok.body.repoAccess).toMatchObject({ status: "accessible", repoId: "1" });
    const hidden = await project("hidden", "https://github.com/example/private-app");
    expect(hidden.status).toBe(201);
    expect(hidden.body.repoAccess.status).toBe("not_found");
    expect((await call("GET", "/api/v1/source-check")).body.mode).toBe("warn");
  });

  it("refuses unreadable repositories in require mode and catches a replaced repository", async () => {
    const { checker, project } = await setup("require");
    const refused = await project("hidden", "https://github.com/example/private-app");
    expect(refused.status).toBe(422);
    expect(refused.body.error).toBe("repo_not_accessible");

    const shop = await project("shop", "https://github.com/example/shop");
    expect(shop.status).toBe(201);
    checker.ids["https://github.com/example/shop"] = "2";
    const recheck = await call("POST", `/api/v1/projects/${shop.body.id}/repo-check`);
    expect(recheck.body.repoAccess.status).toBe("changed");
    const deploy = await call("POST", `/api/v1/projects/${shop.body.id}/environments/dev/deploy`, { spec: "x" });
    expect(deploy.status).toBe(409);
    expect(deploy.body.error).toBe("repo_not_accessible");

    // Changing the repository is audited and checked again.
    expect((await call("PUT", `/api/v1/projects/${shop.body.id}/repository`, { repoUrl: "git@github.com:example/private-fork.git" })).status).toBe(422);
    const moved = await call("PUT", `/api/v1/projects/${shop.body.id}/repository`, { repoUrl: "git@github.com:example/shop-v2.git" });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ repoUrl: "https://github.com/example/shop-v2", repoAccess: { status: "accessible" } });
    const audit = await call("GET", `/api/v1/audit?resourceType=project&resourceId=${shop.body.id}`);
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["project.repo_check", "project.repo_change"]));
  });

  it("lets only people change the repository; developers and agents may recheck", async () => {
    const { project } = await setup("warn");
    const shop = await project("shop", "https://github.com/example/shop");
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: dev.userId, role: "developer", scopeType: "project", scopeId: shop.body.id });
    expect((await call("PUT", `/api/v1/projects/${shop.body.id}/repository`, { repoUrl: "https://github.com/example/other" }, { cookie: dev.cookie })).status).toBe(403);
    expect((await call("POST", `/api/v1/projects/${shop.body.id}/repo-check`, undefined, { cookie: dev.cookie })).status).toBe(200);

    const agent = { authorization: `Bearer ${await agentToken()}`, "x-launchpad-mcp-tool": "test" };
    const refused = await call("PUT", `/api/v1/projects/${shop.body.id}/repository`, { repoUrl: "https://github.com/example/other" }, agent);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("human_only");
    expect((await call("POST", `/api/v1/projects/${shop.body.id}/repo-check`, undefined, agent)).status).toBe(200);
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
