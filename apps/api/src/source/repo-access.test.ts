import { describe, expect, it } from "vitest";
import {
  BitbucketRepoAccessChecker,
  blocksInRequireMode,
  GitHubRepoAccessChecker,
  GitLabRepoAccessChecker,
  githubWebHost,
  MultiForgeRepoAccessChecker,
  parseGitHubRepo,
  sourceCheckFromEnv,
} from "./repo-access.js";

function fakeFetch(status: number, body: object = {}) {
  const calls: { url: string; auth?: string }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const now = () => new Date("2026-12-12T00:00:00Z");

describe("source repository check", () => {
  it("parses GitHub and GitHub Enterprise Server URLs", () => {
    expect(githubWebHost("https://api.github.com")).toBe("github.com");
    expect(githubWebHost("https://git.example.internal/api/v3")).toBe("git.example.internal");
    expect(parseGitHubRepo("https://github.com/example/shop.git", "github.com")).toEqual({ owner: "example", repo: "shop" });
    expect(parseGitHubRepo("https://gitlab.com/example/shop", "github.com")).toBeUndefined();
    expect(parseGitHubRepo("https://github.com/example", "github.com")).toBeUndefined();
  });

  it("records id and visibility of a readable repository", async () => {
    const { impl, calls } = fakeFetch(200, { id: 42, full_name: "example/shop", private: true, visibility: "private" });
    const checker = new GitHubRepoAccessChecker({ mode: "warn", via: "token", token: async () => "t0ken", fetch: impl, now });
    const record = await checker.check("https://github.com/example/shop");
    expect(record).toMatchObject({ status: "accessible", repoId: "42", fullName: "example/shop", visibility: "private", via: "token", checkedAt: "2026-12-12T00:00:00.000Z" });
    expect(calls[0]).toEqual({ url: "https://api.github.com/repos/example/shop", auth: "Bearer t0ken" });
  });

  it("flags a repository that was replaced under the same URL", async () => {
    const { impl } = fakeFetch(200, { id: 43, full_name: "example/shop", visibility: "public" });
    const checker = new GitHubRepoAccessChecker({ mode: "require", via: "anonymous", fetch: impl, now });
    const record = await checker.check("https://github.com/example/shop", { status: "accessible", checkedAt: "x", message: "", repoId: "42" });
    expect(record.status).toBe("changed");
    expect(blocksInRequireMode(record, "deploy")).toBe(true);
  });

  it("explains a private repository seen without credentials", async () => {
    const { impl, calls } = fakeFetch(404, { message: "Not Found" });
    const checker = new GitHubRepoAccessChecker({ mode: "warn", via: "anonymous", fetch: impl, now });
    const record = await checker.check("https://github.com/example/secret");
    expect(record.status).toBe("not_found");
    expect(record.message).toMatch(/public repositories only/);
    expect(calls[0]!.auth).toBeUndefined();
  });

  it("does not check other hosts and blocks saves, not deploys, when GitHub fails", async () => {
    const { impl, calls } = fakeFetch(502);
    const checker = new GitHubRepoAccessChecker({ mode: "require", via: "anonymous", fetch: impl, now });
    const other = await checker.check("https://gitlab.com/example/shop");
    expect(other.status).toBe("unsupported_host");
    expect(blocksInRequireMode(other, "save")).toBe(false);
    expect(calls).toHaveLength(0);
    const failed = await checker.check("https://github.com/example/shop");
    expect(failed.status).toBe("error");
    expect(blocksInRequireMode(failed, "save")).toBe(true);
    expect(blocksInRequireMode(failed, "deploy")).toBe(false);
  });

  it("reads its mode and credentials from the environment", () => {
    expect((sourceCheckFromEnv({}).sourceCheck as MultiForgeRepoAccessChecker).hosts).toEqual(["github.com", "gitlab.com", "bitbucket.org"]);
    const self = sourceCheckFromEnv({ LAUNCHPAD_SOURCE_GITLAB_URL: "https://gitlab.example.internal", LAUNCHPAD_SOURCE_BITBUCKET_URL: "https://bitbucket.example.internal/bb" });
    expect((self.sourceCheck as MultiForgeRepoAccessChecker).hosts).toEqual(["github.com", "gitlab.example.internal", "bitbucket.example.internal"]);
    expect(sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "off" })).toEqual({});
    expect(sourceCheckFromEnv({}).sourceCheck?.mode).toBe("warn");
    expect(sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "require", LAUNCHPAD_SOURCE_GITHUB_TOKEN: "x" }).sourceCheck?.mode).toBe("require");
    expect(() => sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "strict" })).toThrow(/off, warn or require/);
  });
});

describe("GitLab and Bitbucket source checks", () => {
  it("reads GitLab projects in nested groups, with a token", async () => {
    const { impl, calls } = fakeFetch(200, { id: 7, path_with_namespace: "acme/payments/shop", visibility: "internal" });
    const checker = new GitLabRepoAccessChecker({ mode: "warn", via: "token", token: async () => "glpat", fetch: impl, now });
    const record = await checker.check("https://gitlab.com/acme/payments/shop.git");
    expect(record).toMatchObject({ status: "accessible", repoId: "7", fullName: "acme/payments/shop", visibility: "internal", via: "token" });
    expect(calls[0]).toEqual({ url: "https://gitlab.com/api/v4/projects/acme%2Fpayments%2Fshop", auth: "Bearer glpat" });
    await checker.check("https://gitlab.com/acme/shop/-/tree/main");
    expect(calls[1]!.url).toBe("https://gitlab.com/api/v4/projects/acme%2Fshop");
  });

  it("uses a self-managed GitLab's relative path, and explains a missing grant", async () => {
    const { impl, calls } = fakeFetch(404, { message: "404 Project Not Found" });
    const checker = new GitLabRepoAccessChecker({ mode: "require", via: "token", url: "https://git.example.internal/gitlab", token: async () => "t", fetch: impl, now });
    const record = await checker.check("https://git.example.internal/gitlab/acme/shop");
    expect(calls[0]!.url).toBe("https://git.example.internal/gitlab/api/v4/projects/acme%2Fshop");
    expect(record.status).toBe("not_found");
    expect(record.message).toContain("read_api");
  });

  it("reads Bitbucket Cloud with an API token and username, and notices a replaced repository", async () => {
    const { impl, calls } = fakeFetch(200, { uuid: "{0c8f}", full_name: "acme/shop", is_private: true });
    const checker = new BitbucketRepoAccessChecker({ mode: "require", via: "token", username: "launchpad-bot", token: async () => "api-token", fetch: impl, now });
    const record = await checker.check("https://bitbucket.org/acme/Shop.git", { status: "accessible", checkedAt: "x", message: "", repoId: "{9999}" });
    expect(calls[0]).toEqual({ url: "https://api.bitbucket.org/2.0/repositories/acme/shop", auth: `Basic ${Buffer.from("launchpad-bot:api-token").toString("base64")}` });
    expect(record).toMatchObject({ status: "changed", repoId: "{0c8f}", visibility: "private" });
  });

  it("reads Bitbucket Data Center browse, clone and SSH URLs", async () => {
    const { impl, calls } = fakeFetch(200, { id: 12, slug: "shop", project: { key: "PAY" }, public: false });
    const checker = new BitbucketRepoAccessChecker({ mode: "warn", via: "token", url: "https://bitbucket.example.internal", token: async () => "http-token", fetch: impl, now });
    const browse = await checker.check("https://bitbucket.example.internal/projects/PAY/repos/shop/browse");
    expect(browse).toMatchObject({ status: "accessible", repoId: "12", fullName: "PAY/shop", visibility: "private" });
    await checker.check("https://bitbucket.example.internal/scm/pay/shop.git");
    await checker.check("https://bitbucket.example.internal/pay/shop");
    expect(calls.map((c) => c.url)).toEqual([
      "https://bitbucket.example.internal/rest/api/1.0/projects/PAY/repos/shop",
      "https://bitbucket.example.internal/rest/api/1.0/projects/pay/repos/shop",
      "https://bitbucket.example.internal/rest/api/1.0/projects/pay/repos/shop",
    ]);
    expect(calls[0]!.auth).toBe("Bearer http-token");
  });

  it("routes each URL to its forge and names the hosts it checks", async () => {
    const gh = fakeFetch(200, { id: 1, full_name: "acme/a", visibility: "public" });
    const gl = fakeFetch(200, { id: 2, path_with_namespace: "acme/b", visibility: "private" });
    const multi = new MultiForgeRepoAccessChecker("warn", [
      { host: "github.com", checker: new GitHubRepoAccessChecker({ mode: "warn", via: "anonymous", fetch: gh.impl, now }) },
      { host: "gitlab.example.internal:8443", checker: new GitLabRepoAccessChecker({ mode: "warn", via: "anonymous", url: "https://gitlab.example.internal:8443", fetch: gl.impl, now }) },
    ], now);
    expect((await multi.check("https://github.com/acme/a")).repoId).toBe("1");
    // SSH remotes lose the port when Launchpad turns them into https URLs.
    expect((await multi.check("https://gitlab.example.internal/acme/b")).repoId).toBe("2");
    const other = await multi.check("https://code.example.com/acme/c");
    expect(other.status).toBe("unsupported_host");
    expect(other.message).toContain("github.com, gitlab.example.internal:8443");
  });
});
