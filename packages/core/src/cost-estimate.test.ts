import { describe, expect, it } from "vitest";
import { budgetCapBreaches, DEFAULT_COST_RATES, estimateMonthlyCost, HOURS_PER_MONTH, parseQuantity } from "./cost-estimate.js";

describe("cost estimates", () => {
  it("parses Kubernetes quantities", () => {
    expect(parseQuantity("500m")).toBe(0.5);
    expect(parseQuantity("2")).toBe(2);
    expect(parseQuantity("512Mi")).toBe(512 * 2 ** 20);
    expect(parseQuantity("1G")).toBe(1e9);
    expect(parseQuantity("nonsense")).toBe(0);
  });

  it("prices replicas, requests and storage", () => {
    const rates = { cpuCoreHour: 0.04, memoryGiBHour: 0.005, storageGiBMonth: 0.1 };
    const estimate = estimateMonthlyCost(
      [
        { kind: "Deployment", metadata: { name: "api" }, spec: { replicas: 2, template: { spec: { containers: [{ resources: { requests: { cpu: "500m", memory: "1Gi" } } }] } } } },
        { kind: "Cluster", metadata: { name: "db" }, spec: { instances: 3, storage: { size: "10Gi" } } },
        { kind: "Service", metadata: { name: "api" }, spec: {} },
      ],
      rates,
    );
    expect(estimate.cpuCores).toBeCloseTo(1 + 0.3);
    expect(estimate.storageGiB).toBe(30);
    const api = estimate.items.find((i) => i.name === "api")!;
    expect(api.monthly).toBeCloseTo(1 * 0.04 * HOURS_PER_MONTH + 2 * 0.005 * HOURS_PER_MONTH, 1);
    expect(estimate.items).toHaveLength(2);
  });

  it("charges a hibernated deployment nothing but its storage", () => {
    const estimate = estimateMonthlyCost([{ kind: "Deployment", metadata: { name: "web" }, spec: { replicas: 0, template: { spec: { containers: [{}] } } } }], DEFAULT_COST_RATES);
    expect(estimate.monthly).toBe(0);
  });

  it("refuses only increases that push a hard-capped budget over", () => {
    const budgets = [{ id: "b", scopeType: "project" as const, scopeId: "p", amount: 100, forecast: 80 }];
    expect(budgetCapBreaches(budgets, 30, 0.5)).toEqual([]);
    expect(budgetCapBreaches(budgets, 50, 0.5)[0]?.projected).toBe(105);
    expect(budgetCapBreaches(budgets, -10, 1)).toEqual([]);
  });
});
