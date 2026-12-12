import { describe, expect, it } from "vitest";
import { blocksInRequireMode, GitHubRepoAccessChecker, githubWebHost, parseGitHubRepo, sourceCheckFromEnv } from "./repo-access.js";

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
    expect(sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "off" })).toEqual({});
    expect(sourceCheckFromEnv({}).sourceCheck?.mode).toBe("warn");
    expect(sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "require", LAUNCHPAD_SOURCE_GITHUB_TOKEN: "x" }).sourceCheck?.mode).toBe("require");
    expect(() => sourceCheckFromEnv({ LAUNCHPAD_SOURCE_CHECK: "strict" })).toThrow(/off, warn or require/);
  });
});
