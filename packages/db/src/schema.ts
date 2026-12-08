import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigserial,
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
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

export const userSource = pgEnum("user_source", ["oidc", "local"]);

/** People who sign in. OIDC users are keyed by issuer + subject. */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: userSource("source").notNull(),
    issuer: text("issuer"),
    subject: text("subject"),
    email: text("email").notNull(),
    name: text("name").notNull(),
    groups: jsonb("groups").$type<string[]>().notNull().default([]),
    passwordHash: text("password_hash"),
    // AES-256-GCM encrypted with LAUNCHPAD_SECRET_KEY; never stored in clear.
    totpSecret: text("totp_secret"),
    totpConfirmedAt: timestamp("totp_confirmed_at", { withTimezone: true }),
    disabled: timestamp("disabled_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_issuer_subject_idx").on(t.issuer, t.subject),
    uniqueIndex("users_local_email_idx").on(t.email).where(sql`${t.source} = 'local'`),
  ],
);

/** Server-side sessions. Only a SHA-256 of the cookie token is stored. */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mfaVerified: timestamp("mfa_verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const oauthClientSource = pgEnum("oauth_client_source", ["metadata_document", "dynamic"]);
export const oauthTokenKind = pgEnum("oauth_token_kind", ["access", "refresh"]);

/**
 * Agents (MCP clients) known to the built-in OAuth server. Clients either
 * identify with an https URL to their metadata document, or register
 * dynamically. All are public clients that prove possession with PKCE.
 */
export const oauthClients = pgTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientName: text("client_name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  source: oauthClientSource("source").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One user's consent for one agent. Revoking it kills every token it issued. */
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    resource: text("resource").notNull(),
    scope: text("scope").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("oauth_grants_user_idx").on(t.userId)],
);

/** Single-use authorization codes, stored as SHA-256. */
export const oauthCodes = pgTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  grantId: uuid("grant_id")
    .notNull()
    .references(() => oauthGrants.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/** Access and refresh tokens, stored as SHA-256. Refresh tokens rotate on use. */
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    kind: oauthTokenKind("kind").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("oauth_tokens_grant_idx").on(t.grantId)],
);

export const subjectType = pgEnum("subject_type", ["user", "group"]);
export const scopeType = pgEnum("scope_type", ["global", "org_unit", "project"]);
export const role = pgEnum("role", [
  "platform_admin",
  "security_admin",
  "org_unit_admin",
  "project_maintainer",
  "developer",
  "approver",
  "viewer",
]);

/** A role granted to a user or an IdP group at a scope, inherited downward. */
export const roleBindings = pgTable(
  "role_bindings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subjectType: subjectType("subject_type").notNull(),
    subject: text("subject").notNull(),
    role: role("role").notNull(),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("role_bindings_subject_idx").on(t.subjectType, t.subject),
    unique("role_bindings_unique")
      .on(t.subjectType, t.subject, t.role, t.scopeType, t.orgUnitId, t.projectId)
      .nullsNotDistinct(),
    check(
      "role_bindings_scope_check",
      sql`(${t.scopeType} = 'global' and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null)`,
    ),
  ],
);

/**
 * Kubernetes clusters that run project environments. Each runs the cluster
 * agent, which authenticates with a token whose SHA-256 is stored here.
 */
export const clusters = pgTable("clusters", {
  /** Name in Launchpad and Fleet, for example rke2-dev. Environments refer to it. */
  name: text("name").primaryKey(),
  baseDomain: text("base_domain").notNull(),
  ingressClassName: text("ingress_class_name"),
  tokenHash: text("token_hash").notNull().unique(),
  agentVersion: text("agent_version"),
  lastReportAt: timestamp("last_report_at", { withTimezone: true }),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const environmentPhase = pgEnum("environment_phase", ["ready", "progressing", "degraded"]);

/** The latest status the cluster agent reported for each environment. */
export const environmentStatus = pgTable("environment_status", {
  environmentId: uuid("environment_id")
    .primaryKey()
    .references(() => environments.id, { onDelete: "cascade" }),
  clusterName: text("cluster_name")
    .notNull()
    .references(() => clusters.name, { onDelete: "cascade" }),
  phase: environmentPhase("phase").notNull(),
  /** EnvironmentStatus from @launchpad/deploy, as the agent sent it. */
  report: jsonb("report").$type<Record<string, unknown>>().notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});
