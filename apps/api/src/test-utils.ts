import { randomBytes } from "node:crypto";
import { type Connection, createAuthRepository, createRepository } from "@launchpad/db";
import { createTestDatabase } from "@launchpad/db/testing";
import type { FastifyInstance } from "fastify";
import { type AppOptions, buildApp } from "./app.js";
import { Sealer, totp } from "./auth/crypto.js";
import { ensureLocalAdmin } from "./auth/plugin.js";

export const ADMIN_EMAIL = "admin@example.com";
export const ADMIN_PASSWORD = "correct-horse-battery-staple";

export interface TestApp {
  app: FastifyInstance;
  conn: Connection;
  sealer: Sealer;
  close(): Promise<void>;
}

export async function createTestApp(overrides: Partial<AppOptions["auth"]> = {}): Promise<TestApp> {
  const conn = await createTestDatabase();
  const authRepo = createAuthRepository(conn.db);
  const sealer = new Sealer(randomBytes(32).toString("base64"));
  await ensureLocalAdmin(authRepo, ADMIN_EMAIL, ADMIN_PASSWORD);
  const app = await buildApp({
    repo: createRepository(conn.db),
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
