import { z } from "zod";

/** The four fixed environment tiers every project has, in promotion order. */
export const ENVIRONMENT_TIERS = ["dev", "test", "stage", "prod"] as const;

export const EnvironmentTier = z.enum(ENVIRONMENT_TIERS);
export type EnvironmentTier = z.infer<typeof EnvironmentTier>;

/** Returns the tier an image promotes into from `tier`, or undefined for prod. */
export function nextTier(tier: EnvironmentTier): EnvironmentTier | undefined {
  const index = ENVIRONMENT_TIERS.indexOf(tier);
  return ENVIRONMENT_TIERS[index + 1];
}
