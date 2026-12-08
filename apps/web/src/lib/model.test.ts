import { describe, expect, it } from "vitest";
import type { OrgUnit, RoleBinding } from "../api.js";
import { defaultCostCenter } from "../projects/NewProjectPage.js";
import { canCreateProjects, repoLabel } from "../projects/ProjectsPage.js";
import { buildOrgTree, canManageAgents, canReadAudit, scopeLabel, slugify, unitPath, unitsManagedBy } from "./model.js";

const at = "2026-12-08T00:00:00.000Z";
const unit = (id: string, kind: OrgUnit["kind"], name: string, parentId: string | null): OrgUnit => ({
  id,
  kind,
  name,
  parentId,
  slug: id,
  createdAt: at,
});
const units = [
  unit("co", "company", "Example Corp", null),
  unit("eng", "department", "Engineering", "co"),
  unit("data", "department", "Data", "co"),
  unit("pay", "team", "Payments", "eng"),
  unit("search", "team", "Search", "eng"),
];
const binding = (role: RoleBinding["role"], scope: Partial<RoleBinding>): RoleBinding => ({
  id: role,
  subjectType: "group",
  subject: "g",
  role,
  scopeType: "global",
  orgUnitId: null,
  projectId: null,
  createdBy: "a",
  createdAt: at,
  ...scope,
});

describe("org model", () => {
  it("builds the tree with children sorted by name", () => {
    const tree = buildOrgTree(units)!;
    expect(tree.unit.id).toBe("co");
    expect(tree.children.map((c) => c.unit.name)).toEqual(["Data", "Engineering"]);
    expect(tree.children[1]!.children.map((c) => c.unit.name)).toEqual(["Payments", "Search"]);
  });

  it("has no tree before a company exists", () => {
    expect(buildOrgTree([])).toBeUndefined();
  });

  it("names a unit by its path", () => {
    expect(unitPath(units, "pay")).toBe("Example Corp / Engineering / Payments");
    expect(scopeLabel(binding("viewer", {}), units, [])).toBe("Everything");
    expect(scopeLabel(binding("viewer", { scopeType: "org_unit", orgUnitId: "eng" }), units, [])).toBe("Example Corp / Engineering");
  });

  it("works out which units an org unit admin manages", () => {
    expect(unitsManagedBy([binding("platform_admin", {})], units)).toBe("all");
    const managed = unitsManagedBy([binding("org_unit_admin", { scopeType: "org_unit", orgUnitId: "eng" })], units);
    expect([...(managed as Set<string>)].sort()).toEqual(["eng", "pay", "search"]);
    expect(canCreateProjects(managed, units)).toBe(true);
    expect(canCreateProjects(unitsManagedBy([binding("developer", { scopeType: "org_unit", orgUnitId: "pay" })], units), units)).toBe(false);
  });

  it("suggests slugs and short repo labels", () => {
    expect(slugify("Checkout API (v2)")).toBe("checkout-api-v2");
    expect(slugify("  --  ")).toBe("");
    expect(repoLabel("https://github.com/example-org/checkout-api.git")).toBe("github.com/example-org/checkout-api");
  });

  it("defaults the cost center to the one owned closest to the team", () => {
    const ccs = [
      { id: "1", code: "CC-CO", name: "Co", ownerUnitId: "co", createdAt: at },
      { id: "2", code: "CC-ENG", name: "Eng", ownerUnitId: "eng", createdAt: at },
    ];
    expect(defaultCostCenter(units, ccs, "pay")).toBe("CC-ENG");
    expect(defaultCostCenter(units, ccs.slice(0, 1), "pay")).toBe("CC-CO");
  });
});

describe("agent and audit access", () => {
  it("lets platform and security admins manage agents", () => {
    expect(canManageAgents([{ role: "security_admin", scopeType: "global" }])).toBe(true);
    expect(canManageAgents([{ role: "platform_admin", scopeType: "global" }])).toBe(true);
    expect(canManageAgents([{ role: "org_unit_admin", scopeType: "org_unit" }])).toBe(false);
  });
  it("shows the audit log to global readers", () => {
    expect(canReadAudit([{ role: "viewer", scopeType: "global" }])).toBe(true);
    expect(canReadAudit([{ role: "developer", scopeType: "project" }])).toBe(false);
  });
});
