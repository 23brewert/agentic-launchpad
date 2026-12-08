import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allocationUrl, parseAllocationResponse } from "./costs/opencost.js";
import { collectionStart } from "./costs/collector.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const NOW = new Date("2026-11-11T00:00:00Z");
const OPENCOST = "http://opencost.example.internal:9003";

/** An OpenCost /allocation answer: one set per day, keyed by namespace. */
function allocationBody(days: Record<string, Record<string, number>>) {
  return {
    code: 200,
    data: Object.entries(days).map(([day, namespaces]) =>
      Object.fromEntries(
        Object.entries(namespaces).map(([ns, total]) => [
          ns,
          {
            name: ns,
            properties: ns.startsWith("__") ? {} : { namespace: ns },
            window: { start: `${day}T00:00:00Z`, end: `${day}T23:59:59Z` },
            cpuCost: total * 0.6,
            ramCost: total * 0.3,
            pvCost: total * 0.1,
            totalCost: total,
          },
        ]),
      ),
    ),
  };
}

describe("OpenCost client", () => {
  it("asks for daily namespace allocations over an RFC3339 window", () => {
    const url = new URL(allocationUrl(OPENCOST, { start: new Date("2026-11-01T00:00:00Z"), end: NOW }));
    expect(url.pathname).toBe("/allocation");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      window: "2026-11-01T00:00:00Z,2026-11-11T00:00:00Z",
      aggregate: "namespace",
      step: "1d",
      accumulate: "false",
      shareIdle: "false",
    });
  });

  it("drops idle and unallocated entries and splits the cost", () => {
    const rows = parseAllocationResponse(allocationBody({ "2026-11-01": { "orders-dev": 10, __idle__: 99 } }));
    expect(rows).toEqual([
      expect.objectContaining({ namespace: "orders-dev", day: "2026-11-01", cpuCost: 6, ramCost: 3, pvCost: 1, otherCost: 0, totalCost: 10 }),
    ]);
    expect(() => parseAllocationResponse({ code: 500, message: "boom" })).toThrow(/boom/);
  });

  it("starts at the month start on a first run and re-reads the last stored day after", () => {
    expect(collectionStart(undefined, NOW).toISOString().slice(0, 10)).toBe("2026-11-01");
    expect(collectionStart("2026-11-08", NOW).toISOString().slice(0, 10)).toBe("2026-11-08");
    expect(collectionStart("2026-11-11", NOW).toISOString().slice(0, 10)).toBe("2026-11-10");
    // Just after a month starts, the previous month's last day is completed.
    expect(collectionStart(undefined, new Date("2026-12-01T00:30:00Z")).toISOString().slice(0, 10)).toBe("2026-11-30");
  });
});

let t: TestApp;
let admin: string;
let companyId: string;
let deptId: string;
let teamId: string;
let ccId: string;
let ordersId: string;
let ledgerId: string;
const requested: string[] = [];

async function call(cookie: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

const fakeOpencost = (async (url: string | URL | Request) => {
  requested.push(String(url));
  return new Response(
    JSON.stringify(
      allocationBody({
        "2026-11-01": { "orders-dev": 10, "orders-prod": 40, "ledger-prod": 25, "kube-system": 5, __idle__: 50 },
        "2026-11-02": { "orders-prod": 50, "ledger-prod": 25 },
      }),
    ),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as typeof fetch;

beforeEach(async () => {
  requested.length = 0;
  t = await createTestApp({}, {}, { now: () => NOW, fetch: fakeOpencost });
  admin = await signInAsAdmin(t.app);
  companyId = (await call(admin, "POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" })).body.id;
  deptId = (await call(admin, "POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: companyId })).body.id;
  teamId = (await call(admin, "POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Payments", parentId: deptId })).body.id;
  ccId = (await call(admin, "POST", "/api/v1/cost-centers", { code: "CC-1", name: "Eng", ownerUnitId: deptId })).body.id;
  const project = (slug: string) =>
    call(admin, "POST", "/api/v1/projects", { slug, name: slug, teamId, costCenter: "CC-1", repoUrl: `https://git.example.com/acme/${slug}` });
  ordersId = (await project("orders")).body.id;
  ledgerId = (await project("ledger")).body.id;
  await call(admin, "POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" });
  for (const [id, tier] of [
    [ordersId, "dev"],
    [ordersId, "prod"],
    [ledgerId, "prod"],
  ] as const) {
    await call(admin, "PUT", `/api/v1/projects/${id}/environments/${tier}/cluster`, { cluster: "rke2-dev" });
  }
  expect((await call(admin, "PUT", "/api/v1/clusters/rke2-dev/opencost", { url: OPENCOST })).status).toBe(204);
  const collected = await call(admin, "POST", "/api/v1/costs/collect");
  expect(collected.body.items).toEqual([
    expect.objectContaining({ cluster: "rke2-dev", ok: true, stored: 5, unattributed: [{ namespace: "kube-system", totalCost: 5 }] }),
  ]);
});

afterEach(async () => {
  await t.close();
});

describe("spend", () => {
  it("collects from OpenCost and rolls spend up the org and into cost centers with a forecast", async () => {
    expect(requested[0]).toContain(`${OPENCOST}/allocation?`);
    const summary = await call(admin, "GET", "/api/v1/costs/summary?month=2026-11");
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({ month: "2026-11", currency: "USD", daysInMonth: 30, daysElapsed: 10 });
    // 150 in 10 of 30 days: 450 by month end.
    expect(summary.body.total).toEqual({ spent: 150, forecast: 450 });
    const unit = (id: string) => summary.body.units.find((u: { id: string }) => u.id === id);
    expect(unit(teamId)).toMatchObject({ spent: 150, budget: null });
    expect(unit(companyId)).toMatchObject({ spent: 150 });
    expect(summary.body.costCenters).toEqual([expect.objectContaining({ id: ccId, spent: 150, forecast: 450 })]);
    const orders = summary.body.projects.find((p: { id: string }) => p.id === ordersId);
    expect(orders).toMatchObject({ spent: 100, forecast: 300, byTier: { dev: 10, prod: 90 } });
  });

  it("shows budgets as ok, at risk or over, in the summary and on the project", async () => {
    expect((await call(admin, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: deptId, amount: 1000 })).status).toBe(201);
    expect((await call(admin, "POST", "/api/v1/budgets", { scopeType: "cost_center", scopeId: ccId, amount: 180, thresholds: [50, 100] })).status).toBe(201);
    expect((await call(admin, "POST", "/api/v1/budgets", { scopeType: "project", scopeId: ordersId, amount: 90 })).status).toBe(201);
    const dup = await call(admin, "POST", "/api/v1/budgets", { scopeType: "project", scopeId: ordersId, amount: 50 });
    expect(dup.status).toBe(409);

    const costs = await call(admin, "GET", `/api/v1/projects/${ordersId}/costs?month=2026-11`);
    expect(costs.status).toBe(200);
    expect(costs.body).toMatchObject({ spent: 100, forecast: 300, overBudget: true, atRisk: true });
    expect(costs.body.daily.map((d: { day: string; tier: string }) => `${d.day} ${d.tier}`)).toEqual([
      "2026-11-01 dev",
      "2026-11-01 prod",
      "2026-11-02 prod",
    ]);
    const states = Object.fromEntries(costs.body.budgets.map((b: { scopeType: string; state: string }) => [b.scopeType, b.state]));
    // Project 100 of 90: over. Cost center 150 of 180 crosses 50%: at risk. Department 150 of 1000, forecast 450: ok.
    expect(states).toEqual({ project: "over", cost_center: "at_risk", org_unit: "ok" });

    const list = await call(admin, "GET", "/api/v1/budgets");
    expect(list.body.items).toHaveLength(3);
  });

  it("updates and deletes a budget, and refuses another currency", async () => {
    const created = await call(admin, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: teamId, amount: 100 });
    const updated = await call(admin, "PATCH", `/api/v1/budgets/${created.body.id}`, { amount: 500, thresholds: [100, 90] });
    expect(updated.body).toMatchObject({ amount: 500, thresholds: [90, 100] });
    expect((await call(admin, "DELETE", `/api/v1/budgets/${created.body.id}`)).status).toBe(204);
    const eur = await call(admin, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: teamId, amount: 100, currency: "EUR" });
    expect(eur.status).toBe(400);
    const audit = await call(admin, "GET", `/api/v1/audit?resourceType=budget&resourceId=${created.body.id}`);
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual(["budget.create", "budget.update", "budget.delete"]);
  });

  it("lets org unit admins manage budgets below them and developers only read", async () => {
    await call(admin, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: deptId, amount: 100 });
    await call(admin, "POST", "/api/v1/role-bindings", { subjectType: "group", subject: "eng-leads", role: "org_unit_admin", scopeType: "org_unit", scopeId: deptId });
    await call(admin, "POST", "/api/v1/role-bindings", { subjectType: "group", subject: "pay-devs", role: "developer", scopeType: "org_unit", scopeId: teamId });
    const lead = await signInAsOidcUser(t, { email: "lead@example.com", groups: ["eng-leads"] });
    const dev = await signInAsOidcUser(t, { email: "dev@example.com", groups: ["pay-devs"] });
    const outsider = await signInAsOidcUser(t, { email: "outsider@example.com" });

    expect((await call(lead.cookie, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: teamId, amount: 500 })).status).toBe(201);
    expect((await call(lead.cookie, "POST", "/api/v1/budgets", { scopeType: "org_unit", scopeId: companyId, amount: 500 })).status).toBe(403);
    expect((await call(dev.cookie, "POST", "/api/v1/budgets", { scopeType: "project", scopeId: ordersId, amount: 500 })).status).toBe(403);
    expect((await call(dev.cookie, "PUT", "/api/v1/clusters/rke2-dev/opencost", { url: OPENCOST })).status).toBe(403);
    expect((await call(dev.cookie, "POST", "/api/v1/costs/collect")).status).toBe(403);

    // The developer sees their team and its projects, not the department or company.
    const devSummary = await call(dev.cookie, "GET", "/api/v1/costs/summary?month=2026-11");
    expect(devSummary.body.units.map((u: { id: string }) => u.id)).toEqual([teamId]);
    expect(devSummary.body.total).toBeNull();
    expect(devSummary.body.costCenters).toEqual([]);
    expect(devSummary.body.projects).toHaveLength(2);

    // The department budget governs the project: the developer sees its state, not its amount.
    const devCosts = await call(dev.cookie, "GET", `/api/v1/projects/${ordersId}/costs?month=2026-11`);
    const dept = devCosts.body.budgets.find((b: { scopeId: string }) => b.scopeId === deptId);
    expect(dept).toMatchObject({ state: "over", percentUsed: 150 });
    expect(dept).not.toHaveProperty("amount");
    expect(dept).not.toHaveProperty("spent");

    const outsiderSummary = await call(outsider.cookie, "GET", "/api/v1/costs/summary");
    expect(outsiderSummary.body).toMatchObject({ units: [], costCenters: [], projects: [], total: null });
    expect((await call(outsider.cookie, "GET", `/api/v1/projects/${ordersId}/costs`)).status).toBe(403);
  });

  it("validates the OpenCost URL and the month", async () => {
    expect((await call(admin, "PUT", "/api/v1/clusters/rke2-dev/opencost", { url: "ftp://opencost.example.internal" })).status).toBe(400);
    expect((await call(admin, "PUT", "/api/v1/clusters/missing/opencost", { url: OPENCOST })).status).toBe(404);
    expect((await call(admin, "PUT", "/api/v1/clusters/rke2-dev/opencost", { url: null })).status).toBe(204);
    expect((await call(admin, "GET", "/api/v1/costs/summary?month=2026-13")).status).toBe(400);
  });
});
