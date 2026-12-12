import type { RolloutState } from "../api.js";

/** Where a canary or blue-green release stands, in one line. */
export function rolloutSummary(r: RolloutState): string {
  if (r.aborted) return "Aborted, all traffic on the stable version";
  if (r.strategy === "blueGreen") {
    if (r.paused) return "New version ready beside the old one, waiting to switch";
    return r.phase === "Healthy" ? "Live" : "Starting the new version";
  }
  if (r.phase === "Healthy" && r.weight === 100) return "Fully promoted";
  const step = r.steps > 0 ? `step ${Math.min(r.step + 1, r.steps)} of ${r.steps}` : "starting";
  return `${r.weight}% on the new version, ${step}${r.paused ? ", paused" : ""}`;
}
