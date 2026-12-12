import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, oauthGrants, scimGroupMembers, scimGroups, scimTokens, sessions, users } from "./schema.js";

export type ScimTokenRow = typeof scimTokens.$inferSelect;
export type ScimUserRow = typeof users.$inferSelect;
export type ScimGroupRow = typeof scimGroups.$inferSelect;

/** What SCIM may set on a user. Everything else (password, MFA, local accounts) stays out of reach. */
export interface ScimUserInput {
  userName: string;
  email: string;
  name: string;
  externalId: string | null;
  active: boolean;
}

export interface ScimGroupInput {
  displayName: string;
  externalId: string | null;
  /** User ids. */
  members: string[];
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

/**
 * Users and groups the IdP provisions over SCIM 2.0, and the tokens it uses.
 * Deactivating a user disables it, ends its sessions and revokes every agent
 * grant it made. Every change is audited.
 */
export function createScimRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, resourceType: string, resourceId: string, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType, resourceId, decision: "allow", detail });
  }

  /** Rewrites users.scim_groups for these users from their memberships. */
  async function recompute(tx: Database, userIds: string[]) {
    for (const userId of [...new Set(userIds)]) {
      const rows = await tx
        .select({ name: scimGroups.displayName })
        .from(scimGroupMembers)
        .innerJoin(scimGroups, eq(scimGroupMembers.groupId, scimGroups.id))
        .where(eq(scimGroupMembers.userId, userId))
        .orderBy(asc(scimGroups.displayName));
      await tx.update(users).set({ scimGroups: rows.map((r) => r.name) }).where(eq(users.id, userId));
    }
  }

  async function cutOff(tx: Database, userId: string) {
    const now = new Date();
    await tx.update(sessions).set({ revokedAt: now }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
    await tx.update(oauthGrants).set({ revokedAt: now }).where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)));
  }

  async function membersOf(groupIds: string[]) {
    if (groupIds.length === 0) return new Map<string, string[]>();
    const rows = await db.select().from(scimGroupMembers).where(inArray(scimGroupMembers.groupId, groupIds));
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.groupId, [...(out.get(r.groupId) ?? []), r.userId]);
    return out;
  }

  async function existingUsers(tx: Database, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await tx.select({ id: users.id }).from(users).where(and(inArray(users.id, ids), eq(users.scimManaged, true)));
    const found = new Set(rows.map((r) => r.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new DomainError("not_found", `unknown member ${missing[0]}`);
    return [...new Set(ids)];
  }

  return {
    // ---------------------------------------------------------------- tokens
    async createToken(actor: Actor, name: string, tokenHash: string): Promise<ScimTokenRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(scimTokens).values({ name, tokenHash, createdBy: actor.id }).returning();
        await audit(tx as unknown as Database, actor, "scim_token.create", "scim_token", row!.id, { name });
        return row!;
      });
    },
    async listTokens(): Promise<Omit<ScimTokenRow, "tokenHash">[]> {
      const rows = await db.select().from(scimTokens).orderBy(asc(scimTokens.createdAt));
      return rows.map((row) => {
        const rest: Partial<ScimTokenRow> = { ...row };
        delete rest.tokenHash;
        return rest as Omit<ScimTokenRow, "tokenHash">;
      });
    },
    async revokeToken(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx.update(scimTokens).set({ revokedAt: new Date() }).where(and(eq(scimTokens.id, id), isNull(scimTokens.revokedAt))).returning();
        if (row) await audit(tx as unknown as Database, actor, "scim_token.revoke", "scim_token", id, { name: row.name });
        return !!row;
      });
    },
    /** A live token by hash; records its use at most once a minute. */
    async findToken(tokenHash: string): Promise<ScimTokenRow | undefined> {
      const [row] = await db.select().from(scimTokens).where(and(eq(scimTokens.tokenHash, tokenHash), isNull(scimTokens.revokedAt)));
      if (row && (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000)) {
        await db.update(scimTokens).set({ lastUsedAt: new Date() }).where(eq(scimTokens.id, row.id));
      }
      return row;
    },

    // ---------------------------------------------------------------- users
    async listUsers(filter?: { userName?: string; externalId?: string; email?: string }): Promise<ScimUserRow[]> {
      const where = [eq(users.scimManaged, true)];
      if (filter?.userName) where.push(sql`lower(${users.scimUserName}) = lower(${filter.userName})`);
      if (filter?.externalId) where.push(eq(users.externalId, filter.externalId));
      if (filter?.email) where.push(sql`lower(${users.email}) = lower(${filter.email})`);
      return db.select().from(users).where(and(...where)).orderBy(asc(users.createdAt));
    },
    async getUser(id: string): Promise<ScimUserRow | undefined> {
      const [row] = await db.select().from(users).where(and(eq(users.id, id), eq(users.scimManaged, true)));
      return row;
    },
    async createUser(actor: Actor, input: ScimUserInput): Promise<ScimUserRow> {
      try {
        return await db.transaction(async (tx) => {
          // An OIDC user who signed in before provisioning is adopted, so their role bindings carry over.
          const [existing] = await tx
            .select()
            .from(users)
            .where(and(eq(users.source, "oidc"), eq(users.scimManaged, false), sql`lower(${users.email}) = lower(${input.email})`));
          const values = {
            scimManaged: true,
            scimUserName: input.userName,
            externalId: input.externalId,
            email: input.email,
            name: input.name,
            disabled: input.active ? null : new Date(),
          };
          const [row] = existing
            ? await tx.update(users).set(values).where(eq(users.id, existing.id)).returning()
            : await tx.insert(users).values({ source: "oidc", ...values }).returning();
          await audit(tx as unknown as Database, actor, "scim.user_create", "user", row!.id, { userName: input.userName, active: input.active, adopted: !!existing });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `a user with userName ${input.userName} already exists`);
        throw error;
      }
    },
    async replaceUser(actor: Actor, id: string, input: ScimUserInput): Promise<ScimUserRow> {
      try {
        return await db.transaction(async (tx) => {
          const [before] = await tx.select().from(users).where(and(eq(users.id, id), eq(users.scimManaged, true)));
          if (!before) throw new DomainError("not_found", "user not found");
          const deactivating = !input.active && !before.disabled;
          const [row] = await tx
            .update(users)
            .set({
              scimUserName: input.userName,
              externalId: input.externalId,
              email: input.email,
              name: input.name,
              disabled: input.active ? null : (before.disabled ?? new Date()),
            })
            .where(eq(users.id, id))
            .returning();
          if (deactivating) await cutOff(tx as unknown as Database, id);
          await audit(tx as unknown as Database, actor, deactivating ? "scim.user_deactivate" : input.active && before.disabled ? "scim.user_reactivate" : "scim.user_update", "user", id, {
            userName: input.userName,
            active: input.active,
          });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `a user with userName ${input.userName} already exists`);
        throw error;
      }
    },
    /** SCIM DELETE: the user is disabled and leaves every group; the row stays for the audit log. */
    async deleteUser(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [before] = await tx.select().from(users).where(and(eq(users.id, id), eq(users.scimManaged, true)));
        if (!before) return false;
        await tx.update(users).set({ disabled: before.disabled ?? new Date(), scimManaged: false, scimUserName: null, scimGroups: [] }).where(eq(users.id, id));
        await tx.delete(scimGroupMembers).where(eq(scimGroupMembers.userId, id));
        await cutOff(tx as unknown as Database, id);
        await audit(tx as unknown as Database, actor, "scim.user_delete", "user", id, { userName: before.scimUserName });
        return true;
      });
    },

    // ---------------------------------------------------------------- groups
    async listGroups(filter?: { displayName?: string; externalId?: string }): Promise<(ScimGroupRow & { members: string[] })[]> {
      const where = [];
      if (filter?.displayName) where.push(sql`lower(${scimGroups.displayName}) = lower(${filter.displayName})`);
      if (filter?.externalId) where.push(eq(scimGroups.externalId, filter.externalId));
      const rows = await db.select().from(scimGroups).where(where.length ? and(...where) : undefined).orderBy(asc(scimGroups.displayName));
      const members = await membersOf(rows.map((r) => r.id));
      return rows.map((r) => ({ ...r, members: members.get(r.id) ?? [] }));
    },
    async getGroup(id: string): Promise<(ScimGroupRow & { members: string[] }) | undefined> {
      const [row] = await db.select().from(scimGroups).where(eq(scimGroups.id, id));
      if (!row) return undefined;
      return { ...row, members: (await membersOf([id])).get(id) ?? [] };
    },
    async createGroup(actor: Actor, input: ScimGroupInput): Promise<ScimGroupRow & { members: string[] }> {
      try {
        return await db.transaction(async (tx) => {
          const t = tx as unknown as Database;
          const members = await existingUsers(t, input.members);
          const [row] = await tx.insert(scimGroups).values({ displayName: input.displayName, externalId: input.externalId }).returning();
          if (members.length) await tx.insert(scimGroupMembers).values(members.map((userId) => ({ groupId: row!.id, userId })));
          await recompute(t, members);
          await audit(t, actor, "scim.group_create", "scim_group", row!.id, { displayName: input.displayName, members: members.length });
          return { ...row!, members };
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `a group named ${input.displayName} already exists`);
        throw error;
      }
    },
    async replaceGroup(actor: Actor, id: string, input: ScimGroupInput): Promise<ScimGroupRow & { members: string[] }> {
      try {
        return await db.transaction(async (tx) => {
          const t = tx as unknown as Database;
          const [before] = await tx.select().from(scimGroups).where(eq(scimGroups.id, id));
          if (!before) throw new DomainError("not_found", "group not found");
          const members = await existingUsers(t, input.members);
          const previous = (await tx.select().from(scimGroupMembers).where(eq(scimGroupMembers.groupId, id))).map((r) => r.userId);
          const [row] = await tx
            .update(scimGroups)
            .set({ displayName: input.displayName, externalId: input.externalId, updatedAt: new Date() })
            .where(eq(scimGroups.id, id))
            .returning();
          await tx.delete(scimGroupMembers).where(eq(scimGroupMembers.groupId, id));
          if (members.length) await tx.insert(scimGroupMembers).values(members.map((userId) => ({ groupId: id, userId })));
          await recompute(t, [...previous, ...members]);
          const added = members.filter((m) => !previous.includes(m));
          const removed = previous.filter((m) => !members.includes(m));
          await audit(t, actor, "scim.group_update", "scim_group", id, {
            displayName: input.displayName,
            ...(before.displayName !== input.displayName ? { renamedFrom: before.displayName } : {}),
            added,
            removed,
          });
          return { ...row!, members };
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `a group named ${input.displayName} already exists`);
        throw error;
      }
    },
    async deleteGroup(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const t = tx as unknown as Database;
        const previous = (await tx.select().from(scimGroupMembers).where(eq(scimGroupMembers.groupId, id))).map((r) => r.userId);
        const [row] = await tx.delete(scimGroups).where(eq(scimGroups.id, id)).returning();
        if (!row) return false;
        await recompute(t, previous);
        await audit(t, actor, "scim.group_delete", "scim_group", id, { displayName: row.displayName });
        return true;
      });
    },
  };
}

export type ScimRepository = ReturnType<typeof createScimRepository>;
