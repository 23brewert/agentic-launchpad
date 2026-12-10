import {
  type BaseImageRule,
  type BaseImageRuleInput,
  ENVIRONMENT_TIERS,
  environmentNameOf,
  orderEnvironments,
  type EnvironmentTier,
  type GateResult,
  type ThresholdLayer,
  type ThresholdLevel,
  type Waiver,
  type WaiverRequestInput,
} from "@launchpad/core";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import {
  auditEvents,
  baseImageRules,
  environments,
  imageEvaluations,
  images,
  orgUnits,
  projects,
  promotions,
  thresholdLayers,
  waivers,
} from "./schema.js";

export type ImageRow = typeof images.$inferSelect;
export type EvaluationRow = typeof imageEvaluations.$inferSelect;
export type WaiverRow = typeof waivers.$inferSelect;
export type PromotionRow = typeof promotions.$inferSelect;
export type BaseImageRuleRow = typeof baseImageRules.$inferSelect;
export type ThresholdLayerRow = typeof thresholdLayers.$inferSelect;

export type ThresholdTarget = { scope: "company" | "team"; orgUnitId: string } | { scope: "project"; projectId: string };

export function toBaseImageRule(row: BaseImageRuleRow): BaseImageRule {
  return {
    id: row.id,
    repository: row.repository,
    tags: row.tags,
    digests: row.digests,
    mirrors: row.mirrors,
    tiers: row.tiers,
    ...(row.expiresAt && { expiresAt: row.expiresAt.toISOString() }),
  };
}

export function toWaiver(row: WaiverRow): Waiver {
  return {
    id: row.id,
    checkId: row.checkId,
    ...(row.imageDigest && { imageDigest: row.imageDigest }),
    tiers: row.tiers,
    expiresAt: row.expiresAt.toISOString(),
    status: row.status,
  };
}

const TIER_ORDER = new Map(ENVIRONMENT_TIERS.map((tier, i) => [tier, i]));

/** Storage for the gate engine: thresholds, allowlist, images, evaluations, waivers, promotions. */
export function createGatesRepository(db: Database) {
  /** A project's environments in promotion order, as name and level. */
  async function projectEnvironments(
    projectId: string,
  ): Promise<
    { name: string; tier: EnvironmentTier; position: number | null }[]
  > {
    const rows = await db
      .select({
        name: environments.name,
        tier: environments.tier,
        position: environments.position,
      })
      .from(environments)
      .where(eq(environments.projectId, projectId));
    return orderEnvironments(rows).map((r) => ({
      name: environmentNameOf(r),
      tier: r.tier,
      position: r.position,
    }));
  }

  /**
   * The furthest environment the gates admitted the image to, in the
   * project's order. Environments the project no longer has count by level.
   */
  async function currentEnvironment(
    imageId: string,
  ): Promise<{ name: string; tier: EnvironmentTier } | undefined> {
    const [image] = await db
      .select({ projectId: images.projectId })
      .from(images)
      .where(eq(images.id, imageId));
    if (!image) return undefined;
    const order = (await projectEnvironments(image.projectId)).map(
      (e) => e.name,
    );
    const rows = await db
      .select({ tier: promotions.toTier, name: promotions.toEnvironment })
      .from(promotions)
      .where(
        and(
          eq(promotions.imageId, imageId),
          eq(promotions.outcome, "admitted"),
        ),
      );
    let best: { name: string; tier: EnvironmentTier } | undefined;
    const rank = (e: { name: string; tier: EnvironmentTier }) =>
      [TIER_ORDER.get(e.tier)!, order.indexOf(e.name)] as const;
    for (const row of rows) {
      const candidate = { name: row.name ?? row.tier, tier: row.tier };
      if (!best) {
        best = candidate;
        continue;
      }
      const [a1, a2] = rank(candidate);
      const [b1, b2] = rank(best);
      if (a1 > b1 || (a1 === b1 && a2 > b2)) best = candidate;
    }
    return best;
  }

  async function audit(
    tx: Database,
    actor: Actor,
    action: string,
    type: string,
    id: string | null,
    detail = {},
  ) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: type,
      resourceId: id,
      decision: "allow",
      detail,
    });
  }

  return {
    // ------------------------------------------------------------ thresholds

    async getThresholdLayer(target: ThresholdTarget): Promise<ThresholdLayerRow | undefined> {
      const [row] = await db
        .select()
        .from(thresholdLayers)
        .where(
          target.scope === "project"
            ? eq(thresholdLayers.projectId, target.projectId)
            : eq(thresholdLayers.orgUnitId, target.orgUnitId),
        );
      return row;
    },

    async setThresholdLayer(actor: Actor, target: ThresholdTarget, layer: ThresholdLayer): Promise<ThresholdLayerRow> {
      if (target.scope !== "project") {
        const [unit] = await db.select().from(orgUnits).where(eq(orgUnits.id, target.orgUnitId));
        if (!unit) throw new DomainError("not_found", "org unit not found");
        if (unit.kind !== target.scope) {
          throw new DomainError("invalid", "thresholds are set on the company, a team or a project");
        }
      }
      const values = {
        scope: target.scope,
        orgUnitId: target.scope === "project" ? null : target.orgUnitId,
        projectId: target.scope === "project" ? target.projectId : null,
        layer,
        updatedBy: actor.id,
        updatedAt: new Date(),
      };
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(thresholdLayers)
          .values(values)
          .onConflictDoUpdate({
            target: target.scope === "project" ? thresholdLayers.projectId : thresholdLayers.orgUnitId,
            targetWhere: sql`${target.scope === "project" ? thresholdLayers.projectId : thresholdLayers.orgUnitId} is not null`,
            set: { layer, updatedBy: actor.id, updatedAt: new Date() },
          })
          .returning();
        await audit(tx, actor, "thresholds.set", target.scope === "project" ? "project" : "org_unit",
          target.scope === "project" ? target.projectId : target.orgUnitId, { scope: target.scope, layer });
        return row!;
      });
    },

    /** The stored company, team and project layers that apply to a project. */
    async layersForProject(projectId: string): Promise<Partial<Record<ThresholdLevel, ThresholdLayer>>> {
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      if (!project) throw new DomainError("not_found", "project not found");
      const [company] = await db.select().from(orgUnits).where(eq(orgUnits.kind, "company"));
      const rows = await db
        .select()
        .from(thresholdLayers)
        .where(
          sql`${thresholdLayers.projectId} = ${projectId} or ${thresholdLayers.orgUnitId} = ${project.teamId}${
            company ? sql` or ${thresholdLayers.orgUnitId} = ${company.id}` : sql``
          }`,
        );
      const layers: Partial<Record<ThresholdLevel, ThresholdLayer>> = {};
      for (const row of rows) layers[row.scope] = row.layer;
      return layers;
    },

    // ------------------------------------------------------------ allowlist

    listBaseImageRules(): Promise<BaseImageRuleRow[]> {
      return db.select().from(baseImageRules).orderBy(asc(baseImageRules.repository), asc(baseImageRules.createdAt));
    },

    async getBaseImageRule(id: string): Promise<BaseImageRuleRow | undefined> {
      const [row] = await db.select().from(baseImageRules).where(eq(baseImageRules.id, id));
      return row;
    },

    async createBaseImageRule(actor: Actor, input: BaseImageRuleInput): Promise<BaseImageRuleRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(baseImageRules)
          .values({
            ...input,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            note: input.note ?? null,
            createdBy: actor.id,
          })
          .returning();
        await audit(tx, actor, "base_image.create", "base_image_rule", row!.id, { repository: input.repository });
        return row!;
      });
    },

    async updateBaseImageRule(actor: Actor, id: string, input: BaseImageRuleInput): Promise<BaseImageRuleRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(baseImageRules)
          .set({
            ...input,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            note: input.note ?? null,
            updatedAt: new Date(),
          })
          .where(eq(baseImageRules.id, id))
          .returning();
        if (!row) throw new DomainError("not_found", "base image rule not found");
        await audit(tx, actor, "base_image.update", "base_image_rule", id, { repository: input.repository });
        return row;
      });
    },

    async deleteBaseImageRule(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [row] = await tx.delete(baseImageRules).where(eq(baseImageRules.id, id)).returning();
        if (!row) throw new DomainError("not_found", "base image rule not found");
        await audit(tx, actor, "base_image.delete", "base_image_rule", id, { repository: row.repository });
      });
    },

    // --------------------------------------------------------------- images

    /** Registers a digest for a project, or returns the existing registration. */
    async registerImage(
      actor: Actor,
      input: { projectId: string; ref: string; digest: string },
    ): Promise<{ image: ImageRow; created: boolean }> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(images)
          .values({ ...input, registeredBy: actor.id })
          .onConflictDoNothing()
          .returning();
        if (row) {
          await audit(tx, actor, "image.register", "image", row.id, { projectId: input.projectId, digest: input.digest });
          return { image: row, created: true };
        }
        const [existing] = await tx
          .select()
          .from(images)
          .where(and(eq(images.projectId, input.projectId), eq(images.digest, input.digest)));
        return { image: existing!, created: false };
      });
    },

    listImages(projectId: string): Promise<ImageRow[]> {
      return db.select().from(images).where(eq(images.projectId, projectId)).orderBy(desc(images.createdAt));
    },

    async getImage(id: string): Promise<ImageRow | undefined> {
      const [row] = await db.select().from(images).where(eq(images.id, id));
      return row;
    },

    /** What platform policies need to know about the project an image belongs to. */
    /** The levels a project has, in promotion order. */
    async projectTiers(projectId: string): Promise<EnvironmentTier[]> {
      const rows = await db.select({ tier: environments.tier }).from(environments).where(eq(environments.projectId, projectId));
      return ENVIRONMENT_TIERS.filter((t) => rows.some((r) => r.tier === t));
    },

    async getProjectRef(projectId: string): Promise<{ slug: string; repoUrl: string } | undefined> {
      const [row] = await db
        .select({ slug: projects.slug, repoUrl: projects.repoUrl })
        .from(projects)
        .where(eq(projects.id, projectId));
      return row;
    },

    async saveEvidence(imageId: string, evidence: Record<string, unknown>, at: Date): Promise<void> {
      await db.update(images).set({ evidence, evidenceAt: at }).where(eq(images.id, imageId));
    },

    // ---------------------------------------------------------- evaluations

    /** Queues a gate evaluation for one environment (`environment` defaults to the level's own). */
    async enqueueEvaluation(
      actor: Actor,
      imageId: string,
      tier: EnvironmentTier,
      environment: string = tier,
    ): Promise<EvaluationRow> {
      // One outstanding evaluation per image and environment is enough.
      const [open] = await db
        .select()
        .from(imageEvaluations)
        .where(
          and(
            eq(imageEvaluations.imageId, imageId),
            eq(imageEvaluations.tier, tier),
            sql`coalesce(${imageEvaluations.environment}, ${imageEvaluations.tier}::text) = ${environment}`,
            sql`${imageEvaluations.status} in ('pending', 'running')`,
          ),
        );
      if (open) return open;
      const [row] = await db
        .insert(imageEvaluations)
        .values({ imageId, tier, environment, requestedBy: actor.id })
        .returning();
      return row!;
    },

    /**
     * The verification queue as an agent sees it: how much is waiting, and
     * when a worker last picked something up or finished, so "queued" can be
     * told apart from "no worker is running".
     */
    async queueStatus(): Promise<{ pending: number; running: number; oldestPendingAt: Date | null; lastStartedAt: Date | null; lastCompletedAt: Date | null }> {
      const result = (await db.execute(sql`
        select
          count(*) filter (where status = 'pending')::int as pending,
          count(*) filter (where status = 'running')::int as running,
          min(requested_at) filter (where status = 'pending') as oldest_pending,
          max(started_at) as last_started,
          max(completed_at) as last_completed
        from image_evaluations`)) as unknown as {
        rows: { pending: number; running: number; oldest_pending: string | Date | null; last_started: string | Date | null; last_completed: string | Date | null }[];
      };
      const row = result.rows[0]!;
      const date = (v: string | Date | null) => (v ? new Date(v) : null);
      return {
        pending: Number(row.pending),
        running: Number(row.running),
        oldestPendingAt: date(row.oldest_pending),
        lastStartedAt: date(row.last_started),
        lastCompletedAt: date(row.last_completed),
      };
    },

    /** Pending evaluations requested before this one: its place in the queue. */
    async queuedAhead(requestedAt: Date): Promise<number> {
      const result = (await db.execute(sql`
        select count(*)::int as n from image_evaluations
        where status = 'pending' and requested_at < ${requestedAt.toISOString()}`)) as unknown as { rows: { n: number }[] };
      return Number(result.rows[0]?.n ?? 0);
    },

    /**
     * Claims the oldest pending evaluation, or one whose worker died (running
     * longer than `staleAfterMs`). SKIP LOCKED lets several workers share the queue.
     */
    async claimEvaluation(staleAfterMs = 30 * 60_000): Promise<EvaluationRow | undefined> {
      const staleBefore = new Date(Date.now() - staleAfterMs);
      const result = (await db.execute(sql`
        update image_evaluations set status = 'running', started_at = now(), attempts = attempts + 1
        where id = (
          select id from image_evaluations
          where status = 'pending' or (status = 'running' and started_at < ${staleBefore.toISOString()})
          order by requested_at
          limit 1
          for update skip locked
        )
        returning id`)) as unknown as { rows: { id: string }[] };
      const id = result.rows[0]?.id;
      if (!id) return undefined;
      const [row] = await db.select().from(imageEvaluations).where(eq(imageEvaluations.id, id));
      return row;
    },

    async completeEvaluation(
      id: string,
      result: GateResult,
      thresholds: Record<string, unknown>,
    ): Promise<EvaluationRow> {
      const [row] = await db
        .update(imageEvaluations)
        .set({
          status: "completed",
          verdict: result.verdict,
          checks: result.checks,
          blocking: result.blocking,
          thresholds,
          error: null,
          completedAt: new Date(),
        })
        .where(eq(imageEvaluations.id, id))
        .returning();
      return row!;
    },

    /** Records an evaluation the API ran inline (for promotions) as completed. */
    async recordEvaluation(
      actor: Actor,
      imageId: string,
      result: GateResult,
      thresholds: Record<string, unknown>,
      /** The environment evaluated for; defaults to the level's own. */
      environment: string = result.tier,
    ): Promise<EvaluationRow> {
      const now = new Date();
      const [row] = await db
        .insert(imageEvaluations)
        .values({
          imageId,
          tier: result.tier,
          environment,
          status: "completed",
          verdict: result.verdict,
          checks: result.checks,
          blocking: result.blocking,
          thresholds,
          requestedBy: actor.id,
          startedAt: now,
          completedAt: now,
        })
        .returning();
      return row!;
    },

    async failEvaluation(id: string, error: string, retry: boolean): Promise<void> {
      await db
        .update(imageEvaluations)
        .set(retry ? { status: "pending", error } : { status: "error", error, completedAt: new Date() })
        .where(eq(imageEvaluations.id, id));
    },

    listEvaluations(imageId: string): Promise<EvaluationRow[]> {
      return db
        .select()
        .from(imageEvaluations)
        .where(eq(imageEvaluations.imageId, imageId))
        .orderBy(desc(imageEvaluations.requestedAt));
    },

    async getEvaluation(id: string): Promise<EvaluationRow | undefined> {
      const [row] = await db.select().from(imageEvaluations).where(eq(imageEvaluations.id, id));
      return row;
    },

    // --------------------------------------------------------------- waivers

    async requestWaiver(actor: Actor, projectId: string, input: WaiverRequestInput): Promise<WaiverRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(waivers)
          .values({
            projectId,
            checkId: input.checkId,
            imageDigest: input.imageDigest ?? null,
            tiers: input.tiers,
            reason: input.reason,
            expiresAt: new Date(input.expiresAt),
            requestedBy: actor.id,
          })
          .returning();
        await audit(tx, actor, "waiver.request", "waiver", row!.id, {
          projectId,
          checkId: input.checkId,
          tiers: input.tiers,
        });
        return row!;
      });
    },

    listWaivers(projectId: string): Promise<WaiverRow[]> {
      return db.select().from(waivers).where(eq(waivers.projectId, projectId)).orderBy(desc(waivers.createdAt));
    },

    async getWaiver(id: string): Promise<WaiverRow | undefined> {
      const [row] = await db.select().from(waivers).where(eq(waivers.id, id));
      return row;
    },

    /** Moves a waiver to approved, rejected or revoked. Only valid transitions are allowed. */
    async decideWaiver(
      actor: Actor,
      id: string,
      status: "approved" | "rejected" | "revoked",
      note?: string,
    ): Promise<WaiverRow> {
      const from = status === "revoked" ? "approved" : "requested";
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(waivers)
          .set({ status, decidedBy: actor.id, decidedAt: new Date(), decisionNote: note ?? null })
          .where(and(eq(waivers.id, id), eq(waivers.status, from)))
          .returning();
        if (!row) throw new DomainError("conflict", `only a ${from} waiver can be ${status}`);
        await audit(tx, actor, `waiver.${status === "approved" ? "approve" : status === "rejected" ? "reject" : "revoke"}`, "waiver", id, {
          projectId: row.projectId,
          checkId: row.checkId,
        });
        return row;
      });
    },

    // ------------------------------------------------------------ promotions

    async recordPromotion(
      actor: Actor,
      input: {
        imageId: string;
        projectId: string;
        fromTier: EnvironmentTier | null;
        toTier: EnvironmentTier;
        /** Environment names; default to the levels' own environments. */
        fromEnvironment?: string | null;
        toEnvironment?: string;
        outcome: "admitted" | "blocked";
        blocking: string[];
        checks: unknown[];
      },
    ): Promise<PromotionRow> {
      return db.transaction(async (tx) => {
        const { projectId, ...values } = input;
        const [row] = await tx
          .insert(promotions)
          .values({
            ...values,
            fromEnvironment: input.fromEnvironment ?? input.fromTier,
            toEnvironment: input.toEnvironment ?? input.toTier,
            actor: actor.id,
          })
          .returning();
        await tx.insert(auditEvents).values({
          actorType: actor.type,
          actor: actor.id,
          action: "image.promote",
          resourceType: "project",
          resourceId: projectId,
          decision: input.outcome === "admitted" ? "allow" : "deny",
          detail: {
            imageId: input.imageId,
            from: input.fromEnvironment ?? input.fromTier,
            to: input.toEnvironment ?? input.toTier,
            blocking: input.blocking,
          },
        });
        return row!;
      });
    },

    listPromotions(imageId: string): Promise<PromotionRow[]> {
      return db.select().from(promotions).where(eq(promotions.imageId, imageId)).orderBy(asc(promotions.createdAt));
    },

    /** The highest tier the image has been admitted to, if any. */
    async currentTier(imageId: string): Promise<EnvironmentTier | undefined> {
      return (await currentEnvironment(imageId))?.tier;
    },

    projectEnvironments,
    currentEnvironment,
  };
}

export type GatesRepository = ReturnType<typeof createGatesRepository>;
