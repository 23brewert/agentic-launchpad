import type { Cluster } from "@launchpad/db";
import { type FleetTarget, gitRepoDir, gitRepoFileName, type RenderContext } from "@launchpad/deploy";
import type { GitOpsWriter } from "./gitops.js";

type FleetCluster = Pick<Cluster, "name" | "fleetMode" | "fleetClusterName" | "fleetWorkspace" | "fleetClientSecretName">;

/**
 * Where Fleet finds a cluster. A central Rancher knows each cluster by its
 * Launchpad name in the install's workspace; a cluster with its own Rancher is
 * `local` in `fleet-local` there. Per-cluster settings override both.
 */
export function fleetTargetFor(cluster: FleetCluster, gitops: GitOpsWriter): FleetTarget {
  const standalone = cluster.fleetMode === "standalone";
  const workspace = cluster.fleetWorkspace ?? (standalone ? "fleet-local" : gitops.fleetWorkspace);
  const clientSecretName = cluster.fleetClientSecretName ?? gitops.fleetClientSecretName;
  return {
    clusterName: cluster.fleetClusterName ?? (standalone ? "local" : cluster.name),
    repo: gitops.fleetRepoUrl,
    branch: gitops.branch,
    gitRepoDir: gitRepoDir(cluster),
    ...(workspace ? { workspace } : {}),
    ...(clientSecretName ? { clientSecretName } : {}),
  };
}

/**
 * GitRepo files for this environment in every other cluster's folder. Removing
 * them when it deploys stops a cluster it moved away from (or the central
 * Rancher) from keeping an old copy running.
 */
export function staleGitRepoPaths(ctx: Pick<RenderContext, "project" | "tier">, current: FleetCluster, all: FleetCluster[]): string[] {
  const file = gitRepoFileName(ctx);
  const here = gitRepoDir(current);
  const dirs = new Set(["fleet/gitrepos", ...all.filter((c) => c.fleetMode === "standalone").map((c) => gitRepoDir(c))]);
  dirs.delete(here);
  return [...dirs].map((d) => `${d}/${file}`);
}

/** The root GitRepo a Fleet manager needs to pick up the environments meant for it. */
export function rootGitRepo(cluster: FleetCluster | undefined, gitops: GitOpsWriter): string {
  const target = cluster ? fleetTargetFor(cluster, gitops) : undefined;
  const dir = cluster ? gitRepoDir(cluster) : "fleet/gitrepos";
  const workspace = target?.workspace ?? gitops.fleetWorkspace ?? "fleet-default";
  const secret = target?.clientSecretName ?? gitops.fleetClientSecretName;
  return [
    "apiVersion: fleet.cattle.io/v1alpha1",
    "kind: GitRepo",
    "metadata:",
    `  name: ${cluster?.fleetMode === "standalone" ? `launchpad-${cluster.name}` : "launchpad-environments"}`,
    `  namespace: ${workspace}`,
    "spec:",
    `  repo: ${gitops.fleetRepoUrl}`,
    `  branch: ${gitops.branch}`,
    `  paths: [${dir}]`,
    ...(secret ? [`  clientSecretName: ${secret}`] : []),
    "",
  ].join("\n");
}
