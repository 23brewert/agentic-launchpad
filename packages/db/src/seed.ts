import type { Role } from "@launchpad/core";
import type { RbacRepository } from "./rbac-repository.js";
import type { Actor, Repository } from "./repository.js";
import type { GatesRepository } from "./gates-repository.js";
import type { SettingsRepository } from "./settings-repository.js";

const SYSTEM: Actor = { type: "system", id: "demo-seed" };

interface DemoTeam {
  slug: string;
  name: string;
  projects: { slug: string; name: string; repo: string }[];
}

interface DemoDepartment {
  slug: string;
  name: string;
  costCenter: { code: string; name: string };
  teams: DemoTeam[];
}

/** A small example organization. Every name and URL is generic on purpose. */
const DEPARTMENTS: DemoDepartment[] = [
  {
    slug: "engineering",
    name: "Engineering",
    costCenter: { code: "CC-1000", name: "Engineering" },
    teams: [
      {
        slug: "payments",
        name: "Payments",
        projects: [
          { slug: "checkout-api", name: "Checkout API", repo: "https://github.com/example-org/checkout-api" },
          { slug: "payments-ledger", name: "Payments ledger", repo: "https://github.com/example-org/payments-ledger" },
        ],
      },
      {
        slug: "search",
        name: "Search",
        projects: [{ slug: "search-indexer", name: "Search indexer", repo: "https://gitlab.com/example-org/search-indexer" }],
      },
    ],
  },
  {
    slug: "data",
    name: "Data Platform",
    costCenter: { code: "CC-2000", name: "Data Platform" },
    teams: [
      {
        slug: "analytics",
        name: "Analytics",
        projects: [
          { slug: "events-pipeline", name: "Events pipeline", repo: "https://bitbucket.org/example-org/events-pipeline" },
        ],
      },
    ],
  },
  {
    slug: "security",
    name: "Security",
    costCenter: { code: "CC-3000", name: "Security" },
    teams: [{ slug: "appsec", name: "Application Security", projects: [] }],
  },
];

/** Group bindings that show how IdP groups map to roles. */
const GROUP_BINDINGS: { group: string; role: Role; scope: "company" | string }[] = [
  { group: "launchpad-security", role: "security_admin", scope: "global" },
  { group: "launchpad-viewers", role: "viewer", scope: "company" },
  { group: "launchpad-eng-leads", role: "org_unit_admin", scope: "engineering" },
  { group: "launchpad-payments-devs", role: "developer", scope: "payments" },
  { group: "launchpad-payments-approvers", role: "approver", scope: "payments" },
];

/**
 * Fills an empty install with an example organization so the portal has
 * something to show. Does nothing when a company already exists.
 * Returns true when it seeded.
 */
export async function seedDemoData(
  repo: Repository,
  rbac: RbacRepository,
  settings?: SettingsRepository,
  gates?: GatesRepository,
): Promise<boolean> {
  if (await repo.getCompany()) return false;
  const company = await repo.createOrgUnit(SYSTEM, { kind: "company", slug: "example", name: "Example Corp" });
  const unitIds = new Map<string, string>([["company", company.id]]);

  for (const dept of DEPARTMENTS) {
    const unit = await repo.createOrgUnit(SYSTEM, { kind: "department", slug: dept.slug, name: dept.name, parentId: company.id });
    unitIds.set(dept.slug, unit.id);
    await repo.createCostCenter(SYSTEM, { ...dept.costCenter, ownerUnitId: unit.id });
    for (const team of dept.teams) {
      const teamUnit = await repo.createOrgUnit(SYSTEM, { kind: "team", slug: team.slug, name: team.name, parentId: unit.id });
      unitIds.set(team.slug, teamUnit.id);
      for (const project of team.projects) {
        await repo.createProject(SYSTEM, {
          slug: project.slug,
          name: project.name,
          teamId: teamUnit.id,
          costCenter: dept.costCenter.code,
          repoUrl: project.repo,
        });
      }
    }
  }

  for (const binding of GROUP_BINDINGS) {
    await rbac.createBinding(SYSTEM, {
      subjectType: "group",
      subject: binding.group,
      role: binding.role,
      ...(binding.scope === "global"
        ? { scopeType: "global" as const }
        : { scopeType: "org_unit" as const, scopeId: unitIds.get(binding.scope)! }),
    });
  }
  if (settings) {
    await settings.createMirror(SYSTEM, {
      name: "Docker Hub through Artifactory",
      kind: "artifactory",
      endpoint: "registry.example.com/dockerhub",
      upstream: "docker.io",
      note: "Example remote repository. Replace with your own mirror.",
    });
    await settings.createMirror(SYSTEM, {
      name: "GitHub Container Registry cache",
      kind: "pull_through",
      endpoint: "registry.example.com/ghcr",
      upstream: "ghcr.io",
    });
  }
  if (gates) {
    const mirror = settings ? ["registry.example.com/dockerhub"] : [];
    const rules = [
      { repository: "docker.io/library/node", tags: ["24-*", "26-*"], note: "Node.js LTS lines only." },
      { repository: "docker.io/library/python", tags: ["3.13-slim*", "3.14-slim*"] },
      { repository: "docker.io/library/postgres", tags: ["17*", "18*"] },
      { repository: "cgr.dev/chainguard/*", tags: [], note: "Minimal images, any tag." },
    ];
    for (const rule of rules) {
      await gates.createBaseImageRule(SYSTEM, {
        repository: rule.repository,
        tags: rule.tags,
        digests: [],
        mirrors: rule.repository.startsWith("docker.io/") ? mirror : [],
        tiers: [],
        note: rule.note ?? null,
      });
    }
  }
  return true;
}
