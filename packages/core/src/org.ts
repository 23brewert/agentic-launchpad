import { z } from "zod";

/** Scopes at which roles, policy and thresholds can be set, broadest first. */
export const SCOPE_LEVELS = ["company", "department", "team", "project"] as const;
export const ScopeLevel = z.enum(SCOPE_LEVELS);
export type ScopeLevel = z.infer<typeof ScopeLevel>;

export const Role = z.enum([
  "platform_admin",
  "security_admin",
  "org_unit_admin",
  "project_maintainer",
  "developer",
  "approver",
  "viewer",
]);
export type Role = z.infer<typeof Role>;

export const Slug = z
  .string()
  .min(2)
  .max(63)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "lowercase letters, digits and hyphens");

export const Project = z.object({
  id: z.string().uuid(),
  slug: Slug,
  name: z.string().min(1).max(120),
  teamId: z.string().uuid(),
  costCenter: z.string().min(1).max(64),
  repoUrl: z.string().url(),
  createdAt: z.string().datetime(),
});
export type Project = z.infer<typeof Project>;

export const CreateProjectInput = Project.pick({
  slug: true,
  name: true,
  teamId: true,
  costCenter: true,
  repoUrl: true,
});
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;
