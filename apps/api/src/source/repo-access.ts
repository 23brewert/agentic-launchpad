import { readFileSync } from "node:fs";
import type { RepoAccessRecord } from "@launchpad/db";
import { GitHubAppTokenSource } from "../deploy/github-app.js";

type Env = Record<string, string | undefined>;

/** off: no check. warn: check and record, never refuse. require: refuse projects and deploys whose repository Launchpad cannot read. */
export type SourceCheckMode = "off" | "warn" | "require";

export interface RepoAccessChecker {
  readonly mode: SourceCheckMode;
  /** Checks one repository URL. previous is the last record, so a repository that was replaced shows as changed. */
  check(repoUrl: string, previous?: RepoAccessRecord | null): Promise<RepoAccessRecord>;
}

export interface GitHubRepoCheckOptions {
  mode: SourceCheckMode;
  /** REST base: https://api.github.com, or a GitHub Enterprise Server /api/v3 URL. */
  apiUrl?: string;
  /** Returns a token, or undefined for an anonymous check (public repositories only). */
  token?: () => Promise<string | undefined>;
  /** How the token was obtained, for the record. */
  via: "app" | "token" | "anonymous";
  fetch?: typeof fetch;
  now?: () => Date;
}

/** The web host that serves repositories for a GitHub REST base. */
export function githubWebHost(apiUrl: string): string {
  const url = new URL(apiUrl);
  return url.hostname === "api.github.com" ? "github.com" : url.host;
}

/** owner and repo from https://host/owner/repo(.git), or undefined when the URL is not on host. */
export function parseGitHubRepo(repoUrl: string, host: string): { owner: string; repo: string } | undefined {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return undefined;
  }
  if (url.host.toLowerCase() !== host.toLowerCase()) return undefined;
  const [owner, repo] = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "").split("/");
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return undefined;
  return { owner, repo };
}

/**
 * Checks that Launchpad can read a project's source repository on GitHub or
 * GitHub Enterprise Server, and records its id and visibility. It reads only
 * repository metadata, never code. Other hosts are recorded as unsupported.
 */
export class GitHubRepoAccessChecker implements RepoAccessChecker {
  readonly mode: SourceCheckMode;
  private readonly api: string;
  private readonly host: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: GitHubRepoCheckOptions) {
    this.mode = options.mode;
    this.api = (options.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.host = githubWebHost(this.api);
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async check(repoUrl: string, previous?: RepoAccessRecord | null): Promise<RepoAccessRecord> {
    const checkedAt = this.now().toISOString();
    const via = this.options.via;
    const parsed = parseGitHubRepo(repoUrl, this.host);
    if (!parsed) {
      return {
        status: "unsupported_host",
        checkedAt,
        message: `Launchpad checks repositories on ${this.host} only; this one was not checked.`,
      };
    }
    let res: Response;
    try {
      const token = await this.options.token?.();
      res = await this.fetchImpl(`${this.api}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`, {
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "agentic-launchpad",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        // Air-gapped installs must not hang project creation.
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return { status: "error", checkedAt, via, message: `Could not reach ${this.host}: ${(error as Error).message}` };
    }
    if (res.status === 200) {
      const body = (await res.json().catch(() => ({}))) as { id?: number; full_name?: string; private?: boolean; visibility?: string };
      const repoId = body.id !== undefined ? String(body.id) : undefined;
      const visibility = body.visibility === "public" || body.visibility === "private" || body.visibility === "internal" ? body.visibility : body.private ? "private" : "public";
      const record = {
        checkedAt,
        via,
        ...(repoId ? { repoId } : {}),
        ...(body.full_name ? { fullName: body.full_name } : {}),
        visibility,
      } as const;
      if (previous?.repoId && repoId && previous.repoId !== repoId) {
        return {
          ...record,
          status: "changed",
          message: `${body.full_name ?? repoUrl} is now a different repository (id ${repoId}, was ${previous.repoId}). It may have been deleted and re-created or renamed over. Confirm it is the right one, then recheck.`,
        };
      }
      return { ...record, status: "accessible", message: `Launchpad can read ${body.full_name ?? repoUrl} (${visibility}).` };
    }
    if (res.status === 404 || res.status === 403) {
      return {
        status: "not_found",
        checkedAt,
        via,
        message:
          via === "anonymous"
            ? `${parsed.owner}/${parsed.repo} was not found. It may be private: Launchpad has no GitHub credentials for source checks, so it sees public repositories only.`
            : `${parsed.owner}/${parsed.repo} was not found, or Launchpad's ${via === "app" ? "GitHub App installation" : "token"} cannot read it. Install the App on the repository or grant the token access.`,
      };
    }
    if (res.status === 401) return { status: "error", checkedAt, via, message: `${this.host} rejected Launchpad's credentials (401). An admin renews the source check token or App key.` };
    return { status: "error", checkedAt, via, message: `${this.host} answered ${res.status}; try again later.` };
  }
}

/**
 * Whether a record blocks in require mode. A deploy is blocked only by a
 * repository Launchpad could not read or that changed; creating or changing
 * a project's repository is also blocked when the check itself failed.
 */
export function blocksInRequireMode(record: RepoAccessRecord | null | undefined, when: "deploy" | "save"): boolean {
  if (!record) return false;
  if (record.status === "not_found" || record.status === "changed") return true;
  return when === "save" && record.status === "error";
}

function readSecret(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim();
  return env[name]?.trim() || undefined;
}

/**
 * Builds the source repository check from LAUNCHPAD_SOURCE_*:
 * LAUNCHPAD_SOURCE_CHECK is off, warn (default) or require. Credentials, best
 * first: the GitOps GitHub App with LAUNCHPAD_SOURCE_GITHUB_APP_INSTALLATION_ID
 * (or the GitOps installation), then LAUNCHPAD_SOURCE_GITHUB_TOKEN(_FILE),
 * then anonymous (public repositories only).
 */
export function sourceCheckFromEnv(env: Env): { sourceCheck?: RepoAccessChecker } {
  const mode = (env.LAUNCHPAD_SOURCE_CHECK?.trim().toLowerCase() || "warn") as SourceCheckMode;
  if (!["off", "warn", "require"].includes(mode)) throw new Error("LAUNCHPAD_SOURCE_CHECK must be off, warn or require");
  if (mode === "off") return {};
  const apiUrl = env.LAUNCHPAD_SOURCE_GITHUB_API_URL?.trim() || env.LAUNCHPAD_GITOPS_API_URL?.trim() || undefined;
  const installationId = env.LAUNCHPAD_SOURCE_GITHUB_APP_INSTALLATION_ID?.trim() || env.LAUNCHPAD_GITOPS_APP_INSTALLATION_ID?.trim();
  const appId = env.LAUNCHPAD_GITOPS_APP_ID?.trim();
  const keyFile = env.LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE;
  const base = { mode, ...(apiUrl ? { apiUrl } : {}) };
  if (appId && installationId && keyFile) {
    // Not narrowed to one repository: every repository the installation can see, metadata only.
    const source = new GitHubAppTokenSource({ appId, installationId, privateKey: readFileSync(keyFile, "utf8"), ...(apiUrl ? { apiUrl } : {}) });
    return { sourceCheck: new GitHubRepoAccessChecker({ ...base, via: "app", token: () => source.token() }) };
  }
  const token = readSecret(env, "LAUNCHPAD_SOURCE_GITHUB_TOKEN");
  if (token) return { sourceCheck: new GitHubRepoAccessChecker({ ...base, via: "token", token: async () => token }) };
  return { sourceCheck: new GitHubRepoAccessChecker({ ...base, via: "anonymous" }) };
}
