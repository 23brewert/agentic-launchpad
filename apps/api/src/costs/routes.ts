import {
  type Action,
  type BudgetStatus,
  budgetStatus,
  CostRates,
  CreateBudgetInput,
  DEFAULT_COST_RATES,
  HOURS_PER_MONTH,
  forecastMonthEnd,
  Month,
  monthBounds,
  monthOf,
  type Role,
  type Rollup,
  roleAllows,
  rollupCosts,
  roundMoney,
  UpdateBudgetInput,
} from "@launchpad/core";
import {
  type Actor,
  type BudgetRow,
  budgetTarget,
  type CostRepository,
  type RbacRepository,
  type Repository,
  type SettingsRepository,
  type Resource,
} from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { collectCosts } from "./collector.js";
import { costRates } from "./budget-gate.js";

export interface CostOptions {
  repo: CostRepository;
  /** ISO 4217 code OpenCost reports in, from LAUNCHPAD_COST_CURRENCY. Default USD. */
  currency?: string;
  /** Spread idle cluster cost over workloads, from LAUNCHPAD_COST_SHARE_IDLE. */
  shareIdle?: boolean;
  /** For tests: the clock used for month-to-date and forecasts. */
  now?: () => Date;
  /** For tests: how the collector reaches OpenCost. */
  fetch?: typeof fetch;
}

export interface CostRouteDeps {
  repo: Repository;
  rbac: RbacRepository;
  costs: CostOptions;
  settings?: SettingsRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const OpencostUrlInput = z
  .object({
    url: z
      .string()
      .max(2048)
      .url()
      .refine((u) => /^https?:\/\//.test(u), { message: "use an http or https URL" })
      .nullable(),
  })
  .strict();

interface Visibility {
  all: boolean;
  units: Set<string>;
  projects: Set<string>;
}

export interface BudgetView extends BudgetStatus {
  id: string;
  scopeType: BudgetRow["scopeType"];
  scopeId: string;
  currency: string;
  thresholds: number[];
  hardCap: boolean;
}

export function registerCostRoutes(app: FastifyInstance, deps: CostRouteDeps): void {
  const { repo, rbac, authorize, actorOf } = deps;
  const costs = deps.costs.repo;
  const currency = deps.costs.currency ?? "USD";
  const now = deps.costs.now ?? (() => new Date());

  function monthParam(query: { month?: string }, reply: FastifyReply): string | undefined {
    if (query.month === undefined) return monthOf(now());
    const parsed = Month.safeParse(query.month);
    if (parsed.success) return parsed.data;
    void reply.code(400).send({ error: "invalid_request", message: "month must look like 2026-12" });
    return undefined;
  }

  /** What the caller may see: org units where they hold cost.read (and everything below), and readable projects. */
  async function visibilityFor(request: FastifyRequest, units: { id: string; parentId: string | null }[]): Promise<Visibility> {
    const principal = request.principal!;
    const subject = { userId: principal.userId, groups: principal.groups };
    const bindings = (await rbac.bindingsFor(subject)).filter((b) => roleAllows(b.role as Role, "cost.read"));
    if (bindings.some((b) => b.scopeType === "global")) return { all: true, units: new Set(), projects: new Set() };
    const children = new Map<string, string[]>();
    for (const unit of units) if (unit.parentId) children.set(unit.parentId, [...(children.get(unit.parentId) ?? []), unit.id]);
    const visible = new Set<string>();
    const walk = (id: string) => {
      if (visible.has(id)) return;
      visible.add(id);
      for (const child of children.get(id) ?? []) walk(child);
    };
    for (const b of bindings) if (b.scopeType === "org_unit" && b.orgUnitId) walk(b.orgUnitId);
    const readable = await rbac.readableProjects(subject);
    return { all: readable === "all", units: visible, projects: new Set(readable === "all" ? [] : readable) };
  }

  /** The whole org's spend for a month, rolled up, with every budget's status. */
  async function monthState(month: string) {
    const [units, projects, costCenters, budgets] = await Promise.all([
      repo.listOrgUnits(),
      repo.listProjects(),
      repo.listCostCenters(),
      costs.listBudgets(),
    ]);
    const { startDay, endDay } = monthBounds(month);
    const rollup = rollupCosts(units, projects, await costs.spendByProjectTier(startDay, endDay));
    const clock = now();
    const forecast = (spent: number) => forecastMonthEnd(spent, month, clock);
    const spentFor = (scopeType: BudgetRow["scopeType"], id: string, r: Rollup) =>
      (scopeType === "org_unit" ? r.units : scopeType === "cost_center" ? r.costCenters : r.projects).get(id) ?? 0;
    const budgetViews = new Map<string, BudgetView>();
    for (const budget of budgets) {
      const target = budgetTarget(budget);
      const spent = spentFor(target.scopeType, target.scopeId, rollup);
      budgetViews.set(`${target.scopeType}:${target.scopeId}`, {
        id: budget.id,
        ...target,
        currency: budget.currency,
        thresholds: budget.thresholds,
        hardCap: budget.hardCap,
        ...budgetStatus({ amount: budget.amount, thresholds: budget.thresholds }, spent, forecast(spent)),
      });
    }
    return { units, projects, costCenters, rollup, budgetViews, forecast, clock };
  }

  function header(month: string, clock: Date, asOf: Date | undefined) {
    const { start, days } = monthBounds(month);
    const elapsed = Math.min(days, Math.max(0, (clock.getTime() - start.getTime()) / 86_400_000));
    return {
      month,
      currency,
      asOf: asOf?.toISOString() ?? null,
      daysInMonth: days,
      daysElapsed: Math.round(elapsed * 10) / 10,
    };
  }

  // Month-to-date spend by org unit, cost center and project, limited to what the caller may see.
  app.get<{ Querystring: { month?: string } }>("/api/v1/costs/summary", async (request, reply) => {
    const month = monthParam(request.query, reply);
    if (!month) return reply;
    const state = await monthState(month);
    const seen = await visibilityFor(request, state.units);
    const unitVisible = (id: string) => seen.all || seen.units.has(id);
    const projectVisible = (p: { id: string; teamId: string }) => seen.all || seen.projects.has(p.id) || seen.units.has(p.teamId);
    const money = (spent: number) => ({ spent: roundMoney(spent), forecast: roundMoney(state.forecast(spent)) });
    const budget = (scope: string, id: string) => state.budgetViews.get(`${scope}:${id}`) ?? null;
    const company = state.units.find((u) => u.kind === "company");
    return {
      ...header(month, state.clock, await costs.lastCollectedAt()),
      total: company && unitVisible(company.id) ? money(state.rollup.total) : null,
      units: state.units
        .filter((u) => unitVisible(u.id))
        .map((u) => ({
          id: u.id,
          kind: u.kind,
          name: u.name,
          parentId: u.parentId,
          ...money(state.rollup.units.get(u.id) ?? 0),
          budget: budget("org_unit", u.id),
        })),
      costCenters: state.costCenters
        .filter((c) => unitVisible(c.ownerUnitId))
        .map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          ownerUnitId: c.ownerUnitId,
          ...money(state.rollup.costCenters.get(c.id) ?? 0),
          budget: budget("cost_center", c.id),
        })),
      projects: state.projects.filter(projectVisible).map((p) => {
        const tiers = state.rollup.tiers.get(p.id) ?? {};
        return {
          id: p.id,
          slug: p.slug,
          name: p.name,
          teamId: p.teamId,
          costCenterId: p.costCenterId,
          ...money(state.rollup.projects.get(p.id) ?? 0),
          byTier: Object.fromEntries(Object.entries(tiers).map(([tier, cost]) => [tier, roundMoney(cost)])),
          budget: budget("project", p.id),
        };
      }),
    };
  });

  // One project's spend with every budget that governs it: its own, its team and the units above, and its cost center.
  app.get<{ Params: { id: string }; Querystring: { month?: string } }>("/api/v1/projects/:id/costs", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "cost.read", { type: "project", id: project.id });
    const month = monthParam(request.query, reply);
    if (!month) return reply;
    const state = await monthState(month);
    const seen = await visibilityFor(request, state.units);
    const spent = state.rollup.projects.get(project.id) ?? 0;
    const { startDay, endDay } = monthBounds(month);
    const unitById = new Map(state.units.map((u) => [u.id, u]));
    const chain: { scopeType: "org_unit" | "cost_center" | "project"; id: string; name: string; kind: string }[] = [
      { scopeType: "project", id: project.id, name: project.name, kind: "project" },
    ];
    for (let unit = unitById.get(project.teamId); unit; unit = unit.parentId ? unitById.get(unit.parentId) : undefined) {
      chain.push({ scopeType: "org_unit", id: unit.id, name: unit.name, kind: unit.kind });
    }
    const costCenter = state.costCenters.find((c) => c.id === project.costCenterId);
    if (costCenter) chain.push({ scopeType: "cost_center", id: costCenter.id, name: `${costCenter.code} ${costCenter.name}`, kind: "cost_center" });
    const budgets = chain.flatMap((scope) => {
      const view = state.budgetViews.get(`${scope.scopeType}:${scope.id}`);
      if (!view) return [];
      const ownerUnit = scope.scopeType === "cost_center" ? costCenter?.ownerUnitId : scope.scopeType === "org_unit" ? scope.id : undefined;
      const full = scope.scopeType === "project" || seen.all || (ownerUnit !== undefined && seen.units.has(ownerUnit));
      // Budgets above the caller's reach show their state but not their amounts.
      const shown = full
        ? view
        : { scopeType: view.scopeType, scopeId: view.scopeId, state: view.state, percentUsed: view.percentUsed, forecastPercent: view.forecastPercent, crossed: view.crossed };
      return [{ name: scope.name, kind: scope.kind, ...shown }];
    });
    return {
      ...header(month, state.clock, await costs.lastCollectedAt()),
      project: { id: project.id, slug: project.slug, name: project.name },
      spent: roundMoney(spent),
      forecast: roundMoney(state.forecast(spent)),
      byTier: Object.fromEntries(Object.entries(state.rollup.tiers.get(project.id) ?? {}).map(([t, c]) => [t, roundMoney(c)])),
      daily: (await costs.projectDaily(project.id, startDay, endDay)).map((d) => ({
        ...d,
        cpuCost: roundMoney(d.cpuCost),
        ramCost: roundMoney(d.ramCost),
        gpuCost: roundMoney(d.gpuCost),
        pvCost: roundMoney(d.pvCost),
        networkCost: roundMoney(d.networkCost),
        otherCost: roundMoney(d.otherCost),
        totalCost: roundMoney(d.totalCost),
      })),
      budgets,
      overBudget: budgets.some((b) => b.state === "over"),
      atRisk: budgets.some((b) => b.state === "at_risk"),
    };
  });

  async function budgetResource(scopeType: BudgetRow["scopeType"], scopeId: string): Promise<Resource | undefined> {
    if (scopeType === "org_unit") return (await repo.getOrgUnit(scopeId)) ? { type: "org_unit", id: scopeId } : undefined;
    if (scopeType === "project") return (await repo.getProject(scopeId)) ? { type: "project", id: scopeId } : undefined;
    const center = (await repo.listCostCenters()).find((c) => c.id === scopeId);
    return center ? { type: "org_unit", id: center.ownerUnitId } : undefined;
  }

  // Budgets the caller may see, with this month's status.
  app.get("/api/v1/budgets", async (request) => {
    const state = await monthState(monthOf(now()));
    const seen = await visibilityFor(request, state.units);
    const projectTeam = new Map(state.projects.map((p) => [p.id, p.teamId]));
    const ccOwner = new Map(state.costCenters.map((c) => [c.id, c.ownerUnitId]));
    const visible = (view: BudgetView) => {
      if (seen.all) return true;
      if (view.scopeType === "org_unit") return seen.units.has(view.scopeId);
      if (view.scopeType === "cost_center") return seen.units.has(ccOwner.get(view.scopeId) ?? "");
      return seen.projects.has(view.scopeId) || seen.units.has(projectTeam.get(view.scopeId) ?? "");
    };
    return { currency, items: [...state.budgetViews.values()].filter(visible) };
  });

  app.post("/api/v1/budgets", async (request, reply) => {
    const parsed = CreateBudgetInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const input = parsed.data;
    if (input.currency && input.currency !== currency) {
      return reply.code(400).send({ error: "invalid_request", message: `costs are reported in ${currency}; budgets use the same currency` });
    }
    const resource = await budgetResource(input.scopeType, input.scopeId);
    if (!resource) return reply.code(404).send({ error: "not_found", message: `${input.scopeType.replace("_", " ")} not found` });
    await authorize(request, "budget.manage", resource);
    const row = await costs.createBudget(actorOf(request), {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      amount: input.amount,
      currency,
      thresholds: input.thresholds ?? [80, 100],
      ...(input.hardCap !== undefined ? { hardCap: input.hardCap } : {}),
    });
    return reply.code(201).send(row);
  });

  async function existingBudget(request: FastifyRequest<{ Params: { id: string } }>) {
    const budget = UUID.test(request.params.id) ? await costs.getBudget(request.params.id) : undefined;
    if (!budget) return undefined;
    const target = budgetTarget(budget);
    const resource = await budgetResource(target.scopeType, target.scopeId);
    await authorize(request, "budget.manage", resource ?? { type: "global" });
    return budget;
  }

  app.patch<{ Params: { id: string } }>("/api/v1/budgets/:id", async (request, reply) => {
    const parsed = UpdateBudgetInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const budget = await existingBudget(request);
    if (!budget) return reply.code(404).send({ error: "not_found" });
    return costs.updateBudget(actorOf(request), budget.id, parsed.data);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/budgets/:id", async (request, reply) => {
    const budget = await existingBudget(request);
    if (!budget) return reply.code(404).send({ error: "not_found" });
    await costs.deleteBudget(actorOf(request), budget.id);
    return reply.code(204).send();
  });

  // Prices used for deploy estimates. Anyone signed in may read them, so agents can explain an estimate.
  app.get("/api/v1/cost-rates", async () => {
    const stored = await deps.settings?.getSetting("cost_rates");
    return { currency, ...(await costRates(deps.settings)), hoursPerMonth: HOURS_PER_MONTH, custom: !!stored, defaults: DEFAULT_COST_RATES };
  });
  app.put("/api/v1/admin/cost-rates", async (request, reply) => {
    const company = await repo.getCompany();
    await authorize(request, "budget.manage", company ? { type: "org_unit", id: company.id } : { type: "global" });
    if (!deps.settings) return reply.code(503).send({ error: "settings_unavailable" });
    const parsed = CostRates.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await deps.settings.putSetting(actorOf(request), "cost_rates", parsed.data);
    return { currency, ...parsed.data, hoursPerMonth: HOURS_PER_MONTH, custom: true, defaults: DEFAULT_COST_RATES };
  });

  // Where the collector reads a cluster's costs. Platform admins only, like the rest of cluster setup.
  app.put<{ Params: { name: string } }>("/api/v1/clusters/:name/opencost", async (request, reply) => {
    const parsed = OpencostUrlInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    await costs.setOpencostUrl(actorOf(request), request.params.name, parsed.data.url);
    return reply.code(204).send();
  });

  // Collect now instead of waiting for the next interval.
  app.post("/api/v1/costs/collect", async (request) => {
    await authorize(request, "cluster.manage", { type: "global" });
    const results = await collectCosts(costs, {
      shareIdle: deps.costs.shareIdle ?? false,
      now,
      ...(deps.costs.fetch ? { fetch: deps.costs.fetch } : {}),
    });
    return { items: results };
  });
}
