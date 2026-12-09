import type { Role } from "@launchpad/core";
import type { CostCenter, OrgUnit, Project, RoleBinding } from "../api.js";

export const ROLE_LABELS: Record<Role, string> = {
  platform_admin: "Platform admin",
  security_admin: "Security admin",
  org_unit_admin: "Org unit admin",
  project_maintainer: "Project maintainer",
  developer: "Developer",
  approver: "Approver",
  viewer: "Viewer",
  cluster_viewer: "Cluster viewer",
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  platform_admin: "Runs the platform. Every action, everywhere. Global scope only.",
  security_admin: "Reads projects and the audit log, manages gate waivers.",
  org_unit_admin: "Manages org units, cost centers, projects and access below the scope.",
  project_maintainer: "Owns projects: changes settings, deploys and approves promotions.",
  developer: "Reads and deploys projects.",
  approver: "Signs off promotions and manages waivers.",
  viewer: "Read only: projects and the audit log.",
  cluster_viewer: "Reads clusters, capacity and alerts, and acknowledges alerts. Global scope only.",
};

export const KIND_LABELS: Record<OrgUnit["kind"], string> = {
  company: "Company",
  department: "Department",
  team: "Team",
};

export interface OrgNode {
  unit: OrgUnit;
  children: OrgNode[];
}

/** Builds the company tree from the flat list. Children are sorted by name. */
export function buildOrgTree(units: OrgUnit[]): OrgNode | undefined {
  const nodes = new Map(units.map((unit) => [unit.id, { unit, children: [] as OrgNode[] }]));
  let root: OrgNode | undefined;
  for (const node of nodes.values()) {
    const parent = node.unit.parentId ? nodes.get(node.unit.parentId) : undefined;
    if (parent) parent.children.push(node);
    else if (node.unit.kind === "company") root = node;
  }
  const sort = (node: OrgNode) => {
    node.children.sort((a, b) => a.unit.name.localeCompare(b.unit.name));
    node.children.forEach(sort);
  };
  if (root) sort(root);
  return root;
}

/** "Company / Department / Team" for a unit. */
export function unitPath(units: OrgUnit[], id: string | null | undefined): string {
  const byId = new Map(units.map((u) => [u.id, u]));
  const names: string[] = [];
  let current = id ? byId.get(id) : undefined;
  while (current) {
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return names.join(" / ");
}

/** Human label for where a binding applies. */
export function scopeLabel(binding: RoleBinding, units: OrgUnit[], projects: Project[]): string {
  if (binding.scopeType === "global") return "Everything";
  if (binding.scopeType === "org_unit") return unitPath(units, binding.orgUnitId) || "Unknown org unit";
  return projects.find((p) => p.id === binding.projectId)?.name ?? "Project you cannot see";
}

export function isPlatformAdmin(bindings: RoleBinding[]): boolean {
  return bindings.some((b) => b.role === "platform_admin" && b.scopeType === "global");
}

/** Platform and security admins manage the AI agent policy. */
export function canManageAgents(bindings: { role: string; scopeType: string }[]): boolean {
  return bindings.some((b) => b.scopeType === "global" && ["platform_admin", "security_admin"].includes(b.role));
}

/** audit.read on the whole company. A viewer bound only on the company unit can still open /audit directly. */
export function canReadAudit(bindings: { role: string; scopeType: string }[]): boolean {
  return bindings.some((b) => b.scopeType === "global" && ["platform_admin", "security_admin", "viewer"].includes(b.role));
}

/** Units whose admins may act inside them: the bound unit and everything below it. */
export function unitsManagedBy(bindings: RoleBinding[], units: OrgUnit[]): Set<string> | "all" {
  if (isPlatformAdmin(bindings)) return "all";
  const roots = bindings.filter((b) => b.role === "org_unit_admin" && b.orgUnitId).map((b) => b.orgUnitId!);
  const result = new Set<string>();
  const walk = (id: string) => {
    if (result.has(id)) return;
    result.add(id);
    for (const child of units.filter((u) => u.parentId === id)) walk(child.id);
  };
  roots.forEach(walk);
  return result;
}

export function costCenterCode(costCenters: CostCenter[], id: string): string {
  return costCenters.find((c) => c.id === id)?.code ?? "";
}

/** A slug suggestion from a display name: "Checkout API" becomes "checkout-api". */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
