import type { EnvironmentTier, RuntimeObservation } from "@launchpad/core";
import type { ClusterRepository, Repository } from "@launchpad/db";
import type { EnvironmentStatus } from "@launchpad/deploy";
import { STALE_AFTER_MS } from "../routes/clusters.js";

/** Reads one environment's latest agent report in the shape runtime gates need. */
export type RuntimeStatusSource = (projectId: string, tier: EnvironmentTier) => Promise<RuntimeObservation | undefined>;

export function runtimeStatusSource(
  repo: Pick<Repository, "getProject">,
  clusters: Pick<ClusterRepository, "statusForProject">,
  now: () => number = Date.now,
): RuntimeStatusSource {
  return async (projectId, tier) => {
    const project = await repo.getProject(projectId);
    const env = project?.environments.find((e) => e.tier === tier);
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
