import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigserial,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const orgUnitKind = pgEnum("org_unit_kind", ["company", "department", "team"]);
export const environmentTier = pgEnum("environment_tier", ["dev", "test", "stage", "prod"]);
export const actorType = pgEnum("actor_type", ["user", "agent", "service", "system", "anonymous"]);
export const decision = pgEnum("decision", ["allow", "deny"]);

/** Company, departments and teams in one tree. */
export const orgUnits = pgTable(
  "org_units",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parentId: uuid("parent_id").references((): AnyPgColumn => orgUnits.id, { onDelete: "restrict" }),
    kind: orgUnitKind("kind").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("org_units_parent_slug_idx").on(t.parentId, t.slug),
    // Single-org deployment: exactly one company.
    uniqueIndex("org_units_one_company_idx").on(t.kind).where(sql`${t.kind} = 'company'`),
  ],
);

export const costCenters = pgTable("cost_centers", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  ownerUnitId: uuid("owner_unit_id")
    .notNull()
    .references(() => orgUnits.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => orgUnits.id, { onDelete: "restrict" }),
    costCenterId: uuid("cost_center_id")
      .notNull()
      .references(() => costCenters.id, { onDelete: "restrict" }),
    repoUrl: text("repo_url").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("projects_team_idx").on(t.teamId)],
);

export const environments = pgTable(
  "environments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    tier: environmentTier("tier").notNull(),
    namespace: text("namespace").notNull(),
    clusterId: text("cluster_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("environments_project_tier_idx").on(t.projectId, t.tier)],
);

/** Append-only record of every decision, allowed or denied. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorType: actorType("actor_type").notNull(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    decision: decision("decision").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("audit_events_resource_idx").on(t.resourceType, t.resourceId), index("audit_events_at_idx").on(t.at)],
);
