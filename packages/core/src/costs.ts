import { z } from "zod";

/**
 * Spend and budgets. Costs come from OpenCost per namespace and day, are
 * stored per project and tier, and roll up to teams, departments, the
 * company and cost centers. All functions here are pure so the API, the
 * portal and tests share one definition of the numbers.
 */

export const BudgetScope = z.enum(["org_unit", "cost_center", "project"]);
export type BudgetScope = z.infer<typeof BudgetScope>;

export const Currency = z.string().regex(/^[A-Z]{3}$/, "a three-letter ISO 4217 code such as USD");

/** Alert thresholds in percent of the budget, for example [80, 100]. */
export const BudgetThresholds = z
  .array(z.number().int().min(1).max(1000))
  .min(1)
  .max(5)
  .transform((values) => [...new Set(values)].sort((a, b) => a - b));

export const DEFAULT_BUDGET_THRESHOLDS = [80, 100];

export const CreateBudgetInput = z
  .object({
    scopeType: BudgetScope,
    scopeId: z.string().uuid(),
    /** Monthly amount in the platform currency. */
    amount: z.number().positive().max(1e12),
    currency: Currency.optional(),
    thresholds: BudgetThresholds.optional(),
    /** Refuse deploys that would push the month's projected spend over the amount. */
    hardCap: z.boolean().optional(),
  })
  .strict();
export type CreateBudgetInput = z.infer<typeof CreateBudgetInput>;

export const UpdateBudgetInput = z
  .object({
    amount: z.number().positive().max(1e12).optional(),
    thresholds: BudgetThresholds.optional(),
    hardCap: z.boolean().optional(),
  })
  .strict();
export type UpdateBudgetInput = z.infer<typeof UpdateBudgetInput>;

/** A calendar month in UTC, written YYYY-MM. */
export const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month such as 2026-12");
export type Month = z.infer<typeof Month>;

const DAY_MS = 86_400_000;

export function monthOf(date: Date): Month {
  return date.toISOString().slice(0, 7);
}

/** First day (inclusive) and the first day of the next month (exclusive), as dates and YYYY-MM-DD. */
export function monthBounds(month: Month): { start: Date; end: Date; startDay: string; endDay: string; days: number } {
  const [year, mon] = month.split("-").map(Number) as [number, number];
  const start = new Date(Date.UTC(year, mon - 1, 1));
  const end = new Date(Date.UTC(year, mon, 1));
  return {
    start,
    end,
    startDay: start.toISOString().slice(0, 10),
    endDay: end.toISOString().slice(0, 10),
    days: Math.round((end.getTime() - start.getTime()) / DAY_MS),
  };
}

/**
 * Linear forecast to the end of the month: spend so far divided by the time
 * elapsed, times the length of the month. A past month forecasts what it
 * spent; a future month forecasts nothing.
 */
export function forecastMonthEnd(spent: number, month: Month, now: Date): number {
  const { start, end, days } = monthBounds(month);
  if (now.getTime() >= end.getTime()) return spent;
  const elapsedDays = (now.getTime() - start.getTime()) / DAY_MS;
  if (elapsedDays <= 0) return 0;
  return (spent / elapsedDays) * days;
}

export type BudgetState = "ok" | "at_risk" | "over";

export interface BudgetStatus {
  amount: number;
  spent: number;
  forecast: number;
  /** Spend as a percentage of the budget, one decimal. */
  percentUsed: number;
  forecastPercent: number;
  /** Thresholds the spend has reached, lowest first. */
  crossed: number[];
  /**
   * over: spend reached the budget. at_risk: a lower threshold was reached or
   * the forecast reaches the budget. ok: neither.
   */
  state: BudgetState;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

export function budgetStatus(budget: { amount: number; thresholds: number[] }, spent: number, forecast: number): BudgetStatus {
  const percentUsed = budget.amount > 0 ? (spent / budget.amount) * 100 : 0;
  const forecastPercent = budget.amount > 0 ? (forecast / budget.amount) * 100 : 0;
  const crossed = budget.thresholds.filter((t) => percentUsed >= t);
  const state: BudgetState = percentUsed >= 100 ? "over" : crossed.length > 0 || forecastPercent >= 100 ? "at_risk" : "ok";
  return {
    amount: budget.amount,
    spent: roundMoney(spent),
    forecast: roundMoney(forecast),
    percentUsed: round1(percentUsed),
    forecastPercent: round1(forecastPercent),
    crossed,
    state,
  };
}

/** Rounds to cents for display and API answers. Sums are kept unrounded. */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface RollupUnit {
  id: string;
  parentId: string | null;
}
export interface RollupProject {
  id: string;
  teamId: string;
  costCenterId: string;
}
export interface SpendRow {
  projectId: string;
  tier: string;
  cost: number;
}

export interface Rollup {
  /** Total per project. */
  projects: Map<string, number>;
  /** Per project, per tier. */
  tiers: Map<string, Record<string, number>>;
  /** Total per org unit, including every project below it. */
  units: Map<string, number>;
  costCenters: Map<string, number>;
  total: number;
}

/**
 * Sums project spend up the org tree and into cost centers. A project counts
 * toward its team and every unit above the team, and toward its own cost
 * center. Spend for projects that no longer exist is left out.
 */
export function rollupCosts(units: RollupUnit[], projects: RollupProject[], rows: SpendRow[]): Rollup {
  const parent = new Map(units.map((u) => [u.id, u.parentId]));
  const byId = new Map(projects.map((p) => [p.id, p]));
  const result: Rollup = { projects: new Map(), tiers: new Map(), units: new Map(), costCenters: new Map(), total: 0 };
  const add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) ?? 0) + value);
  for (const row of rows) {
    const project = byId.get(row.projectId);
    if (!project) continue;
    add(result.projects, project.id, row.cost);
    const tiers = result.tiers.get(project.id) ?? {};
    tiers[row.tier] = (tiers[row.tier] ?? 0) + row.cost;
    result.tiers.set(project.id, tiers);
    add(result.costCenters, project.costCenterId, row.cost);
    result.total += row.cost;
    const seen = new Set<string>();
    for (let unit: string | null | undefined = project.teamId; unit && !seen.has(unit); unit = parent.get(unit)) {
      seen.add(unit);
      add(result.units, unit, row.cost);
    }
  }
  return result;
}
