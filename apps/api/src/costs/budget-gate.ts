import {
  type BudgetCapBreach,
  budgetCapBreaches,
  type CappedBudget,
  type CostEstimate,
  type CostRates,
  CostRates as CostRatesSchema,
  DEFAULT_COST_RATES,
  forecastMonthEnd,
  monthBounds,
  monthOf,
  rollupCosts,
} from "@launchpad/core";
import { type Actor, budgetTarget, type CostRepository, type Repository, type SettingsRepository } from "@launchpad/db";
import { z } from "zod";

export const BudgetOverride = z.object({ reason: z.string().min(10).max(500) }).strict();
export type BudgetOverride = z.infer<typeof BudgetOverride>;

/** The company's prices for estimates, or OpenCost's defaults. */
export async function costRates(settings: SettingsRepository | undefined): Promise<CostRates> {
  const stored = await settings?.getSetting("cost_rates");
  const parsed = stored ? CostRatesSchema.safeParse(stored.value) : undefined;
  return parsed?.success ? parsed.data : DEFAULT_COST_RATES;
}

/** Hard-capped budgets that cover a project: its own, its cost center's and every org unit above its team. */
export async function cappedBudgetsFor(repo: Repository, costs: CostRepository, project: { id: string; teamId: string; costCenterId: string }, now: Date): Promise<CappedBudget[]> {
  const budgets = (await costs.listBudgets()).filter((b) => b.hardCap);
  if (budgets.length === 0) return [];
  const units = await repo.listOrgUnits();
  const parent = new Map(units.map((u) => [u.id, u.parentId]));
  const chain = new Set<string>();
  for (let u: string | null | undefined = project.teamId; u && !chain.has(u); u = parent.get(u)) chain.add(u);
  const applies = budgets.filter((b) => {
    const t = budgetTarget(b);
    return (t.scopeType === "project" && t.scopeId === project.id) || (t.scopeType === "cost_center" && t.scopeId === project.costCenterId) || (t.scopeType === "org_unit" && chain.has(t.scopeId));
  });
  if (applies.length === 0) return [];
  const month = monthOf(now);
  const { startDay, endDay } = monthBounds(month);
  const rollup = rollupCosts(units, await repo.listProjects(), await costs.spendByProjectTier(startDay, endDay));
  return applies.map((b) => {
    const t = budgetTarget(b);
    const spent = (t.scopeType === "org_unit" ? rollup.units : t.scopeType === "cost_center" ? rollup.costCenters : rollup.projects).get(t.scopeId) ?? 0;
    return { id: b.id, scopeType: t.scopeType, scopeId: t.scopeId, amount: b.amount, forecast: forecastMonthEnd(spent, month, now) };
  });
}

export function remainingMonthFraction(now: Date): number {
  const { start, end } = monthBounds(monthOf(now));
  return (end.getTime() - now.getTime()) / (end.getTime() - start.getTime());
}

export type BudgetGateResult =
  | { ok: true; breaches: BudgetCapBreach[]; overridden: boolean }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Refuses a deploy whose estimated increase would push a hard-capped budget
 * over this month, unless a person who manages every breached budget sends
 * budgetOverride with a reason. Agents never override. Both outcomes are audited.
 */
export async function budgetGate(
  deps: {
    repo: Repository;
    costs: CostRepository;
    now: () => Date;
    canManage: (budget: CappedBudget) => Promise<boolean>;
  },
  actor: Actor,
  input: {
    project: { id: string; slug: string; teamId: string; costCenterId: string };
    environment: string;
    estimate: CostEstimate;
    previousMonthly: number;
    currency: string;
    viaAgent: boolean;
    override?: BudgetOverride;
  },
): Promise<BudgetGateResult> {
  const increase = input.estimate.monthly - input.previousMonthly;
  if (increase <= 0) return { ok: true, breaches: [], overridden: false };
  const now = deps.now();
  const breaches = budgetCapBreaches(await cappedBudgetsFor(deps.repo, deps.costs, input.project, now), increase, remainingMonthFraction(now));
  if (breaches.length === 0) return { ok: true, breaches, overridden: false };
  const detail = { project: input.project.slug, environment: input.environment, estimate: input.estimate.monthly, previous: input.previousMonthly, currency: input.currency };
  if (input.override) {
    if (input.viaAgent) return { ok: false, status: 403, body: { error: "human_only", message: "Only a person can go over a budget cap, in the portal." } };
    for (const b of breaches) {
      if (!(await deps.canManage(b))) {
        return { ok: false, status: 403, body: { error: "forbidden", message: "going over a budget cap needs budget.manage on every budget it breaches" } };
      }
    }
    for (const b of breaches) await deps.costs.recordBudgetDecision(actor, "budget.cap_override", b.id, { ...detail, projected: b.projected, amount: b.amount, reason: input.override.reason });
    return { ok: true, breaches, overridden: true };
  }
  for (const b of breaches) await deps.costs.recordBudgetDecision(actor, "budget.cap_refused", b.id, { ...detail, projected: b.projected, amount: b.amount });
  return {
    ok: false,
    status: 409,
    body: {
      error: "budget_cap_exceeded",
      message: `This deploy adds about ${input.currency} ${increase.toFixed(2)} a month and would take ${breaches.length === 1 ? "a capped budget" : `${breaches.length} capped budgets`} over this month.`,
      estimate: input.estimate,
      previousMonthly: input.previousMonthly,
      currency: input.currency,
      breaches,
      fix: "Lower replicas, resources or storage, or ask someone who manages the budget to raise it or deploy with budgetOverride: { reason } in the portal. Deploys that cost the same or less are never refused.",
    },
  };
}
