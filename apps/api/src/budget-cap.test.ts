import { createGatesRepository } from "@launchpad/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryGitOpsWriter } from "./deploy/gitops.js";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

const DIGEST = "sha256:" + "d".repeat(64);
const SPEC = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    resources: { cpu: "1", memory: 2Gi }
`;

let t: TestApp;
let cookie: string;
let projectId: string;

async function call(method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object, as = cookie) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers: { cookie: as } });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

beforeEach(async () => {
  t = await createTestApp({}, { gitops: new MemoryGitOpsWriter() }, { now: () => new Date("2026-12-01T00:00:00Z") });
  cookie = await signInAsAdmin(t.app);
  const company = await call("POST", "/api/v1/org-units", { kind: "company", slug: "acme", name: "Acme" });
  const dept = await call("POST", "/api/v1/org-units", { kind: "department", slug: "eng", name: "Eng", parentId: company.body.id });
  const team = await call("POST", "/api/v1/org-units", { kind: "team", slug: "payments", name: "Pay", parentId: dept.body.id });
  await call("POST", "/api/v1/cost-centers", { code: "CC-7", name: "Payments", ownerUnitId: dept.body.id });
  projectId = (await call("POST", "/api/v1/projects", { slug: "shop", name: "Shop", teamId: team.body.id, costCenter: "CC-7", repoUrl: "https://git.example.com/acme/shop" })).body.id;
  await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" });
  await call("PUT", `/api/v1/projects/${projectId}/environments/dev/cluster`, { cluster: "rke2-dev" });
  const gates = createGatesRepository(t.conn.db);
  const actor = { type: "system" as const, id: "test" };
  const { image } = await gates.registerImage(actor, { projectId, ref: "ghcr.io/example/shop-web:1.0.0", digest: DIGEST });
  await gates.recordPromotion(actor, { imageId: image.id, projectId, fromTier: null, toTier: "dev", outcome: "admitted", blocking: [], checks: [] });
});

afterEach(async () => {
  await t.close();
});

describe("spend estimates and hard caps", () => {
  it("estimates a spec with the company's rates", async () => {
    const defaults = await call("GET", "/api/v1/cost-rates");
    expect(defaults.body).toMatchObject({ custom: false, hoursPerMonth: 730 });
    await call("PUT", "/api/v1/admin/cost-rates", { cpuCoreHour: 0.05, memoryGiBHour: 0.01, storageGiBMonth: 0.1 });
    const estimate = await call("POST", `/api/v1/projects/${projectId}/environments/dev/estimate`, { spec: SPEC });
    expect(estimate.status).toBe(200);
    // One replica in dev: 1 core and 2 GiB for 730 hours.
    expect(estimate.body.monthly).toBeCloseTo(0.05 * 730 + 2 * 0.01 * 730, 1);
    expect(estimate.body.previousMonthly).toBeNull();
  });

  it("refuses an increase over a hard-capped budget until a person overrides it, and never refuses the same cost again", async () => {
    await call("POST", "/api/v1/budgets", { scopeType: "project", scopeId: projectId, amount: 10, hardCap: true });
    const refused = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("budget_cap_exceeded");
    expect(refused.body.breaches[0]).toMatchObject({ scopeType: "project", amount: 10 });

    const dev = await signInAsOidcUser(t, { email: "dev@example.com" });
    await call("POST", "/api/v1/role-bindings", { subjectType: "user", subject: dev.userId, role: "developer", scopeType: "project", scopeId: projectId });
    const notAllowed = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC, budgetOverride: { reason: "launch week traffic test" } }, dev.cookie);
    expect(notAllowed.status).toBe(403);

    const overridden = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC, budgetOverride: { reason: "launch week traffic test" } });
    expect(overridden.status).toBe(201);
    expect(overridden.body.costEstimate).toMatchObject({ budgetOverridden: true, previousMonthly: 0, currency: "USD" });
    // Same requests again: no increase, so no refusal.
    const again = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(again.status).toBe(200);
    const budgets = await call("GET", "/api/v1/budgets");
    expect(budgets.body.items[0].hardCap).toBe(true);
    const audit = await call("GET", "/api/v1/audit?resourceType=budget");
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["budget.cap_refused", "budget.cap_override"]));
  });

  it("ignores budgets that only alert", async () => {
    await call("POST", "/api/v1/budgets", { scopeType: "project", scopeId: projectId, amount: 1 });
    const res = await call("POST", `/api/v1/projects/${projectId}/environments/dev/deploy`, { spec: SPEC });
    expect(res.status).toBe(201);
    expect(res.body.costEstimate.monthly).toBeGreaterThan(1);
  });
});
