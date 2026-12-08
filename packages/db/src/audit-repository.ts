import { and, asc, gt, gte, lte, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import type { Actor } from "./repository.js";
import { auditEvents } from "./schema.js";

export type AuditRow = typeof auditEvents.$inferSelect;

export interface ChainVerification {
  /** True when every chained row's hash matches and no row is missing. */
  ok: boolean;
  /** Rows in the chain that were checked. */
  checked: number;
  /** Rows written before the chain existed (no hash). */
  unchained: number;
  /** The first problems found, at most 20. */
  problems: { chainSeq: number; id: number; problem: "hash_mismatch" | "prev_mismatch" | "gap" }[];
}

const HASH_EXPR = sql.raw(`encode(sha256(convert_to(concat_ws('|',
  coalesce(prev_hash, ''), chain_seq::text,
  to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  actor_type::text, actor, action, resource_type, coalesce(resource_id, ''),
  decision::text, detail::text), 'UTF8')), 'hex')`);

export function createAuditRepository(db: Database) {
  return {
    /** One page of audit events in id order, for export. */
    page(input: { from?: Date; to?: Date; afterId?: number; limit: number }): Promise<AuditRow[]> {
      return db
        .select()
        .from(auditEvents)
        .where(
          and(
            input.from ? gte(auditEvents.at, input.from) : undefined,
            input.to ? lte(auditEvents.at, input.to) : undefined,
            input.afterId !== undefined ? gt(auditEvents.id, input.afterId) : undefined,
          ),
        )
        .orderBy(asc(auditEvents.id))
        .limit(input.limit);
    },

    /**
     * Recomputes the hash chain in the database, with the same expression the
     * insert trigger uses, and reports edited, reordered or missing rows.
     */
    async verifyChain(): Promise<ChainVerification> {
      const result = await db.execute(sql`
        with chain as (
          select id, chain_seq, hash, prev_hash,
            lag(hash) over (order by chain_seq) as expected_prev,
            lag(chain_seq) over (order by chain_seq) as prev_seq,
            ${HASH_EXPR} as recomputed
          from audit_events where chain_seq is not null
        )
        select
          (select count(*) from chain)::int as checked,
          (select count(*) from audit_events where chain_seq is null)::int as unchained,
          coalesce((
            select json_agg(p) from (
              select chain_seq as "chainSeq", id,
                case
                  when recomputed is distinct from hash then 'hash_mismatch'
                  when prev_seq is not null and chain_seq <> prev_seq + 1 then 'gap'
                  else 'prev_mismatch'
                end as problem
              from chain
              where recomputed is distinct from hash
                or (prev_seq is not null and chain_seq <> prev_seq + 1)
                or (prev_seq is not null and prev_hash is distinct from expected_prev)
                or (prev_seq is null and chain_seq <> 1)
              order by chain_seq
              limit 20
            ) p
          ), '[]'::json) as problems
      `);
      const rows = ((result as unknown as { rows?: unknown[] }).rows ?? (result as unknown as unknown[])) as {
        checked: number;
        unchained: number;
        problems: ChainVerification["problems"] | string;
      }[];
      const row = rows[0]!;
      const problems = typeof row.problems === "string" ? JSON.parse(row.problems) : row.problems;
      return { ok: problems.length === 0, checked: Number(row.checked), unchained: Number(row.unchained), problems };
    },

    /** Records one request an agent made through the MCP server or with its token. */
    async recordAgentCall(
      actor: Actor,
      input: { clientId?: string; tool?: string; method: string; route: string; status: number; durationMs: number; resourceType?: string; resourceId?: string },
    ): Promise<void> {
      await db.insert(auditEvents).values({
        actorType: "agent",
        actor: actor.id,
        action: input.tool ? `mcp.${input.tool}` : "agent.request",
        resourceType: input.resourceType ?? "api",
        resourceId: input.resourceId ?? null,
        decision: input.status === 401 || input.status === 403 ? "deny" : "allow",
        detail: {
          method: input.method,
          route: input.route,
          status: input.status,
          durationMs: input.durationMs,
          ...(input.clientId ? { clientId: input.clientId } : {}),
        },
      });
    },

    /** Records any other audited event (kill switch, approvals, inputs, exports). */
    async record(actor: Actor, action: string, resourceType: string, resourceId: string | null, detail: Record<string, unknown> = {}, decision: "allow" | "deny" = "allow"): Promise<void> {
      await db.insert(auditEvents).values({ actorType: actor.type, actor: actor.id, action, resourceType, resourceId, decision, detail });
    },
  };
}

export type AuditRepository = ReturnType<typeof createAuditRepository>;
