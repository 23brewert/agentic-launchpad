import {
  type CompanyUpgradePolicy,
  DEFAULT_OVERRIDABLE_FIELDS,
  DEFAULT_UPGRADE_POLICY,
  OverridableFields,
  UpgradePolicy,
  UpgradePolicyLayer,
} from "@launchpad/core";
import { eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, orgUnits, projects, settings, upgradePolicyLayers } from "./schema.js";

export type UpgradePolicyLayerRow = typeof upgradePolicyLayers.$inferSelect;
export type UpgradePolicyTarget = { scope: "team"; orgUnitId: string } | { scope: "project"; projectId: string };

/**
 * The company policy as saved under the settings key upgrade_policy, or the
 * built-in default. `overridable` sits next to the policy fields in the same
 * document; a document saved before it existed gets the default list.
 */
export function companyPolicyFrom(value: Record<string, unknown> | undefined): CompanyUpgradePolicy & { isDefault: boolean } {
  const policy = value ? UpgradePolicy.safeParse(value) : undefined;
  const extra = value?.overridable !== undefined ? OverridableFields.safeParse(value.overridable) : undefined;
  return {
    policy: policy?.success ? policy.data : DEFAULT_UPGRADE_POLICY,
    overridable: extra?.success ? extra.data : [...DEFAULT_OVERRIDABLE_FIELDS],
    isDefault: !policy?.success,
  };
}

/** Team and project overrides of the company upgrade policy. Every change is audited. */
export function createUpgradePolicyRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, target: UpgradePolicyTarget, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: target.scope === "project" ? "project" : "org_unit",
      resourceId: target.scope === "project" ? target.projectId : target.orgUnitId,
      decision: "allow",
      detail,
    });
  }

  const where = (target: UpgradePolicyTarget) =>
    target.scope === "project" ? eq(upgradePolicyLayers.projectId, target.projectId) : eq(upgradePolicyLayers.orgUnitId, target.orgUnitId);

  function parseLayer(row: UpgradePolicyLayerRow | undefined): UpgradePolicyLayer | undefined {
    if (!row) return undefined;
    const parsed = UpgradePolicyLayer.safeParse(row.layer);
    return parsed.success ? parsed.data : undefined;
  }

  return {
    async getCompanyPolicy() {
      const [row] = await db.select().from(settings).where(eq(settings.key, "upgrade_policy"));
      return { ...companyPolicyFrom(row?.value), updatedBy: row?.updatedBy ?? null, updatedAt: row?.updatedAt ?? null };
    },

    async getLayer(target: UpgradePolicyTarget): Promise<{ layer: UpgradePolicyLayer; updatedBy: string; updatedAt: Date } | undefined> {
      const [row] = await db.select().from(upgradePolicyLayers).where(where(target));
      const layer = parseLayer(row);
      return row && layer ? { layer, updatedBy: row.updatedBy, updatedAt: row.updatedAt } : undefined;
    },

    async setLayer(actor: Actor, target: UpgradePolicyTarget, layer: UpgradePolicyLayer): Promise<void> {
      if (target.scope === "team") {
        const [unit] = await db.select().from(orgUnits).where(eq(orgUnits.id, target.orgUnitId));
        if (!unit) throw new DomainError("not_found", "org unit not found");
        if (unit.kind !== "team") throw new DomainError("invalid", "upgrade policy overrides are set on a team or a project");
      }
      const column = target.scope === "project" ? upgradePolicyLayers.projectId : upgradePolicyLayers.orgUnitId;
      await db.transaction(async (tx) => {
        await tx
          .insert(upgradePolicyLayers)
          .values({
            orgUnitId: target.scope === "team" ? target.orgUnitId : null,
            projectId: target.scope === "project" ? target.projectId : null,
            layer,
            updatedBy: actor.id,
          })
          .onConflictDoUpdate({
            target: column,
            targetWhere: sql`${column} is not null`,
            set: { layer, updatedBy: actor.id, updatedAt: new Date() },
          });
        await audit(tx, actor, "upgrade_policy.set", target, { scope: target.scope, layer });
      });
    },

    async deleteLayer(actor: Actor, target: UpgradePolicyTarget): Promise<void> {
      await db.transaction(async (tx) => {
        const removed = await tx.delete(upgradePolicyLayers).where(where(target)).returning();
        if (removed.length) await audit(tx, actor, "upgrade_policy.reset", target, { scope: target.scope });
      });
    },

    /** The company policy and the team and project layers that apply to a project. */
    async layersForProject(projectId: string): Promise<{ company: CompanyUpgradePolicy; team?: UpgradePolicyLayer; project?: UpgradePolicyLayer }> {
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      if (!project) throw new DomainError("not_found", "project not found");
      const [companyRow] = await db.select().from(settings).where(eq(settings.key, "upgrade_policy"));
      const rows = await db
        .select()
        .from(upgradePolicyLayers)
        .where(sql`${upgradePolicyLayers.projectId} = ${projectId} or ${upgradePolicyLayers.orgUnitId} = ${project.teamId}`);
      const { policy, overridable } = companyPolicyFrom(companyRow?.value);
      const team = parseLayer(rows.find((r) => r.orgUnitId === project.teamId));
      const own = parseLayer(rows.find((r) => r.projectId === projectId));
      return { company: { policy, overridable }, ...(team && { team }), ...(own && { project: own }) };
    },
  };
}

export type UpgradePolicyRepository = ReturnType<typeof createUpgradePolicyRepository>;
