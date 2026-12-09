import { ENVIRONMENT_TIERS } from "@launchpad/core";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "./client.js";
import { auditEvents, costCenters, environments, orgUnits, projects } from "./schema.js";

export type OrgUnit = typeof orgUnits.$inferSelect;
export type CostCenter = typeof costCenters.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type EnvironmentRow = typeof environments.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;

export interface Actor {
  type: "user" | "agent" | "service" | "system" | "anonymous";
  id: string;
}

export class DomainError extends Error {
  constructor(
    readonly code: "not_found" | "conflict" | "invalid" | "forbidden",
    message: string,
  ) {
    super(message);
  }
}

const PARENT_KIND = { company: null, department: "company", team: "department" } as const;

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

export function createRepository(db: Database) {
  async function audit(
    tx: Database,
    actor: Actor,
    action: string,
    resourceType: string,
    resourceId: string | null,
    detail: Record<string, unknown> = {},
  ) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType,
      resourceId,
      decision: "allow",
      detail,
    });
  }

  return {
    async createOrgUnit(
      actor: Actor,
      input: { kind: OrgUnit["kind"]; slug: string; name: string; parentId?: string | null },
    ): Promise<OrgUnit> {
      const expectedParent = PARENT_KIND[input.kind];
      const parentId = input.parentId ?? null;
      if (expectedParent === null && parentId) throw new DomainError("invalid", "a company has no parent");
      if (expectedParent !== null) {
        if (!parentId) throw new DomainError("invalid", `a ${input.kind} needs a ${expectedParent} parent`);
        const [parent] = await db.select().from(orgUnits).where(eq(orgUnits.id, parentId));
        if (!parent) throw new DomainError("not_found", "parent org unit not found");
        if (parent.kind !== expectedParent) {
          throw new DomainError("invalid", `a ${input.kind} must sit under a ${expectedParent}, not a ${parent.kind}`);
        }
      }
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(orgUnits)
            .values({ kind: input.kind, slug: input.slug, name: input.name, parentId })
            .returning();
          await audit(tx, actor, "org_unit.create", "org_unit", row!.id, { kind: input.kind, slug: input.slug });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", "org unit already exists");
        throw error;
      }
    },

    /** Renames an org unit. The slug stays fixed because namespaces and bindings refer to it. */
    async renameOrgUnit(actor: Actor, id: string, name: string): Promise<OrgUnit> {
      return db.transaction(async (tx) => {
        const [row] = await tx.update(orgUnits).set({ name }).where(eq(orgUnits.id, id)).returning();
        if (!row) throw new DomainError("not_found", "org unit not found");
        await audit(tx, actor, "org_unit.rename", "org_unit", id, { name });
        return row;
      });
    },

    listOrgUnits(): Promise<OrgUnit[]> {
      return db.select().from(orgUnits).orderBy(asc(orgUnits.createdAt));
    },

    async createCostCenter(
      actor: Actor,
      input: { code: string; name: string; ownerUnitId: string },
    ): Promise<CostCenter> {
      const [owner] = await db.select().from(orgUnits).where(eq(orgUnits.id, input.ownerUnitId));
      if (!owner) throw new DomainError("not_found", "owner org unit not found");
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx.insert(costCenters).values(input).returning();
          await audit(tx, actor, "cost_center.create", "cost_center", row!.id, { code: input.code });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `cost center ${input.code} already exists`);
        throw error;
      }
    },

    listCostCenters(): Promise<CostCenter[]> {
      return db.select().from(costCenters).orderBy(asc(costCenters.code));
    },

    /** Creates a project and its four environments in one transaction. */
    async createProject(
      actor: Actor,
      input: { slug: string; name: string; teamId: string; costCenter: string; repoUrl: string },
    ): Promise<ProjectRow & { environments: EnvironmentRow[] }> {
      const [team] = await db
        .select()
        .from(orgUnits)
        .where(and(eq(orgUnits.id, input.teamId), eq(orgUnits.kind, "team")));
      if (!team) throw new DomainError("not_found", "team not found");
      const [costCenter] = await db.select().from(costCenters).where(eq(costCenters.code, input.costCenter));
      if (!costCenter) throw new DomainError("not_found", `cost center ${input.costCenter} not found`);

      try {
        return await db.transaction(async (tx) => {
          const [project] = await tx
            .insert(projects)
            .values({
              slug: input.slug,
              name: input.name,
              teamId: team.id,
              costCenterId: costCenter.id,
              repoUrl: input.repoUrl,
            })
            .returning();
          const envs = await tx
            .insert(environments)
            .values(ENVIRONMENT_TIERS.map((tier) => ({ projectId: project!.id, tier, namespace: `${input.slug}-${tier}` })))
            .returning();
          await audit(tx, actor, "project.create", "project", project!.id, {
            slug: input.slug,
            costCenter: input.costCenter,
          });
          return { ...project!, environments: envs };
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `project ${input.slug} already exists`);
        throw error;
      }
    },

    listProjects(only: "all" | string[] = "all"): Promise<ProjectRow[]> {
      if (only !== "all" && only.length === 0) return Promise.resolve([]);
      return db
        .select()
        .from(projects)
        .where(only === "all" ? undefined : inArray(projects.id, only))
        .orderBy(asc(projects.slug));
    },

    async getOrgUnit(id: string): Promise<OrgUnit | undefined> {
      const [row] = await db.select().from(orgUnits).where(eq(orgUnits.id, id));
      return row;
    },

    async getCompany(): Promise<OrgUnit | undefined> {
      const [row] = await db.select().from(orgUnits).where(eq(orgUnits.kind, "company"));
      return row;
    },

    async getProject(id: string): Promise<(ProjectRow & { environments: EnvironmentRow[] }) | undefined> {
      const [project] = await db.select().from(projects).where(eq(projects.id, id));
      if (!project) return undefined;
      const envs = await db.select().from(environments).where(eq(environments.projectId, id));
      const order = new Map(ENVIRONMENT_TIERS.map((tier, i) => [tier, i]));
      envs.sort((a, b) => order.get(a.tier)! - order.get(b.tier)!);
      return { ...project, environments: envs };
    },

    listAudit(resourceType?: string, resourceId?: string): Promise<AuditEvent[]> {
      const filters = [
        resourceType ? eq(auditEvents.resourceType, resourceType) : undefined,
        resourceId ? eq(auditEvents.resourceId, resourceId) : undefined,
      ].filter((f) => f !== undefined);
      return db
        .select()
        .from(auditEvents)
        .where(filters.length ? and(...filters) : undefined)
        .orderBy(asc(auditEvents.id));
    },
  };
}

export type Repository = ReturnType<typeof createRepository>;
