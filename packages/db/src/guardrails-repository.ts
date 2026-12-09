import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { agentApprovals, auditEvents, environmentInputs } from "./schema.js";

export type AgentApprovalRow = typeof agentApprovals.$inferSelect;
export type AgentApprovalState = AgentApprovalRow["state"];
export type EnvironmentInputRow = typeof environmentInputs.$inferSelect;

/** Environment inputs and agent approvals: the places where a person must act before an agent's work goes ahead. */
export function createGuardrailsRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, resourceType: string, resourceId: string, detail: Record<string, unknown> = {}) {
    await tx.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType, resourceId, decision: "allow", detail });
  }

  return {
    listInputs(environmentId: string): Promise<EnvironmentInputRow[]> {
      return db.select().from(environmentInputs).where(eq(environmentInputs.environmentId, environmentId));
    },

    /**
     * Records the inputs a deploy needs, keeping values already set. Called
     * when a deploy is refused for missing inputs, so the portal can ask.
     */
    async requestInputs(environmentId: string, defs: { name: string; description: string; example?: string }[]): Promise<void> {
      for (const d of defs) {
        await db
          .insert(environmentInputs)
          .values({ environmentId, name: d.name, description: d.description, example: d.example ?? null })
          .onConflictDoUpdate({
            target: [environmentInputs.environmentId, environmentInputs.name],
            set: { description: d.description, example: d.example ?? null },
          });
      }
    },

    /** Sets or clears (null) input values. Audited by name only: values stay out of the audit log. */
    async setInputs(actor: Actor, environmentId: string, values: Record<string, string | null>): Promise<void> {
      await db.transaction(async (tx) => {
        for (const [name, value] of Object.entries(values)) {
          const now = new Date();
          await tx
            .insert(environmentInputs)
            .values({ environmentId, name, value, setBy: value === null ? null : actor.id, setAt: value === null ? null : now })
            .onConflictDoUpdate({
              target: [environmentInputs.environmentId, environmentInputs.name],
              set: { value, setBy: value === null ? null : actor.id, setAt: value === null ? null : now },
            });
        }
        await audit(tx as unknown as Database, actor, "environment.inputs.set", "environment", environmentId, {
          set: Object.entries(values).filter(([, v]) => v !== null).map(([k]) => k),
          cleared: Object.entries(values).filter(([, v]) => v === null).map(([k]) => k),
        });
      });
    },

    async createApproval(
      actor: Actor,
      input: { action: string; projectId: string; tier: AgentApprovalRow["tier"]; clientId?: string; request: Record<string, unknown>; summary: string; ttlHours: number },
    ): Promise<AgentApprovalRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(agentApprovals)
          .values({
            action: input.action,
            projectId: input.projectId,
            tier: input.tier,
            requestedBy: actor.id,
            clientId: input.clientId ?? null,
            request: input.request,
            summary: input.summary,
            expiresAt: new Date(Date.now() + input.ttlHours * 3_600_000),
          })
          .returning();
        await audit(tx as unknown as Database, actor, "agent_approval.request", "agent_approval", row!.id, {
          action: input.action,
          projectId: input.projectId,
          tier: input.tier,
          ...(input.clientId ? { clientId: input.clientId } : {}),
        });
        return row!;
      });
    },

    async getApproval(id: string): Promise<AgentApprovalRow | undefined> {
      const [row] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, id));
      return row;
    },

    listApprovals(filter: { states?: AgentApprovalState[]; projectIds?: string[]; limit?: number } = {}): Promise<AgentApprovalRow[]> {
      if (filter.projectIds && filter.projectIds.length === 0) return Promise.resolve([]);
      return db
        .select()
        .from(agentApprovals)
        .where(
          and(
            filter.states?.length ? inArray(agentApprovals.state, filter.states) : undefined,
            filter.projectIds ? inArray(agentApprovals.projectId, filter.projectIds) : undefined,
          ),
        )
        .orderBy(desc(agentApprovals.createdAt))
        .limit(Math.min(filter.limit ?? 100, 500));
    },

    /**
     * Approves or rejects a pending request. Only a person can decide it, and
     * with separateApprover the person the agent acted for cannot approve it.
     */
    async decide(
      actor: Actor,
      id: string,
      decision: "approved" | "rejected",
      reason: string | null,
      options: { separateApprover?: boolean } = {},
    ): Promise<AgentApprovalRow> {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(agentApprovals).where(eq(agentApprovals.id, id)).for("update");
        if (!row) throw new DomainError("not_found", "approval request not found");
        if (row.state !== "pending") throw new DomainError("conflict", `the request is already ${row.state}`);
        if (row.expiresAt < new Date()) throw new DomainError("conflict", "the request expired");
        if (actor.type !== "user") throw new DomainError("forbidden", "only a person can decide an agent's request");
        if ((options.separateApprover ?? true) && decision === "approved" && row.requestedBy === actor.id) throw new DomainError("forbidden", "the person an agent acts for cannot approve its own request");
        const [updated] = await tx
          .update(agentApprovals)
          .set({ state: decision, decidedBy: actor.id, decidedAt: new Date(), reason })
          .where(eq(agentApprovals.id, id))
          .returning();
        await audit(tx as unknown as Database, actor, `agent_approval.${decision === "approved" ? "approve" : "reject"}`, "agent_approval", id, {
          ...(reason ? { reason } : {}),
        });
        return updated!;
      });
    },

    async finish(id: string, state: "executed" | "failed", result: Record<string, unknown>): Promise<void> {
      await db.update(agentApprovals).set({ state, result }).where(eq(agentApprovals.id, id));
    },

    /** Marks pending requests past their expiry. */
    async expire(now = new Date()): Promise<number> {
      const rows = await db
        .update(agentApprovals)
        .set({ state: "expired" })
        .where(and(eq(agentApprovals.state, "pending"), lt(agentApprovals.expiresAt, now)))
        .returning({ id: agentApprovals.id });
      return rows.length;
    },
  };
}

export type GuardrailsRepository = ReturnType<typeof createGuardrailsRepository>;
