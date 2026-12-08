import type { EnvironmentTier } from "@launchpad/core";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "./client.js";
import type { Actor } from "./repository.js";
import { auditEvents, costCenters, images, orgUnits, promotions } from "./schema.js";

export interface AdmittedImage {
  ref: string;
  digest: string;
  admittedAt: Date;
}

/** Read-only queries the deploy action needs from the gates tables. */
export function createDeployRepository(db: Database) {
  return {
    /** Images of a project admitted to a tier by the gates, newest admission first. */
    async admittedImages(projectId: string, tier: EnvironmentTier): Promise<AdmittedImage[]> {
      return db
        .select({ ref: images.ref, digest: images.digest, admittedAt: promotions.createdAt })
        .from(promotions)
        .innerJoin(images, eq(images.id, promotions.imageId))
        .where(and(eq(images.projectId, projectId), eq(promotions.toTier, tier), eq(promotions.outcome, "admitted")))
        .orderBy(desc(promotions.createdAt));
    },

    /** Team slug and cost center code, copied onto every rendered object. */
    async ownership(teamId: string, costCenterId: string): Promise<{ team?: string; costCenter?: string }> {
      const [team] = await db.select({ slug: orgUnits.slug }).from(orgUnits).where(eq(orgUnits.id, teamId));
      const [cc] = await db.select({ code: costCenters.code }).from(costCenters).where(eq(costCenters.id, costCenterId));
      return { ...(team ? { team: team.slug } : {}), ...(cc ? { costCenter: cc.code } : {}) };
    },

    async recordDeploy(actor: Actor, projectId: string, detail: Record<string, unknown>): Promise<void> {
      await db.insert(auditEvents).values({
        actorType: actor.type,
        actor: actor.id,
        action: "environment.deploy",
        resourceType: "project",
        resourceId: projectId,
        decision: "allow",
        detail,
      });
    },
  };
}

export type DeployRepository = ReturnType<typeof createDeployRepository>;
