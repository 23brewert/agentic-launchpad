import { z } from "zod";

/**
 * The four environment levels, in promotion order. Every environment a
 * company defines sits on one level, and gates, quotas, placement, replicas
 * and protections key off the level, so a "uat" environment on the stage
 * level is treated exactly like stage.
 */
export const ENVIRONMENT_TIERS = ["dev", "test", "stage", "prod"] as const;

export const EnvironmentTier = z.enum(ENVIRONMENT_TIERS);
export type EnvironmentTier = z.infer<typeof EnvironmentTier>;

/** Returns the level after `tier` in the full order, or undefined for prod. */
export function nextTier(tier: EnvironmentTier): EnvironmentTier | undefined {
  const index = ENVIRONMENT_TIERS.indexOf(tier);
  return ENVIRONMENT_TIERS[index + 1];
}

/** Sorts levels into promotion order and drops duplicates. */
export function sortTiers(tiers: Iterable<EnvironmentTier>): EnvironmentTier[] {
  const set = new Set(tiers);
  return ENVIRONMENT_TIERS.filter((t) => set.has(t));
}

/**
 * The level an image enters after `from` in a project that has only `tiers`.
 * With no `from`, the project's first level. Promotion skips levels the
 * project does not have: a project with dev and prod promotes dev to prod.
 */
export function nextTierIn(tiers: readonly EnvironmentTier[], from?: EnvironmentTier): EnvironmentTier | undefined {
  const ordered = sortTiers(tiers);
  if (!from) return ordered[0];
  const index = ENVIRONMENT_TIERS.indexOf(from);
  return ordered.find((t) => ENVIRONMENT_TIERS.indexOf(t) > index);
}

/** The project's level before `tier`, the one a runtime soak is observed in. */
export function previousTierIn(tiers: readonly EnvironmentTier[], tier: EnvironmentTier): EnvironmentTier | undefined {
  const index = ENVIRONMENT_TIERS.indexOf(tier);
  return sortTiers(tiers)
    .filter((t) => ENVIRONMENT_TIERS.indexOf(t) < index)
    .pop();
}

/** An environment name: lower case, used in namespaces and GitOps paths. */
export const EnvironmentName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,19}$/, "use 1 to 20 lower case letters, digits or dashes, starting with a letter");

/** What a caller may name an environment by: its level or its company name. */
export const EnvironmentRef = z.union([EnvironmentTier, EnvironmentName]);

/** One environment the company offers to projects. */
export const EnvironmentDefinition = z.object({
  name: EnvironmentName,
  label: z.string().trim().min(1).max(40),
  tier: EnvironmentTier,
  /** New projects get this environment unless they choose otherwise. */
  default: z.boolean().default(true),
  description: z.string().trim().max(200).optional(),
});
export type EnvironmentDefinition = z.infer<typeof EnvironmentDefinition>;

/** The company's environments, saved under the settings key `environments`. */
export const EnvironmentCatalog = z
  .object({ environments: z.array(EnvironmentDefinition).min(1).max(20) })
  .superRefine((value, ctx) => {
    const names = new Set<string>();
    value.environments.forEach((env, i) => {
      if (names.has(env.name)) {
        ctx.addIssue({ code: "custom", path: ["environments", i, "name"], message: `${env.name} is defined twice` });
      }
      names.add(env.name);
      if (ENVIRONMENT_TIERS.includes(env.name as EnvironmentTier) && env.name !== env.tier) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", i, "name"],
          message: `the name ${env.name} is reserved for the ${env.name} level`,
        });
      }
    });
    const defaults = value.environments.filter((e) => e.default);
    if (defaults.length === 0) {
      ctx.addIssue({ code: "custom", path: ["environments"], message: "mark at least one environment as a default" });
    }
    const taken = new Map<EnvironmentTier, string>();
    for (const env of defaults) {
      const other = taken.get(env.tier);
      if (other) {
        ctx.addIssue({
          code: "custom",
          path: ["environments"],
          message: `${other} and ${env.name} are both defaults on the ${env.tier} level; a project has one environment per level`,
        });
      }
      taken.set(env.tier, env.name);
    }
  });
export type EnvironmentCatalog = z.infer<typeof EnvironmentCatalog>;

const LABELS: Record<EnvironmentTier, string> = { dev: "Dev", test: "Test", stage: "Stage", prod: "Prod" };

/** dev, test, stage and prod, all defaults: what every install had before. */
export const DEFAULT_ENVIRONMENT_CATALOG: EnvironmentCatalog = {
  environments: ENVIRONMENT_TIERS.map((tier) => ({ name: tier, label: LABELS[tier], tier, default: true })),
};

/** A project's environment: the name it goes by and the level it sits on. */
export interface ProjectEnvironmentChoice {
  name: string;
  tier: EnvironmentTier;
}

/**
 * Checks a project's chosen environment names against the catalog and returns
 * them in promotion order. Without a choice, the catalog's defaults. A project
 * has at least one environment and at most one per level.
 */
export function chooseEnvironments(
  catalog: EnvironmentCatalog,
  names?: readonly string[],
): { ok: true; environments: ProjectEnvironmentChoice[] } | { ok: false; message: string } {
  const picked = names
    ? names.map((name) => catalog.environments.find((e) => e.name === name) ?? name)
    : catalog.environments.filter((e) => e.default);
  const unknown = picked.filter((p): p is string => typeof p === "string");
  if (unknown.length) {
    const offered = catalog.environments.map((e) => e.name).join(", ");
    return { ok: false, message: `unknown environment ${unknown.join(", ")}; the company offers ${offered}` };
  }
  const defs = picked as EnvironmentDefinition[];
  if (defs.length === 0) return { ok: false, message: "choose at least one environment" };
  const byTier = new Map<EnvironmentTier, string>();
  for (const def of defs) {
    const other = byTier.get(def.tier);
    if (other && other !== def.name) {
      return { ok: false, message: `${other} and ${def.name} are both on the ${def.tier} level; choose one` };
    }
    byTier.set(def.tier, def.name);
  }
  return {
    ok: true,
    environments: sortTiers(byTier.keys()).map((tier) => ({ name: byTier.get(tier)!, tier })),
  };
}

/**
 * Resolves what a caller named, a level (`stage`) or an environment name
 * (`uat`), to the project's environment. Undefined when the project has none.
 */
export function resolveEnvironment<T extends { tier: EnvironmentTier; name?: string | null }>(
  environments: readonly T[],
  value: string,
): T | undefined {
  return environments.find((e) => (e.name ?? e.tier) === value) ?? environments.find((e) => e.tier === value);
}
