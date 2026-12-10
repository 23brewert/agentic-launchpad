import type { EnvironmentTier } from "@launchpad/core";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import type { Actor } from "./repository.js";
import { auditEvents, environmentLifecycle, environments, environmentStatus, projectRenewals, projects, settings } from "./schema.js";

export type LifecycleState = "active" | "warning" | "hibernated";

/** Everything the auto-teardown sweep needs about one environment. */
export interface LifecycleCandidate {
  environmentId: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  projectCreatedAt: Date;
  tier: EnvironmentTier;
  /** The environment's name (the level's for environments made before names existed). */
  environment: string;
  clusterId: string | null;
  state: LifecycleState;
  lastFiles: Record<string, string> | null;
  lastActivityAt: Date | null;
  warnedFor: Date | null;
  hibernatedAt: Date | null;
  reason: string | null;
  /** The agent's EnvironmentStatus report, when there is one. */
  report: Record<string, unknown> | null;
  reportedAt: Date | null;
}

export interface Renewal {
  renewedBy: string;
  renewedAt: Date;
  note: string | null;
}

export function createLifecycleRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, projectId: string, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "project",
      resourceId: projectId,
      decision: "allow",
      detail,
    });
  }

  const candidateQuery = () =>
    db
      .select({
        environmentId: environments.id,
        projectId: projects.id,
        projectSlug: projects.slug,
        projectName: projects.name,
        projectCreatedAt: projects.createdAt,
        tier: environments.tier,
        environment: sql<string>`coalesce(${environments.name}, ${environments.tier}::text)`,
        clusterId: environments.clusterId,
        state: sql<LifecycleState>`coalesce(${environmentLifecycle.state}, 'active')`,
        lastFiles: environmentLifecycle.lastFiles,
        lastActivityAt: environmentLifecycle.lastActivityAt,
        warnedFor: environmentLifecycle.warnedFor,
        hibernatedAt: environmentLifecycle.hibernatedAt,
        reason: environmentLifecycle.reason,
        report: environmentStatus.report,
        reportedAt: environmentStatus.receivedAt,
      })
      .from(environments)
      .innerJoin(projects, eq(projects.id, environments.projectId))
      .leftJoin(environmentLifecycle, eq(environmentLifecycle.environmentId, environments.id))
      .leftJoin(environmentStatus, eq(environmentStatus.environmentId, environments.id));

  return {
    /** Environments that have been deployed through Launchpad at least once. */
    async listDeployed(): Promise<LifecycleCandidate[]> {
      const rows = await candidateQuery().where(sql`${environmentLifecycle.lastFiles} is not null`);
      return rows as LifecycleCandidate[];
    },

    async listForProject(projectId: string): Promise<LifecycleCandidate[]> {
      const rows = await candidateQuery().where(eq(projects.id, projectId)).orderBy(environments.createdAt);
      return rows as LifecycleCandidate[];
    },

    async getEnvironment(projectId: string, tier: EnvironmentTier): Promise<LifecycleCandidate | undefined> {
      const [row] = await candidateQuery().where(and(eq(projects.id, projectId), eq(environments.tier, tier)));
      return row as LifecycleCandidate | undefined;
    },

    async getEnvironmentById(
      environmentId: string,
    ): Promise<LifecycleCandidate | undefined> {
      const [row] = await candidateQuery().where(
        eq(environments.id, environmentId),
      );
      return row as LifecycleCandidate | undefined;
    },

    /** A deploy or wake: the environment is active again, with these files as what runs. */
    async recordActive(environmentId: string, files: Record<string, string>, at = new Date()): Promise<void> {
      const values = { state: "active" as const, lastFiles: files, lastActivityAt: at, warnedFor: null, hibernatedAt: null, reason: null, updatedAt: at };
      await db
        .insert(environmentLifecycle)
        .values({ environmentId, ...values })
        .onConflictDoUpdate({ target: environmentLifecycle.environmentId, set: values });
    },

    async markWarned(actor: Actor, env: LifecycleCandidate, dueAt: Date, reason: string): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .update(environmentLifecycle)
          .set({ state: "warning", warnedFor: dueAt, reason, updatedAt: new Date() })
          .where(eq(environmentLifecycle.environmentId, env.environmentId));
        await audit(tx, actor, "environment.teardown_warning", env.projectId, {
          tier: env.tier,
          environment: env.environment,
          dueAt: dueAt.toISOString(),
          reason,
        });
      });
    },

    /** Back to active without a deploy, for example when traffic returns before the due date. */
    async markActive(environmentId: string): Promise<void> {
      await db
        .update(environmentLifecycle)
        .set({ state: "active", warnedFor: null, reason: null, updatedAt: new Date() })
        .where(eq(environmentLifecycle.environmentId, environmentId));
    },

    async markHibernated(actor: Actor, env: LifecycleCandidate, reason: string, commit: { sha: string }): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .update(environmentLifecycle)
          .set({ state: "hibernated", hibernatedAt: new Date(), reason, updatedAt: new Date() })
          .where(eq(environmentLifecycle.environmentId, env.environmentId));
        await audit(tx, actor, "environment.hibernate", env.projectId, {
          tier: env.tier,
          environment: env.environment,
          reason,
          commit: commit.sha,
        });
      });
    },

    async recordWake(actor: Actor, env: LifecycleCandidate, commit: { sha: string }, cause: string): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .update(environmentLifecycle)
          .set({ state: "active", hibernatedAt: null, warnedFor: null, reason: null, lastActivityAt: new Date(), updatedAt: new Date() })
          .where(eq(environmentLifecycle.environmentId, env.environmentId));
        await audit(tx, actor, "environment.wake", env.projectId, {
          tier: env.tier,
          environment: env.environment,
          commit: commit.sha,
          cause,
        });
      });
    },

    async renew(actor: Actor, projectId: string, note?: string): Promise<Renewal> {
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(projectRenewals).values({ projectId, renewedBy: actor.id, note: note ?? null }).returning();
        await audit(tx, actor, "project.renew", projectId, note ? { note } : {});
        return { renewedBy: row!.renewedBy, renewedAt: row!.renewedAt, note: row!.note };
      });
    },

    async lastRenewal(projectId: string): Promise<Renewal | undefined> {
      const [row] = await db
        .select({ renewedBy: projectRenewals.renewedBy, renewedAt: projectRenewals.renewedAt, note: projectRenewals.note })
        .from(projectRenewals)
        .where(eq(projectRenewals.projectId, projectId))
        .orderBy(desc(projectRenewals.renewedAt))
        .limit(1);
      return row;
    },

    /** Only one API replica sweeps at a time; same lease pattern as the cost collector. */
    async tryLease(holder: string, ttlMs: number): Promise<boolean> {
      const now = new Date();
      const value = { holder, until: new Date(now.getTime() + ttlMs).toISOString() };
      const rows = await db
        .insert(settings)
        .values({ key: "lifecycle_sweep_lease", value, updatedBy: holder, updatedAt: now })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value, updatedBy: holder, updatedAt: now },
          setWhere: sql`(${settings.value}->>'until')::timestamptz < ${now.toISOString()}::timestamptz or ${settings.value}->>'holder' = ${holder}`,
        })
        .returning({ key: settings.key });
      return rows.length > 0;
    },
  };
}

export type LifecycleRepository = ReturnType<typeof createLifecycleRepository>;
