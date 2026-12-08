import { z } from "zod";
import { EnvironmentTier } from "./environments.js";

/**
 * Auto-teardown. Environments that sit idle, or projects nobody renews, are
 * hibernated: workloads scale to zero and stop being exposed, PostgreSQL is
 * hibernated, and every volume and data service is kept. A deploy, a wake or a
 * renewal brings the environment back with the same manifests.
 */

const DAY_MS = 86_400_000;

export const TierLifecycle = z.object({
  /** Hibernate after this many days without inbound traffic or activity. */
  idleEnabled: z.boolean(),
  idleDays: z.number().int().min(1).max(365),
});
export type TierLifecycle = z.infer<typeof TierLifecycle>;

export const LifecyclePolicy = z.object({
  tiers: z.object({
    dev: TierLifecycle,
    test: TierLifecycle,
    stage: TierLifecycle,
    prod: TierLifecycle,
  }),
  renewal: z.object({
    /** Projects must be confirmed active by a project maintainer every everyDays. */
    enabled: z.boolean(),
    everyDays: z.number().int().min(7).max(730),
    /** Tiers hibernated when a renewal lapses. */
    tiers: z.array(EnvironmentTier),
  }),
  /** Warn this many days before an environment is hibernated. */
  warnDays: z.number().int().min(1).max(60),
});
export type LifecyclePolicy = z.infer<typeof LifecyclePolicy>;

/** Production is never hibernated unless an admin opts in. */
export const DEFAULT_LIFECYCLE_POLICY: LifecyclePolicy = {
  tiers: {
    dev: { idleEnabled: true, idleDays: 14 },
    test: { idleEnabled: true, idleDays: 14 },
    stage: { idleEnabled: true, idleDays: 30 },
    prod: { idleEnabled: false, idleDays: 90 },
  },
  renewal: { enabled: false, everyDays: 90, tiers: ["dev", "test", "stage"] },
  warnDays: 7,
};

export type LifecycleReason =
  | { kind: "idle"; dueAt: string; idleSince: string; source: string }
  | { kind: "renewal"; dueAt: string; lastRenewedAt: string };

export type LifecycleVerdict =
  | { state: "active"; reasons: LifecycleReason[]; nextDueAt?: string; note?: string }
  | { state: "warning"; reasons: LifecycleReason[]; nextDueAt: string }
  | { state: "due"; reasons: LifecycleReason[]; nextDueAt: string };

export interface LifecycleFacts {
  tier: EnvironmentTier;
  /** Latest deploy, wake or renewal touching this environment. */
  lastActivityAt?: Date;
  /** From the cluster agent. Undefined means traffic is unknown, which never counts as idle. */
  traffic?: { source: string; lastRequestAt?: Date; requests24h?: number };
  /** When the agent's report was received; traffic older than a day is not trusted. */
  reportedAt?: Date;
  projectCreatedAt: Date;
  lastRenewedAt?: Date;
}

const iso = (d: Date) => d.toISOString();
const later = (...dates: (Date | undefined)[]) => new Date(Math.max(...dates.filter((d): d is Date => !!d).map((d) => d.getTime())));

/**
 * What should happen to one environment now. Pure, so the sweep, the API and
 * the portal agree.
 */
export function evaluateLifecycle(policy: LifecyclePolicy, facts: LifecycleFacts, now: Date): LifecycleVerdict {
  const reasons: LifecycleReason[] = [];
  const tierPolicy = policy.tiers[facts.tier];
  let note: string | undefined;

  if (tierPolicy.idleEnabled) {
    const fresh = facts.reportedAt && now.getTime() - facts.reportedAt.getTime() <= DAY_MS;
    const traffic = facts.traffic;
    if (!traffic || traffic.requests24h === undefined || !fresh) {
      note = "Traffic is not reported for this environment, so it is never treated as idle.";
    } else {
      // Requests in the last day mean it is in use right now.
      const lastRequest = traffic.requests24h > 0 ? now : traffic.lastRequestAt;
      const idleSince = later(lastRequest, facts.lastActivityAt, facts.projectCreatedAt);
      reasons.push({
        kind: "idle",
        idleSince: iso(idleSince),
        dueAt: iso(new Date(idleSince.getTime() + tierPolicy.idleDays * DAY_MS)),
        source: traffic.source,
      });
    }
  }

  if (policy.renewal.enabled && policy.renewal.tiers.includes(facts.tier)) {
    const base = later(facts.lastRenewedAt, facts.projectCreatedAt);
    reasons.push({ kind: "renewal", lastRenewedAt: iso(base), dueAt: iso(new Date(base.getTime() + policy.renewal.everyDays * DAY_MS)) });
  }

  if (reasons.length === 0) return { state: "active", reasons, ...(note ? { note } : {}) };
  reasons.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  const nextDueAt = reasons[0]!.dueAt;
  const due = reasons.filter((r) => Date.parse(r.dueAt) <= now.getTime());
  if (due.length) return { state: "due", reasons: due, nextDueAt };
  if (Date.parse(nextDueAt) - now.getTime() <= policy.warnDays * DAY_MS) return { state: "warning", reasons, nextDueAt };
  return { state: "active", reasons, nextDueAt, ...(note ? { note } : {}) };
}

/** When the project's renewal is due, or undefined when renewal is off. */
export function renewalDueAt(policy: LifecyclePolicy, projectCreatedAt: Date, lastRenewedAt?: Date): Date | undefined {
  if (!policy.renewal.enabled) return undefined;
  return new Date(later(lastRenewedAt, projectCreatedAt).getTime() + policy.renewal.everyDays * DAY_MS);
}

export function describeReason(reason: LifecycleReason): string {
  return reason.kind === "idle"
    ? `no inbound traffic or deploys since ${reason.idleSince.slice(0, 10)} (${reason.source})`
    : `project not renewed since ${reason.lastRenewedAt.slice(0, 10)}`;
}

export const RenewInput = z.object({ note: z.string().trim().max(500).optional() });
export type RenewInput = z.infer<typeof RenewInput>;

