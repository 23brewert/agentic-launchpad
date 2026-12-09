import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "../test-utils.js";
import { MemoryGitOpsWriter } from "./gitops.js";

const DIGEST_WEB = "sha256:" + "a".repeat(64);
const DIGEST_API = "sha256:" + "b".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    ingress: { path: / }
    uses: [db]
  - name: api
    image: ghcr.io/example/shop-api
    port: 9000
dependencies:
  - { name: db, kind: postgres }
`;

let t: TestApp;
let cookie: string;
let gitops: MemoryGitOpsWriter;
let projectId: string;

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object, c = cookie) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie: c } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function admit(ref: string, digest: string, tier: "dev" | "test") {
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref, digest });
  await gates.recordPromotion(actor, {
    imageId: image.id,
    projectId,
    fromTier: null,
    toTier: tier,
    outcome: "admitted",
    blocking: [],
    checks: [],
  });
}

beforeEach(async () => {
  gitops = new MemoryGitOpsWriter(undefined, undefined, "gitops-read", "fleet-local");
  t = await createTestApp({}, { gitops });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  const project = await call("POST", "/api/v1/projects", {
    slug: "shop",
    name: "Shop",
    teamId: team.body.id,
    costCenter: "CC-1042",
    repoUrl: "https://git.example.com/acme/shop",
  });
  projectId = project.body.id;
  await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal", ingressClassName: "nginx" });
});

afterEach(async () => {
  await t.close();
});

describe("deploy", () => {
  it("renders the admitted images and commits a Fleet bundle", async () => {
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
    await admit("ghcr.io/example/shop-web:1.0.0", DIGEST_WEB, "dev");
    await admit("ghcr.io/example/shop-api:1.0.0", DIGEST_API, "dev");

    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      cluster: "rke2-dev",
      namespace: "shop-dev",
      images: {
        web: `ghcr.io/example/shop-web:1.0.0@${DIGEST_WEB}`,
        api: `ghcr.io/example/shop-api:1.0.0@${DIGEST_API}`,
      },
      urls: { web: "http://web-shop-dev.apps.example.internal/" },
      commit: { changed: true },
    });
    expect(res.body.files.sort()).toEqual([
      "fleet/gitrepos/shop-dev.yaml",
      "projects/shop/dev/fleet.yaml",
      "projects/shop/dev/manifests.yaml",
    ]);

    const manifests = gitops.files.get("projects/shop/dev/manifests.yaml")!;
    expect(manifests).toContain(`image: ghcr.io/example/shop-web:1.0.0@${DIGEST_WEB}`);
    expect(manifests).toContain("launchpad/team: payments");
    expect(manifests).toContain("launchpad/cost-center: CC-1042");
    expect(manifests).toContain("ingressClassName: nginx");
    const gitRepo = gitops.files.get("fleet/gitrepos/shop-dev.yaml")!;
    expect(gitRepo).toContain(`repo: ${gitops.fleetRepoUrl}`);
    expect(gitRepo).toContain("- clusterName: rke2-dev");
    expect(gitRepo).toContain("clientSecretName: gitops-read");
    expect(gitRepo).toContain("namespace: fleet-local");
    expect(gitops.commits[0]!.message).toMatch(/^Deploy shop to dev on rke2-dev/);

    // Deploying the same thing again changes nothing.
    const again = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(again.status).toBe(200);
    expect(again.body.commit.changed).toBe(false);
    expect(gitops.commits).toHaveLength(1);

    const audit = await call("GET", `/api/v1/audit?resourceType=project&resourceId=${projectId}`);
    expect(audit.body.items.some((e: { action: string }) => e.action === "environment.deploy")).toBe(true);
  });

  it("uses only images admitted to the target tier", async () => {
    await call("PUT", `/api/v1/projects/${projectId}/environments/test/cluster`, { cluster: "rke2-dev" });
    await admit("ghcr.io/example/shop-web:1.0.0", DIGEST_WEB, "test");
    await admit("ghcr.io/example/shop-api:1.0.0", DIGEST_API, "dev");
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/test/deploy`, { spec: SPEC });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "images_not_admitted", services: ["api"] });
    expect(gitops.commits).toHaveLength(0);
  });

  it("explains what is missing before anything is committed", async () => {
    const url = `/api/v1/projects/${projectId}/environments/dev/deploy`;
    expect((await call("POST", url, { spec: SPEC })).body.error).toBe("not_placed");
    await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
    const bad = await call("POST", url, { spec: "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\nservices: []\n" });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "invalid_spec", issues: [{ path: "services" }] });
    await admit("ghcr.io/example/shop-web:1.0.0", DIGEST_WEB, "dev");
    await admit("ghcr.io/example/shop-api:1.0.0", DIGEST_API, "dev");
    const otherName = await call("POST", url, { spec: SPEC.replace("name: shop", "name: other") });
    expect(otherName).toMatchObject({ status: 422, body: { error: "render_failed" } });
    expect(gitops.commits).toHaveLength(0);
  });

  it("needs project.deploy", async () => {
    const viewer = await signInAsOidcUser(t, { email: "viewer@example.com" });
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC }, viewer.cookie);
    expect(res.status).toBe(403);
  });
});

