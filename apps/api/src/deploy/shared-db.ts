import { environmentNameOf } from "@launchpad/core";
import type { DeploymentRunRepository, Repository } from "@launchpad/db";
import { type LaunchpadSpec, parseSpec } from "@launchpad/deploy";

export interface SharedDatabaseProblem {
  dependency: string;
  owner: string;
  message: string;
}

/**
 * Checks each dependency that uses another project's PostgreSQL (from): the
 * owner exists, has an environment of the same name on the same cluster, and
 * its last successful deploy shares that database with this project. Without
 * this the deploy would commit and External Secrets would fail quietly.
 */
export async function sharedDatabaseProblems(
  deps: { repo: Repository; runs?: DeploymentRunRepository },
  spec: LaunchpadSpec,
  consumer: string,
  environment: string,
  clusterName: string,
): Promise<SharedDatabaseProblem[]> {
  const shared = spec.dependencies.filter((d) => d.from);
  if (shared.length === 0) return [];
  const projects = await deps.repo.listProjects();
  const problems: SharedDatabaseProblem[] = [];
  for (const dep of shared) {
    const from = dep.from!;
    const problem = (message: string) => problems.push({ dependency: dep.name, owner: from.project, message });
    const summary = projects.find((p) => p.slug === from.project);
    const owner = summary ? await deps.repo.getProject(summary.id) : undefined;
    if (!owner) {
      problem(`project "${from.project}" does not exist`);
      continue;
    }
    const ownerEnv = owner.environments.find((e) => environmentNameOf(e) === environment);
    if (!ownerEnv) {
      problem(`"${from.project}" has no ${environment} environment; a shared database is used from the environment of the same name`);
      continue;
    }
    if (ownerEnv.clusterId !== clusterName) {
      problem(`"${from.project}" ${environment} runs on ${ownerEnv.clusterId ?? "no cluster"} and this environment on ${clusterName}; both must be on the same cluster`);
      continue;
    }
    if (!deps.runs) continue;
    const last = await deps.runs.lastSucceeded(ownerEnv.id);
    const ownerSpec = last?.spec ? parseSpec(last.spec) : undefined;
    if (!ownerSpec?.ok) {
      problem(`"${from.project}" has not deployed ${environment} yet; it deploys first, with this project in shareWith`);
      continue;
    }
    const source = ownerSpec.spec.dependencies.find((d) => d.name === from.dependency && !d.from);
    if (!source || source.kind !== "postgres") {
      problem(`"${from.project}" has no postgres dependency named "${from.dependency}" in its last ${environment} deploy`);
      continue;
    }
    if (!source.shareWith.includes(consumer)) {
      problem(`"${from.project}" does not share "${from.dependency}" with ${consumer}: it adds ${consumer} to that dependency's shareWith and deploys ${environment}`);
    }
  }
  return problems;
}
