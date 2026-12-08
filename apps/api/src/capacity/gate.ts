import type { EnvironmentTier, FitResult, Reservation } from "@launchpad/core";
import type { Actor, Cluster, Resource } from "@launchpad/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type FitDeps, capacityPolicy, fitEverywhere, fitOn, refusalApplies } from "./placement.js";

/** Optional body field on placement and deploy: go ahead despite a capacity refusal. */
export const CapacityOverride = z.object({ reason: z.string().min(10).max(500) }).strict();
export type CapacityOverride = z.infer<typeof CapacityOverride>;

export interface GateDeps extends FitDeps {
  can(request: FastifyRequest, action: "cluster.manage" | "project.update", resource: Resource): Promise<boolean>;
}

export type GateOutcome =
  | { ok: true; fit: FitResult; overridden: boolean }
  | { ok: false; status: 409 | 403; body: Record<string, unknown> };

/**
 * Checks that an environment fits on a cluster before it is placed or
 * deployed there. A refusal (only in refuse mode) needs an override with a
 * reason: platform admins may always override, project maintainers only in
 * dev and only when the company allows dev self-override. Overrides and
 * warnings are audited.
 */
export async function capacityGate(
  deps: GateDeps,
  request: FastifyRequest,
  actor: Actor,
  input: {
    cluster: Cluster;
    need: Reservation;
    environmentId: string;
    projectId: string;
    tier: EnvironmentTier;
    /** The environment already runs here, so its requests are already counted. */
    alreadyRunning?: boolean;
    override?: CapacityOverride;
  },
): Promise<GateOutcome> {
  const { cluster, need, environmentId, tier } = input;
  let fit = await fitOn(deps, cluster, need, environmentId);
  // A cluster that never reported cannot be judged yet, and a redeploy of a
  // running environment double counts its own requests; neither is refused.
  if (fit.result === "refuse" && (!cluster.lastReportAt || input.alreadyRunning)) {
    fit = {
      ...fit,
      result: "warn",
      warnings: [...fit.warnings, input.alreadyRunning ? "Already running on this cluster; redeploys are not refused" : "This cluster has not reported yet"],
    };
  }
  const policy = await capacityPolicy(deps.settings);
  const detail = { cluster: cluster.name, tier, result: fit.result, band: fit.band, shortfalls: fit.shortfalls, need };
  if (!refusalApplies(policy, fit)) {
    if (fit.result !== "fits") await deps.capacity.recordPlacementDecision(actor, "placement.warned", environmentId, detail);
    await deps.capacity.reserve(cluster.name, environmentId, need);
    return { ok: true, fit, overridden: false };
  }
  if (!input.override) {
    const alternatives = (await fitEverywhere(deps, need)).filter((f) => f.result !== "refuse" && f.cluster !== cluster.name).map((f) => f.cluster);
    return {
      ok: false,
      status: 409,
      body: {
        error: "insufficient_capacity",
        message: `${tier} does not fit on ${cluster.name}: ${fit.shortfalls.map((s) => s.message).join("; ")}`,
        fit,
        alternatives,
        override: "send capacityOverride: { reason } to go ahead; platform admins always may, maintainers only in dev when the company allows it",
      },
    };
  }
  const admin = await deps.can(request, "cluster.manage", { type: "global" });
  const selfOverride =
    policy.devSelfOverride && tier === "dev" && (await deps.can(request, "project.update", { type: "project", id: input.projectId }));
  if (!admin && !selfOverride) {
    return {
      ok: false,
      status: 403,
      body: { error: "forbidden", message: "only a platform admin may override a capacity refusal here" },
    };
  }
  await deps.capacity.recordPlacementDecision(actor, "placement.override", environmentId, { ...detail, reason: input.override.reason });
  await deps.capacity.reserve(cluster.name, environmentId, need);
  return { ok: true, fit, overridden: true };
}
