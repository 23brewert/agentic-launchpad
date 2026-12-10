/** A Fleet GitRepo as a cluster agent reports it. */
export interface ReportedGitRepo {
  namespace: string;
  name: string;
  repo: string;
  branch?: string;
  paths?: string[];
  ready: boolean;
  message?: string;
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
