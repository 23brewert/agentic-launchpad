import { z } from "zod";

/**
 * Gate thresholds are set at three levels: company, team and project.
 * A lower level may always tighten a threshold. It may loosen one only when
 * the level above marks that threshold as overridable.
 */
export const THRESHOLD_LEVELS = ["company", "team", "project"] as const;
export const ThresholdLevel = z.enum(THRESHOLD_LEVELS);
export type ThresholdLevel = z.infer<typeof ThresholdLevel>;

/** Whether a larger value is stricter (min coverage) or looser (max CVEs). */
export const Direction = z.enum(["min", "max"]);
export type Direction = z.infer<typeof Direction>;

export const ThresholdSetting = z.object({
  value: z.number(),
  direction: Direction,
  overridable: z.boolean().default(false),
});
export type ThresholdSetting = z.infer<typeof ThresholdSetting>;

export const ThresholdLayer = z.record(z.string(), ThresholdSetting);
export type ThresholdLayer = z.infer<typeof ThresholdLayer>;

export interface EffectiveThreshold {
  value: number;
  direction: Direction;
  setBy: ThresholdLevel;
  overridable: boolean;
}

export interface ThresholdViolation {
  key: string;
  level: ThresholdLevel;
  reason: string;
}

export interface MergeResult {
  effective: Record<string, EffectiveThreshold>;
  violations: ThresholdViolation[];
}

function isStricter(candidate: number, current: number, direction: Direction): boolean {
  return direction === "min" ? candidate > current : candidate < current;
}

/**
 * Merges company, team and project layers into the effective thresholds for a
 * project. Loosening a non-overridable threshold is rejected and reported as a
 * violation; the stricter parent value stays in effect.
 */
export function mergeThresholds(
  layers: Partial<Record<ThresholdLevel, ThresholdLayer>>,
): MergeResult {
  const effective: Record<string, EffectiveThreshold> = {};
  const violations: ThresholdViolation[] = [];

  for (const level of THRESHOLD_LEVELS) {
    const layer = layers[level];
    if (!layer) continue;

    for (const [key, setting] of Object.entries(layer)) {
      const current = effective[key];
      if (!current) {
        effective[key] = { ...setting, setBy: level };
        continue;
      }
      if (setting.direction !== current.direction) {
        violations.push({
          key,
          level,
          reason: `direction ${setting.direction} conflicts with ${current.direction} set at ${current.setBy}`,
        });
        continue;
      }
      const tightens = isStricter(setting.value, current.value, setting.direction);
      const equal = setting.value === current.value;
      if (tightens || equal || current.overridable) {
        effective[key] = { ...setting, setBy: level };
      } else {
        violations.push({
          key,
          level,
          reason: `cannot loosen ${key} from ${current.value} to ${setting.value}; ${current.setBy} level does not allow overrides`,
        });
      }
    }
  }

  return { effective, violations };
}
