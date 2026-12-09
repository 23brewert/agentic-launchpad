/**
 * Writes rendered Fleet files to the GitOps repository Fleet watches. Each
 * deploy is one commit, so every change to a cluster is a reviewable diff.
 */
export interface GitOpsCommit {
  /** Commit SHA, or the branch head when nothing changed. */
  sha: string;
  changed: boolean;
  /** Link to the commit, when the host has one. */
  url?: string;
}

export interface GitOpsWriter {
  /** URL Fleet clones, written into each GitRepo. */
  readonly fleetRepoUrl: string;
  readonly branch: string;
  /** Secret in the Fleet workspace with credentials for a private repository. */
  readonly fleetClientSecretName?: string;
  /** Fleet workspace for the GitRepos; fleet-default unless set. */
  readonly fleetWorkspace?: string;
  commit(files: Record<string, string>, message: string): Promise<GitOpsCommit>;
}

export class GitOpsError extends Error {}

export interface GitHubGitOpsOptions {
  /** owner/name of the GitOps repository. */
  repository: string;
  branch: string;
  /** A token string, or a function that returns a current one (GitHub App installation tokens). */
  token: string | (() => Promise<string>);
  /** REST base, https://api.github.com or a GitHub Enterprise Server /api/v3 URL. */
  apiUrl?: string;
  /** What Fleet clones; defaults to https://github.com/<repository>.git. */
  fleetRepoUrl?: string;
  /** Fleet workspace Secret with Git credentials, written into each GitRepo as clientSecretName. */
  fleetClientSecretName?: string;
  /** Fleet workspace for the GitRepos. fleet-local targets Rancher's own cluster. */
  fleetWorkspace?: string;
  /** Commit author. */
  author?: { name: string; email: string };
  fetch?: typeof fetch;
}

/** Commits through the GitHub Git Data API: one atomic commit for all files, no local clone. */
export class GitHubGitOpsWriter implements GitOpsWriter {
  readonly fleetRepoUrl: string;
  readonly branch: string;
  readonly fleetClientSecretName?: string;
  readonly fleetWorkspace?: string;
  private readonly api: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubGitOpsOptions) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository)) throw new GitOpsError("repository must be owner/name");
    this.branch = options.branch;
    this.api = `${(options.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/repos/${options.repository}`;
    this.fleetRepoUrl = options.fleetRepoUrl ?? `https://github.com/${options.repository}.git`;
    this.fetchImpl = options.fetch ?? fetch;
    if (options.fleetClientSecretName) this.fleetClientSecretName = options.fleetClientSecretName;
    if (options.fleetWorkspace) this.fleetWorkspace = options.fleetWorkspace;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const token = typeof this.options.token === "string" ? this.options.token : await this.options.token();
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "agentic-launchpad",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, json };
  }

  private async must<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { status, json } = await this.call<T & { message?: string }>(method, path, body);
    if (status < 200 || status >= 300) {
      throw new GitOpsError(`GitOps repository ${method} ${path} failed with ${status}: ${json.message ?? "no message"}`);
    }
    return json;
  }

  async commit(files: Record<string, string>, message: string): Promise<GitOpsCommit> {
    const ref = `/git/ref/heads/${encodeURIComponent(this.branch)}`;
    // Retry once if someone else moved the branch between our read and our update.
    for (let attempt = 0; ; attempt++) {
      const head = await this.must<{ object: { sha: string } }>("GET", ref);
      const parent = await this.must<{ tree: { sha: string } }>("GET", `/git/commits/${head.object.sha}`);
      const tree = await this.must<{ sha: string }>("POST", "/git/trees", {
        base_tree: parent.tree.sha,
        tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
      });
      if (tree.sha === parent.tree.sha) return { sha: head.object.sha, changed: false };
      const commit = await this.must<{ sha: string; html_url?: string }>("POST", "/git/commits", {
        message,
        tree: tree.sha,
        parents: [head.object.sha],
        ...(this.options.author ? { author: this.options.author } : {}),
      });
      const update = await this.call<{ message?: string }>("PATCH", `/git/refs/heads/${encodeURIComponent(this.branch)}`, {
        sha: commit.sha,
        force: false,
      });
      if (update.status >= 200 && update.status < 300) {
        return { sha: commit.sha, changed: true, ...(commit.html_url ? { url: commit.html_url } : {}) };
      }
      if (update.status !== 422 || attempt >= 1) {
        throw new GitOpsError(`updating ${this.branch} failed with ${update.status}: ${update.json.message ?? ""}`);
      }
    }
  }
}

/** Keeps commits in memory. For tests and local development without a Git host. */
export class MemoryGitOpsWriter implements GitOpsWriter {
  readonly files = new Map<string, string>();
  readonly commits: { sha: string; message: string; paths: string[] }[] = [];
  constructor(
    readonly fleetRepoUrl = "https://git.example.com/platform/deployments.git",
    readonly branch = "main",
    readonly fleetClientSecretName?: string,
    readonly fleetWorkspace?: string,
  ) {}

  async commit(files: Record<string, string>, message: string): Promise<GitOpsCommit> {
    const changed = Object.entries(files).some(([p, c]) => this.files.get(p) !== c);
    if (!changed) return { sha: this.commits.at(-1)?.sha ?? "0".repeat(40), changed: false };
    for (const [p, c] of Object.entries(files)) this.files.set(p, c);
    const sha = (this.commits.length + 1).toString(16).padStart(40, "0");
    this.commits.push({ sha, message, paths: Object.keys(files) });
    return { sha, changed: true };
  }
}
