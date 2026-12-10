import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { agentRequests } from "./schema.js";

export type AgentRequestRow = typeof agentRequests.$inferSelect;

/** What an agent receives: the work, without bookkeeping. */
export interface AgentWork {
  id: string;
  kind: string;
  request: Record<string, unknown>;
}

/**
 * The queue of work for cluster agents. Agents only make outbound calls, so
 * the control plane leaves requests here and the agent claims them.
 */
export function createAgentRequestRepository(db: Database) {
  return {
    /**
     * Queues work for a cluster's agent. A request created as `verifying` is
     * held back until the gate worker checks it (agent upgrades: the image
     * signature) and hands it on as pending.
     */
    async create(input: {
      cluster: string;
      kind: string;
      request: Record<string, unknown>;
      requestedBy: string;
      ttlMs?: number;
      state?: "pending" | "verifying";
    }) {
      const [row] = await db
        .insert(agentRequests)
        .values({
          clusterName: input.cluster,
          kind: input.kind,
          request: input.request,
          requestedBy: input.requestedBy,
          state: input.state ?? "pending",
          expiresAt: new Date(Date.now() + (input.ttlMs ?? 60_000)),
        })
        .returning();
      return row!;
    },

    /** Claims up to `limit` pending, unexpired requests for a cluster, oldest first. */
    async claim(cluster: string, limit = 10): Promise<AgentWork[]> {
      return db.transaction(async (tx) => {
        const pending = await tx
          .select({ id: agentRequests.id })
          .from(agentRequests)
          .where(
            and(
              eq(agentRequests.clusterName, cluster),
              eq(agentRequests.state, "pending"),
              sql`${agentRequests.expiresAt} > now()`,
            ),
          )
          .orderBy(asc(agentRequests.createdAt))
          .limit(limit)
          .for("update", { skipLocked: true });
        if (pending.length === 0) return [];
        const rows = await tx
          .update(agentRequests)
          .set({ state: "claimed", claimedAt: new Date() })
          .where(
            inArray(
              agentRequests.id,
              pending.map((p) => p.id),
            ),
          )
          .returning();
        return rows
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((r) => ({ id: r.id, kind: r.kind, request: r.request }));
      });
    },

    /** Stores what the agent sent back. Only the cluster that claimed it may answer. */
    async complete(cluster: string, id: string, outcome: { result: Record<string, unknown> } | { error: string }): Promise<boolean> {
      const rows = await db
        .update(agentRequests)
        .set(
          "error" in outcome
            ? { state: "failed", error: outcome.error.slice(0, 2000), completedAt: new Date() }
            : { state: "done", result: outcome.result, completedAt: new Date() },
        )
        .where(and(eq(agentRequests.id, id), eq(agentRequests.clusterName, cluster), eq(agentRequests.state, "claimed")))
        .returning({ id: agentRequests.id });
      return rows.length > 0;
    },

    async get(id: string): Promise<AgentRequestRow | undefined> {
      const [row] = await db.select().from(agentRequests).where(eq(agentRequests.id, id));
      return row;
    },

    /** Drops the result once it was handed out, so logs do not linger in the database. */
    async clearResult(id: string): Promise<void> {
      await db.update(agentRequests).set({ result: null }).where(eq(agentRequests.id, id));
    },

    /**
     * Deletes requests that ended or expired more than `olderThanMs` ago.
     * Agent upgrades are history the Clusters page shows, so they stay 90 days.
     */
    async purge(olderThanMs = 10 * 60_000): Promise<number> {
      const rows = await db
        .delete(agentRequests)
        .where(
          or(
            and(ne(agentRequests.kind, "upgrade"), lt(agentRequests.expiresAt, new Date(Date.now() - olderThanMs))),
            lt(agentRequests.expiresAt, new Date(Date.now() - 90 * 86_400_000)),
          ),
        )
        .returning({ id: agentRequests.id });
      return rows.length;
    },

    /** The newest requests of one kind for a cluster. */
    async latest(cluster: string, kind: string, limit = 1): Promise<AgentRequestRow[]> {
      return db
        .select()
        .from(agentRequests)
        .where(and(eq(agentRequests.clusterName, cluster), eq(agentRequests.kind, kind)))
        .orderBy(desc(agentRequests.createdAt))
        .limit(limit);
    },

    /**
     * Leases the oldest request waiting for verification (agent upgrades) to
     * one gate worker for `leaseMs`. A worker that dies lets the lease lapse.
     */
    async leaseVerification(kind: string, leaseMs = 5 * 60_000): Promise<AgentRequestRow | undefined> {
      return db.transaction(async (tx) => {
        const [next] = await tx
          .select({ id: agentRequests.id })
          .from(agentRequests)
          .where(
            and(
              eq(agentRequests.kind, kind),
              eq(agentRequests.state, "verifying"),
              sql`${agentRequests.expiresAt} > now()`,
              or(isNull(agentRequests.claimedAt), lt(agentRequests.claimedAt, new Date(Date.now() - leaseMs))),
            ),
          )
          .orderBy(asc(agentRequests.createdAt))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!next) return undefined;
        const [row] = await tx.update(agentRequests).set({ claimedAt: new Date() }).where(eq(agentRequests.id, next.id)).returning();
        return row;
      });
    },

    /** Verification passed: the agent may now claim the request, as `request`. */
    async verified(id: string, request: Record<string, unknown>, ttlMs = 30 * 60_000): Promise<boolean> {
      const rows = await db
        .update(agentRequests)
        .set({ state: "pending", request, claimedAt: null, expiresAt: new Date(Date.now() + ttlMs) })
        .where(and(eq(agentRequests.id, id), eq(agentRequests.state, "verifying")))
        .returning({ id: agentRequests.id });
      return rows.length > 0;
    },

    /** Ends a request before an agent ran it: verification failed, or a person cancelled it. */
    async reject(id: string, error: string): Promise<boolean> {
      const rows = await db
        .update(agentRequests)
        .set({ state: "failed", error: error.slice(0, 2000), completedAt: new Date() })
        .where(and(eq(agentRequests.id, id), inArray(agentRequests.state, ["verifying", "pending"])))
        .returning({ id: agentRequests.id });
      return rows.length > 0;
    },
  };
}

export type AgentRequestRepository = ReturnType<typeof createAgentRequestRepository>;
