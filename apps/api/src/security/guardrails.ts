import { AgentPolicy, DEFAULT_AGENT_POLICY } from "@launchpad/core";
import type { AuditRepository, SettingsRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { WindowLimiter } from "./limiter.js";

export const AGENT_POLICY_KEY = "agent_policy" as const;

/** Reads the agent policy, cached for a few seconds so every request does not hit the database. */
export function agentPolicySource(settings: SettingsRepository, ttlMs = 5_000) {
  let cached: { at: number; policy: AgentPolicy } | undefined;
  return {
    async get(): Promise<AgentPolicy> {
      if (cached && Date.now() - cached.at < ttlMs) return cached.policy;
      const stored = await settings.getSetting(AGENT_POLICY_KEY);
      const parsed = AgentPolicy.safeParse(stored?.value ?? {});
      const policy = parsed.success ? parsed.data : DEFAULT_AGENT_POLICY;
      cached = { at: Date.now(), policy };
      return policy;
    },
    clear() {
      cached = undefined;
    },
  };
}
export type AgentPolicySource = ReturnType<typeof agentPolicySource>;

/** Agent key for limits: the OAuth client and the person it acts for. */
export function agentKey(request: FastifyRequest): string {
  return `${request.principal!.clientId ?? "unknown"}|${request.principal!.userId}`;
}

/**
 * For requests made with an agent token: the kill switch, a per-agent rate
 * limit, and an audit event for every call (with the MCP tool's name when the
 * MCP server made it).
 */
export function registerAgentGuard(app: FastifyInstance, deps: { policy: AgentPolicySource; audit: AuditRepository }): void {
  const limiter = new WindowLimiter(60_000);

  app.addHook("preHandler", async (request, reply) => {
    if (request.principal?.via !== "agent") return undefined;
    const policy = await deps.policy.get();
    if (!policy.enabled) {
      return reply.code(403).send({
        error: "agents_paused",
        message: `An admin has paused all AI agents${policy.pausedReason ? `: ${policy.pausedReason}` : ""}. Tell the user; nothing can be done through agents until an admin turns them back on.`,
      });
    }
    const wait = limiter.hit(agentKey(request), policy.ratePerMinute);
    if (wait > 0) {
      return reply
        .code(429)
        .header("retry-after", String(wait))
        .send({ error: "rate_limited", message: `This agent made more than ${policy.ratePerMinute} requests in a minute. Wait ${wait} seconds and avoid retry loops.` });
    }
    return undefined;
  });

  app.addHook("onResponse", async (request, reply) => {
    const p = request.principal;
    if (p?.via !== "agent") return;
    const tool = request.headers["x-launchpad-mcp-tool"];
    try {
      await deps.audit.recordAgentCall(
        { type: "agent", id: p.email },
        {
          ...(p.clientId ? { clientId: p.clientId } : {}),
          ...(typeof tool === "string" && /^[a-z_]{1,64}$/.test(tool) ? { tool } : {}),
          method: request.method,
          route: request.routeOptions.url ?? request.url.split("?")[0] ?? "",
          status: reply.statusCode,
          durationMs: Math.round(reply.elapsedTime),
        },
      );
    } catch (error) {
      request.log.error({ err: error }, "could not audit an agent call");
    }
  });
}

/** Deploys per hour per agent, separate from the request rate. */
export function deployLimiter() {
  const limiter = new WindowLimiter(3_600_000);
  return (request: FastifyRequest, perHour: number) => limiter.hit(agentKey(request), perHour);
}
