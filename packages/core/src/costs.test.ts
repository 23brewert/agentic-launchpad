import { describe, expect, it } from "vitest";
import { budgetStatus, CreateBudgetInput, forecastMonthEnd, monthBounds, rollupCosts } from "./costs.js";

describe("month bounds", () => {
  it("covers whole UTC months, including leap years", () => {
    expect(monthBounds("2026-12")).toMatchObject({ startDay: "2026-12-01", endDay: "2027-01-01", days: 31 });
    expect(monthBounds("2028-02").days).toBe(29);
  });
});

describe("forecast", () => {
  it("extends spend so far linearly to the end of the month", () => {
    // 10 of 30 days elapsed, 100 spent: 300 by month end.
    expect(forecastMonthEnd(100, "2026-11", new Date("2026-11-11T00:00:00Z"))).toBeCloseTo(300);
  });

  it("returns the actual spend for a past month and nothing before a month starts", () => {
    expect(forecastMonthEnd(420, "2026-10", new Date("2026-11-11T00:00:00Z"))).toBe(420);
    expect(forecastMonthEnd(0, "2026-12", new Date("2026-11-11T00:00:00Z"))).toBe(0);
  });
});

describe("budget status", () => {
  const budget = { amount: 1000, thresholds: [80, 100] };

  it("is ok below every threshold with a forecast under budget", () => {
    expect(budgetStatus(budget, 500, 900)).toMatchObject({ state: "ok", percentUsed: 50, crossed: [] });
  });

  it("is at risk when a threshold is reached or the forecast reaches the budget", () => {
    expect(budgetStatus(budget, 850, 950)).toMatchObject({ state: "at_risk", crossed: [80] });
    expect(budgetStatus(budget, 300, 1200)).toMatchObject({ state: "at_risk", forecastPercent: 120 });
  });

  it("is over once spend reaches the budget", () => {
    expect(budgetStatus(budget, 1000.4, 1500)).toMatchObject({ state: "over", crossed: [80, 100], spent: 1000.4 });
  });
});

describe("budget input", () => {
  it("sorts and dedupes thresholds and refuses bad currencies", () => {
    const input = { scopeType: "project", scopeId: "6f1c1c55-1c6b-4c39-9d3e-0f0d2a2b8a11", amount: 500 } as const;
    expect(CreateBudgetInput.parse({ ...input, thresholds: [100, 50, 100] }).thresholds).toEqual([50, 100]);
    expect(CreateBudgetInput.safeParse({ ...input, currency: "usd" }).success).toBe(false);
    expect(CreateBudgetInput.safeParse({ ...input, amount: 0 }).success).toBe(false);
  });
});

describe("rollup", () => {
  const units = [
    { id: "co", parentId: null },
    { id: "eng", parentId: "co" },
    { id: "payments", parentId: "eng" },
    { id: "search", parentId: "eng" },
  ];
  const projects = [
    { id: "orders", teamId: "payments", costCenterId: "cc1" },
    { id: "ledger", teamId: "payments", costCenterId: "cc2" },
    { id: "index", teamId: "search", costCenterId: "cc2" },
  ];

  it("sums projects into teams, departments, the company and cost centers", () => {
    const rollup = rollupCosts(units, projects, [
      { projectId: "orders", tier: "dev", cost: 10 },
      { projectId: "orders", tier: "prod", cost: 30 },
      { projectId: "ledger", tier: "prod", cost: 5 },
      { projectId: "index", tier: "prod", cost: 7 },
      { projectId: "deleted", tier: "prod", cost: 99 },
    ]);
    expect(rollup.projects.get("orders")).toBe(40);
    expect(rollup.tiers.get("orders")).toEqual({ dev: 10, prod: 30 });
    expect(rollup.units.get("payments")).toBe(45);
    expect(rollup.units.get("search")).toBe(7);
    expect(rollup.units.get("eng")).toBe(52);
    expect(rollup.units.get("co")).toBe(52);
    expect(rollup.costCenters.get("cc1")).toBe(40);
    expect(rollup.costCenters.get("cc2")).toBe(12);
    expect(rollup.total).toBe(52);
  });
});
