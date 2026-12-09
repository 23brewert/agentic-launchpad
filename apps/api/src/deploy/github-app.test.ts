import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitopsFromEnv } from "./config.js";
import { GitHubAppTokenSource } from "./github-app.js";
import { GitHubGitOpsWriter, GitOpsError } from "./gitops.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

function fakeGitHub(now: () => number) {
  const calls: { url: string; auth: string; body?: unknown }[] = [];
  let minted = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const auth = String((init.headers as Record<string, string>).authorization);
    calls.push({ url, auth, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.endsWith("/access_tokens")) {
      minted++;
      return new Response(JSON.stringify({ token: `ghs_${minted}`, expires_at: new Date(now() + 3_600_000).toISOString() }), { status: 201 });
    }
    return new Response(JSON.stringify({ object: { sha: "a" }, tree: { sha: "t" }, sha: "t" }), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("GitHub App tokens for GitOps", () => {
  it("signs a short app JWT with the App's key", () => {
    const source = new GitHubAppTokenSource({ appId: "123456", installationId: "42", privateKey: PEM, now: () => 1_800_000_000_000 });
    const [h, p, s] = source.appJwt().split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iss: "123456", iat: 1_800_000_000 - 60, exp: 1_800_000_000 - 60 + 540 });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("mints a token narrowed to the repository and reuses it until near expiry", async () => {
    let clock = 1_800_000_000_000;
    const gh = fakeGitHub(() => clock);
    const source = new GitHubAppTokenSource({ appId: "123456", installationId: "42", privateKey: PEM, repository: "deployments", fetch: gh.fetchImpl, now: () => clock });
    const [a, b] = await Promise.all([source.token(), source.token()]);
    expect([a, b]).toEqual(["ghs_1", "ghs_1"]);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]!.url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(gh.calls[0]!.auth).toMatch(/^Bearer ey/);
    expect(gh.calls[0]!.body).toEqual({ repositories: ["deployments"], permissions: { contents: "write" } });
    clock += 50 * 60_000;
    expect(await source.token()).toBe("ghs_1");
    clock += 6 * 60_000; // within five minutes of expiry
    expect(await source.token()).toBe("ghs_2");
  });

  it("explains a refused token request", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })) as unknown as typeof fetch;
    const source = new GitHubAppTokenSource({ appId: "1", installationId: "2", privateKey: PEM, fetch: fetchImpl });
    await expect(source.token()).rejects.toThrow(/401: Bad credentials/);
    expect(() => new GitHubAppTokenSource({ appId: "1", installationId: "2", privateKey: "nope" })).toThrow(GitOpsError);
    expect(() => new GitHubAppTokenSource({ appId: "x y", installationId: "2", privateKey: PEM })).toThrow(/App ID/);
  });

  it("commits with the installation token", async () => {
    const clock = 1_800_000_000_000;
    const gh = fakeGitHub(() => clock);
    const source = new GitHubAppTokenSource({ appId: "123456", installationId: "42", privateKey: PEM, fetch: gh.fetchImpl, now: () => clock });
    const writer = new GitHubGitOpsWriter({ repository: "platform/deployments", branch: "main", token: () => source.token(), fetch: gh.fetchImpl });
    await writer.commit({ "a.yaml": "x" }, "Deploy");
    expect(gh.calls.filter((c) => c.url.includes("/repos/")).every((c) => c.auth === "Bearer ghs_1")).toBe(true);
  });

  it("is configured from env, and needs every App setting", () => {
    const dir = mkdtempSync(join(tmpdir(), "lp-app-"));
    writeFileSync(join(dir, "key.pem"), PEM);
    const base = { LAUNCHPAD_GITOPS_REPOSITORY: "platform/deployments", LAUNCHPAD_GITOPS_APP_ID: "123456" };
    expect(() => gitopsFromEnv(base)).toThrow(/INSTALLATION_ID/);
    const { gitops } = gitopsFromEnv({ ...base, LAUNCHPAD_GITOPS_APP_INSTALLATION_ID: "42", LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE: join(dir, "key.pem") });
    expect(gitops?.fleetRepoUrl).toBe("https://github.com/platform/deployments.git");
  });
});
