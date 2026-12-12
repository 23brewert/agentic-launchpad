import { createOAuthRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomToken, sha256 } from "./auth/crypto.js";
import { ADMIN_EMAIL, createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let cookie: string;
let scimToken: string;

const SCIM = { "content-type": "application/scim+json" };

async function admin(method: "GET" | "POST" | "DELETE", url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function scim(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object, token = scimToken) {
  const res = await t.app.inject({ method, url: `/scim/v2${url}`, ...(payload ? { payload: JSON.stringify(payload) } : {}), headers: { ...SCIM, authorization: `Bearer ${token}` } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined, type: res.headers["content-type"] };
}

beforeEach(async () => {
  t = await createTestApp();
  cookie = await signInAsAdmin(t.app);
  const created = await admin("POST", "/api/v1/admin/scim-tokens", { name: "PingOne" });
  expect(created.status).toBe(201);
  scimToken = created.body.token;
});

afterEach(async () => {
  await t.close();
});

const alice = { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "alice@example.com", externalId: "ext-alice", name: { givenName: "Alice", familyName: "Ng" }, emails: [{ value: "alice@example.com", primary: true }], active: true };

describe("SCIM provisioning", () => {
  it("needs a live token and describes itself", async () => {
    expect((await scim("GET", "/Users", undefined, "lp_scim_" + "x".repeat(40))).status).toBe(401);
    const config = await scim("GET", "/ServiceProviderConfig");
    expect(config.status).toBe(200);
    expect(config.type).toMatch(/application\/scim\+json/);
    expect(config.body.patch.supported).toBe(true);
    const tokens = (await admin("GET", "/api/v1/admin/scim-tokens")).body;
    expect(tokens.tokens[0]).not.toHaveProperty("tokenHash");
    await admin("DELETE", `/api/v1/admin/scim-tokens/${tokens.tokens[0].id}`);
    expect((await scim("GET", "/Users")).status).toBe(401);
  });

  it("creates, finds, updates and deactivates users", async () => {
    const created = await scim("POST", "/Users", alice);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ userName: "alice@example.com", displayName: "Alice Ng", active: true, externalId: "ext-alice" });
    expect((await scim("POST", "/Users", alice)).body.scimType).toBe("uniqueness");
    const found = await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "ALICE@example.com"')}`);
    expect(found.body.totalResults).toBe(1);
    expect((await scim("GET", `/Users?filter=${encodeURIComponent('title sw "x"')}`)).body.scimType).toBe("invalidFilter");

    const renamed = await scim("PATCH", `/Users/${created.body.id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", value: { displayName: "Alice Ng-Smith" } }] });
    expect(renamed.body.displayName).toBe("Alice Ng-Smith");
    const off = await scim("PATCH", `/Users/${created.body.id}`, { Operations: [{ op: "replace", path: "active", value: "False" }] });
    expect(off.body.active).toBe(false);
    const audit = await admin("GET", `/api/v1/audit?resourceType=user&resourceId=${created.body.id}`);
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["scim.user_create", "scim.user_update", "scim.user_deactivate"]));
    expect((await scim("DELETE", `/Users/${created.body.id}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${created.body.id}`)).status).toBe(404);
  });

  it("grants roles through SCIM groups and cuts off a deactivated user and their agents", async () => {
    const user = await signInAsOidcUser(t, { email: "bob@example.com" });
    // The IdP provisions the person who already signed in: they are adopted, not duplicated.
    const bob = await scim("POST", "/Users", { userName: "bob@example.com", emails: [{ value: "bob@example.com" }], active: true });
    expect(bob.body.id).toBe(user.userId);
    await admin("POST", "/api/v1/role-bindings", { subjectType: "group", subject: "launchpad-auditors", role: "viewer", scopeType: "global" });
    const me = async () => (await admin("GET", "/api/v1/me/bindings", undefined, { cookie: user.cookie })).body;
    expect(JSON.stringify(await me())).not.toContain("launchpad-auditors");

    const group = await scim("POST", "/Groups", { displayName: "launchpad-auditors", members: [{ value: bob.body.id }] });
    expect(group.status).toBe(201);
    expect(JSON.stringify(await me())).toContain("launchpad-auditors");
    const removed = await scim("PATCH", `/Groups/${group.body.id}`, { Operations: [{ op: "remove", path: `members[value eq "${bob.body.id}"]` }] });
    expect(removed.body.members).toEqual([]);
    expect(JSON.stringify(await me())).not.toContain("launchpad-auditors");
    await scim("PATCH", `/Groups/${group.body.id}`, { Operations: [{ op: "add", path: "members", value: [{ value: bob.body.id }] }] });
    expect((await scim("GET", `/Groups?excludedAttributes=members`)).body.Resources[0].members).toBeUndefined();

    const agent = await agentTokenFor(user.userId);
    const asAgent = { authorization: `Bearer ${agent}`, "x-launchpad-mcp-tool": "test" };
    expect((await admin("GET", "/api/v1/projects", undefined, asAgent)).status).toBe(200);
    await scim("PATCH", `/Users/${bob.body.id}`, { Operations: [{ op: "replace", value: { active: false } }] });
    expect((await admin("GET", "/api/v1/projects", undefined, { cookie: user.cookie })).status).toBe(401);
    expect((await admin("GET", "/api/v1/projects", undefined, asAgent)).status).toBe(401);
  });

  it("lets only platform admins manage tokens", async () => {
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    expect((await admin("POST", "/api/v1/admin/scim-tokens", { name: "x" }, { cookie: dev.cookie })).status).toBe(403);
  });
});

async function agentTokenFor(userId: string): Promise<string> {
  const oauth = createOAuthRepository(t.conn.db);
  void ADMIN_EMAIL;
  await oauth.upsertClient({ clientId: "test-agent", clientName: "Test agent", redirectUris: ["http://127.0.0.1/cb"], source: "dynamic" });
  const grant = await oauth.createGrantWithCode({
    userId,
    clientId: "test-agent",
    resource: "http://localhost:5173/mcp",
    scope: "launchpad",
    codeHash: sha256(randomToken()),
    redirectUri: "http://127.0.0.1/cb",
    codeChallenge: "x".repeat(43),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const token = `lp_at_${randomToken()}`;
  await oauth.issueTokens({ grantId: grant.id, accessHash: sha256(token), accessExpiresAt: new Date(Date.now() + 3_600_000), refreshHash: sha256(randomToken()), refreshExpiresAt: new Date(Date.now() + 86_400_000) });
  return token;
}
