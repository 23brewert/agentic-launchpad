/** A Fleet GitRepo as a cluster agent reports it. */
export interface ReportedGitRepo {
  namespace: string;
  name: string;
  repo: string;
  branch?: string;
  paths?: string[];
  ready: boolean;
  message?: string;
  /** The commit Fleet last fetched. */
  commit?: string;
}

export interface ExpectedWatch {
  /** The URL Fleet clones: the GitOps repository. */
  repo: string;
  branch: string;
  /** Folder of per-environment GitRepos for this cluster. */
  path: string;
  workspace: string;
}

export type WatchState = "ok" | "not_ready" | "missing" | "wrong_repo" | "wrong_path" | "wrong_branch" | "unknown";

export interface WatchCheck {
  state: WatchState;
  message: string;
  gitRepo?: { cluster: string } & ReportedGitRepo;
}

/** Compares repository URLs the way Git hosts treat them: scheme, case, .git and ssh form do not matter. */
export function sameRepo(a: string, b: string): boolean {
  const norm = (u: string) =>
    u
      .trim()
      .toLowerCase()
      .replace(/^git@([^:]+):/, "$1/")
      .replace(/^[a-z+]+:\/\//, "")
      .replace(/^[^@/]+@/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  return norm(a) === norm(b);
}

const trimPath = (p: string) => p.replace(/^\.?\/+/, "").replace(/\/+$/, "");

/**
 * Whether a GitRepo watches the folder Launchpad commits this cluster's
 * environments to, from the GitRepos agents report on Fleet's manager
 * cluster(s). `reports` maps cluster name to its GitRepos, or undefined when
 * that agent does not report them.
 */
export function checkFleetWatch(expected: ExpectedWatch, reports: Map<string, ReportedGitRepo[] | undefined>): WatchCheck {
  const all: ({ cluster: string } & ReportedGitRepo)[] = [];
  let reported = false;
  for (const [cluster, repos] of reports) {
    if (!repos) continue;
    reported = true;
    for (const r of repos) all.push({ cluster, ...r });
  }
  if (!reported) {
    return {
      state: "unknown",
      message:
        "No cluster agent reports Fleet GitRepos yet. Agents on Rancher's own cluster report them once they run this version with the gitrepos permission from deploy/cluster-agent/rbac.yaml.",
    };
  }
  const watches = (r: ReportedGitRepo) => (r.paths ?? []).map(trimPath).includes(trimPath(expected.path));
  const right = all.filter((r) => watches(r) && sameRepo(r.repo, expected.repo));
  // Fleet clones master when a GitRepo names no branch.
  const exact = right.find((r) => (r.branch || "master") === expected.branch);
  if (exact) {
    return exact.ready
      ? { state: "ok", message: `${exact.namespace}/${exact.name} on ${exact.cluster} watches ${expected.path}.`, gitRepo: exact }
      : {
          state: "not_ready",
          message: `${exact.namespace}/${exact.name} on ${exact.cluster} watches ${expected.path} but is not ready${exact.message ? `: ${exact.message}` : ""}. Check its clientSecretName and that Fleet can clone the repository.`,
          gitRepo: exact,
        };
  }
  if (right[0]) {
    return {
      state: "wrong_branch",
      message: `${right[0].namespace}/${right[0].name} on ${right[0].cluster} watches branch ${right[0].branch || "master"}, but Launchpad commits to ${expected.branch}.`,
      gitRepo: right[0],
    };
  }
  const otherRepo = all.find(watches);
  if (otherRepo) {
    return {
      state: "wrong_repo",
      message: `${otherRepo.namespace}/${otherRepo.name} on ${otherRepo.cluster} watches ${expected.path} in ${otherRepo.repo}, but Launchpad commits to ${expected.repo}. Point spec.repo at the GitOps (deployments) repository, not the code repository.`,
      gitRepo: otherRepo,
    };
  }
  const otherPath = all.find((r) => sameRepo(r.repo, expected.repo));
  if (otherPath) {
    return {
      state: "wrong_path",
      message: `${otherPath.namespace}/${otherPath.name} on ${otherPath.cluster} watches ${(otherPath.paths ?? []).join(", ") || "the repository root"} in the GitOps repository, but this cluster's environments are under ${expected.path}. Apply the root GitRepo below.`,
      gitRepo: otherPath,
    };
  }
  return {
    state: "missing",
    message: `No reported GitRepo watches ${expected.path} in ${expected.repo}, so Fleet never applies this cluster's environments. Apply the root GitRepo below in ${expected.workspace}.`,
  };
}

/** Whether Fleet has picked up an environment's last deploy. */
export interface EnvironmentSync {
  state: "synced" | "pending" | "error" | "missing" | "unknown" | "not_deployed";
  gitRepo: string;
  message: string;
  commit?: string;
}

/**
 * Fleet's view of one environment's GitRepo against the last deploy's commit.
 * gitRepos is undefined when the cluster does not run Fleet's manager (central
 * Rancher) or its agent predates the report.
 */
export function environmentSync(
  gitRepoName: string,
  gitRepos: readonly ReportedGitRepo[] | undefined,
  lastRun: { state: string; commitSha: string | null } | undefined,
): EnvironmentSync {
  const base = { gitRepo: gitRepoName };
  if (!lastRun?.commitSha) return { ...base, state: "not_deployed", message: "Nothing has been committed for this environment yet." };
  const commit = lastRun.commitSha;
  if (lastRun.state === "succeeded") return { ...base, state: "synced", commit, message: "Fleet applied the last deploy and it rolled out." };
  if (!gitRepos) {
    return {
      ...base,
      state: "unknown",
      commit,
      message: "This cluster's agent cannot see Fleet's GitRepos (Fleet runs in a central Rancher, or the agent is older). Check the GitRepo in Rancher, or wait for the rollout.",
    };
  }
  const repo = gitRepos.find((g) => g.name === gitRepoName);
  if (!repo) {
    return {
      ...base,
      state: "missing",
      commit,
      message: `No GitRepo ${gitRepoName} on the cluster yet. Fleet's bootstrap GitRepo creates it from the deployments repository; if this lasts more than a few minutes, the cluster's Fleet tab shows whether that bootstrap GitRepo exists and watches the right folder.`,
    };
  }
  if (!repo.ready) return { ...base, state: "error", commit, message: `Fleet reports the GitRepo not ready: ${repo.message ?? "no reason given"}` };
  if (repo.commit && repo.commit !== commit) {
    return { ...base, state: "pending", commit, message: `Fleet is at commit ${repo.commit.slice(0, 7)}; the last deploy is ${commit.slice(0, 7)}. Fleet polls the repository, usually within a minute.` };
  }
  return { ...base, state: "synced", commit, message: "Fleet fetched the last deploy; the rollout is in progress." };
}
