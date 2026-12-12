import { type EnvironmentTier, type RegistryCredentialInput, type SecretStoreScope } from "@launchpad/core";
import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, orgUnits, projects, registryCredentials } from "./schema.js";

type Row = typeof registryCredentials.$inferSelect;

/** A stored registry credential: where its username and token live, never the values. */
export interface RegistryCredential extends RegistryCredentialInput {
  id: string;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

function toCredential(row: Row): RegistryCredential {
  const scope: SecretStoreScope =
    row.scopeType === "org_unit" ? { type: "org_unit", id: row.orgUnitId! } : row.scopeType === "project" ? { type: "project", id: row.projectId! } : { type: "global" };
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    registry: row.registry,
    store: row.store,
    key: row.key,
    usernameProperty: row.usernameProperty,
    passwordProperty: row.passwordProperty,
    tiers: row.tiers as EnvironmentTier[],
    scope,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function columns(input: RegistryCredentialInput) {
  return {
    name: input.name,
    description: input.description,
    registry: input.registry,
    store: input.store,
    key: input.key,
    usernameProperty: input.usernameProperty,
    passwordProperty: input.passwordProperty,
    tiers: input.tiers,
    scopeType: input.scope.type,
    orgUnitId: input.scope.type === "org_unit" ? input.scope.id : null,
    projectId: input.scope.type === "project" ? input.scope.id : null,
  };
}

function isNameTaken(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

/** Registry credentials and the projects that may use them. Every change is audited. */
export function createRegistryCredentialRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, row: Row) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "registry_credential",
      resourceId: row.id,
      decision: "allow",
      detail: { name: row.name, registry: row.registry, store: row.store, scope: row.scopeType, tiers: row.tiers },
    });
  }

  async function checkScope(scope: SecretStoreScope) {
    if (scope.type === "org_unit") {
      const [unit] = await db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, scope.id));
      if (!unit) throw new DomainError("not_found", "org unit not found");
    }
    if (scope.type === "project") {
      const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, scope.id));
      if (!project) throw new DomainError("not_found", "project not found");
    }
  }

  const taken = (input: RegistryCredentialInput) => new DomainError("conflict", `a registry credential named ${input.name} already exists`);

  return {
    async list(): Promise<RegistryCredential[]> {
      return (await db.select().from(registryCredentials).orderBy(asc(registryCredentials.name))).map(toCredential);
    },

    async get(id: string): Promise<RegistryCredential | undefined> {
      const [row] = await db.select().from(registryCredentials).where(eq(registryCredentials.id, id));
      return row && toCredential(row);
    },

    async create(actor: Actor, input: RegistryCredentialInput): Promise<RegistryCredential> {
      await checkScope(input.scope);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(registryCredentials)
            .values({ ...columns(input), createdBy: actor.id, updatedBy: actor.id })
            .returning();
          await audit(tx, actor, "registry_credential.create", row!);
          return toCredential(row!);
        });
      } catch (error) {
        if (isNameTaken(error)) throw taken(input);
        throw error;
      }
    },

    async update(actor: Actor, id: string, input: RegistryCredentialInput): Promise<RegistryCredential> {
      await checkScope(input.scope);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .update(registryCredentials)
            .set({ ...columns(input), updatedBy: actor.id, updatedAt: new Date() })
            .where(eq(registryCredentials.id, id))
            .returning();
          if (!row) throw new DomainError("not_found", "registry credential not found");
          await audit(tx, actor, "registry_credential.update", row);
          return toCredential(row);
        });
      } catch (error) {
        if (isNameTaken(error)) throw taken(input);
        throw error;
      }
    },

    async remove(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx.delete(registryCredentials).where(eq(registryCredentials.id, id)).returning();
        if (row) await audit(tx, actor, "registry_credential.delete", row);
        return Boolean(row);
      });
    },

    /** Credentials a project may use: global ones, its team's and the team's ancestors', and its own. */
    async forProject(projectId: string): Promise<RegistryCredential[]> {
      const rows = (await db.execute(sql`
        with recursive chain(id, parent_id) as (
          select u.id, u.parent_id from org_units u join projects p on p.team_id = u.id where p.id = ${projectId}
          union all
          select u.id, u.parent_id from org_units u join chain c on u.id = c.parent_id
        )
        select id from registry_credentials
        where scope_type = 'global'
          or (scope_type = 'project' and project_id = ${projectId})
          or (scope_type = 'org_unit' and org_unit_id in (select id from chain))`)) as unknown as { rows: { id: string }[] };
      const ids = new Set(rows.rows.map((r) => r.id));
      if (!ids.size) return [];
      return (await this.list()).filter((c) => ids.has(c.id));
    },
  };
}

export type RegistryCredentialRepository = ReturnType<typeof createRegistryCredentialRepository>;
