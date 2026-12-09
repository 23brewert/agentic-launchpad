import { describe, expect, it } from "vitest";
import { catalogImagesFromEnv, gitopsFromEnv } from "./config.js";
import { GitHubGitOpsWriter, GitOpsError } from "./gitops.js";

/** A tiny fake of the GitHub Git Data API: one branch, trees as path maps. */
function fakeGitHub(opts: { conflictOnce?: boolean } = {}) {
  const calls: string[] = [];
  const trees = new Map<string, Record<string, string>>([["t0", { "README.md": "hi" }]]);
  const commits = new Map<string, { tree: string }>([["c0", { tree: "t0" }]]);
  let head = "c0";
  let conflict = opts.conflictOnce ?? false;
  let n = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/repos/platform/deployments", "");
    const method = init.method ?? "GET";
    calls.push(`${method} ${path}`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t0ken");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (method === "GET" && path === "/git/ref/heads/main") return json(200, { object: { sha: head } });
    if (method === "GET" && path.startsWith("/git/commits/")) return json(200, { tree: { sha: commits.get(path.split("/").pop()!)!.tree } });
    if (method === "POST" && path === "/git/trees") {
      const files = { ...trees.get(body.base_tree)! };
      for (const entry of body.tree) {
        if (entry.sha === null) {
          // Like GitHub: deleting a path that is not there is an error.
          if (!(entry.path in files)) return json(422, { message: "GitRPC::BadObjectState" });
          delete files[entry.path];
        } else files[entry.path] = entry.content;
      }
      const same = JSON.stringify(files) === JSON.stringify(trees.get(body.base_tree));
      if (same) return json(201, { sha: body.base_tree });
      const sha = `t${++n}`;
      trees.set(sha, files);
      return json(201, { sha });
    }
    if (method === "GET" && path.startsWith("/git/trees/")) {
      const files = trees.get(path.split("/").pop()!)!;
      return json(200, { tree: Object.keys(files).map((p) => ({ path: p, type: "blob" })) });
    }
    if (method === "POST" && path === "/git/commits") {
      const sha = `c${++n}`;
      commits.set(sha, { tree: body.tree });
      return json(201, { sha, html_url: `https://github.com/platform/deployments/commit/${sha}` });
    }
    if (method === "PATCH" && path === "/git/refs/heads/main") {
      if (conflict) {
        conflict = false;
        return json(422, { message: "Update is not a fast forward" });
      }
      head = body.sha;
      return json(200, {});
    }
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
  return { fetchImpl, calls, files: () => trees.get(commits.get(head)!.tree)! };
}

function writer(fake: ReturnType<typeof fakeGitHub>) {
  return new GitHubGitOpsWriter({ repository: "platform/deployments", branch: "main", token: "t0ken", fetch: fake.fetchImpl });
}

describe("GitHubGitOpsWriter", () => {
  it("writes all files in one commit and skips empty commits", async () => {
    const fake = fakeGitHub();
    const w = writer(fake);
    expect(w.fleetRepoUrl).toBe("https://github.com/platform/deployments.git");
    const first = await w.commit({ "projects/shop/dev/fleet.yaml": "a", "projects/shop/dev/manifests.yaml": "b" }, "Deploy");
    expect(first).toMatchObject({ changed: true, url: expect.stringContaining("/commit/") });
    expect(fake.files()).toMatchObject({ "README.md": "hi", "projects/shop/dev/fleet.yaml": "a" });
    const second = await w.commit({ "projects/shop/dev/fleet.yaml": "a" }, "Deploy");
    expect(second).toEqual({ sha: first.sha, changed: false });
  });

  it("removes the listed paths that exist in the same commit", async () => {
    const fake = fakeGitHub();
    const w = writer(fake);
    await w.commit({ "fleet/clusters/a/gitrepos/shop-dev.yaml": "old" }, "Deploy");
    const moved = await w.commit({ "fleet/clusters/b/gitrepos/shop-dev.yaml": "new" }, "Deploy", {
      remove: ["fleet/clusters/a/gitrepos/shop-dev.yaml", "fleet/gitrepos/shop-dev.yaml"],
    });
    expect(moved.changed).toBe(true);
    expect(Object.keys(fake.files()).sort()).toEqual(["README.md", "fleet/clusters/b/gitrepos/shop-dev.yaml"]);
  });

  it("retries once when the branch moved", async () => {
    const fake = fakeGitHub({ conflictOnce: true });
    const result = await writer(fake).commit({ "x.yaml": "1" }, "Deploy");
    expect(result.changed).toBe(true);
    expect(fake.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(2);
  });

  it("reports API failures as GitOpsError", async () => {
    const w = new GitHubGitOpsWriter({
      repository: "platform/deployments",
      branch: "missing",
      token: "t0ken",
      fetch: fakeGitHub().fetchImpl,
    });
    await expect(w.commit({ "x.yaml": "1" }, "Deploy")).rejects.toBeInstanceOf(GitOpsError);
  });
});

describe("GitOps permissions", () => {
  it("names the repository and the missing permission on a 403", async () => {
    const forbidden: typeof fetch = async (input, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return new Response(JSON.stringify({ object: { sha: "a".repeat(40) }, tree: { sha: "b".repeat(40) } }), { status: 200 });
      return new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403 });
    };
    const w = new GitHubGitOpsWriter({ repository: "platform/deployments", branch: "main", token: "t0ken", fetch: forbidden });
    const error = (await w.commit({ "x.yaml": "1" }, "Deploy").catch((e: unknown) => e)) as GitOpsError;
    expect(error).toBeInstanceOf(GitOpsError);
    expect(error.code).toBe("gitops_permission_denied");
    expect(error.message).toContain("platform/deployments");
    expect(error.message).toContain("Contents: read and write");
  });
});

describe("deploy config", () => {
  it("is off until a repository is set, and then needs a token", () => {
    expect(gitopsFromEnv({})).toEqual({});
    expect(() => gitopsFromEnv({ LAUNCHPAD_GITOPS_REPOSITORY: "platform/deployments" })).toThrow(/TOKEN/);
    const { gitops } = gitopsFromEnv({
      LAUNCHPAD_GITOPS_REPOSITORY: "platform/deployments",
      LAUNCHPAD_GITOPS_TOKEN: "x",
      LAUNCHPAD_GITOPS_FLEET_REPO_URL: "https://git.example.com/platform/deployments.git",
      LAUNCHPAD_GITOPS_FLEET_CLIENT_SECRET: "gitops-read",
      LAUNCHPAD_GITOPS_FLEET_WORKSPACE: "fleet-local",
    });
    expect(gitops?.fleetWorkspace).toBe("fleet-local");
    expect(gitops?.fleetRepoUrl).toBe("https://git.example.com/platform/deployments.git");
    expect(gitops?.fleetClientSecretName).toBe("gitops-read");
  });

  it("parses allowed catalog images", () => {
    expect(catalogImagesFromEnv({ LAUNCHPAD_CATALOG_IMAGES: '{"redis":{"default":"r:8"}}' })).toEqual({
      catalogImages: { redis: { default: "r:8" } },
    });
    expect(() => catalogImagesFromEnv({ LAUNCHPAD_CATALOG_IMAGES: "{" })).toThrow(/JSON/);
    expect(() => catalogImagesFromEnv({ LAUNCHPAD_CATALOG_IMAGES: '{"mysql":{}}' })).toThrow();
  });
});
