import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import {
  alertRoutes,
  alertSilences,
  alertThresholdLayers,
  alerts,
  auditEvents,
  clusterCapacity,
  clusterCapacitySamples,
  clusters,
  environments,
  notificationChannels,
  placementReservations,
  projects,
  settings,
} from "./schema.js";

export type ClusterCapacityRow = typeof clusterCapacity.$inferSelect;
export type CapacitySampleRow = typeof clusterCapacitySamples.$inferSelect;
export type AlertRow = typeof alerts.$inferSelect;
export type AlertSilenceRow = typeof alertSilences.$inferSelect;
export type NotificationChannelRow = typeof notificationChannels.$inferSelect;
export type AlertRouteRow = typeof alertRoutes.$inferSelect;
export type AlertThresholdLayerRow = typeof alertThresholdLayers.$inferSelect;
export type AlertLayerScope = "company" | "cluster" | "org_unit" | "project";

/** Sample rows written for one report: subject, resource and figures. */
export interface SamplePoint {
  subject: string;
  resource: string;
  allocatable: number;
  requested: number;
  used?: number | undefined;
}

export interface ChannelScope {
  scopeType: "global" | "org_unit" | "project";
  orgUnitId?: string | null;
  projectId?: string | null;
}

function hourOf(d: Date): Date {
  const h = new Date(d);
  h.setUTCMinutes(0, 0, 0);
  return h;
}

function dayOf(d: Date): Date {
  const h = new Date(d);
  h.setUTCHours(0, 0, 0, 0);
  return h;
}

export function createCapacityRepository(db: Database) {
  async function audit(
    tx: Database,
    actor: Actor,
    action: string,
    resourceType: string,
    resourceId: string,
    detail: Record<string, unknown> = {},
  ) {
    await tx.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType, resourceId, decision: "allow", detail });
  }

  async function tryLease(key: string, holder: string, ttlMs: number): Promise<boolean> {
    const now = new Date();
    const value = { holder, until: new Date(now.getTime() + ttlMs).toISOString() };
    const rows = await db
      .insert(settings)
      .values({ key, value, updatedBy: holder, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value, updatedBy: holder, updatedAt: now },
        setWhere: sql`(${settings.value}->>'until')::timestamptz < ${now.toISOString()}::timestamptz or ${settings.value}->>'holder' = ${holder}`,
      })
      .returning({ key: settings.key });
    return rows.length > 0;
  }

  return {
    /** Only one API replica evaluates alerts at a time. */
    tryEvaluatorLease(holder: string, ttlMs: number) {
      return tryLease("alert_evaluator_lease", holder, ttlMs);
    },

    /**
     * Stores the capacity and component sections of a report, tracks when
     * each component started failing, and writes hourly and daily peak samples.
     */
    async recordCapacity(
      clusterName: string,
      input: {
        capacity?: { observedAt: string } & Record<string, unknown>;
        components?: { observedAt: string; components: { name: string; installed: boolean; ready: boolean }[] } & Record<string, unknown>;
        samples?: SamplePoint[];
      },
      now = new Date(),
    ): Promise<void> {
      if (!input.capacity && !input.components) return;
      await db.transaction(async (tx) => {
        const [current] = await tx.select().from(clusterCapacity).where(eq(clusterCapacity.clusterName, clusterName));
        const notReadySince: Record<string, string> = {};
        if (input.components) {
          for (const c of input.components.components) {
            const broken = c.installed ? !c.ready : true;
            if (broken) notReadySince[c.name] = current?.notReadySince[c.name] ?? now.toISOString();
          }
        }
        const values = {
          clusterName,
          ...(input.capacity ? { capacity: input.capacity, capacityObservedAt: new Date(input.capacity.observedAt) } : {}),
          ...(input.components
            ? { components: input.components, componentsObservedAt: new Date(input.components.observedAt), notReadySince }
            : {}),
          receivedAt: now,
        };
        await tx.insert(clusterCapacity).values(values).onConflictDoUpdate({ target: clusterCapacity.clusterName, set: values });
        for (const point of input.samples ?? []) {
          for (const [bucket, at] of [
            ["hour", hourOf(now)],
            ["day", dayOf(now)],
          ] as const) {
            await tx
              .insert(clusterCapacitySamples)
              .values({ clusterName, bucket, at, ...point, used: point.used ?? null })
              .onConflictDoUpdate({
                target: [
                  clusterCapacitySamples.clusterName,
                  clusterCapacitySamples.bucket,
                  clusterCapacitySamples.at,
                  clusterCapacitySamples.subject,
                  clusterCapacitySamples.resource,
                ],
                set: {
                  allocatable: point.allocatable,
                  requested: sql`greatest(${clusterCapacitySamples.requested}, ${point.requested})`,
                  used: point.used === undefined ? sql`${clusterCapacitySamples.used}` : sql`greatest(coalesce(${clusterCapacitySamples.used}, 0), ${point.used})`,
                },
              });
          }
        }
      });
    },

    async getCapacity(clusterName: string): Promise<ClusterCapacityRow | undefined> {
      const [row] = await db.select().from(clusterCapacity).where(eq(clusterCapacity.clusterName, clusterName));
      return row;
    },

    listCapacity(): Promise<ClusterCapacityRow[]> {
      return db.select().from(clusterCapacity);
    },

    samples(clusterName: string, bucket: "hour" | "day", from: Date, to: Date, filter: { subject?: string; resource?: string } = {}) {
      const conditions = [
        eq(clusterCapacitySamples.clusterName, clusterName),
        eq(clusterCapacitySamples.bucket, bucket),
        gte(clusterCapacitySamples.at, from),
        lte(clusterCapacitySamples.at, to),
      ];
      if (filter.subject) conditions.push(eq(clusterCapacitySamples.subject, filter.subject));
      if (filter.resource) conditions.push(eq(clusterCapacitySamples.resource, filter.resource));
      return db.select().from(clusterCapacitySamples).where(and(...conditions)).orderBy(asc(clusterCapacitySamples.at));
    },

    /** Hourly samples live 30 days, daily 400; resolved alerts and expired silences 400 days. */
    async prune(now = new Date()): Promise<void> {
      const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
      await db.delete(clusterCapacitySamples).where(and(eq(clusterCapacitySamples.bucket, "hour"), lt(clusterCapacitySamples.at, days(30))));
      await db.delete(clusterCapacitySamples).where(and(eq(clusterCapacitySamples.bucket, "day"), lt(clusterCapacitySamples.at, days(400))));
      await db.delete(alerts).where(and(eq(alerts.state, "resolved"), lt(alerts.resolvedAt, days(400))));
      await db.delete(alertSilences).where(lt(alertSilences.endsAt, days(400)));
      await db.delete(placementReservations).where(lt(placementReservations.expiresAt, now));
    },

    // ------------------------------------------------------- thresholds

    listThresholdLayers(): Promise<AlertThresholdLayerRow[]> {
      return db.select().from(alertThresholdLayers);
    },

    async getThresholdLayer(scope: AlertLayerScope, id?: string): Promise<AlertThresholdLayerRow | undefined> {
      const [row] = await db
        .select()
        .from(alertThresholdLayers)
        .where(
          and(
            eq(alertThresholdLayers.scope, scope),
            scope === "cluster" ? eq(alertThresholdLayers.clusterName, id!) : isNull(alertThresholdLayers.clusterName),
            scope === "org_unit" ? eq(alertThresholdLayers.orgUnitId, id!) : isNull(alertThresholdLayers.orgUnitId),
            scope === "project" ? eq(alertThresholdLayers.projectId, id!) : isNull(alertThresholdLayers.projectId),
          ),
        );
      return row;
    },

    /** Saves (or with null, removes) the layer at a scope. */
    async setThresholdLayer(actor: Actor, scope: AlertLayerScope, id: string | undefined, layer: Record<string, unknown> | null): Promise<void> {
      await db.transaction(async (tx) => {
        const where = and(
          eq(alertThresholdLayers.scope, scope),
          scope === "cluster" ? eq(alertThresholdLayers.clusterName, id!) : isNull(alertThresholdLayers.clusterName),
          scope === "org_unit" ? eq(alertThresholdLayers.orgUnitId, id!) : isNull(alertThresholdLayers.orgUnitId),
          scope === "project" ? eq(alertThresholdLayers.projectId, id!) : isNull(alertThresholdLayers.projectId),
        );
        await tx.delete(alertThresholdLayers).where(where);
        if (layer) {
          await tx.insert(alertThresholdLayers).values({
            scope,
            clusterName: scope === "cluster" ? id! : null,
            orgUnitId: scope === "org_unit" ? id! : null,
            projectId: scope === "project" ? id! : null,
            layer,
            updatedBy: actor.id,
          });
        }
        await audit(tx as unknown as Database, actor, layer ? "alert_threshold.set" : "alert_threshold.clear", "alert_threshold", `${scope}:${id ?? "company"}`, { layer });
      });
    },

    // --------------------------------------------------------- channels

    listChannels(): Promise<NotificationChannelRow[]> {
      return db.select().from(notificationChannels).orderBy(asc(notificationChannels.name));
    },

    async getChannel(id: string): Promise<NotificationChannelRow | undefined> {
      const [row] = await db.select().from(notificationChannels).where(eq(notificationChannels.id, id));
      return row;
    },

    async createChannel(
      actor: Actor,
      input: { name: string; kind: NotificationChannelRow["kind"]; config: Record<string, unknown>; secretKey?: string | null; enabled: boolean } & ChannelScope,
    ): Promise<NotificationChannelRow> {
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(notificationChannels)
            .values({
              name: input.name,
              kind: input.kind,
              config: input.config,
              secretKey: input.secretKey ?? null,
              enabled: input.enabled ? 1 : 0,
              scopeType: input.scopeType,
              orgUnitId: input.orgUnitId ?? null,
              projectId: input.projectId ?? null,
              createdBy: actor.id,
            })
            .returning();
          await audit(tx as unknown as Database, actor, "notification_channel.create", "notification_channel", row!.id, { name: input.name, kind: input.kind });
          return row!;
        });
      } catch (error) {
        const e = error as { code?: string; cause?: { code?: string } };
        if (e.code === "23505" || e.cause?.code === "23505") throw new DomainError("conflict", `a channel named ${input.name} exists`);
        throw error;
      }
    },

    async updateChannel(
      actor: Actor,
      id: string,
      input: Partial<{ name: string; config: Record<string, unknown>; secretKey: string | null; enabled: boolean }>,
    ): Promise<NotificationChannelRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(notificationChannels)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.config !== undefined ? { config: input.config } : {}),
            ...(input.secretKey !== undefined ? { secretKey: input.secretKey } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled ? 1 : 0 } : {}),
          })
          .where(eq(notificationChannels.id, id))
          .returning();
        if (!row) throw new DomainError("not_found", "channel not found");
        await audit(tx as unknown as Database, actor, "notification_channel.update", "notification_channel", id, { fields: Object.keys(input) });
        return row;
      });
    },

    async deleteChannel(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const deleted = await tx.delete(notificationChannels).where(eq(notificationChannels.id, id)).returning();
        if (!deleted.length) throw new DomainError("not_found", "channel not found");
        await audit(tx as unknown as Database, actor, "notification_channel.delete", "notification_channel", id, { name: deleted[0]!.name });
      });
    },

    async recordDelivery(id: string, error: string | null): Promise<void> {
      await db
        .update(notificationChannels)
        .set(error ? { lastError: error.slice(0, 500) } : { lastDeliveryAt: new Date(), lastError: null })
        .where(eq(notificationChannels.id, id));
    },

    // ----------------------------------------------------------- routes

    listRoutes(): Promise<AlertRouteRow[]> {
      return db.select().from(alertRoutes).orderBy(asc(alertRoutes.createdAt));
    },

    async getRoute(id: string): Promise<AlertRouteRow | undefined> {
      const [row] = await db.select().from(alertRoutes).where(eq(alertRoutes.id, id));
      return row;
    },

    async createRoute(
      actor: Actor,
      input: { channelId: string; categories: string[]; minSeverity: "warning" | "critical"; renotifyMinutes?: number | null } & ChannelScope,
    ): Promise<AlertRouteRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(alertRoutes)
          .values({
            channelId: input.channelId,
            categories: input.categories,
            minSeverity: input.minSeverity,
            renotifyMinutes: input.renotifyMinutes ?? null,
            scopeType: input.scopeType,
            orgUnitId: input.orgUnitId ?? null,
            projectId: input.projectId ?? null,
            createdBy: actor.id,
          })
          .returning();
        await audit(tx as unknown as Database, actor, "alert_route.create", "alert_route", row!.id, { channelId: input.channelId });
        return row!;
      });
    },

    async deleteRoute(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const deleted = await tx.delete(alertRoutes).where(eq(alertRoutes.id, id)).returning();
        if (!deleted.length) throw new DomainError("not_found", "route not found");
        await audit(tx as unknown as Database, actor, "alert_route.delete", "alert_route", id);
      });
    },

    // ----------------------------------------------------------- alerts

    /** The open (not resolved) alert for a fingerprint. */
    async openAlert(fingerprint: string): Promise<AlertRow | undefined> {
      const [row] = await db
        .select()
        .from(alerts)
        .where(and(eq(alerts.fingerprint, fingerprint), ne(alerts.state, "resolved")))
        .orderBy(desc(alerts.firstSeenAt))
        .limit(1);
      return row;
    },

    listOpenAlerts(): Promise<AlertRow[]> {
      return db.select().from(alerts).where(ne(alerts.state, "resolved"));
    },

    async listAlerts(filter: { states?: AlertRow["state"][]; clusterName?: string; projectIds?: string[]; limit?: number }): Promise<AlertRow[]> {
      const conditions = [];
      if (filter.states?.length) conditions.push(inArray(alerts.state, filter.states));
      if (filter.clusterName) conditions.push(eq(alerts.clusterName, filter.clusterName));
      if (filter.projectIds) conditions.push(filter.projectIds.length ? inArray(alerts.projectId, filter.projectIds) : sql`false`);
      return db
        .select()
        .from(alerts)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(alerts.lastSeenAt))
        .limit(Math.min(filter.limit ?? 200, 1000));
    },

    async getAlert(id: string): Promise<AlertRow | undefined> {
      const [row] = await db.select().from(alerts).where(eq(alerts.id, id));
      return row;
    },

    async insertAlert(values: typeof alerts.$inferInsert): Promise<AlertRow> {
      const [row] = await db.insert(alerts).values(values).returning();
      return row!;
    },

    async updateAlert(id: string, values: Partial<typeof alerts.$inferInsert>): Promise<void> {
      await db.update(alerts).set(values).where(eq(alerts.id, id));
    },

    async acknowledge(actor: Actor, id: string): Promise<AlertRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(alerts)
          .set({ state: "acknowledged", acknowledgedBy: actor.id, acknowledgedAt: new Date() })
          .where(and(eq(alerts.id, id), eq(alerts.state, "firing")))
          .returning();
        if (!row) throw new DomainError("conflict", "only a firing alert can be acknowledged");
        await audit(tx as unknown as Database, actor, "alert.acknowledge", "alert", id, { fingerprint: row.fingerprint });
        return row;
      });
    },

    // --------------------------------------------------------- silences

    async createSilence(
      actor: Actor,
      input: { fingerprint?: string | null; clusterName?: string | null; metric?: string | null; reason: string; endsAt: Date },
    ): Promise<AlertSilenceRow> {
      if (!input.fingerprint && !input.clusterName && !input.metric) throw new DomainError("invalid", "a silence needs a fingerprint, a cluster or a metric");
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(alertSilences)
          .values({
            fingerprint: input.fingerprint ?? null,
            clusterName: input.clusterName ?? null,
            metric: input.metric ?? null,
            reason: input.reason,
            endsAt: input.endsAt,
            createdBy: actor.id,
          })
          .returning();
        await audit(tx as unknown as Database, actor, "alert.silence", "alert_silence", row!.id, { ...input, endsAt: input.endsAt.toISOString() });
        return row!;
      });
    },

    async expireSilence(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const rows = await tx.update(alertSilences).set({ endsAt: new Date() }).where(eq(alertSilences.id, id)).returning();
        if (!rows.length) throw new DomainError("not_found", "silence not found");
        await audit(tx as unknown as Database, actor, "alert.unsilence", "alert_silence", id);
      });
    },

    activeSilences(now = new Date()): Promise<AlertSilenceRow[]> {
      return db
        .select()
        .from(alertSilences)
        .where(and(lte(alertSilences.startsAt, now), gt(alertSilences.endsAt, now)));
    },

    /** Audits a placement or deploy that went ahead despite a capacity refusal or warning. */
    async recordPlacementDecision(
      actor: Actor,
      action: "placement.override" | "placement.warned",
      environmentId: string,
      detail: Record<string, unknown>,
    ): Promise<void> {
      await audit(db, actor, action, "environment", environmentId, detail);
    },

    // ----------------------------------------------------- reservations

    async reserve(clusterName: string, environmentId: string | null, resources: { resources: Record<string, number>; storage: Record<string, number> }, minutes = 15) {
      await db.insert(placementReservations).values({
        clusterName,
        environmentId,
        resources,
        expiresAt: new Date(Date.now() + minutes * 60_000),
      });
    },

    /** Sum of unexpired reservations on a cluster, excluding one environment (being re-checked). */
    async reserved(clusterName: string, exceptEnvironmentId?: string): Promise<{ resources: Record<string, number>; storage: Record<string, number> }> {
      const rows = await db
        .select()
        .from(placementReservations)
        .where(
          and(
            eq(placementReservations.clusterName, clusterName),
            gt(placementReservations.expiresAt, new Date()),
            exceptEnvironmentId
              ? or(isNull(placementReservations.environmentId), ne(placementReservations.environmentId, exceptEnvironmentId))
              : undefined,
          ),
        );
      const out = { resources: {} as Record<string, number>, storage: {} as Record<string, number> };
      for (const r of rows) {
        for (const [k, v] of Object.entries(r.resources.resources)) out.resources[k] = (out.resources[k] ?? 0) + v;
        for (const [k, v] of Object.entries(r.resources.storage)) out.storage[k] = (out.storage[k] ?? 0) + v;
      }
      return out;
    },

    /** Environments by namespace with their project and team, for routing and environment thresholds. */
    async environmentsByNamespace(clusterName?: string) {
      return db
        .select({
          environmentId: environments.id,
          namespace: environments.namespace,
          tier: environments.tier,
          clusterName: environments.clusterId,
          projectId: projects.id,
          projectSlug: projects.slug,
          teamId: projects.teamId,
        })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .where(clusterName ? eq(environments.clusterId, clusterName) : undefined);
    },

    /** Clusters that run a prod environment: component alerts there go straight to critical. */
    async prodClusters(): Promise<Set<string>> {
      const rows = await db
        .selectDistinct({ name: environments.clusterId })
        .from(environments)
        .where(and(eq(environments.tier, "prod"), sql`${environments.clusterId} is not null`));
      return new Set(rows.map((r) => r.name!).filter(Boolean));
    },

    async clusterExists(name: string): Promise<boolean> {
      const [row] = await db.select({ name: clusters.name }).from(clusters).where(eq(clusters.name, name));
      return Boolean(row);
    },
  };
}

export type CapacityRepository = ReturnType<typeof createCapacityRepository>;
