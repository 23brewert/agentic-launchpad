import { and, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, budgets, clusters, costCenters, costDaily, environments, orgUnits, projects, settings } from "./schema.js";

export type BudgetRow = typeof budgets.$inferSelect;
export type CostDailyRow = typeof costDaily.$inferSelect;

/** One namespace's cost for one UTC day, as the collector read it from OpenCost. */
export interface NamespaceDayCost {
  namespace: string;
  day: string;
  cpuCost: number;
  ramCost: number;
  gpuCost: number;
  pvCost: number;
  networkCost: number;
  otherCost: number;
  totalCost: number;
}

export interface BudgetTarget {
  scopeType: "org_unit" | "cost_center" | "project";
  scopeId: string;
}

function targetColumns(target: BudgetTarget) {
  return {
    orgUnitId: target.scopeType === "org_unit" ? target.scopeId : null,
    costCenterId: target.scopeType === "cost_center" ? target.scopeId : null,
    projectId: target.scopeType === "project" ? target.scopeId : null,
  };
}

export function budgetTarget(row: BudgetRow): BudgetTarget {
  const scopeId = row.orgUnitId ?? row.costCenterId ?? row.projectId;
  return { scopeType: row.scopeType, scopeId: scopeId! };
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

export function createCostRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, resourceId: string, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "budget",
      resourceId,
      decision: "allow",
      detail,
    });
  }

  return {
    /** Audits a deploy refused by, or let past, a hard-capped budget. */
    async recordBudgetDecision(actor: Actor, action: "budget.cap_refused" | "budget.cap_override", budgetId: string, detail: Record<string, unknown>): Promise<void> {
      await db.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType: "budget", resourceId: budgetId, decision: action === "budget.cap_refused" ? "deny" : "allow", detail });
    },

    /** The estimate of what an environment's last deploy asked for, used to tell increases apart. */
    async setEnvironmentEstimate(environmentId: string, monthly: number): Promise<void> {
      await db.update(environments).set({ estimatedMonthlyCost: monthly }).where(eq(environments.id, environmentId));
    },

    /** Clusters with an OpenCost URL, which the collector queries. */
    async clustersWithOpencost(): Promise<{ name: string; opencostUrl: string }[]> {
      const rows = await db
        .select({ name: clusters.name, opencostUrl: clusters.opencostUrl })
        .from(clusters)
        .where(isNotNull(clusters.opencostUrl))
        .orderBy(clusters.name);
      return rows.map((r) => ({ name: r.name, opencostUrl: r.opencostUrl! }));
    },

    async setOpencostUrl(actor: Actor, clusterName: string, url: string | null): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx.update(clusters).set({ opencostUrl: url }).where(eq(clusters.name, clusterName)).returning();
        if (!updated.length) throw new DomainError("not_found", `cluster ${clusterName} not found`);
        await tx.insert(auditEvents).values({
          actorType: actor.type,
          actor: actor.id,
          action: "cluster.set_opencost_url",
          resourceType: "cluster",
          resourceId: clusterName,
          decision: "allow",
          detail: { opencostUrl: url },
        });
      });
    },

    /** The newest day already stored for a cluster, so the collector can resume from it. */
    async lastCollectedDay(clusterName: string): Promise<string | undefined> {
      const [row] = await db
        .select({ day: sql<string | null>`max(${costDaily.day})` })
        .from(costDaily)
        .where(eq(costDaily.clusterName, clusterName));
      return row?.day ?? undefined;
    },

    /**
     * Stores namespace costs for a cluster. Only namespaces of environments
     * placed on that cluster are attributed; the rest are returned as
     * unattributed so the collector can report them.
     */
    async recordClusterCosts(
      clusterName: string,
      rows: NamespaceDayCost[],
    ): Promise<{ stored: number; unattributed: { namespace: string; totalCost: number }[] }> {
      const namespaces = [...new Set(rows.map((r) => r.namespace))];
      const placed = namespaces.length
        ? await db
            .select({ namespace: environments.namespace, projectId: environments.projectId, tier: environments.tier })
            .from(environments)
            .where(and(eq(environments.clusterId, clusterName), inArray(environments.namespace, namespaces)))
        : [];
      const byNamespace = new Map(placed.map((p) => [p.namespace, p]));
      const unattributed = new Map<string, number>();
      let stored = 0;
      const collectedAt = new Date();
      for (const row of rows) {
        const env = byNamespace.get(row.namespace);
        if (!env) {
          unattributed.set(row.namespace, (unattributed.get(row.namespace) ?? 0) + row.totalCost);
          continue;
        }
        const values = {
          namespace: row.namespace,
          cpuCost: row.cpuCost,
          ramCost: row.ramCost,
          gpuCost: row.gpuCost,
          pvCost: row.pvCost,
          networkCost: row.networkCost,
          otherCost: row.otherCost,
          totalCost: row.totalCost,
          collectedAt,
        };
        await db
          .insert(costDaily)
          .values({ day: row.day, clusterName, projectId: env.projectId, tier: env.tier, ...values })
          .onConflictDoUpdate({ target: [costDaily.day, costDaily.clusterName, costDaily.projectId, costDaily.tier], set: values });
        stored++;
      }
      return {
        stored,
        unattributed: [...unattributed].map(([namespace, totalCost]) => ({ namespace, totalCost })).sort((a, b) => b.totalCost - a.totalCost),
      };
    },

    /** Spend per project and tier between two days (start inclusive, end exclusive). */
    async spendByProjectTier(startDay: string, endDay: string): Promise<{ projectId: string; tier: string; cost: number }[]> {
      const rows = await db
        .select({ projectId: costDaily.projectId, tier: costDaily.tier, cost: sql<number>`sum(${costDaily.totalCost})` })
        .from(costDaily)
        .where(and(gte(costDaily.day, startDay), lt(costDaily.day, endDay)))
        .groupBy(costDaily.projectId, costDaily.tier);
      return rows.map((r) => ({ projectId: r.projectId, tier: r.tier, cost: Number(r.cost) }));
    },

    /** One project's spend per day and tier, with the cost breakdown. */
    async projectDaily(projectId: string, startDay: string, endDay: string) {
      const rows = await db
        .select({
          day: costDaily.day,
          tier: costDaily.tier,
          cpuCost: sql<number>`sum(${costDaily.cpuCost})`,
          ramCost: sql<number>`sum(${costDaily.ramCost})`,
          gpuCost: sql<number>`sum(${costDaily.gpuCost})`,
          pvCost: sql<number>`sum(${costDaily.pvCost})`,
          networkCost: sql<number>`sum(${costDaily.networkCost})`,
          otherCost: sql<number>`sum(${costDaily.otherCost})`,
          totalCost: sql<number>`sum(${costDaily.totalCost})`,
        })
        .from(costDaily)
        .where(and(eq(costDaily.projectId, projectId), gte(costDaily.day, startDay), lt(costDaily.day, endDay)))
        .groupBy(costDaily.day, costDaily.tier)
        .orderBy(costDaily.day, costDaily.tier);
      return rows.map((r) => ({
        day: r.day,
        tier: r.tier,
        cpuCost: Number(r.cpuCost),
        ramCost: Number(r.ramCost),
        gpuCost: Number(r.gpuCost),
        pvCost: Number(r.pvCost),
        networkCost: Number(r.networkCost),
        otherCost: Number(r.otherCost),
        totalCost: Number(r.totalCost),
      }));
    },

    /** When costs were last stored, for "as of" labels. */
    async lastCollectedAt(): Promise<Date | undefined> {
      const [row] = await db.select({ at: sql<string | Date | null>`max(${costDaily.collectedAt})` }).from(costDaily);
      return row?.at ? new Date(row.at) : undefined;
    },

    /**
     * A lease so only one API replica collects at a time. Returns true when
     * this holder got it: nobody held it, it expired, or this holder renews.
     */
    async tryLease(holder: string, ttlMs: number): Promise<boolean> {
      const now = new Date();
      const value = { holder, until: new Date(now.getTime() + ttlMs).toISOString() };
      const rows = await db
        .insert(settings)
        .values({ key: "cost_collector_lease", value, updatedBy: holder, updatedAt: now })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value, updatedBy: holder, updatedAt: now },
          setWhere: sql`(${settings.value}->>'until')::timestamptz < ${now.toISOString()}::timestamptz or ${settings.value}->>'holder' = ${holder}`,
        })
        .returning({ key: settings.key });
      return rows.length > 0;
    },

    listBudgets(): Promise<BudgetRow[]> {
      return db.select().from(budgets).orderBy(budgets.createdAt);
    },

    async getBudget(id: string): Promise<BudgetRow | undefined> {
      const [row] = await db.select().from(budgets).where(eq(budgets.id, id));
      return row;
    },

    async createBudget(
      actor: Actor,
      input: BudgetTarget & { amount: number; currency: string; thresholds: number[]; hardCap?: boolean },
    ): Promise<BudgetRow> {
      const target = targetColumns(input);
      const exists =
        input.scopeType === "org_unit"
          ? await db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, input.scopeId))
          : input.scopeType === "cost_center"
            ? await db.select({ id: costCenters.id }).from(costCenters).where(eq(costCenters.id, input.scopeId))
            : await db.select({ id: projects.id }).from(projects).where(eq(projects.id, input.scopeId));
      if (!exists.length) throw new DomainError("not_found", `${input.scopeType.replace("_", " ")} not found`);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(budgets)
            .values({
              scopeType: input.scopeType,
              ...target,
              amount: input.amount,
              currency: input.currency,
              thresholds: input.thresholds,
              hardCap: input.hardCap ?? false,
              createdBy: actor.id,
              updatedBy: actor.id,
            })
            .returning();
          await audit(tx as unknown as Database, actor, "budget.create", row!.id, {
            scopeType: input.scopeType,
            scopeId: input.scopeId,
            amount: input.amount,
            currency: input.currency,
            thresholds: input.thresholds,
            hardCap: input.hardCap ?? false,
          });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", "a budget already exists for this scope; update it instead");
        throw error;
      }
    },

    async updateBudget(actor: Actor, id: string, input: { amount?: number | undefined; thresholds?: number[] | undefined; hardCap?: boolean | undefined }): Promise<BudgetRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(budgets)
          .set({
            ...(input.amount !== undefined ? { amount: input.amount } : {}),
            ...(input.thresholds !== undefined ? { thresholds: input.thresholds } : {}),
            ...(input.hardCap !== undefined ? { hardCap: input.hardCap } : {}),
            updatedBy: actor.id,
            updatedAt: new Date(),
          })
          .where(eq(budgets.id, id))
          .returning();
        if (!row) throw new DomainError("not_found", "budget not found");
        await audit(tx as unknown as Database, actor, "budget.update", id, { ...input });
        return row;
      });
    },

    async deleteBudget(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [row] = await tx.delete(budgets).where(eq(budgets.id, id)).returning();
        if (!row) throw new DomainError("not_found", "budget not found");
        await audit(tx as unknown as Database, actor, "budget.delete", id, { ...budgetTarget(row) });
      });
    },
  };
}

export type CostRepository = ReturnType<typeof createCostRepository>;
