import { z } from "zod";
import { EnvironmentTier } from "./environments.js";

/**
 * Company-wide guardrails for AI agents, set by platform and security admins.
 * The kill switch turns every agent token off at once; tokens keep existing,
 * so turning agents back on needs no new sign-ins.
 */
export const AgentPolicy = z
  .object({
    /** false is the kill switch: every agent request is refused. */
    enabled: z.boolean().default(true),
    /** Shown to agents and people while agents are off. */
    pausedReason: z.string().max(500).optional(),
    /** Deploys an agent asks for in these tiers wait for a person to approve them. */
    requireApprovalTiers: z.array(EnvironmentTier).default(["prod"]),
    /** Requests per minute for each agent client and user, per API replica. */
    ratePerMinute: z.number().int().min(1).max(10_000).default(120),
    /** Deploys per hour for each agent client and user. */
    deploysPerHour: z.number().int().min(1).max(1000).default(30),
    /**
     * The person an agent acts for cannot approve its request; someone else
     * must. Turn off for a single-person install.
     */
    separateApprover: z.boolean().default(true),
    /** Pending approvals expire after this many hours. */
    approvalTtlHours: z.number().int().min(1).max(168).default(24),
  })
  .strict();
export type AgentPolicy = z.infer<typeof AgentPolicy>;

export const DEFAULT_AGENT_POLICY: AgentPolicy = AgentPolicy.parse({});
