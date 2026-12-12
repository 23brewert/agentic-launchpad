import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  primaryKey,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * A cluster's HTTPS setting for environment ingresses. off serves plain HTTP
 * even when the install has a default issuer; on names a cert-manager issuer.
 */
export type ClusterTlsSettings =
  | { mode: "off" }
  | { mode: "on"; issuer: string; issuerKind: "ClusterIssuer" | "Issuer"; redirect: boolean };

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

/** What Launchpad found when it checked it can reach a project's source repository. */
export interface RepoAccessRecord {
  status: "accessible" | "not_found" | "changed" | "unsupported_host" | "error";
  checkedAt: string;
  message: string;
  /** The forge's id for the repository, so a rename or a new repository under the old name is noticed. */
  repoId?: string;
  fullName?: string;
  visibility?: "public" | "private" | "internal";
  /** How Launchpad looked: its GitHub App or token, or anonymously (public repositories only). */
  via?: "app" | "token" | "anonymous";
}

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
    /** The last source repository access check (see RepoAccess); null until checked. */
    repoAccess: jsonb("repo_access").$type<RepoAccessRecord>(),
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
    /** The company environment this is (for example uat on the stage level). Null means the level's own name. */
    name: text("name"),
    /** Place in the company's list, so several environments on one level keep their order. */
    position: integer("position"),
    namespace: text("namespace").notNull(),
    clusterId: text("cluster_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Estimated monthly cost of what the last deploy asked for (requests and storage). */
    estimatedMonthlyCost: numeric("estimated_monthly_cost", { precision: 14, scale: 2, mode: "number" }),
  },
  (t) => [
    // Several environments may share a level (qa and sit on test); names are unique per project.
    index("environments_project_tier_idx").on(t.projectId, t.tier),
    uniqueIndex("environments_project_name_idx").on(t.projectId, t.name),
  ],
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
    /**
     * Hash chain, set by a database trigger on insert in chain_seq order:
     * hash = sha256 of the previous row's hash and this row's fields. Rows written before the
     * chain existed have none. A trigger also refuses updates and deletes.
     */
    chainSeq: bigint("chain_seq", { mode: "number" }),
    prevHash: text("prev_hash"),
    hash: text("hash"),
  },
  (t) => [
    index("audit_events_resource_idx").on(t.resourceType, t.resourceId),
    index("audit_events_at_idx").on(t.at),
    uniqueIndex("audit_events_chain_seq_idx").on(t.chainSeq),
  ],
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
    /** Created or kept up to date by the IdP over SCIM. */
    scimManaged: boolean("scim_managed").notNull().default(false),
    /** The IdP's own id for the user (SCIM externalId). The first OIDC sign-in links on it or on the email. */
    externalId: text("external_id"),
    /** SCIM userName, usually the email. */
    scimUserName: text("scim_user_name"),
    /** Names of the SCIM groups the user is in; role bindings on a group match these as well as the token's groups claim. */
    scimGroups: jsonb("scim_groups").$type<string[]>().notNull().default([]),
  },
  (t) => [
    uniqueIndex("users_issuer_subject_idx").on(t.issuer, t.subject),
    uniqueIndex("users_scim_user_name_idx").on(t.scimUserName).where(sql`${t.scimUserName} is not null`),
    uniqueIndex("users_local_email_idx").on(t.email).where(sql`${t.source} = 'local'`),
  ],
);

/** Groups the IdP pushes over SCIM. Role bindings name them by displayName. */
export const scimGroups = pgTable("scim_groups", {
  id: uuid("id").primaryKey().defaultRandom(),
  displayName: text("display_name").notNull().unique(),
  externalId: text("external_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const scimGroupMembers = pgTable(
  "scim_group_members",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => scimGroups.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("scim_group_members_user_idx").on(t.userId)],
);

/** Bearer tokens the IdP uses for SCIM. Only a SHA-256 is stored. */
export const scimTokens = pgTable("scim_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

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
    /** Last request on this session, for the idle timeout. Updated at most once a minute. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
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
  "cluster_viewer",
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
/**
 * How Fleet reaches a cluster. central: one Rancher manages many clusters and
 * one root GitRepo applies fleet/gitrepos. standalone: the cluster runs its own
 * Rancher (Fleet calls it local) and applies only fleet/clusters/<name>/gitrepos.
 */
export const clusterFleetMode = pgEnum("cluster_fleet_mode", ["central", "standalone"]);

/** Per-cluster prices, in the company currency: the same shape as the company's estimate rates. */
export interface ClusterCostRates {
  cpuCoreHour: number;
  memoryGiBHour: number;
  storageGiBMonth: number;
}

export const clusters = pgTable("clusters", {
  /** Unique name in Launchpad, for example rke2-dev. Environments refer to it. */
  name: text("name").primaryKey(),
  baseDomain: text("base_domain").notNull(),
  ingressClassName: text("ingress_class_name"),
  tokenHash: text("token_hash").notNull().unique(),
  agentVersion: text("agent_version"),
  lastReportAt: timestamp("last_report_at", { withTimezone: true }),
  /** OpenCost API base URL the cost collector queries, for example http://opencost.opencost.svc:9003. */
  opencostUrl: text("opencost_url"),
  fleetMode: clusterFleetMode("fleet_mode").notNull().default("central"),
  /** Fleet's name for the cluster. Defaults to the Launchpad name (central) or local (standalone). */
  fleetClusterName: text("fleet_cluster_name"),
  /** Fleet workspace for its GitRepos. Defaults to the install setting (central) or fleet-local (standalone). */
  fleetWorkspace: text("fleet_workspace"),
  /** Secret in that workspace with Git read credentials. Defaults to the install setting. */
  fleetClientSecretName: text("fleet_client_secret_name"),
  /** Namespaces of the ingress controller(s), let through each environment's network policy. Null: kube-system. */
  ingressNamespaces: jsonb("ingress_namespaces").$type<string[]>(),
  /** Namespaces of Prometheus or other scrapers, let in to every pod for metrics. Null: none. */
  monitoringNamespaces: jsonb("monitoring_namespaces").$type<string[]>(),
  /** Whether apps may expose TCP and UDP ports through LoadBalancer Services (services[].ports[].public). */
  loadBalancers: boolean("load_balancers").notNull().default(false),
  /** HTTPS for environment ingresses on this cluster. Null: the install default (LAUNCHPAD_TLS_CLUSTER_ISSUER). */
  tls: jsonb("tls").$type<ClusterTlsSettings>(),
  /** Prices on this cluster for estimates and cost-aware placement. Null: the company's estimate rates. */
  costRates: jsonb("cost_rates").$type<ClusterCostRates>(),
  /** What the cluster offers for placement rules, such as region-eu, gpu or pci. Null: none. */
  traits: jsonb("traits").$type<string[]>(),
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
// ------------------------------------------------------------------- gates

export const thresholdScope = pgEnum("threshold_scope", ["company", "team", "project"]);

/** One threshold layer per company, team or project (see mergeThresholds). */
export const thresholdLayers = pgTable(
  "threshold_layers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: thresholdScope("scope").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    layer: jsonb("layer").$type<Record<string, { value: number; direction: "min" | "max"; overridable: boolean }>>().notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("threshold_layers_unit_idx").on(t.orgUnitId).where(sql`${t.orgUnitId} is not null`),
    uniqueIndex("threshold_layers_project_idx").on(t.projectId).where(sql`${t.projectId} is not null`),
    check(
      "threshold_layers_scope_check",
      sql`(${t.scope} = 'project') = (${t.projectId} is not null) and (${t.orgUnitId} is null) = (${t.projectId} is not null)`,
    ),
  ],
);

/** Admin allowlist of base images and versions apps may build on. */
export const baseImageRules = pgTable("base_image_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  repository: text("repository").notNull(),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  digests: jsonb("digests").$type<string[]>().notNull().default([]),
  mirrors: jsonb("mirrors").$type<string[]>().notNull().default([]),
  tiers: jsonb("tiers").$type<("dev" | "test" | "stage" | "prod")[]>().notNull().default([]),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  note: text("note"),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** An image digest registered for a project. Tags are kept for display only. */
export const images = pgTable(
  "images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ref: text("ref").notNull(),
    digest: text("digest").notNull(),
    registeredBy: text("registered_by").notNull(),
    /** Latest evidence the verifier collected (ImageEvidence). */
    evidence: jsonb("evidence").$type<Record<string, unknown>>(),
    evidenceAt: timestamp("evidence_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("images_project_digest_idx").on(t.projectId, t.digest)],
);

export const evaluationStatus = pgEnum("evaluation_status", ["pending", "running", "completed", "error"]);
export const gateVerdict = pgEnum("gate_verdict", ["pass", "fail"]);

/** A gate evaluation of one image for one tier; the queue the worker drains. */
export const imageEvaluations = pgTable(
  "image_evaluations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    imageId: uuid("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    tier: environmentTier("tier").notNull(),
    /** The environment evaluated for. Null on rows from before names: the level's own environment. */
    environment: text("environment"),
    status: evaluationStatus("status").notNull().default("pending"),
    verdict: gateVerdict("verdict"),
    checks: jsonb("checks").$type<unknown[]>().notNull().default([]),
    blocking: jsonb("blocking").$type<string[]>().notNull().default([]),
    /** Effective thresholds used, kept so a result can be explained later. */
    thresholds: jsonb("thresholds").$type<Record<string, unknown>>().notNull().default({}),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("image_evaluations_image_idx").on(t.imageId, t.tier),
    index("image_evaluations_pending_idx").on(t.requestedAt).where(sql`${t.status} = 'pending'`),
  ],
);

export const waiverStatus = pgEnum("waiver_status", ["requested", "approved", "rejected", "revoked"]);

/** A time-boxed exception for one failing check. */
export const waivers = pgTable(
  "waivers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    checkId: text("check_id").notNull(),
    imageDigest: text("image_digest"),
    tiers: jsonb("tiers").$type<("dev" | "test" | "stage" | "prod")[]>().notNull(),
    reason: text("reason").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    status: waiverStatus("status").notNull().default("requested"),
    requestedBy: text("requested_by").notNull(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("waivers_project_idx").on(t.projectId, t.status)],
);

export const promotionOutcome = pgEnum("promotion_outcome", ["admitted", "blocked"]);

/** Every attempt to move an image into a tier, admitted or blocked. */
export const promotions = pgTable(
  "promotions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    imageId: uuid("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    fromTier: environmentTier("from_tier"),
    toTier: environmentTier("to_tier").notNull(),
    /** Environment names. Null on rows from before names: the level's own environment. */
    fromEnvironment: text("from_environment"),
    toEnvironment: text("to_environment"),
    outcome: promotionOutcome("outcome").notNull(),
    blocking: jsonb("blocking").$type<string[]>().notNull().default([]),
    checks: jsonb("checks").$type<unknown[]>().notNull().default([]),
    actor: text("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("promotions_image_idx").on(t.imageId, t.toTier)],
);

/** Org-wide settings edited in the portal, one JSON document per key (branding, upgrade_policy). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const mirrorKind = pgEnum("mirror_kind", ["artifactory", "harbor", "pull_through", "other"]);

/** Registry mirrors that builds and cluster nodes pull through. */
export const registryMirrors = pgTable("registry_mirrors", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  kind: mirrorKind("kind").notNull(),
  endpoint: text("endpoint").notNull().unique(),
  upstream: text("upstream").notNull(),
  note: text("note"),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ------------------------------------------------------------------- costs

/**
 * Daily cost of one project environment on one cluster, from OpenCost. The
 * collector rewrites a day until it is complete, so rows are upserted.
 */
export const costDaily = pgTable(
  "cost_daily",
  {
    day: date("day", { mode: "string" }).notNull(),
    clusterName: text("cluster_name")
      .notNull()
      .references(() => clusters.name, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    tier: environmentTier("tier").notNull(),
    namespace: text("namespace").notNull(),
    cpuCost: doublePrecision("cpu_cost").notNull().default(0),
    ramCost: doublePrecision("ram_cost").notNull().default(0),
    gpuCost: doublePrecision("gpu_cost").notNull().default(0),
    pvCost: doublePrecision("pv_cost").notNull().default(0),
    networkCost: doublePrecision("network_cost").notNull().default(0),
    otherCost: doublePrecision("other_cost").notNull().default(0),
    totalCost: doublePrecision("total_cost").notNull(),
    collectedAt: timestamp("collected_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("cost_daily_key_idx").on(t.day, t.clusterName, t.projectId, t.tier),
    index("cost_daily_project_idx").on(t.projectId, t.day),
  ],
);

export const budgetScope = pgEnum("budget_scope", ["org_unit", "cost_center", "project"]);

/** A monthly budget on one org unit, cost center or project. */
export const budgets = pgTable(
  "budgets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scopeType: budgetScope("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    costCenterId: uuid("cost_center_id").references(() => costCenters.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    amount: numeric("amount", { precision: 14, scale: 2, mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    /** Alert thresholds in percent, ascending. */
    thresholds: jsonb("thresholds").$type<number[]>().notNull().default([80, 100]),
    /** Refuse deploys that would push the month's projected spend over the amount. */
    hardCap: boolean("hard_cap").notNull().default(false),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("budgets_unit_idx").on(t.orgUnitId).where(sql`${t.orgUnitId} is not null`),
    uniqueIndex("budgets_cost_center_idx").on(t.costCenterId).where(sql`${t.costCenterId} is not null`),
    uniqueIndex("budgets_project_idx").on(t.projectId).where(sql`${t.projectId} is not null`),
    check(
      "budgets_scope_check",
      sql`(${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.costCenterId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'cost_center' and ${t.costCenterId} is not null and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null and ${t.costCenterId} is null)`,
    ),
  ],
);

// ---------------------------------------------------------- upgrade policy

/**
 * Team and project overrides of the company upgrade policy (the company policy
 * is the settings row upgrade_policy). See mergeUpgradePolicy in @launchpad/core.
 */
export const upgradePolicyLayers = pgTable(
  "upgrade_policy_layers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    layer: jsonb("layer").$type<{ values: Record<string, unknown>; overridable: string[] }>().notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("upgrade_policy_layers_unit_idx").on(t.orgUnitId).where(sql`${t.orgUnitId} is not null`),
    uniqueIndex("upgrade_policy_layers_project_idx").on(t.projectId).where(sql`${t.projectId} is not null`),
    check("upgrade_policy_layers_target_check", sql`(${t.orgUnitId} is null) <> (${t.projectId} is null)`),
  ],
);

// ---------------------------------------------------------- auto-teardown

/** A project maintainer confirming the project is still in use (see LifecyclePolicy.renewal). */
export const projectRenewals = pgTable(
  "project_renewals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    renewedBy: text("renewed_by").notNull(),
    note: text("note"),
    renewedAt: timestamp("renewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("project_renewals_project_idx").on(t.projectId, t.renewedAt)],
);

export const lifecycleState = pgEnum("lifecycle_state", ["active", "warning", "hibernated"]);

/**
 * Auto-teardown state of one environment. lastFiles holds the GitOps files of
 * the last deploy, so a hibernated environment can be woken with exactly what
 * was running.
 */
export const environmentLifecycle = pgTable("environment_lifecycle", {
  environmentId: uuid("environment_id")
    .primaryKey()
    .references(() => environments.id, { onDelete: "cascade" }),
  state: lifecycleState("state").notNull().default("active"),
  lastFiles: jsonb("last_files").$type<Record<string, string>>(),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
  /** Due date the last warning was sent for, so each due date warns once. */
  warnedFor: timestamp("warned_for", { withTimezone: true }),
  hibernatedAt: timestamp("hibernated_at", { withTimezone: true }),
  reason: text("reason"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------- secret stores

/**
 * A secret manager connected through the External Secrets Operator, usable by
 * every project under its scope. Holds only non-secret settings: credentials
 * stay in a Kubernetes Secret in the operator namespace. See SecretStoreInput
 * in @launchpad/core.
 */
export const secretStores = pgTable(
  "secret_stores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    description: text("description").notNull().default(""),
    provider: text("provider").notNull(),
    config: jsonb("config").$type<Record<string, string>>().notNull().default({}),
    auth: jsonb("auth").$type<{ method: string; secretName?: string; serviceAccount?: string; params: Record<string, string> }>().notNull(),
    keyPrefix: text("key_prefix"),
    tiers: jsonb("tiers").$type<string[]>().notNull(),
    refreshInterval: text("refresh_interval").notNull().default("1h"),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "secret_stores_scope_check",
      sql`(${t.scopeType} = 'global' and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null)`,
    ),
  ],
);

// ------------------------------------------------- capacity and alerting

/** The last capacity section and component health each cluster reported. */
export const clusterCapacity = pgTable("cluster_capacity", {
  clusterName: text("cluster_name")
    .primaryKey()
    .references(() => clusters.name, { onDelete: "cascade" }),
  /** ClusterCapacity from @launchpad/deploy. */
  capacity: jsonb("capacity").$type<Record<string, unknown>>(),
  capacityObservedAt: timestamp("capacity_observed_at", { withTimezone: true }),
  /** ClusterComponents from @launchpad/deploy. */
  components: jsonb("components").$type<Record<string, unknown>>(),
  componentsObservedAt: timestamp("components_observed_at", { withTimezone: true }),
  /** When each component was first seen not ready, by name; cleared when it recovers. */
  notReadySince: jsonb("not_ready_since").$type<Record<string, string>>().notNull().default({}),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Downsampled capacity per cluster and subject (cluster, pool:<name>,
 * storage:<class>) and resource: hourly rows for 30 days, daily for 400.
 * Values are the peak within the bucket.
 */
export const clusterCapacitySamples = pgTable(
  "cluster_capacity_samples",
  {
    clusterName: text("cluster_name")
      .notNull()
      .references(() => clusters.name, { onDelete: "cascade" }),
    bucket: text("bucket").$type<"hour" | "day">().notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    subject: text("subject").notNull(),
    resource: text("resource").notNull(),
    allocatable: doublePrecision("allocatable").notNull(),
    requested: doublePrecision("requested").notNull(),
    used: doublePrecision("used"),
  },
  (t) => [
    uniqueIndex("cluster_capacity_samples_key").on(t.clusterName, t.bucket, t.at, t.subject, t.resource),
    index("cluster_capacity_samples_at_idx").on(t.bucket, t.at),
  ],
);

export const alertLayerScope = pgEnum("alert_layer_scope", ["company", "cluster", "org_unit", "project"]);

/** Alert thresholds per level (see mergeAlertThresholds in @launchpad/core). */
export const alertThresholdLayers = pgTable(
  "alert_threshold_layers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: alertLayerScope("scope").notNull(),
    clusterName: text("cluster_name").references(() => clusters.name, { onDelete: "cascade" }),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    layer: jsonb("layer").$type<Record<string, unknown>>().notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("alert_threshold_layers_scope_key").on(t.scope, t.clusterName, t.orgUnitId, t.projectId),
    check(
      "alert_threshold_layers_scope_check",
      sql`(${t.scope} = 'company' and ${t.clusterName} is null and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scope} = 'cluster' and ${t.clusterName} is not null and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scope} = 'org_unit' and ${t.orgUnitId} is not null and ${t.clusterName} is null and ${t.projectId} is null)
        or (${t.scope} = 'project' and ${t.projectId} is not null and ${t.clusterName} is null and ${t.orgUnitId} is null)`,
    ),
  ],
);

/**
 * Where alerts are delivered. config holds only non-secret settings; a
 * secret (webhook URL, bot token, SMTP password) is named by secretKey, a key
 * of the channel-secrets Secret mounted into the API.
 */
export const notificationChannels = pgTable(
  "notification_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    kind: text("kind").$type<"webhook" | "slack" | "teams" | "email" | "alertmanager">().notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    secretKey: text("secret_key"),
    enabled: integer("enabled").notNull().default(1),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("notification_channels_name_unique").on(t.name),
    check(
      "notification_channels_scope_check",
      sql`(${t.scopeType} = 'global' and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null)`,
    ),
  ],
);

/** Which channels receive which categories and severities for a scope. */
export const alertRoutes = pgTable(
  "alert_routes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** Empty means every category. */
    categories: jsonb("categories").$type<string[]>().notNull().default([]),
    minSeverity: text("min_severity").$type<"warning" | "critical">().notNull().default("warning"),
    /** Re-notify a still-firing alert after this many minutes; null uses 240 for critical, 1440 for warning. */
    renotifyMinutes: integer("renotify_minutes"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("alert_routes_scope_idx").on(t.scopeType, t.orgUnitId, t.projectId)],
);

export const alertState = pgEnum("alert_state", ["pending", "firing", "acknowledged", "resolved"]);

/** One row per alert fingerprint (rule, cluster, subject); repeats update it. */
export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fingerprint: text("fingerprint").notNull(),
    metric: text("metric").notNull(),
    category: text("category").notNull(),
    severity: text("severity").$type<"info" | "warning" | "critical">().notNull(),
    state: alertState("state").notNull(),
    clusterName: text("cluster_name").references(() => clusters.name, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    namespace: text("namespace"),
    subject: text("subject").notNull(),
    value: doublePrecision("value").notNull(),
    threshold: doublePrecision("threshold"),
    message: text("message").notNull(),
    action: text("action"),
    pendingSince: timestamp("pending_since", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the value first came back clear of the threshold, for hysteresis. */
    clearSince: timestamp("clear_since", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    acknowledgedBy: text("acknowledged_by"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    notifiedSeverity: text("notified_severity"),
  },
  (t) => [
    index("alerts_fingerprint_idx").on(t.fingerprint, t.state),
    index("alerts_state_idx").on(t.state, t.lastSeenAt),
    index("alerts_cluster_idx").on(t.clusterName),
  ],
);

/** A time-boxed mute, matched by fingerprint, or by cluster and metric. */
export const alertSilences = pgTable("alert_silences", {
  id: uuid("id").primaryKey().defaultRandom(),
  fingerprint: text("fingerprint"),
  clusterName: text("cluster_name"),
  metric: text("metric"),
  reason: text("reason").notNull(),
  createdBy: text("created_by").notNull(),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull().defaultNow(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
});

/** Soft reservations: a placement counts against headroom for 15 minutes until reports catch up. */
export const placementReservations = pgTable(
  "placement_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterName: text("cluster_name")
      .notNull()
      .references(() => clusters.name, { onDelete: "cascade" }),
    environmentId: uuid("environment_id").references(() => environments.id, { onDelete: "cascade" }),
    resources: jsonb("resources").$type<{ resources: Record<string, number>; storage: Record<string, number> }>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("placement_reservations_cluster_idx").on(t.clusterName, t.expiresAt)],
);

/**
 * An environment's launchpad.yaml inputs. A deploy that needs one records it
 * here without a value; a person then sets the value. Never set by agents.
 */
export const environmentInputs = pgTable(
  "environment_inputs",
  {
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    example: text("example"),
    /** Null until a person sets it. */
    value: text("value"),
    setBy: text("set_by"),
    setAt: timestamp("set_at", { withTimezone: true }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.environmentId, t.name] })],
);

export const agentApprovalState = pgEnum("agent_approval_state", ["pending", "approved", "rejected", "expired", "executed", "failed"]);

/**
 * Actions an agent asked for that need a person first, such as a prod
 * deploy. The person who approves runs the action under their own name.
 */
export const agentApprovals = pgTable(
  "agent_approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    action: text("action").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    tier: environmentTier("tier").notNull(),
    /** Who the agent acts for (user id) and which OAuth client it is. */
    requestedBy: text("requested_by").notNull(),
    clientId: text("client_id"),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    summary: text("summary").notNull(),
    state: agentApprovalState("state").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reason: text("reason"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("agent_approvals_state_idx").on(t.state, t.createdAt), index("agent_approvals_project_idx").on(t.projectId)],
);

export const agentRequestState = pgEnum("agent_request_state", ["verifying", "pending", "claimed", "done", "failed"]);

/**
 * Work the control plane asks a cluster agent to do, such as reading pod
 * logs. Agents only call out, so they fetch these with a long poll and post
 * the result back. Rows are short-lived: results are cleared once read.
 */
export const agentRequests = pgTable(
  "agent_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterName: text("cluster_name")
      .notNull()
      .references(() => clusters.name, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    state: agentRequestState("state").notNull().default("pending"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    requestedBy: text("requested_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("agent_requests_cluster_state_idx").on(t.clusterName, t.state, t.createdAt)],
);

export const deploymentRunState = pgEnum("deployment_run_state", [
  "running",
  "waiting_approval",
  "rolling_out",
  "succeeded",
  "failed",
  "aborted",
  "superseded",
]);

/** One step of a deployment run, as the portal and get_deployment show it. */
export interface DeploymentStep {
  name: string;
  state: "pending" | "running" | "done" | "failed" | "skipped";
  startedAt?: string;
  finishedAt?: string;
  message?: string;
}

/**
 * Every deploy, from the request to the rollout on the cluster: who asked,
 * each step with its time and outcome, the images and the GitOps commit.
 * The spec is kept (launchpad.yaml never holds secret values) so a run can be
 * retried or rolled back to.
 */
export const deploymentRuns = pgTable(
  "deployment_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    environmentId: uuid("environment_id").references(() => environments.id, { onDelete: "set null" }),
    environment: text("environment").notNull(),
    tier: environmentTier("tier").notNull(),
    clusterName: text("cluster_name"),
    namespace: text("namespace"),
    state: deploymentRunState("state").notNull().default("running"),
    steps: jsonb("steps").$type<DeploymentStep[]>().notNull().default([]),
    requestedBy: text("requested_by").notNull(),
    actorType: actorType("actor_type").notNull(),
    approvalId: uuid("approval_id"),
    /** The run this one rolls back to or retries. */
    sourceRunId: uuid("source_run_id"),
    kind: text("kind").notNull().default("deploy"),
    spec: text("spec"),
    images: jsonb("images").$type<Record<string, string>>(),
    commitSha: text("commit_sha"),
    commitChanged: boolean("commit_changed"),
    error: text("error"),
    finishedBy: text("finished_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("deployment_runs_state_idx").on(t.state, t.createdAt),
    index("deployment_runs_project_idx").on(t.projectId, t.createdAt),
    index("deployment_runs_environment_idx").on(t.environmentId, t.createdAt),
  ],
);

// ------------------------------------------------------- company context

/**
 * Documents admins write for agents: design guidelines, security rules,
 * language and style. Scoped like secret stores; every save adds a version.
 */
export const contextDocuments = pgTable(
  "context_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    priority: text("priority").notNull().default("reference"),
    summary: text("summary").notNull(),
    body: text("body").notNull(),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "context_documents_scope_check",
      sql`(${t.scopeType} = 'global' and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null)`,
    ),
    uniqueIndex("context_documents_global_slug_idx").on(t.slug).where(sql`${t.scopeType} = 'global'`),
    uniqueIndex("context_documents_unit_slug_idx").on(t.orgUnitId, t.slug).where(sql`${t.orgUnitId} is not null`),
    uniqueIndex("context_documents_project_slug_idx").on(t.projectId, t.slug).where(sql`${t.projectId} is not null`),
  ],
);

/** Every saved version of a context document, newest has the highest number. */
export const contextDocumentVersions = pgTable(
  "context_document_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => contextDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    priority: text("priority").notNull(),
    summary: text("summary").notNull(),
    body: text("body").notNull(),
    changeNote: text("change_note"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("context_document_versions_doc_idx").on(t.documentId, t.version)],
);

// ---------------------------------------------------------- registry credentials

/**
 * Where the username and token for a private registry live in a secret store.
 * Environments sync them into a dockerconfigjson Secret used to pull images.
 */
export const registryCredentials = pgTable(
  "registry_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    description: text("description").notNull().default(""),
    registry: text("registry").notNull(),
    store: text("store").notNull(),
    key: text("key").notNull(),
    usernameProperty: text("username_property").notNull().default("username"),
    passwordProperty: text("password_property").notNull().default("password"),
    tiers: jsonb("tiers").$type<string[]>().notNull(),
    scopeType: scopeType("scope_type").notNull(),
    orgUnitId: uuid("org_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "registry_credentials_scope_check",
      sql`(${t.scopeType} = 'global' and ${t.orgUnitId} is null and ${t.projectId} is null)
        or (${t.scopeType} = 'org_unit' and ${t.orgUnitId} is not null and ${t.projectId} is null)
        or (${t.scopeType} = 'project' and ${t.projectId} is not null and ${t.orgUnitId} is null)`,
    ),
  ],
);
