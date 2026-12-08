import type { BudgetState } from "../api.js";
import type { Tone } from "../lib/ui.js";

/** "$1,234.50" in the platform currency. Whole amounts above 10,000 drop the cents. */
export function formatMoney(amount: number, currency: string): string {
  const big = Math.abs(amount) >= 10_000;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: big ? 0 : 2,
    maximumFractionDigits: big ? 0 : 2,
  }).format(amount);
}

export const BUDGET_LABEL: Record<BudgetState, string> = { ok: "Within budget", at_risk: "At risk", over: "Over budget" };
export const BUDGET_TONE: Record<BudgetState, Tone> = { ok: "ok", at_risk: "warn", over: "error" };

/** The current month and the ones before it, newest first, as YYYY-MM in UTC. */
export function recentMonths(now: Date, count: number): string[] {
  const months: string[] = [];
  for (let i = 0; i < count; i++) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(date.toISOString().slice(0, 7));
  }
  return months;
}

/** "December 2026" for "2026-12". */
export function monthLabel(month: string): string {
  const [year, mon] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, mon - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** Parses "80, 100" into [80, 100]. Returns undefined when any entry is not a whole percentage from 1 to 1000. */
export function parseThresholds(text: string): number[] | undefined {
  const parts = text
    .split(/[\s,]+/)
    .map((p) => p.replace(/%$/, ""))
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 5) return undefined;
  const values = parts.map(Number);
  if (values.some((v) => !Number.isInteger(v) || v < 1 || v > 1000)) return undefined;
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Width of the spend bar and where the forecast marker sits, both clamped to the bar. */
export function meterWidths(percentUsed: number, forecastPercent: number): { used: number; forecast: number } {
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  return { used: clamp(percentUsed), forecast: clamp(forecastPercent) };
}
