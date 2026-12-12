import { z } from "zod";
import { Role } from "./org.js";

/**
 * What each role may do. Roles are bound at a scope (global, an org unit, or a
 * project) and apply to everything beneath it: a binding on a department
 * covers its teams and their projects.
 */
export const ACTIONS = [
  "org.manage",
  "cost_center.manage",
  "project.create",
  "project.read",
  "project.update",
  "project.deploy",
  "promotion.approve",
  "waiver.manage",
  "threshold.manage",
  "base_image.manage",
  "role_binding.manage",
  "audit.read",
  "cluster.manage",
  "cost.read",
  "budget.manage",
  "project.renew",
  "secret_store.manage",
  "cluster.read",
  "alert.manage",
  "alert.respond",
  "agent.manage",
  "project.logs",
  "context.manage",
  "project.repository",
] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * Actions an agent never performs, whatever roles the person it acts for
 * holds: approving, granting access, and changing guardrails stay with people.
 */
export const HUMAN_ONLY_ACTIONS: readonly Action[] = [
  "promotion.approve",
  "waiver.manage",
  "role_binding.manage",
  "agent.manage",
  "threshold.manage",
  "alert.manage",
  "budget.manage",
  "secret_store.manage",
  "base_image.manage",
  "cluster.manage",
  "context.manage",
  // Pointing a project at another repository changes which builds pass the provenance gate.
  "project.repository",
];

export const PERMISSIONS: Record<Role, readonly Action[]> = {
  platform_admin: ACTIONS,
  security_admin: [
    "project.read",
    "waiver.manage",
    "threshold.manage",
    "base_image.manage",
    "audit.read",
    "cost.read",
    "secret_store.manage",
    "cluster.read",
    "agent.manage",
    "project.logs",
    "context.manage",
  ],
  org_unit_admin: [
    "org.manage",
    "cost_center.manage",
    "project.create",
    "project.read",
    "project.update",
    "threshold.manage",
    "role_binding.manage",
    "cost.read",
    "budget.manage",
    "project.renew",
    "secret_store.manage",
    "alert.manage",
    "alert.respond",
    "context.manage",
    "project.repository",
  ],
  project_maintainer: [
    "project.read",
    "project.update",
    "project.deploy",
    "promotion.approve",
    "threshold.manage",
    "cost.read",
    "project.renew",
    "alert.manage",
    "alert.respond",
    "project.logs",
    "context.manage",
    "project.repository",
  ],
  developer: ["project.read", "project.deploy", "cost.read", "project.logs"],
  approver: ["project.read", "promotion.approve", "waiver.manage", "cost.read"],
  viewer: ["project.read", "audit.read", "cost.read"],
  cluster_viewer: ["cluster.read", "alert.respond", "cost.read"],
};

export function roleAllows(role: Role, action: Action): boolean {
  return PERMISSIONS[role].includes(action);
}

export const ScopeType = z.enum(["global", "org_unit", "project"]);
export type ScopeType = z.infer<typeof ScopeType>;

export const CreateRoleBindingInput = z
  .object({
    subjectType: z.enum(["user", "group"]),
    subject: z.string().min(1).max(256),
    role: Role,
    scopeType: ScopeType,
    scopeId: z.string().uuid().nullish(),
  })
  .refine((b) => (b.scopeType === "global") === !b.scopeId, {
    message: "global bindings take no scopeId; org_unit and project bindings need one",
    path: ["scopeId"],
  })
  .refine((b) => b.scopeType === "global" || b.role !== "platform_admin", {
    message: "platform_admin can only be bound globally",
    path: ["role"],
  });
export type CreateRoleBindingInput = z.infer<typeof CreateRoleBindingInput>;
