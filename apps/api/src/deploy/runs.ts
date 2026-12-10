import type { DeploymentRun, DeploymentRunRepository } from "@launchpad/db";

/** A rollout that has not finished in this long fails, pointing at the logs. */
export const ROLLOUT_TIMEOUT_MS = 15 * 60_000;

interface ReportedService {
  name: string;
  image?: string;
  ready?: boolean;
  failed?: boolean;
  message?: string;
  readyReplicas?: number;
  desiredReplicas?: number;
}

const digestOf = (ref: string | undefined) => /sha256:[0-9a-f]+/.exec(ref ?? "")?.[0];

function sameImage(running: string | undefined, wanted: string): boolean {
  const a = digestOf(running);
  const b = digestOf(wanted);
  return Boolean(a && b && (a === b || b.startsWith(a) || a.startsWith(b)));
}

function rolloutStartedAt(run: DeploymentRun): number {
  const sync = run.steps.find((s) => s.name === "sync");
  return Date.parse(sync?.startedAt ?? run.updatedAt.toISOString());
}

/**
 * Moves runs a cluster is rolling out forward from its latest report: Fleet
 * applied the commit once a service runs a new image, and the run succeeds
 * once every service runs its image and is ready.
 */
export async function observeRuns(
  runs: DeploymentRunRepository,
  clusterName: string,
  environments: { namespace: string; services?: unknown }[],
  now = Date.now(),
): Promise<void> {
  for (const run of await runs.rollingOut(clusterName)) {
    const report = environments.find((e) => e.namespace === run.namespace);
    const wanted = Object.entries(run.images ?? {});
    if (report && wanted.length) {
      const services = (Array.isArray(report.services) ? report.services : []) as ReportedService[];
      const current = wanted.map(([name, ref]) => {
        const s = services.find((x) => x.name === name);
        return { name, s, applied: sameImage(s?.image, ref) };
      });
      const sync = run.steps.find((x) => x.name === "sync");
      let rolloutRunning = run.steps.find((x) => x.name === "rollout")?.state === "running";
      let rolloutMessage = run.steps.find((x) => x.name === "rollout")?.message;
      if (sync?.state === "running" && current.some((c) => c.applied)) {
        await runs.setStep(run.id, "sync", "done", "Fleet applied the commit");
        rolloutMessage = "waiting for every service to be ready";
        await runs.setStep(run.id, "rollout", "running", rolloutMessage);
        rolloutRunning = true;
      }
      if (current.every((c) => c.applied && c.s?.ready)) {
        await runs.setStep(run.id, "sync", "done");
        await runs.setStep(run.id, "rollout", "done", `${current.length} of ${current.length} services ready`);
        await runs.finish(run.id, "succeeded");
        continue;
      }
      const failing = current.filter((c) => c.applied && c.s?.failed);
      if (failing.length && rolloutRunning) {
        const message = failing.map((c) => `${c.name}: ${c.s?.message ?? "failing"}`).join("; ");
        if (rolloutMessage !== message) await runs.setStep(run.id, "rollout", "running", message);
      }
    }
    if (now - rolloutStartedAt(run) > ROLLOUT_TIMEOUT_MS) await expire(runs, run);
  }
}

async function expire(runs: DeploymentRunRepository, run: DeploymentRun) {
  const syncing = run.steps.find((s) => s.name === "sync")?.state === "running";
  await runs.finish(run.id, "failed", {
    error: syncing
      ? `Fleet did not apply the commit within ${ROLLOUT_TIMEOUT_MS / 60_000} minutes. Check the cluster's Fleet tab: the root GitRepo must watch the repository and path Launchpad writes to.`
      : `the services were not all ready within ${ROLLOUT_TIMEOUT_MS / 60_000} minutes. Read the logs (get_logs, or Logs on the project page) to see why.`,
  });
}

/** Fails rollouts past the timeout even when their cluster stopped reporting. */
export async function expireRollouts(runs: DeploymentRunRepository, now = Date.now()): Promise<void> {
  for (const run of await runs.stale("rolling_out", new Date(now - ROLLOUT_TIMEOUT_MS))) {
    if (now - rolloutStartedAt(run) > ROLLOUT_TIMEOUT_MS) await expire(runs, run);
  }
}
