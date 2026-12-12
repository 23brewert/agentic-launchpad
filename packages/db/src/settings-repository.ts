import { asc, eq } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, registryMirrors, settings } from "./schema.js";

export type RegistryMirror = typeof registryMirrors.$inferSelect;
export type SettingKey = "branding" | "upgrade_policy" | "lifecycle_policy" | "capacity_policy" | "agent_policy" | "catalog_images" | "environments" | "cost_rates";

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

/** Portal-managed settings and registry mirrors. Every change is audited with the new value. */
export function createSettingsRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, resourceType: string, resourceId: string | null, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType, resourceId, decision: "allow", detail });
  }

  return {
    async getSetting(key: SettingKey): Promise<{ value: Record<string, unknown>; updatedBy: string; updatedAt: Date } | undefined> {
      const [row] = await db.select().from(settings).where(eq(settings.key, key));
      return row;
    },

    async putSetting(actor: Actor, key: SettingKey, value: Record<string, unknown>): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .insert(settings)
          .values({ key, value, updatedBy: actor.id })
          .onConflictDoUpdate({ target: settings.key, set: { value, updatedBy: actor.id, updatedAt: new Date() } });
        await audit(tx, actor, "setting.update", "setting", key, { value });
      });
    },

    async deleteSetting(actor: Actor, key: SettingKey): Promise<void> {
      await db.transaction(async (tx) => {
        await tx.delete(settings).where(eq(settings.key, key));
        await audit(tx, actor, "setting.reset", "setting", key, {});
      });
    },

    listMirrors(): Promise<RegistryMirror[]> {
      return db.select().from(registryMirrors).orderBy(asc(registryMirrors.name));
    },

    async createMirror(
      actor: Actor,
      input: { name: string; kind: RegistryMirror["kind"]; endpoint: string; upstream: string; note?: string | undefined },
    ): Promise<RegistryMirror> {
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(registryMirrors)
            .values({ ...input, note: input.note || null, createdBy: actor.id })
            .returning();
          await audit(tx, actor, "registry_mirror.create", "registry_mirror", row!.id, { name: row!.name, endpoint: row!.endpoint });
          return row!;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", "a mirror with that name or endpoint already exists");
        throw error;
      }
    },

    async deleteMirror(actor: Actor, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [row] = await tx.delete(registryMirrors).where(eq(registryMirrors.id, id)).returning();
        if (!row) throw new DomainError("not_found", "registry mirror not found");
        await audit(tx, actor, "registry_mirror.delete", "registry_mirror", id, { name: row.name, endpoint: row.endpoint });
      });
    },
  };
}

export type SettingsRepository = ReturnType<typeof createSettingsRepository>;
