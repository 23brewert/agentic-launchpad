import { type Action, type Role, roleAllows } from "@launchpad/core";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, orgUnits, projects, roleBindings } from "./schema.js";

export type RoleBinding = typeof roleBindings.$inferSelect;

export interface Subject {
  userId: string;
  groups: string[];
}

export type Resource = { type: "global" } | { type: "org_unit"; id: string } | { type: "project"; id: string };

export function createRbacRepository(db: Database) {
  async function bindingsFor(subject: Subject): Promise<RoleBinding[]> {
    const conditions = [and(eq(roleBindings.subjectType, "user"), eq(roleBindings.subject, subject.userId))];
    if (subject.groups.length) {
      conditions.push(and(eq(roleBindings.subjectType, "group"), inArray(roleBindings.subject, subject.groups)));
    }
    return db.select().from(roleBindings).where(or(...conditions));
  }

  /** The org unit and every unit above it. */
  async function unitChain(orgUnitId: string): Promise<string[]> {
    const rows = (await db.execute(sql`
      with recursive chain(id, parent_id) as (
        select id, parent_id from org_units where id = ${orgUnitId}
        union all
        select u.id, u.parent_id from org_units u join chain c on u.id = c.parent_id
      )
      select id from chain`)) as unknown as { rows: { id: string }[] };
    return rows.rows.map((r) => r.id);
  }

  /** The org unit and every unit below it. */
  async function unitSubtree(orgUnitIds: string[]): Promise<string[]> {
    if (!orgUnitIds.length) return [];
    const rows = (await db.execute(sql`
      with recursive tree(id) as (
        select id from org_units where id in ${orgUnitIds}
        union
        select u.id from org_units u join tree t on u.parent_id = t.id
      )
      select id from tree`)) as unknown as { rows: { id: string }[] };
    return rows.rows.map((r) => r.id);
  }

  async function scopeOf(resource: Resource): Promise<{ units: string[]; projectId?: string } | undefined> {
    if (resource.type === "global") return { units: [] };
    if (resource.type === "org_unit") {
      const units = await unitChain(resource.id);
      return units.length ? { units } : undefined;
    }
    const [project] = await db.select({ teamId: projects.teamId }).from(projects).where(eq(projects.id, resource.id));
    if (!project) return undefined;
    return { units: await unitChain(project.teamId), projectId: resource.id };
  }

  function applies(binding: RoleBinding, scope: { units: string[]; projectId?: string }): boolean {
    if (binding.scopeType === "global") return true;
    if (binding.scopeType === "org_unit") return scope.units.includes(binding.orgUnitId!);
    return binding.projectId === scope.projectId;
  }

  return {
    bindingsFor,

    /** True when any of the subject's roles, bound at or above the resource, allows the action. */
    async can(subject: Subject, action: Action, resource: Resource): Promise<boolean> {
      const scope = await scopeOf(resource);
      if (!scope) return false;
      const bindings = await bindingsFor(subject);
      return bindings.some((b) => applies(b, scope) && roleAllows(b.role as Role, action));
    },

    /** Project ids the subject may read, or "all". */
    async readableProjects(subject: Subject): Promise<"all" | string[]> {
      const bindings = (await bindingsFor(subject)).filter((b) => roleAllows(b.role as Role, "project.read"));
      if (bindings.some((b) => b.scopeType === "global")) return "all";
      const units = await unitSubtree(bindings.filter((b) => b.scopeType === "org_unit").map((b) => b.orgUnitId!));
      const viaUnits = units.length
        ? (await db.select({ id: projects.id }).from(projects).where(inArray(projects.teamId, units))).map((p) => p.id)
        : [];
      const direct = bindings.filter((b) => b.scopeType === "project").map((b) => b.projectId!);
      return [...new Set([...viaUnits, ...direct])];
    },

    async createBinding(
      actor: Actor,
      input: {
        subjectType: "user" | "group";
        subject: string;
        role: Role;
        scopeType: "global" | "org_unit" | "project";
        scopeId?: string | null | undefined;
      },
    ): Promise<RoleBinding> {
      const values = {
        subjectType: input.subjectType,
        subject: input.subject,
        role: input.role,
        scopeType: input.scopeType,
        orgUnitId: input.scopeType === "org_unit" ? input.scopeId! : null,
        projectId: input.scopeType === "project" ? input.scopeId! : null,
        createdBy: actor.id,
      };
      if (values.orgUnitId) {
        const [unit] = await db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, values.orgUnitId));
        if (!unit) throw new DomainError("not_found", "org unit not found");
      }
      if (values.projectId) {
        const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, values.projectId));
        if (!project) throw new DomainError("not_found", "project not found");
      }
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(roleBindings).values(values).onConflictDoNothing().returning();
        if (!row) throw new DomainError("conflict", "role binding already exists");
        await tx.insert(auditEvents).values({
          actorType: actor.type,
          actor: actor.id,
          action: "role_binding.create",
          resourceType: "role_binding",
          resourceId: row.id,
          decision: "allow",
          detail: { subjectType: row.subjectType, subject: row.subject, role: row.role, scopeType: row.scopeType },
        });
        return row;
      });
    },

    /** Idempotent: used at startup to grant bootstrap admins. */
    async ensureBinding(input: { subjectType: "user" | "group"; subject: string; role: Role }): Promise<void> {
      await db
        .insert(roleBindings)
        .values({ ...input, scopeType: "global", createdBy: "system" })
        .onConflictDoNothing();
    },

    async getBinding(id: string): Promise<RoleBinding | undefined> {
      const [row] = await db.select().from(roleBindings).where(eq(roleBindings.id, id));
      return row;
    },

    /** Bindings that grant something on the resource: global ones, ones on a unit above it, and its own. */
    async bindingsOn(resource: Resource): Promise<RoleBinding[]> {
      const scope = await scopeOf(resource);
      if (!scope) return [];
      const all = await db.select().from(roleBindings).orderBy(asc(roleBindings.createdAt));
      return all.filter((b) => applies(b, scope));
    },

    listBindings(): Promise<RoleBinding[]> {
      return db.select().from(roleBindings).orderBy(asc(roleBindings.createdAt));
    },

    async deleteBinding(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [row] = await tx.delete(roleBindings).where(eq(roleBindings.id, id)).returning();
        if (!row) throw new DomainError("not_found", "role binding not found");
        await tx.insert(auditEvents).values({
          actorType: actor.type,
          actor: actor.id,
          action: "role_binding.delete",
          resourceType: "role_binding",
          resourceId: id,
          decision: "allow",
          detail: { subject: row.subject, role: row.role },
        });
      });
    },

    async auditDenied(actor: Actor, action: Action, resource: Resource): Promise<void> {
      await db.insert(auditEvents).values({
        actorType: actor.type,
        actor: actor.id,
        action,
        resourceType: resource.type,
        resourceId: resource.type === "global" ? null : resource.id,
        decision: "deny",
        detail: {},
      });
    },
  };
}

export type RbacRepository = ReturnType<typeof createRbacRepository>;
