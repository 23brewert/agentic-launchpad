import { sourceCheckFromEnv } from "./source/repo-access.js";
import { brandingFromEnv } from "@launchpad/core";
import {
  connect,
  createAgentRequestRepository,
  createAuditRepository,
  createDeploymentRunRepository,
  createAuthRepository,
  createCapacityRepository,
  createClusterRepository,
  createCostRepository,
  createLifecycleRepository,
  createRegistryCredentialRepository,
  createScimRepository,
  createSecretStoreRepository,
  createContextRepository,
  createDeployRepository,
  createGatesRepository,
  createGuardrailsRepository,
  createOAuthRepository,
  createRbacRepository,
  createRepository,
  createSettingsRepository,
  createUpgradePolicyRepository,
  seedDemoData,
} from "@launchpad/db";
import { buildApp } from "./app.js";
import { gitopsFromEnv, catalogImagesFromEnv, signingTrustFromEnv, tlsFromEnv } from "./deploy/config.js";
import { Sealer } from "./auth/crypto.js";
import { OidcProvider } from "./auth/oidc.js";
import { ensureLocalAdmin } from "./auth/plugin.js";
import { startCostCollector } from "./costs/collector.js";
import { startLifecycleSweeper, webhookNotifier } from "./lifecycle/service.js";
import { createSender, fileSecretKeyCheck, fileSecretReader } from "./capacity/channels.js";
import { startAlertEvaluator } from "./capacity/evaluator.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const env = process.env;
const appUrl = required("LAUNCHPAD_APP_URL");
const sealer = new Sealer(required("LAUNCHPAD_SECRET_KEY"));
const { db, close } = await connect(required("DATABASE_URL"));
const authRepo = createAuthRepository(db);
const rbac = createRbacRepository(db);

// OIDC is the primary sign-in: PingOne for businesses, authentik locally, or any OIDC provider.
const oidc = env.OIDC_ISSUER
  ? await OidcProvider.discover({
      issuer: env.OIDC_ISSUER,
      clientId: required("OIDC_CLIENT_ID"),
      ...(env.OIDC_CLIENT_SECRET ? { clientSecret: env.OIDC_CLIENT_SECRET } : {}),
      redirectUri: env.OIDC_REDIRECT_URI ?? new URL("/auth/callback", appUrl).href,
      scopes: env.OIDC_SCOPES ?? "openid profile email",
      groupsClaim: env.OIDC_GROUPS_CLAIM ?? "groups",
      allowInsecure: env.OIDC_ALLOW_INSECURE === "true",
    })
  : undefined;

if (env.OIDC_ALLOW_INSECURE === "true") {
  console.warn("OIDC_ALLOW_INSECURE is set: accepting an http issuer. Local development only.");
}

// The built-in local admin is for first setup and break-glass access. MFA is enforced.
const localLogin = env.LAUNCHPAD_LOCAL_LOGIN !== "false";
if (localLogin && env.LAUNCHPAD_ADMIN_EMAIL && env.LAUNCHPAD_ADMIN_PASSWORD) {
  const admin = await ensureLocalAdmin(authRepo, env.LAUNCHPAD_ADMIN_EMAIL, env.LAUNCHPAD_ADMIN_PASSWORD);
  await rbac.ensureBinding({ subjectType: "user", subject: admin.id, role: "platform_admin" });
}

// Members of this IdP group are platform admins (for example "launchpad-admins").
if (env.LAUNCHPAD_ADMIN_GROUP) {
  await rbac.ensureBinding({ subjectType: "group", subject: env.LAUNCHPAD_ADMIN_GROUP, role: "platform_admin" });
}

const repo = createRepository(db);
const settings = createSettingsRepository(db);
const gates = createGatesRepository(db);
const costs = createCostRepository(db);
const lifecycle = createLifecycleRepository(db);
const gitopsConfig = gitopsFromEnv(env);
const log = (message: string, detail?: unknown) => console.info(JSON.stringify({ msg: message, detail }));
const notify = env.LAUNCHPAD_NOTIFY_WEBHOOK_URL ? webhookNotifier(env.LAUNCHPAD_NOTIFY_WEBHOOK_URL, log) : undefined;
const costCurrency = env.LAUNCHPAD_COST_CURRENCY ?? "USD";
const costShareIdle = env.LAUNCHPAD_COST_SHARE_IDLE === "true";
const clusters = createClusterRepository(db);
const capacity = createCapacityRepository(db);
// Channel URLs and passwords are files in a mounted Secret, never stored in the database.
const channelSecretsDir = env.LAUNCHPAD_CHANNEL_SECRETS_DIR ?? "/etc/launchpad/channels";
const alertSender = createSender(fileSecretReader(channelSecretsDir));

// Example org, projects and group bindings for an empty install. Skipped once a company exists.
if (env.LAUNCHPAD_DEMO_DATA === "true" && (await seedDemoData(repo, rbac, settings, gates))) {
  console.info("LAUNCHPAD_DEMO_DATA is set: added the example organization and projects.");
}

const app = await buildApp({
  logger: true,
  repo,
  rbac,
  clusters,
  capacity,
  alertSender,
  channelSecretKeyExists: fileSecretKeyCheck(channelSecretsDir),
  audit: createAuditRepository(db),
  agentRequests: createAgentRequestRepository(db),
  ...(env.LAUNCHPAD_AGENT_IMAGE_REPOSITORY ? { agentImageRepository: env.LAUNCHPAD_AGENT_IMAGE_REPOSITORY } : {}),
  runs: createDeploymentRunRepository(db),
  guardrails: createGuardrailsRepository(db),
  rateLimitPerMinute: Number(env.LAUNCHPAD_RATE_LIMIT_PER_MINUTE ?? 600),
  deploys: createDeployRepository(db),
  ...gitopsConfig,
  lifecycle,
  ...(notify ? { notify } : {}),
  ...catalogImagesFromEnv(env),
  ...tlsFromEnv(env),
  ...signingTrustFromEnv(env),
  settings,
  gates,
  evidenceMaxAgeHours: Number(env.LAUNCHPAD_GATE_EVIDENCE_MAX_AGE_HOURS ?? 24),
  costs: { repo: costs, currency: costCurrency, shareIdle: costShareIdle },
  upgradePolicies: createUpgradePolicyRepository(db),
  secretStores: createSecretStoreRepository(db),
  registryCredentials: createRegistryCredentialRepository(db),
  scim: createScimRepository(db),
  ...sourceCheckFromEnv(env),
  context: createContextRepository(db),
  ...(env.LAUNCHPAD_ESO_NAMESPACE ? { secretsNamespace: env.LAUNCHPAD_ESO_NAMESPACE } : {}),
  oauthRepo: createOAuthRepository(db),
  oauthMetadataDocuments: env.LAUNCHPAD_OAUTH_METADATA_DOCUMENTS !== "false",
  branding: brandingFromEnv(env),
  ...(env.LAUNCHPAD_TRUST_PROXY ? { trustProxy: parseTrustProxy(env.LAUNCHPAD_TRUST_PROXY) } : {}),
  ...(env.LAUNCHPAD_MCP_URL ? { mcpUrl: env.LAUNCHPAD_MCP_URL } : {}),
  auth: {
    authRepo,
    sealer,
    ...(oidc ? { oidc } : {}),
    localLogin,
    appUrl,
    cookieSecure: env.LAUNCHPAD_COOKIE_SECURE !== "false",
    sessionHours: Number(env.LAUNCHPAD_SESSION_HOURS ?? 12),
    sessionIdleMinutes: Number(env.LAUNCHPAD_SESSION_IDLE_MINUTES ?? 60),
    scimRequired: env.LAUNCHPAD_SCIM_REQUIRED === "true",
  },
});
app.addHook("onClose", close);

// Reads each cluster's OpenCost on an interval; one replica at a time holds the lease. 0 turns it off.
const costMinutes = Number(env.LAUNCHPAD_COST_COLLECT_MINUTES ?? 60);
if (costMinutes > 0) {
  const stopCollector = startCostCollector(costs, {
    intervalMs: costMinutes * 60_000,
    shareIdle: costShareIdle,
    log: (message, detail) => app.log.info({ detail }, message),
  });
  app.addHook("onClose", async () => stopCollector());
}

// Auto-teardown: warns, then hibernates idle or unrenewed environments. 0 turns it off.
const sweepMinutes = Number(env.LAUNCHPAD_LIFECYCLE_SWEEP_MINUTES ?? 60);
const { gitops } = gitopsConfig;
if (sweepMinutes > 0) {
  const stopSweeper = startLifecycleSweeper(
    { lifecycle, settings, ...(gitops ? { gitops } : {}), ...(notify ? { notify } : {}), appUrl },
    { intervalMs: sweepMinutes * 60_000, log: (message, detail) => app.log.info({ detail }, message) },
  );
  app.addHook("onClose", async () => stopSweeper());
}

// Alert evaluation: capacity, agents, components and environments. One replica at a time. 0 turns it off.
const alertSeconds = Number(env.LAUNCHPAD_ALERT_EVALUATE_SECONDS ?? 60);
if (alertSeconds > 0) {
  const stopEvaluator = startAlertEvaluator(
    {
      repo,
      clusters,
      capacity,
      send: alertSender,
      appUrl,
      ...(notify ? { legacyNotify: notify } : {}),
      log: (message, detail) => app.log.info({ detail }, message),
    },
    { intervalMs: Math.max(alertSeconds, 15) * 1000 },
  );
  app.addHook("onClose", async () => stopEvaluator());
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? "0.0.0.0" });

/** "true", a hop count such as "1", or comma-separated addresses and CIDRs. */
function parseTrustProxy(value: string): boolean | number | string {
  if (value === "true" || value === "false") return value === "true";
  return /^\d+$/.test(value) ? Number(value) : value;
}
