import { randomUUID } from "node:crypto";
import {
  DEFAULT_LIFECYCLE_POLICY,
  describeReason,
  evaluateLifecycle,
  type LifecyclePolicy,
  LifecyclePolicy as LifecyclePolicySchema,
  type LifecycleVerdict,
} from "@launchpad/core";
import type { Actor, LifecycleCandidate, LifecycleRepository, Renewal, SettingsRepository } from "@launchpad/db";
import { hibernateFiles } from "@launchpad/deploy";
import type { GitOpsWriter } from "../deploy/gitops.js";

const DAY_MS = 86_400_000;
export const SYSTEM: Actor = { type: "system", id: "auto-teardown" };

export interface LifecycleDeps {
  lifecycle: LifecycleRepository;
  settings: SettingsRepository;
  gitops?: GitOpsWriter;
  /** Posts a JSON {text} message, for example to a Slack or Teams incoming webhook. */
  notify?: (text: string) => Promise<void>;
  appUrl?: string;
}

export async function loadPolicy(settings: SettingsRepository): Promise<{ policy: LifecyclePolicy; isDefault: boolean }> {
  const saved = await settings.getSetting("lifecycle_policy");
  const parsed = saved ? LifecyclePolicySchema.safeParse(saved.value) : undefined;
  return parsed?.success ? { policy: parsed.data, isDefault: false } : { policy: DEFAULT_LIFECYCLE_POLICY, isDefault: true };
}

function traffic(report: Record<string, unknown> | null) {
  const t = report?.traffic as { source?: string; lastRequestAt?: string; requests24h?: number } | undefined;
  if (!t?.source) return undefined;
  return {
    source: t.source,
    ...(t.lastRequestAt ? { lastRequestAt: new Date(t.lastRequestAt) } : {}),
    ...(t.requests24h !== undefined ? { requests24h: t.requests24h } : {}),
  };
}

export function verdictFor(policy: LifecyclePolicy, env: LifecycleCandidate, renewal: Renewal | undefined, now: Date): LifecycleVerdict {
  const t = traffic(env.report);
  return evaluateLifecycle(
    policy,
    {
      tier: env.tier,
      projectCreatedAt: env.projectCreatedAt,
      ...(env.lastActivityAt ? { lastActivityAt: env.lastActivityAt } : {}),
      ...(t ? { traffic: t } : {}),
      ...(env.reportedAt ? { reportedAt: env.reportedAt } : {}),
      ...(renewal ? { lastRenewedAt: renewal.renewedAt } : {}),
    },
    now,
  );
}

const reasonText = (v: LifecycleVerdict) => v.reasons.map((r) => `${r.kind}: ${describeReason(r)}`).join("; ");

export type SweepAction =
  | {
      project: string;
      tier: string;
      environment: string;
      action: "warned";
      dueAt: string;
      reason: string;
    }
  | {
      project: string;
      tier: string;
      environment: string;
      action: "hibernated";
      commit: string;
      reason: string;
    }
  | { project: string; tier: string; environment: string; action: "cleared" }
  | {
      project: string;
      tier: string;
      environment: string;
      action: "failed";
      error: string;
    };

/**
 * One pass over every deployed environment. Warns first, always: an
 * environment is hibernated only after a warning that gave at least warnDays
 * of notice, even when the policy was just switched on.
 */
export async function sweep(deps: LifecycleDeps, now = new Date()): Promise<SweepAction[]> {
  const { policy } = await loadPolicy(deps.settings);
  const actions: SweepAction[] = [];
  const renewals = new Map<string, Renewal | undefined>();
  for (const env of await deps.lifecycle.listDeployed()) {
    if (env.state === "hibernated" || !env.clusterId) continue;
    if (!renewals.has(env.projectId)) renewals.set(env.projectId, await deps.lifecycle.lastRenewal(env.projectId));
    const verdict = verdictFor(policy, env, renewals.get(env.projectId), now);
    const base = {
      project: env.projectSlug,
      tier: env.tier,
      environment: env.environment,
    };
    try {
      if (verdict.state === "active") {
        if (env.state === "warning") {
          await deps.lifecycle.markActive(env.environmentId);
          actions.push({ ...base, action: "cleared" });
        }
        continue;
      }
      const reason = reasonText(verdict);
      if (env.state !== "warning" || !env.warnedFor) {
        const dueAt = new Date(Math.max(Date.parse(verdict.nextDueAt), now.getTime() + (verdict.state === "due" ? policy.warnDays * DAY_MS : 0)));
        await deps.lifecycle.markWarned(SYSTEM, env, dueAt, reason);
        await deps.notify?.(
          `${env.projectName} ${env.environment} will be hibernated on ${dueAt.toISOString().slice(0, 10)} (${reason}). ` +
            `A project maintainer can renew or deploy to keep it${deps.appUrl ? `: ${deps.appUrl}/projects/${env.projectId}` : "."}`,
        );
        actions.push({ ...base, action: "warned", dueAt: dueAt.toISOString(), reason });
        continue;
      }
      if (verdict.state === "due" && now.getTime() >= env.warnedFor.getTime()) {
        if (!deps.gitops || !env.lastFiles) continue;
        const commit = await deps.gitops.commit(
          hibernateFiles(env.lastFiles),
          `Hibernate ${env.projectSlug} ${env.environment}\n\nAuto-teardown: ${reason}. Data is kept; deploy, wake or renew to restore.`,
        );
        await deps.lifecycle.markHibernated(SYSTEM, env, reason, commit);
        await deps.notify?.(
          `${env.projectName} ${env.environment} was hibernated (${reason}). Its data is kept; wake it from the project page.`,
        );
        actions.push({
          ...base,
          action: "hibernated",
          commit: commit.sha,
          reason,
        });
      }
    } catch (error) {
      actions.push({ ...base, action: "failed", error: (error as Error).message });
    }
  }
  return actions;
}

/** Restores the last deployed files of a hibernated environment. */
export async function wake(deps: LifecycleDeps, actor: Actor, env: LifecycleCandidate, cause: string): Promise<{ sha: string }> {
  if (!deps.gitops) throw new Error("gitops_not_configured");
  if (!env.lastFiles) throw new Error("never_deployed");
  const commit = await deps.gitops.commit(
    env.lastFiles,
    `Wake ${env.projectSlug} ${env.environment}\n\nRequested by ${actor.id} (${cause}).`,
  );
  await deps.lifecycle.recordWake(actor, env, commit, cause);
  return commit;
}

/** A renewal resets the clock, clears renewal warnings and wakes environments a lapsed renewal hibernated. */
export async function renewProject(deps: LifecycleDeps, actor: Actor, projectId: string, note?: string) {
  const renewal = await deps.lifecycle.renew(actor, projectId, note);
  const woken: string[] = [];
  for (const env of await deps.lifecycle.listForProject(projectId)) {
    // The next sweep warns again if the environment is still idle.
    if (env.state === "warning") await deps.lifecycle.markActive(env.environmentId);
    const lapsedRenewalOnly = env.reason?.includes("renewal:") && !env.reason.includes("idle:");
    if (env.state === "hibernated" && lapsedRenewalOnly && deps.gitops && env.lastFiles) {
      await wake(deps, actor, env, "project renewed");
      woken.push(env.environment);
    }
  }
  return { renewal, woken };
}

/** Runs sweep on an interval; a database lease keeps it to one replica. Returns a stop function. */
export function startLifecycleSweeper(deps: LifecycleDeps, options: { intervalMs: number; log: (message: string, detail?: unknown) => void }): () => void {
  const holder = randomUUID();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await deps.lifecycle.tryLease(holder, Math.max(options.intervalMs - 5_000, 5_000)))) return;
      for (const action of await sweep(deps)) options.log("auto-teardown", action);
    } catch (error) {
      options.log("auto-teardown sweep failed", { error: (error as Error).message });
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 60_000);
  const timer = setInterval(() => void tick(), options.intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

/** Posts {text} to an incoming webhook. Failures are logged, never thrown: a warning must not stop the sweep. */
export function webhookNotifier(url: string, log: (message: string, detail?: unknown) => void, fetchImpl: typeof fetch = fetch) {
  return async (text: string) => {
    try {
      const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      if (!response.ok) log("notification failed", { status: response.status });
    } catch (error) {
      log("notification failed", { error: (error as Error).message });
    }
  };
}
