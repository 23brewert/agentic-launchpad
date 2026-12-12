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
  readonly host: string;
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

/** What a forge answered for a readable repository, before Launchpad compares it with the last check. */
interface ForgeRepo {
  repoId?: string;
  fullName?: string;
  visibility: "public" | "private" | "internal";
}

interface ForgeCheckOptions {
  mode: SourceCheckMode;
  via: "app" | "token" | "anonymous";
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * The parts every forge shares: the request with a timeout, the replaced
 * repository check and the not found message. Subclasses say how to address a
 * repository and read the answer.
 */
abstract class ForgeRepoAccessChecker implements RepoAccessChecker {
  readonly mode: SourceCheckMode;
  abstract readonly host: string;
  protected abstract readonly forge: string;
  protected readonly fetchImpl: typeof fetch;
  protected readonly now: () => Date;

  constructor(protected readonly base: ForgeCheckOptions) {
    this.mode = base.mode;
    this.fetchImpl = base.fetch ?? fetch;
    this.now = base.now ?? (() => new Date());
  }

  /** The metadata URL for a repository URL on this host, or undefined when the URL is not one. */
  protected abstract metadataUrl(repoUrl: string): { url: string; name: string } | undefined;
  protected abstract headers(): Promise<Record<string, string>>;
  protected abstract read(body: Record<string, unknown>): ForgeRepo;
  /** What to do when the repository is not visible to these credentials. */
  protected abstract grantHint(): string;

  async check(repoUrl: string, previous?: RepoAccessRecord | null): Promise<RepoAccessRecord> {
    const checkedAt = this.now().toISOString();
    const via = this.base.via;
    const target = this.metadataUrl(repoUrl);
    if (!target) return { status: "unsupported_host", checkedAt, message: `${repoUrl} is not a ${this.forge} repository URL on ${this.host}; it was not checked.` };
    let res: Response;
    try {
      res = await this.fetchImpl(target.url, { headers: { accept: "application/json", "user-agent": "agentic-launchpad", ...(await this.headers()) }, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      return { status: "error", checkedAt, via, message: `Could not reach ${this.host}: ${(error as Error).message}` };
    }
    if (res.status === 200) {
      const found = this.read((await res.json().catch(() => ({}))) as Record<string, unknown>);
      const name = found.fullName ?? target.name;
      const record = { checkedAt, via, ...(found.repoId ? { repoId: found.repoId } : {}), ...(found.fullName ? { fullName: found.fullName } : {}), visibility: found.visibility } as const;
      if (previous?.repoId && found.repoId && previous.repoId !== found.repoId) {
        return {
          ...record,
          status: "changed",
          message: `${name} is now a different repository (id ${found.repoId}, was ${previous.repoId}). It may have been deleted and re-created or renamed over. Confirm it is the right one, then recheck.`,
        };
      }
      return { ...record, status: "accessible", message: `Launchpad can read ${name} (${found.visibility}).` };
    }
    if (res.status === 404 || res.status === 403) {
      return {
        status: "not_found",
        checkedAt,
        via,
        message:
          via === "anonymous"
            ? `${target.name} was not found. It may be private: Launchpad has no ${this.forge} credentials for source checks, so it sees public repositories only.`
            : `${target.name} was not found, or Launchpad's ${this.forge} token cannot read it. ${this.grantHint()}`,
      };
    }
    if (res.status === 401) return { status: "error", checkedAt, via, message: `${this.host} rejected Launchpad's credentials (401). An admin renews the ${this.forge} source check token.` };
    return { status: "error", checkedAt, via, message: `${this.host} answered ${res.status}; try again later.` };
  }
}

/** The host name without a port: SSH remotes become https URLs without the forge's port. */
const hostName = (host: string) => host.toLowerCase().replace(/:\d+$/, "");

/** The path segments of a repository URL on host, without .git, or undefined when it is elsewhere. */
function repoPath(repoUrl: string, host: string, basePath = ""): string[] | undefined {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return undefined;
  }
  if (url.hostname.toLowerCase() !== hostName(host)) return undefined;
  let path = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  if (basePath && path.toLowerCase().startsWith(basePath.toLowerCase())) path = path.slice(basePath.length);
  const parts = path.replace(/^\/+/, "").split("/").filter(Boolean);
  return parts.every((p) => /^[A-Za-z0-9_.~-]+$/.test(p)) ? parts : undefined;
}

export interface GitLabRepoCheckOptions extends ForgeCheckOptions {
  /** GitLab web URL: https://gitlab.com (default) or a self-managed instance, with its relative path if any. */
  url?: string;
  /** A token with read_api (personal, group or project access token). Undefined checks anonymously. */
  token?: () => Promise<string | undefined>;
}

/** GitLab.com and self-managed GitLab: GET /api/v4/projects/:path, metadata only. */
export class GitLabRepoAccessChecker extends ForgeRepoAccessChecker {
  readonly host: string;
  protected readonly forge = "GitLab";
  private readonly web: string;
  private readonly basePath: string;

  constructor(private readonly options: GitLabRepoCheckOptions) {
    super(options);
    const url = new URL(options.url ?? "https://gitlab.com");
    this.host = url.host;
    this.basePath = url.pathname.replace(/\/+$/, "");
    this.web = `${url.origin}${this.basePath}`;
  }

  protected metadataUrl(repoUrl: string) {
    const parts = repoPath(repoUrl, this.host, this.basePath);
    // Groups nest: group/subgroup/project. A URL with /-/ points inside a project.
    if (!parts || parts.length < 2) return undefined;
    const cut = parts.indexOf("-");
    const path = (cut > 0 ? parts.slice(0, cut) : parts).join("/");
    if (path.split("/").length < 2) return undefined;
    return { url: `${this.web}/api/v4/projects/${encodeURIComponent(path)}`, name: path };
  }

  protected async headers(): Promise<Record<string, string>> {
    const token = await this.options.token?.();
    return token ? { authorization: `Bearer ${token}` } : {};
  }

  protected read(body: Record<string, unknown>): ForgeRepo {
    const visibility = body.visibility === "public" || body.visibility === "internal" ? body.visibility : "private";
    return {
      visibility,
      ...(typeof body.id === "number" || typeof body.id === "string" ? { repoId: String(body.id) } : {}),
      ...(typeof body.path_with_namespace === "string" ? { fullName: body.path_with_namespace } : {}),
    };
  }

  protected grantHint() {
    return "Give the token read_api and at least Reporter access to the project or its group.";
  }
}

export interface BitbucketRepoCheckOptions extends ForgeCheckOptions {
  /** https://bitbucket.org (default, Bitbucket Cloud) or a Bitbucket Data Center base URL. */
  url?: string;
  /** Cloud: an access token, or with username an API token or app password. Data Center: an HTTP access token. */
  token?: () => Promise<string | undefined>;
  /** Cloud only: the account the API token or app password belongs to (Basic auth). */
  username?: string;
}

/**
 * Bitbucket Cloud (GET api.bitbucket.org/2.0/repositories/:workspace/:slug)
 * and Bitbucket Data Center (GET /rest/api/1.0/projects/:key/repos/:slug).
 */
export class BitbucketRepoAccessChecker extends ForgeRepoAccessChecker {
  readonly host: string;
  protected readonly forge = "Bitbucket";
  private readonly cloud: boolean;
  private readonly web: string;
  private readonly basePath: string;

  constructor(private readonly options: BitbucketRepoCheckOptions) {
    super(options);
    const url = new URL(options.url ?? "https://bitbucket.org");
    this.host = url.host;
    this.cloud = url.hostname === "bitbucket.org";
    this.basePath = url.pathname.replace(/\/+$/, "");
    this.web = `${url.origin}${this.basePath}`;
  }

  protected metadataUrl(repoUrl: string) {
    const parts = repoPath(repoUrl, this.host, this.basePath);
    if (!parts) return undefined;
    if (this.cloud) {
      const [workspace, slug] = parts;
      if (!workspace || !slug) return undefined;
      return { url: `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug.toLowerCase())}`, name: `${workspace}/${slug}` };
    }
    // Data Center: /projects/KEY/repos/slug(/browse), /scm/key/slug, or /users/name/repos/slug.
    let project: string | undefined;
    let slug: string | undefined;
    if ((parts[0] === "projects" || parts[0] === "users") && parts[2] === "repos") [project, slug] = [parts[0] === "users" ? `~${parts[1]}` : parts[1], parts[3]];
    else if (parts[0] === "scm") [project, slug] = [parts[1], parts[2]];
    // An SSH remote (ssh://git@host:7999/key/slug.git) arrives as https://host/key/slug.
    else if (parts.length === 2) [project, slug] = [parts[0], parts[1]];
    if (!project || !slug) return undefined;
    return { url: `${this.web}/rest/api/1.0/projects/${encodeURIComponent(project)}/repos/${encodeURIComponent(slug)}`, name: `${project}/${slug}` };
  }

  protected async headers(): Promise<Record<string, string>> {
    const token = await this.options.token?.();
    if (!token) return {};
    if (this.cloud && this.options.username) return { authorization: `Basic ${Buffer.from(`${this.options.username}:${token}`).toString("base64")}` };
    return { authorization: `Bearer ${token}` };
  }

  protected read(body: Record<string, unknown>): ForgeRepo {
    if (this.cloud) {
      return {
        visibility: body.is_private === false ? "public" : "private",
        ...(typeof body.uuid === "string" ? { repoId: body.uuid } : {}),
        ...(typeof body.full_name === "string" ? { fullName: body.full_name } : {}),
      };
    }
    const project = (body.project ?? {}) as { key?: unknown };
    return {
      visibility: body.public === true ? "public" : "private",
      ...(typeof body.id === "number" ? { repoId: String(body.id) } : {}),
      ...(typeof project.key === "string" && typeof body.slug === "string" ? { fullName: `${project.key}/${body.slug}` } : {}),
    };
  }

  protected grantHint() {
    return this.cloud
      ? "Give the token read access to the repository (scope repository, or read:repository:bitbucket for API tokens)."
      : "Give the HTTP access token Project read or Repository read on it.";
  }
}

/** Routes each repository URL to the checker for its host. */
export class MultiForgeRepoAccessChecker implements RepoAccessChecker {
  constructor(
    readonly mode: SourceCheckMode,
    private readonly checkers: { host: string; checker: RepoAccessChecker }[],
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The hosts Launchpad can check, for messages and the portal. */
  get hosts(): string[] {
    return this.checkers.map((c) => c.host);
  }

  async check(repoUrl: string, previous?: RepoAccessRecord | null): Promise<RepoAccessRecord> {
    let host: string | undefined;
    try {
      host = new URL(repoUrl).hostname.toLowerCase();
    } catch {
      host = undefined;
    }
    const match = this.checkers.find((c) => hostName(c.host) === host);
    if (match) return match.checker.check(repoUrl, previous);
    return {
      status: "unsupported_host",
      checkedAt: this.now().toISOString(),
      message: `Launchpad checks repositories on ${this.hosts.join(", ")}; this one was not checked. An admin can add its forge under sourceCheck in the Helm values.`,
    };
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
 * LAUNCHPAD_SOURCE_CHECK is off, warn (default) or require.
 *
 * GitHub is always checked. Credentials, best first: the GitOps GitHub App
 * with LAUNCHPAD_SOURCE_GITHUB_APP_INSTALLATION_ID (or the GitOps
 * installation), then LAUNCHPAD_SOURCE_GITHUB_TOKEN(_FILE), then anonymous
 * (public repositories only).
 *
 * GitLab is checked on LAUNCHPAD_SOURCE_GITLAB_URL (default gitlab.com) with
 * LAUNCHPAD_SOURCE_GITLAB_TOKEN(_FILE). Bitbucket is checked on
 * LAUNCHPAD_SOURCE_BITBUCKET_URL (default bitbucket.org) with
 * LAUNCHPAD_SOURCE_BITBUCKET_TOKEN(_FILE) and, for Cloud API tokens or app
 * passwords, LAUNCHPAD_SOURCE_BITBUCKET_USERNAME. Without a token they check
 * anonymously.
 */
export function sourceCheckFromEnv(env: Env): { sourceCheck?: RepoAccessChecker } {
  const mode = (env.LAUNCHPAD_SOURCE_CHECK?.trim().toLowerCase() || "warn") as SourceCheckMode;
  if (!["off", "warn", "require"].includes(mode)) throw new Error("LAUNCHPAD_SOURCE_CHECK must be off, warn or require");
  if (mode === "off") return {};
  const checkers: { host: string; checker: RepoAccessChecker }[] = [];

  const apiUrl = env.LAUNCHPAD_SOURCE_GITHUB_API_URL?.trim() || env.LAUNCHPAD_GITOPS_API_URL?.trim() || undefined;
  const installationId = env.LAUNCHPAD_SOURCE_GITHUB_APP_INSTALLATION_ID?.trim() || env.LAUNCHPAD_GITOPS_APP_INSTALLATION_ID?.trim();
  const appId = env.LAUNCHPAD_GITOPS_APP_ID?.trim();
  const keyFile = env.LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE;
  const base = { mode, ...(apiUrl ? { apiUrl } : {}) };
  let github: GitHubRepoAccessChecker;
  const githubToken = readSecret(env, "LAUNCHPAD_SOURCE_GITHUB_TOKEN");
  if (appId && installationId && keyFile) {
    // Not narrowed to one repository: every repository the installation can see, metadata only.
    const source = new GitHubAppTokenSource({ appId, installationId, privateKey: readFileSync(keyFile, "utf8"), ...(apiUrl ? { apiUrl } : {}) });
    github = new GitHubRepoAccessChecker({ ...base, via: "app", token: () => source.token() });
  } else if (githubToken) {
    github = new GitHubRepoAccessChecker({ ...base, via: "token", token: async () => githubToken });
  } else {
    github = new GitHubRepoAccessChecker({ ...base, via: "anonymous" });
  }
  checkers.push({ host: github.host, checker: github });

  const gitlabToken = readSecret(env, "LAUNCHPAD_SOURCE_GITLAB_TOKEN");
  const gitlab = new GitLabRepoAccessChecker({
    mode,
    via: gitlabToken ? "token" : "anonymous",
    ...(env.LAUNCHPAD_SOURCE_GITLAB_URL?.trim() ? { url: env.LAUNCHPAD_SOURCE_GITLAB_URL.trim() } : {}),
    ...(gitlabToken ? { token: async () => gitlabToken } : {}),
  });
  checkers.push({ host: gitlab.host, checker: gitlab });

  const bitbucketToken = readSecret(env, "LAUNCHPAD_SOURCE_BITBUCKET_TOKEN");
  const username = env.LAUNCHPAD_SOURCE_BITBUCKET_USERNAME?.trim();
  const bitbucket = new BitbucketRepoAccessChecker({
    mode,
    via: bitbucketToken ? "token" : "anonymous",
    ...(env.LAUNCHPAD_SOURCE_BITBUCKET_URL?.trim() ? { url: env.LAUNCHPAD_SOURCE_BITBUCKET_URL.trim() } : {}),
    ...(bitbucketToken ? { token: async () => bitbucketToken } : {}),
    ...(username ? { username } : {}),
  });
  checkers.push({ host: bitbucket.host, checker: bitbucket });

  return { sourceCheck: new MultiForgeRepoAccessChecker(mode, checkers) };
}
