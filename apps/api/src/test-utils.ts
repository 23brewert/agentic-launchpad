import { randomBytes } from "node:crypto";
import {
  type Connection,
  createAgentRequestRepository,
  createAuditRepository,
  createDeploymentRunRepository,
  createAuthRepository,
  createCapacityRepository,
  createClusterRepository,
  createCostRepository,
  createDeployRepository,
  createGatesRepository,
  createGuardrailsRepository,
  createLifecycleRepository,
  createRegistryCredentialRepository,
  createScimRepository,
  createSecretStoreRepository,
  createContextRepository,
  createOAuthRepository,
  createRbacRepository,
  createRepository,
  createSettingsRepository,
  createUpgradePolicyRepository,
} from "@launchpad/db";
import { createTestDatabase } from "@launchpad/db/testing";
import type { FastifyInstance } from "fastify";
import { type AppOptions, buildApp } from "./app.js";
import type { CostOptions } from "./costs/routes.js";
import { randomToken, Sealer, sha256, totp } from "./auth/crypto.js";
import { ensureLocalAdmin } from "./auth/plugin.js";

export const ADMIN_EMAIL = "admin@example.com";
export const ADMIN_PASSWORD = "correct-horse-battery-staple";

export interface TestApp {
  app: FastifyInstance;
  authRepo: ReturnType<typeof createAuthRepository>;
  conn: Connection;
  sealer: Sealer;
  close(): Promise<void>;
}

export async function createTestApp(
  overrides: Partial<AppOptions["auth"]> = {},
  extra: Partial<Omit<AppOptions, "auth">> = {},
  costs: Omit<CostOptions, "repo"> = {},
): Promise<TestApp> {
  const conn = await createTestDatabase();
  const authRepo = createAuthRepository(conn.db);
  const sealer = new Sealer(randomBytes(32).toString("base64"));
  const rbac = createRbacRepository(conn.db);
  const admin = await ensureLocalAdmin(authRepo, ADMIN_EMAIL, ADMIN_PASSWORD);
  await rbac.ensureBinding({ subjectType: "user", subject: admin.id, role: "platform_admin" });
  const app = await buildApp({
    repo: createRepository(conn.db),
    rbac,
    clusters: createClusterRepository(conn.db),
    deploys: createDeployRepository(conn.db),
    settings: createSettingsRepository(conn.db),
    gates: createGatesRepository(conn.db),
    oauthRepo: createOAuthRepository(conn.db),
    upgradePolicies: createUpgradePolicyRepository(conn.db),
    lifecycle: createLifecycleRepository(conn.db),
    secretStores: createSecretStoreRepository(conn.db),
    registryCredentials: createRegistryCredentialRepository(conn.db),
    scim: createScimRepository(conn.db),
    context: createContextRepository(conn.db),
    costs: { repo: createCostRepository(conn.db), currency: "USD", ...costs },
    capacity: createCapacityRepository(conn.db),
    audit: createAuditRepository(conn.db),
    guardrails: createGuardrailsRepository(conn.db),
    agentRequests: createAgentRequestRepository(conn.db),
    runs: createDeploymentRunRepository(conn.db),
    rateLimitPerMinute: 0,
    ...extra,
    auth: {
      authRepo,
      sealer,
      localLogin: true,
      appUrl: "http://localhost:5173",
      cookieSecure: false,
      sessionHours: 1,
      ...overrides,
    },
  });
  return {
    app,
    authRepo,
    conn,
    sealer,
    close: async () => {
      await app.close();
      await conn.close();
    },
  };
}

export function sessionCookie(setCookie: string | string[] | undefined): string {
  const all = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = all.find((c) => c.startsWith("lp_session="));
  if (!match) throw new Error("no session cookie");
  return match.split(";")[0]!;
}

/** Signs in as the local admin, enrolling MFA, and returns the session cookie. */
export async function signInAsAdmin(app: FastifyInstance): Promise<string> {
  const login = await app.inject({
    method: "POST",
    url: "/auth/local/login",
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  const cookie = sessionCookie(login.headers["set-cookie"]);
  const { secret } = login.json() as { secret: string };
  const mfa = await app.inject({
    method: "POST",
    url: "/auth/local/mfa",
    headers: { cookie },
    payload: { code: totp(secret) },
  });
  if (mfa.statusCode !== 200) throw new Error(`MFA failed: ${mfa.body}`);
  return cookie;
}

/** Creates an OIDC-style user with a ready session and returns its cookie and id. */
export async function signInAsOidcUser(
  t: TestApp,
  user: { email: string; groups?: string[] },
): Promise<{ cookie: string; userId: string }> {
  const created = await t.authRepo.upsertOidcUser({
    issuer: "https://idp.example.com",
    subject: user.email,
    email: user.email,
    name: user.email,
    groups: user.groups ?? [],
  });
  const token = randomToken();
  await t.authRepo.createSession({
    tokenHash: sha256(token),
    userId: created.id,
    expiresAt: new Date(Date.now() + 3_600_000),
    mfaVerified: true,
  });
  return { cookie: `lp_session=${token}`, userId: created.id };
}
