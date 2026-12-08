import { type EnvironmentTier, SecretStoreInput, type SecretStoreScope } from "@launchpad/core";
import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, orgUnits, projects, secretStores } from "./schema.js";

export type SecretStoreRow = typeof secretStores.$inferSelect;

/** A stored secret store, in the shape it was saved in. */
export interface SecretStore extends SecretStoreInput {
  id: string;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

function toStore(row: SecretStoreRow): SecretStore {
  const scope: SecretStoreScope =
    row.scopeType === "org_unit"
      ? { type: "org_unit", id: row.orgUnitId! }
      : row.scopeType === "project"
        ? { type: "project", id: row.projectId! }
        : { type: "global" };
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    provider: row.provider,
    config: row.config,
    auth: { ...row.auth, params: row.auth.params ?? {} },
    ...(row.keyPrefix !== null ? { keyPrefix: row.keyPrefix } : {}),
    tiers: row.tiers as EnvironmentTier[],
    refreshInterval: row.refreshInterval,
    scope,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function columns(input: SecretStoreInput) {
  return {
    name: input.name,
    description: input.description,
    provider: input.provider,
    config: input.config,
    auth: input.auth,
    keyPrefix: input.keyPrefix ?? null,
    tiers: input.tiers,
    refreshInterval: input.refreshInterval,
    scopeType: input.scope.type,
    orgUnitId: input.scope.type === "org_unit" ? input.scope.id : null,
    projectId: input.scope.type === "project" ? input.scope.id : null,
  };
}

/** Secret stores and the projects that may use them. Every change is audited. */
export function createSecretStoreRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, store: { id: string; name: string }, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "secret_store",
      resourceId: store.id,
      decision: "allow",
      detail: { name: store.name, ...detail },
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

  function isNameTaken(error: unknown): boolean {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.code === "23505" || e.cause?.code === "23505";
  }

  /** What changed, without echoing settings back into the audit log twice. */
  function summary(input: SecretStoreInput) {
    return { provider: input.provider, method: input.auth.method, scope: input.scope, tiers: input.tiers, keyPrefix: input.keyPrefix ?? null };
  }

  return {
    async list(): Promise<SecretStore[]> {
      return (await db.select().from(secretStores).orderBy(asc(secretStores.name))).map(toStore);
    },

    async get(id: string): Promise<SecretStore | undefined> {
      const [row] = await db.select().from(secretStores).where(eq(secretStores.id, id));
      return row && toStore(row);
    },

    async create(actor: Actor, input: SecretStoreInput): Promise<SecretStore> {
      await checkScope(input.scope);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(secretStores)
            .values({ ...columns(input), createdBy: actor.id, updatedBy: actor.id })
            .returning();
          await audit(tx, actor, "secret_store.create", row!, summary(input));
          return toStore(row!);
        });
      } catch (error) {
        if (isNameTaken(error)) throw new DomainError("conflict", `a secret store named ${input.name} already exists`);
        throw error;
      }
    },

    async update(actor: Actor, id: string, input: SecretStoreInput): Promise<SecretStore> {
      await checkScope(input.scope);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .update(secretStores)
            .set({ ...columns(input), updatedBy: actor.id, updatedAt: new Date() })
            .where(eq(secretStores.id, id))
            .returning();
          if (!row) throw new DomainError("not_found", "secret store not found");
          await audit(tx, actor, "secret_store.update", row, summary(input));
          return toStore(row);
        });
      } catch (error) {
        if (isNameTaken(error)) throw new DomainError("conflict", `a secret store named ${input.name} already exists`);
        throw error;
      }
    },

    async remove(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx.delete(secretStores).where(eq(secretStores.id, id)).returning();
        if (row) await audit(tx, actor, "secret_store.delete", row, { provider: row.provider });
        return Boolean(row);
      });
    },

    /** Stores a project may use: global ones, its team's and the team's ancestors', and its own. */
    async forProject(projectId: string): Promise<SecretStore[]> {
      const rows = (await db.execute(sql`
        with recursive chain(id, parent_id) as (
          select u.id, u.parent_id from org_units u join projects p on p.team_id = u.id where p.id = ${projectId}
          union all
          select u.id, u.parent_id from org_units u join chain c on u.id = c.parent_id
        )
        select id from secret_stores
        where scope_type = 'global'
          or (scope_type = 'project' and project_id = ${projectId})
          or (scope_type = 'org_unit' and org_unit_id in (select id from chain))`)) as unknown as { rows: { id: string }[] };
      const ids = new Set(rows.rows.map((r) => r.id));
      if (!ids.size) return [];
      return (await this.list()).filter((s) => ids.has(s.id));
    },
  };
}

export type SecretStoreRepository = ReturnType<typeof createSecretStoreRepository>;
