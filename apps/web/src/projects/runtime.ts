import type { EnvironmentRuntime, EnvironmentTraffic } from "../api.js";
import type { Tone } from "../lib/ui.js";

function ago(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** One line about inbound traffic, for example "1,204 requests in 24 h, last 3 min ago". */
export function trafficSummary(traffic: EnvironmentTraffic, now = Date.now()): string {
  const parts: string[] = [];
  if (traffic.requests24h !== undefined) {
    const unit = traffic.source === "hubble" ? "flows" : "requests";
    parts.push(`${traffic.requests24h.toLocaleString("en-US")} ${unit} in 24 h`);
  }
  if (traffic.lastRequestAt) parts.push(`last ${ago(traffic.lastRequestAt, now)}`);
  if (parts.length === 0) return "Counting, no full day yet";
  return parts.join(", ");
}

/** Badge for runtime findings: the worst severity seen, or why there is no verdict. */
export function runtimeBadge(runtime: EnvironmentRuntime | undefined): { label: string; tone: Tone } {
  const f = runtime?.findings;
  if (!f) return { label: "No sensor", tone: "neutral" };
  if (f.critical > 0) return { label: `${f.critical} critical`, tone: "error" };
  if (f.high > 0) return { label: `${f.high} high`, tone: "error" };
  if (f.medium > 0) return { label: `${f.medium} medium`, tone: "warn" };
  if (f.coverageHours < (runtime?.windowHours ?? 0)) return { label: "Watching", tone: "accent" };
  return { label: "Clean", tone: "ok" };
}

/** Hours watched against the window, for example "watched 6 of 24 h". */
export function coverageText(runtime: EnvironmentRuntime): string | undefined {
  const f = runtime.findings;
  if (!f) return undefined;
  const watched = Math.floor(f.coverageHours * 10) / 10;
  return watched >= runtime.windowHours ? `last ${runtime.windowHours} h` : `watched ${watched} of ${runtime.windowHours} h`;
}

/** Turns launchpad-shell-exec into "Shell exec". */
export function ruleLabel(policy: string): string {
  const words = policy.replace(/^launchpad-/, "").replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
