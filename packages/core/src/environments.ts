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

/**
 * The company's environments, saved under the settings key `environments`, in
 * promotion order. Levels never go backwards along the list: everything on
 * test comes after everything on dev, and so on.
 */
export const EnvironmentCatalog = z
  .object({ environments: z.array(EnvironmentDefinition).min(1).max(40) })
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
      const before = value.environments[i - 1];
      if (
        before &&
        ENVIRONMENT_TIERS.indexOf(before.tier) >
          ENVIRONMENT_TIERS.indexOf(env.tier)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", i, "tier"],
          message: `${env.name} (${env.tier}) comes after ${before.name} (${before.tier}); images promote in this order, so levels cannot go backwards`,
        });
      }
    });
    if (!value.environments.some((e) => e.default)) {
      ctx.addIssue({
        code: "custom",
        path: ["environments"],
        message: "mark at least one environment as a default",
      });
    }
  });
export type EnvironmentCatalog = z.infer<typeof EnvironmentCatalog>;

const LABELS: Record<EnvironmentTier, string> = { dev: "Dev", test: "Test", stage: "Stage", prod: "Prod" };

/** dev, test, stage and prod, all defaults: what every install had before. */
export const DEFAULT_ENVIRONMENT_CATALOG: EnvironmentCatalog = {
  environments: ENVIRONMENT_TIERS.map((tier) => ({ name: tier, label: LABELS[tier], tier, default: true })),
};

/** A project's environment: the name it goes by, the level it sits on and its place in the order. */
export interface ProjectEnvironmentChoice {
  name: string;
  tier: EnvironmentTier;
  /** Index in the company list, so environments on one level keep the company's order. */
  position: number;
}

/**
 * Checks a project's chosen environment names against the catalog and returns
 * them in the catalog's (promotion) order. Without a choice, the catalog's
 * defaults. A project has at least one environment, and may have several on
 * one level.
 */
export function chooseEnvironments(
  catalog: EnvironmentCatalog,
  names?: readonly string[],
):
  | { ok: true; environments: ProjectEnvironmentChoice[] }
  | { ok: false; message: string } {
  const unknown = (names ?? []).filter(
    (name) => !catalog.environments.some((e) => e.name === name),
  );
  if (unknown.length) {
    const offered = catalog.environments.map((e) => e.name).join(", ");
    return { ok: false, message: `unknown environment ${unknown.join(", ")}; the company offers ${offered}` };
  }
  const wanted = names ? new Set(names) : undefined;
  const environments = catalog.environments
    .map((def, position) => ({ def, position }))
    .filter(({ def }) => (wanted ? wanted.has(def.name) : def.default))
    .map(({ def, position }) => ({ name: def.name, tier: def.tier, position }));
  if (environments.length === 0)
    return { ok: false, message: "choose at least one environment" };
  return { ok: true, environments };
}

/** Anything that looks like a project environment row. */
export interface EnvironmentLike {
  tier: EnvironmentTier;
  name?: string | null;
  position?: number | null;
}

/** The name an environment goes by. Environments made before names existed go by their level. */
export function environmentNameOf(
  env: Pick<EnvironmentLike, "tier" | "name">,
): string {
  return env.name ?? env.tier;
}

/** A project's environments in promotion order: by level, then the company's order, then name. */
export function orderEnvironments<T extends EnvironmentLike>(
  environments: readonly T[],
): T[] {
  return [...environments].sort(
    (a, b) =>
      ENVIRONMENT_TIERS.indexOf(a.tier) - ENVIRONMENT_TIERS.indexOf(b.tier) ||
      (a.position ?? 0) - (b.position ?? 0) ||
      environmentNameOf(a).localeCompare(environmentNameOf(b)),
  );
}

/**
 * The environment an image enters after `from` (an environment name). With
 * no `from`, the project's first environment. Undefined after the last one.
 */
export function nextEnvironment<T extends EnvironmentLike>(
  environments: readonly T[],
  from?: string,
): T | undefined {
  const ordered = orderEnvironments(environments);
  if (from === undefined) return ordered[0];
  const index = ordered.findIndex((e) => environmentNameOf(e) === from);
  if (index >= 0) return ordered[index + 1];
  // The image is in an environment the project no longer has: continue from its level.
  const level = ENVIRONMENT_TIERS.indexOf(from as EnvironmentTier);
  return level >= 0
    ? ordered.find((e) => ENVIRONMENT_TIERS.indexOf(e.tier) > level)
    : undefined;
}

/** The environment before `name` in the project's order: where a runtime soak is observed. */
export function previousEnvironment<T extends EnvironmentLike>(
  environments: readonly T[],
  name: string,
): T | undefined {
  const ordered = orderEnvironments(environments);
  const index = ordered.findIndex((e) => environmentNameOf(e) === name);
  return index > 0 ? ordered[index - 1] : undefined;
}

/**
 * Resolves what a caller named to the project's environment: an environment
 * name (`uat`), or a level (`stage`) when exactly one environment sits on it.
 */
export function resolveEnvironment<T extends EnvironmentLike>(
  environments: readonly T[],
  value: string,
): T | undefined {
  const named = environments.find((e) => environmentNameOf(e) === value);
  if (named) return named;
  const onLevel = environments.filter((e) => e.tier === value);
  return onLevel.length === 1 ? onLevel[0] : undefined;
}
