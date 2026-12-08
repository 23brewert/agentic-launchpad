import { stringify } from "yaml";
import type { K8sObject, RenderContext } from "./context.js";
import { commonLabels } from "./labels.js";
import { toYaml, type RenderedEnvironment } from "./render.js";

/**
 * Fleet layout in the GitOps repository:
 *
 *   projects/<project>/<tier>/fleet.yaml       bundle options
 *   projects/<project>/<tier>/manifests.yaml   rendered objects
 *   fleet/gitrepos/<project>-<tier>.yaml        GitRepo that targets one cluster
 *
 * One GitRepo per environment pins it to its cluster, so dev and prod of the
 * same project can live on different clusters. The GitRepo objects are applied
 * to the Fleet management cluster, either by the platform or by a root GitRepo
 * that watches fleet/gitrepos.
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
}

export interface FleetFiles {
  /** Repository-relative path to file contents. */
  files: Record<string, string>;
  gitRepo: K8sObject;
  bundlePath: string;
}

const HEADER = "# Rendered by Agentic Launchpad. Do not edit: changes are overwritten on the next deploy.\n";

export function bundlePath(ctx: Pick<RenderContext, "project" | "tier">, root = "projects"): string {
  return `${root}/${ctx.project}/${ctx.tier}`;
}

export function renderFleet(rendered: RenderedEnvironment, ctx: RenderContext, target: FleetTarget): FleetFiles {
  const path = bundlePath(ctx, target.root);
  const name = `${ctx.project}-${ctx.tier}`;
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
      [`fleet/gitrepos/${name}.yaml`]: HEADER + toYaml([gitRepo]),
    },
  };
}
