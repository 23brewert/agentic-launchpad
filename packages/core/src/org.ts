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
  /** Infrastructure teams: see cluster capacity and respond to alerts without managing clusters. */
  "cluster_viewer",
]);
export type Role = z.infer<typeof Role>;

export const Slug = z
  .string()
  .min(2)
  .max(63)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "lowercase letters, digits and hyphens");

/**
 * A new project's slug. It names the app (launchpad.yaml metadata.name, at most
 * 30 characters, starting with a letter) and its namespaces, so it follows the
 * same rule. Older projects keep longer slugs.
 */
export const ProjectSlug = z
  .string()
  .min(2)
  .max(30, "at most 30 characters: the slug is also the app name in launchpad.yaml (metadata.name)")
  .regex(/^[a-z]([a-z0-9-]*[a-z0-9])?$/, "start with a letter; lowercase letters, digits and hyphens");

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

const SCP_SSH = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/)([A-Za-z0-9._~\/-]+?)(\.git)?\/?$/;
const URL_SSH = /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._~\/-]+?)(\.git)?\/?$/;

/**
 * Turns an SSH remote (git@github.com:owner/repo.git or
 * ssh://git@host/owner/repo.git) into its HTTPS URL. Other values come back
 * unchanged.
 */
export function normalizeRepoUrl(value: string): string {
  const trimmed = value.trim();
  const match = SCP_SSH.exec(trimmed) ?? URL_SSH.exec(trimmed);
  return match ? `https://${match[1]}/${match[2]}` : trimmed;
}

/** A repository URL: https, or an SSH remote that normalizeRepoUrl turns into https. */
export const RepoUrl = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => z.string().url().safeParse(normalizeRepoUrl(value)).success, {
    message: "a repository URL such as https://github.com/owner/repo or git@github.com:owner/repo.git",
  });

export const CreateProjectInput = Project.pick({
  slug: true,
  name: true,
  teamId: true,
  costCenter: true,
}).extend({
  slug: ProjectSlug,
  repoUrl: RepoUrl,
  /** Company environment names, for example ["dev", "prod"]. Defaults to the company's default environments. */
  environments: z.array(z.string().min(1).max(20)).min(1).max(40).optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

export const OrgUnitKind = z.enum(["company", "department", "team"]);
export type OrgUnitKind = z.infer<typeof OrgUnitKind>;

export const CreateOrgUnitInput = z.object({
  kind: OrgUnitKind,
  slug: Slug,
  name: z.string().min(1).max(120),
  parentId: z.string().uuid().nullish(),
});
export type CreateOrgUnitInput = z.infer<typeof CreateOrgUnitInput>;

export const CreateCostCenterInput = z.object({
  code: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/, "letters, digits, dot, dash, underscore"),
  name: z.string().min(1).max(120),
  ownerUnitId: z.string().uuid(),
});
export type CreateCostCenterInput = z.infer<typeof CreateCostCenterInput>;
