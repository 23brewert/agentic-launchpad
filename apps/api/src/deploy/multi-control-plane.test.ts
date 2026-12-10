import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, type TestApp } from "../test-utils.js";
import { MemoryGitOpsWriter } from "./gitops.js";

const DIGEST = "sha256:" + "d".repeat(64);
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
let gitops: MemoryGitOpsWriter;
let projectId: string;
let homeAToken: string;

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

async function deployTo(cluster: string) {
  expect((await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster })).status).toBe(204);
  const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
  expect(res.status).toBeLessThan(300);
}

const gitRepos = () => [...gitops.files.keys()].filter((p) => p.includes("gitrepos")).sort();

beforeEach(async () => {
  gitops = new MemoryGitOpsWriter(undefined, undefined, "gitops-read", "fleet-default");
  t = await createTestApp({}, { gitops });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-1042", name: "Payments", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId: team.body.id, costCenter: "CC-1042", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  // One cluster a central Rancher manages, and two that each run their own Rancher (both "local" there).
  await call("POST", "/api/v1/clusters", { name: "rke2-central", baseDomain: "apps.central.example.internal" });
  homeAToken = (await call("POST", "/api/v1/clusters", { name: "home-a", baseDomain: "apps.a.example.internal", fleet: { mode: "standalone" } })).body.token;
  await call("POST", "/api/v1/clusters", { name: "home-b", baseDomain: "apps.b.example.internal", fleet: { mode: "standalone", clientSecretName: "gitops-read-b" } });
  const gates = createGatesRepository(t.conn.db);
  const system = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(system, { projectId, ref: "ghcr.io/example/shop-api:1.0.0", digest: DIGEST });
  await gates.recordPromotion(system, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
});

afterEach(async () => {
  await t.close();
});

describe("independent control planes", () => {
  it("writes a standalone cluster's GitRepo to its own folder, targeting local in fleet-local", async () => {
    await deployTo("home-a");
    expect(gitRepos()).toEqual(["fleet/clusters/home-a/gitrepos/shop-dev.yaml"]);
    const gitRepo = gitops.files.get("fleet/clusters/home-a/gitrepos/shop-dev.yaml")!;
    expect(gitRepo).toContain("namespace: fleet-local");
    expect(gitRepo).toContain("- clusterName: local");
    expect(gitRepo).toContain("clientSecretName: gitops-read");
  });

  it("moves the GitRepo when the environment moves, so only one cluster runs it", async () => {
    await deployTo("home-a");
    await deployTo("home-b");
    expect(gitRepos()).toEqual(["fleet/clusters/home-b/gitrepos/shop-dev.yaml"]);
    expect(gitops.files.get("fleet/clusters/home-b/gitrepos/shop-dev.yaml")).toContain("clientSecretName: gitops-read-b");
    await deployTo("rke2-central");
    expect(gitRepos()).toEqual(["fleet/gitrepos/shop-dev.yaml"]);
    const central = gitops.files.get("fleet/gitrepos/shop-dev.yaml")!;
    expect(central).toContain("- clusterName: rke2-central");
    expect(central).toContain("namespace: fleet-default");
  });

  it("shows each cluster's Fleet target and root GitRepo, and lets an admin change it", async () => {
    const a = await call("GET", "/api/v1/clusters/home-a/fleet");
    expect(a.body.target).toEqual({ clusterName: "local", workspace: "fleet-local", gitRepoDir: "fleet/clusters/home-a/gitrepos", clientSecretName: "gitops-read" });
    expect(a.body.rootGitRepo).toContain("paths: [fleet/clusters/home-a/gitrepos]");
    expect(a.body.rootGitRepo).toContain("namespace: fleet-local");
    const central = await call("GET", "/api/v1/clusters/rke2-central/fleet");
    expect(central.body.rootGitRepo).toContain("paths: [fleet/gitrepos]");

    const changed = await call("PUT", "/api/v1/clusters/rke2-central/fleet", { mode: "central", clusterName: "c-m-abc123" });
    expect(changed.status).toBe(200);
    await deployTo("rke2-central");
    expect(gitops.files.get("fleet/gitrepos/shop-dev.yaml")).toContain("- clusterName: c-m-abc123");
    expect((await call("PUT", "/api/v1/clusters/rke2-central/fleet", { mode: "sideways" })).status).toBe(400);
    expect((await call("PUT", "/api/v1/clusters/nope/fleet", { mode: "central" })).status).toBe(404);
  });

  it("warns on the Fleet tab when no GitRepo watches the cluster's folder in the GitOps repository", async () => {
    expect((await call("GET", "/api/v1/clusters/home-a/fleet")).body.watch.state).toBe("unknown");
    const reportGitRepos = async (repo: string, paths: string[]) => {
      const res = await t.app.inject({
        method: "POST",
        url: "/api/v1/clusters/home-a/status",
        headers: { authorization: `Bearer ${homeAToken}` },
        payload: {
          cluster: "home-a",
          agentVersion: "0.1.0",
          observedAt: new Date().toISOString(),
          environments: [],
          components: {
            observedAt: new Date().toISOString(),
            kubernetesVersion: "v1.35.1+rke2r1",
            distribution: "rke2",
            components: [],
            gitRepos: [{ namespace: "fleet-local", name: "launchpad-home-a", repo, branch: "main", paths, ready: true }],
          },
        },
      });
      expect(res.statusCode).toBe(202);
    };
    await reportGitRepos("https://github.com/example-org/agentic-launchpad.git", ["fleet/clusters/home-a/gitrepos"]);
    const wrong = (await call("GET", "/api/v1/clusters/home-a/fleet")).body.watch;
    expect(wrong.state).toBe("wrong_repo");
    expect(wrong.message).toContain("not the code repository");
    await reportGitRepos("https://git.example.com/platform/deployments", ["fleet/clusters/home-a/gitrepos"]);
    expect((await call("GET", "/api/v1/clusters/home-a/fleet")).body.watch.state).toBe("ok");
    // home-b runs its own Fleet, so home-a's GitRepos say nothing about it.
    expect((await call("GET", "/api/v1/clusters/home-b/fleet")).body.watch.state).toBe("unknown");
  });
});
