import {
  ENVIRONMENT_TIERS,
  orderEnvironments,
  type ProjectEnvironmentChoice,
} from "@launchpad/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { auditEvents, costCenters, environmentStatus, environments, orgUnits, projects, type RepoAccessRecord } from "./schema.js";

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

/** Kubernetes limits namespace names to 63 characters (RFC 1123 labels). */
const MAX_NAMESPACE_LENGTH = 63;

export function createRepository(db: Database) {
  /**
   * Refuses namespaces Kubernetes would reject, and namespaces another project
   * already has. With custom environment names, `app` + `qa-x` and `app-qa` +
   * `x` both make `app-qa-x`; two projects must never share a namespace.
   */
  async function checkNamespaces(namespaces: string[]): Promise<void> {
    for (const ns of namespaces) {
      if (ns.length > MAX_NAMESPACE_LENGTH) {
        throw new DomainError(
          "invalid",
          `namespace ${ns} is ${ns.length} characters and Kubernetes allows ${MAX_NAMESPACE_LENGTH}; use a shorter project slug or environment name`,
        );
      }
    }
    const [taken] = await db
      .select({ namespace: environments.namespace })
      .from(environments)
      .where(inArray(environments.namespace, namespaces))
      .limit(1);
    if (taken) throw new DomainError("conflict", `namespace ${taken.namespace} is already used by another project`);
  }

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

    /**
     * Creates a project and its environments in one transaction. Without a
     * choice the project gets dev, test, stage and prod; callers pass the
     * company's checked choice (see chooseEnvironments).
     */
    async createProject(
      actor: Actor,
      input: {
        slug: string;
        name: string;
        teamId: string;
        costCenter: string;
        repoUrl: string;
        repoAccess?: RepoAccessRecord;
        environments?: readonly ProjectEnvironmentChoice[];
      },
    ): Promise<ProjectRow & { environments: EnvironmentRow[] }> {
      const [team] = await db
        .select()
        .from(orgUnits)
        .where(and(eq(orgUnits.id, input.teamId), eq(orgUnits.kind, "team")));
      if (!team) throw new DomainError("not_found", "team not found");
      const [costCenter] = await db
        .select()
        .from(costCenters)
        .where(eq(costCenters.code, input.costCenter));
      if (!costCenter)
        throw new DomainError(
          "not_found",
          `cost center ${input.costCenter} not found`,
        );
      const chosen = (
        input.environments ??
        ENVIRONMENT_TIERS.map((tier, position) => ({
          name: tier,
          tier,
          position,
        }))
      ).map((env) => ({
        ...env,
        namespace: `${input.slug}-${env.name}`,
      }));
      // A taken slug is the clearer error; check it before the namespaces it implies.
      const [existing] = await db.select({ id: projects.id }).from(projects).where(eq(projects.slug, input.slug));
      if (existing) throw new DomainError("conflict", `project ${input.slug} already exists`);
      await checkNamespaces(chosen.map((env) => env.namespace));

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
              ...(input.repoAccess ? { repoAccess: input.repoAccess } : {}),
            })
            .returning();
          const envs = await tx
            .insert(environments)
            .values(
              chosen.map((env) => ({
                projectId: project!.id,
                tier: env.tier,
                name: env.name,
                position: env.position,
                namespace: env.namespace,
              })),
            )
            .returning();
          await audit(tx, actor, "project.create", "project", project!.id, {
            slug: input.slug,
            costCenter: input.costCenter,
            environments: envs.map((e) => e.name),
            ...(input.repoAccess ? { repoAccess: input.repoAccess.status } : {}),
          });
          return { ...project!, environments: orderEnvironments(envs) };
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `project ${input.slug} already exists`);
        throw error;
      }
    },

    /** Adds a company environment to a project. It takes its place in the company's order. */
    async addEnvironment(
      actor: Actor,
      projectId: string,
      env: ProjectEnvironmentChoice,
    ): Promise<EnvironmentRow> {
      const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!project) throw new DomainError("not_found", "project not found");
      const existing = await db
        .select()
        .from(environments)
        .where(eq(environments.projectId, projectId));
      if (existing.some((e) => (e.name ?? e.tier) === env.name))
        throw new DomainError(
          "conflict",
          `the project already has ${env.name}`,
        );
      const namespace = `${project.slug}-${env.name}`;
      await checkNamespaces([namespace]);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(environments)
            .values({
              projectId,
              tier: env.tier,
              name: env.name,
              position: env.position,
              namespace,
            })
            .returning();
          await audit(tx, actor, "environment.add", "project", projectId, { name: env.name, tier: env.tier });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `the project already has ${env.name}`);
        throw error;
      }
    },

    /**
     * Removes an environment from a project. Refused while a cluster agent
     * still reports it: tear the environment down first.
     */
    async removeEnvironment(actor: Actor, projectId: string, environmentId: string): Promise<void> {
      const all = await db.select().from(environments).where(eq(environments.projectId, projectId));
      const env = all.find((e) => e.id === environmentId);
      if (!env) throw new DomainError("not_found", "environment not found");
      if (all.length === 1) throw new DomainError("invalid", "a project needs at least one environment");
      const [status] = await db.select().from(environmentStatus).where(eq(environmentStatus.environmentId, env.id));
      if (status) {
        throw new DomainError(
          "conflict",
          `${env.name ?? env.tier} is still running on ${status.clusterName}; tear it down before removing it`,
        );
      }
      await db.transaction(async (tx) => {
        await tx.delete(environments).where(eq(environments.id, env.id));
        await audit(tx, actor, "environment.remove", "project", projectId, { name: env.name ?? env.tier, tier: env.tier });
      });
    },

    /** Keeps every project's environments in the company's order after the list changes. */
    async reorderEnvironments(order: readonly string[]): Promise<void> {
      await db.transaction(async (tx) => {
        for (const [position, name] of order.entries()) {
          await tx
            .update(environments)
            .set({ position })
            .where(
              sql`coalesce(${environments.name}, ${environments.tier}::text) = ${name}`,
            );
        }
      });
    },

    /** Which environment names projects use, on which level, and how many projects use each. */
    async environmentUsage(): Promise<{ name: string; tier: (typeof ENVIRONMENT_TIERS)[number]; projects: number }[]> {
      const name = sql<string>`coalesce(${environments.name}, ${environments.tier}::text)`;
      const rows = await db
        .select({ name, tier: environments.tier, projects: sql<number>`count(distinct ${environments.projectId})::int` })
        .from(environments)
        .groupBy(name, environments.tier);
      return rows.sort((a, b) => ENVIRONMENT_TIERS.indexOf(a.tier) - ENVIRONMENT_TIERS.indexOf(b.tier) || a.name.localeCompare(b.name));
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

    /** Records a source repository check, and the new URL when it changed. Audited. */
    async setProjectRepository(actor: Actor, id: string, repoUrl: string, access: RepoAccessRecord | null): Promise<ProjectRow> {
      return db.transaction(async (tx) => {
        const [before] = await tx.select().from(projects).where(eq(projects.id, id));
        if (!before) throw new DomainError("not_found", "project not found");
        const [row] = await tx.update(projects).set({ repoUrl, repoAccess: access }).where(eq(projects.id, id)).returning();
        await audit(tx, actor, before.repoUrl === repoUrl ? "project.repo_check" : "project.repo_change", "project", id, {
          ...(before.repoUrl === repoUrl ? {} : { from: before.repoUrl, to: repoUrl }),
          ...(access ? { status: access.status, ...(access.repoId ? { repoId: access.repoId } : {}) } : {}),
        });
        return row!;
      });
    },

    async getProject(id: string): Promise<(ProjectRow & { environments: EnvironmentRow[] }) | undefined> {
      const [project] = await db.select().from(projects).where(eq(projects.id, id));
      if (!project) return undefined;
      const envs = await db
        .select()
        .from(environments)
        .where(eq(environments.projectId, id));
      return { ...project, environments: orderEnvironments(envs) };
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
