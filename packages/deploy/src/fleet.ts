import { stringify } from "yaml";
import {
  environmentName,
  type K8sObject,
  type RenderContext,
} from "./context.js";
import { commonLabels } from "./labels.js";
import { toYaml, type RenderedEnvironment } from "./render.js";

/**
 * Fleet layout in the GitOps repository:
 *
 *   projects/<project>/<tier>/fleet.yaml       bundle options
 *   projects/<project>/<tier>/manifests.yaml   rendered objects
 *   fleet/gitrepos/<project>-<tier>.yaml        GitRepo, for clusters a central Rancher manages
 *   fleet/clusters/<cluster>/gitrepos/...        GitRepo, for a cluster with its own Rancher
 *
 * One GitRepo per environment pins it to its cluster, so dev and prod of the
 * same project can live on different clusters. A root GitRepo on each Fleet
 * manager applies one of those folders: the central one, or a standalone
 * cluster's own, so each Rancher only sees the environments meant for it.
 */
export interface FleetTarget {
  /** Fleet cluster name in the workspace, as Rancher registered it. */
  clusterName: string;
  /** GitOps repository Fleet pulls from, for example https://git.example.com/platform/deployments.git */
  repo: string;
  branch?: string;
  /** Fleet workspace; Rancher puts downstream clusters in fleet-default. */
  workspace?: string;
  /** Secret in the workspace with Git credentials, when the repository is private. */
  clientSecretName?: string;
  /** Path prefix for project bundles. */
  root?: string;
  /** Folder for the GitRepo file. Default fleet/gitrepos. */
  gitRepoDir?: string;
}

/** Where an environment's GitRepo file lives for each kind of cluster. */
export function gitRepoDir(cluster: { name: string; fleetMode: "central" | "standalone" }): string {
  return cluster.fleetMode === "standalone" ? `fleet/clusters/${cluster.name}/gitrepos` : "fleet/gitrepos";
}

export function gitRepoFileName(
  ctx: Pick<RenderContext, "project" | "tier" | "environment">,
): string {
  return `${ctx.project}-${environmentName(ctx)}.yaml`;
}

export interface FleetFiles {
  /** Repository-relative path to file contents. */
  files: Record<string, string>;
  gitRepo: K8sObject;
  bundlePath: string;
}

const HEADER = "# Rendered by Agentic Launchpad. Do not edit: changes are overwritten on the next deploy.\n";

export function bundlePath(
  ctx: Pick<RenderContext, "project" | "tier" | "environment">,
  root = "projects",
): string {
  return `${root}/${ctx.project}/${environmentName(ctx)}`;
}

export function renderFleet(rendered: RenderedEnvironment, ctx: RenderContext, target: FleetTarget): FleetFiles {
  const path = bundlePath(ctx, target.root);
  const name = `${ctx.project}-${environmentName(ctx)}`;
  const labels = commonLabels(ctx);
  const fleetYaml = {
    defaultNamespace: rendered.namespace,
    labels,
    helm: { releaseName: name },
  };
  const gitRepo: K8sObject = {
    apiVersion: "fleet.cattle.io/v1alpha1",
    kind: "GitRepo",
    metadata: { name, namespace: target.workspace ?? "fleet-default", labels },
    spec: {
      repo: target.repo,
      branch: target.branch ?? "main",
      paths: [path],
      ...(target.clientSecretName ? { clientSecretName: target.clientSecretName } : {}),
      targets: [{ clusterName: target.clusterName }],
      correctDrift: { enabled: true },
      keepResources: false,
    },
  };
  return {
    bundlePath: path,
    gitRepo,
    files: {
      [`${path}/fleet.yaml`]: HEADER + stringify(fleetYaml, { version: "1.1" }),
      [`${path}/manifests.yaml`]: HEADER + toYaml(rendered.objects),
      [`${target.gitRepoDir ?? "fleet/gitrepos"}/${gitRepoFileName(ctx)}`]: HEADER + toYaml([gitRepo]),
    },
  };
}
