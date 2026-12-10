import { environmentNameOf, type RuntimeObservation } from "@launchpad/core";
import type { ClusterRepository, Repository } from "@launchpad/db";
import type { EnvironmentStatus } from "@launchpad/deploy";
import { STALE_AFTER_MS } from "../routes/clusters.js";

/** Reads one environment's latest agent report, by environment name, in the shape runtime gates need. */
export type RuntimeStatusSource = (
  projectId: string,
  environment: string,
) => Promise<RuntimeObservation | undefined>;

export function runtimeStatusSource(
  repo: Pick<Repository, "getProject">,
  clusters: Pick<ClusterRepository, "statusForProject">,
  now: () => number = Date.now,
): RuntimeStatusSource {
  return async (projectId, environment) => {
    const project = await repo.getProject(projectId);
    const env = project?.environments.find(
      (e) => environmentNameOf(e) === environment,
    );
    if (!env) return undefined;
    const row = (await clusters.statusForProject(projectId)).find((r) => r.environmentId === env.id);
    const report = row?.report as EnvironmentStatus | undefined;
    if (!row || !report) return undefined;
    return {
      observedAt: row.observedAt.toISOString(),
      stale: now() - row.receivedAt.getTime() > STALE_AFTER_MS,
      services: (report.services ?? []).map((s) => ({ name: s.name, image: s.image, runningSince: s.runningSince })),
      runtime: report.runtime,
    };
  };
}
