import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryGitOpsWriter } from "./deploy/gitops.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const DIGEST = "sha256:" + "c".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    secretEnv: { STRIPE_KEY: stripe.api_key }
secrets:
  - { name: stripe, store: corp-vault, key: stripe, properties: [api_key] }
`;

const VAULT = {
  name: "corp-vault",
  description: "Company Vault",
  provider: "vault",
  config: { server: "https://vault.example.internal:8200" },
  auth: { method: "kubernetes", serviceAccount: "eso-vault", params: { role: "launchpad" } },
  scope: { type: "global" },
};

let t: TestApp;
let cookie: string;
let gitops: MemoryGitOpsWriter;
let projectId: string;
let teamId: string;

async function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, as = cookie) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie: as } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

beforeEach(async () => {
  gitops = new MemoryGitOpsWriter();
  t = await createTestApp({}, { gitops, secretsNamespace: "eso" });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  teamId = team.body.id;
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" });
  await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref: "ghcr.io/example/shop-web:1.0.0", digest: DIGEST });
  await gates.recordPromotion(actor, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
});

afterEach(async () => {
  await t.close();
});

describe("secret stores", () => {
  it("lists the providers", async () => {
    const res = await call("GET", "/api/v1/secret-providers");
    expect(res.status).toBe(200);
    expect(res.body.namespace).toBe("eso");
    expect(res.body.providers.map((p: { id: string }) => p.id)).toEqual(
      expect.arrayContaining(["vault", "akeyless", "infisical", "azure-key-vault", "aws-secrets-manager", "gcp-secret-manager"]),
    );
  });

  it("creates, updates and deletes a store, and rejects bad settings", async () => {
    expect((await call("POST", "/api/v1/secret-stores", { ...VAULT, config: {} })).status).toBe(400);
    const created = await call("POST", "/api/v1/secret-stores", VAULT);
    expect(created.status).toBe(201);
    expect(created.body.credentialsCommand).toBeNull();
    expect((await call("POST", "/api/v1/secret-stores", VAULT)).status).toBe(409);

    const token = { ...VAULT, auth: { method: "token", secretName: "vault-token" } };
    const updated = await call("PUT", `/api/v1/secret-stores/${created.body.id}`, token);
    expect(updated.status).toBe(200);
    expect(updated.body.credentialsCommand).toContain("kubectl -n eso create secret generic vault-token");

    expect((await call("GET", "/api/v1/secret-stores")).body.stores).toHaveLength(1);
    expect((await call("DELETE", `/api/v1/secret-stores/${created.body.id}`)).status).toBe(204);
    expect((await call("GET", "/api/v1/secret-stores")).body.stores).toHaveLength(0);
  });

  it("shows agents store names and key prefixes, never settings", async () => {
    await call("POST", "/api/v1/secret-stores", VAULT);
    const res = await call("GET", `/api/v1/projects/${projectId}/secret-stores`);
    expect(res.status).toBe(200);
    expect(res.body.stores).toEqual([expect.objectContaining({ name: "corp-vault", keyPrefix: expect.objectContaining({ dev: "shop/dev/" }) })]);
    expect(JSON.stringify(res.body)).not.toMatch(/vault\.example\.internal|eso-vault/);
    expect(res.body.example).toContain("store: corp-vault");
  });

  it("deploys secrets as ExternalSecrets against a namespace-locked store", async () => {
    const missing = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(missing.status).toBe(422);
    expect(missing.body.message).toMatch(/corp-vault/);

    await call("POST", "/api/v1/secret-stores", VAULT);
    const leaked = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC.replace("port: 8080", "port: 8080\n    env: { STRIPE_API_KEY: sk_live_x }") });
    expect(leaked.status).toBe(400);
    expect(leaked.body.issues[0].message).toMatch(/looks like a credential/);
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(res.status).toBe(201);
    expect(res.body.externalSecrets).toEqual(["stripe"]);
    const manifests = gitops.files.get("projects/shop/dev/manifests.yaml")!;
    expect(manifests).toContain("kind: ClusterSecretStore");
    expect(manifests).toContain("name: shop-dev-corp-vault");
    expect(manifests).toContain("key: shop/dev/stripe");
    expect(manifests).toContain("namespace: eso");
    expect(manifests).not.toContain("kind: Secret\n");
  });

  it("keeps stores to their tiers and scopes", async () => {
    await call("POST", "/api/v1/secret-stores", { ...VAULT, tiers: ["prod"] });
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(res.status).toBe(422);
  });

  it("needs secret_store.manage at the store's scope", async () => {
    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: dev.userId, role: "developer", scopeType: "project", scopeId: projectId });
    expect((await call("POST", "/api/v1/secret-stores", VAULT, dev.cookie)).status).toBe(403);
    await call("POST", "/api/v1/secret-stores", VAULT);
    expect((await call("GET", "/api/v1/secret-stores", undefined, dev.cookie)).body.stores).toEqual([]);
    // Developers still see what their project can use.
    expect((await call("GET", `/api/v1/projects/${projectId}/secret-stores`, undefined, dev.cookie)).body.stores).toHaveLength(1);

    const lead = await signInAsOidcUser(t, { email: "lead@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: lead.userId, role: "org_unit_admin", scopeType: "org_unit", scopeId: teamId });
    const teamStore = { ...VAULT, name: "team-vault", scope: { type: "org_unit", id: teamId } };
    expect((await call("POST", "/api/v1/secret-stores", teamStore, lead.cookie)).status).toBe(201);
    expect((await call("POST", "/api/v1/secret-stores", { ...VAULT, name: "other" }, lead.cookie)).status).toBe(403);
    expect((await call("GET", "/api/v1/secret-stores", undefined, lead.cookie)).body.stores.map((s: { name: string }) => s.name)).toEqual(["team-vault"]);
  });
});

describe("registry credentials", () => {
  const PLAIN = SPEC.replace("    secretEnv: { STRIPE_KEY: stripe.api_key }\n", "").replace(/secrets:\n.*\n$/, "");
  const GHCR = { name: "ghcr-example", description: "Read-only package token", registry: "ghcr.io/example", store: "corp-vault", key: "registries/ghcr", passwordProperty: "token", scope: { type: "global" } };

  it("creates, lists and deletes credentials, and needs a known store", async () => {
    const unknown = await call("POST", "/api/v1/registry-credentials", GHCR);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe("unknown_store");
    await call("POST", "/api/v1/secret-stores", VAULT);
    expect((await call("POST", "/api/v1/registry-credentials", { ...GHCR, registry: "https://ghcr.io" })).status).toBe(400);
    const created = await call("POST", "/api/v1/registry-credentials", GHCR);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ registry: "ghcr.io/example", usernameProperty: "username", passwordProperty: "token" });
    expect((await call("POST", "/api/v1/registry-credentials", GHCR)).status).toBe(409);
    const updated = await call("PUT", `/api/v1/registry-credentials/${created.body.id}`, { ...GHCR, tiers: ["dev", "test"] });
    expect(updated.body.tiers).toEqual(["dev", "test"]);

    // Projects and agents see which registries they can pull from, not where the token lives.
    const project = await call("GET", `/api/v1/projects/${projectId}/secret-stores`);
    expect(project.body.registryCredentials).toEqual([{ name: "ghcr-example", description: "Read-only package token", registry: "ghcr.io/example", tiers: ["dev", "test"], scope: "global" }]);

    expect((await call("GET", "/api/v1/registry-credentials")).body.credentials).toHaveLength(1);
    expect((await call("DELETE", `/api/v1/registry-credentials/${created.body.id}`)).status).toBe(204);
    expect((await call("GET", "/api/v1/registry-credentials")).body.credentials).toHaveLength(0);
  });

  it("deploys a pull secret for images the credential covers", async () => {
    await call("POST", "/api/v1/secret-stores", VAULT);
    await call("POST", "/api/v1/registry-credentials", GHCR);
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: PLAIN });
    expect(res.status).toBe(201);
    const manifests = gitops.files.get("projects/shop/dev/manifests.yaml")!;
    expect(manifests).toContain("name: registry-ghcr-example");
    expect(manifests).toContain("type: kubernetes.io/dockerconfigjson");
    expect(manifests).toContain("key: registries/ghcr");
    expect(manifests).toMatch(/imagePullSecrets:\n\s+- name: registry-ghcr-example/);
  });

  it("refuses a deploy when the credential's store is not usable in the environment", async () => {
    await call("POST", "/api/v1/secret-stores", { ...VAULT, tiers: ["prod"] });
    await call("POST", "/api/v1/registry-credentials", GHCR);
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: PLAIN });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("registry_credential_unavailable");
    expect(res.body.credential).toBe("ghcr-example");
  });
});
