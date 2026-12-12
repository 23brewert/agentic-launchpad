import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { hash, verify } from "@node-rs/argon2";
import type { AuthRepository, OAuthRepository, User } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { newTotpSecret, randomToken, type Sealer, sha256, verifyTotp } from "./crypto.js";
import type { LoginTransaction, OidcProvider } from "./oidc.js";

export interface Principal {
  userId: string;
  email: string;
  name: string;
  groups: string[];
  source: User["source"];
  /** How the request authenticated: a browser session, or an agent's OAuth access token. */
  via: "session" | "agent";
  /** The OAuth client acting for the user, when via is "agent". */
  clientId?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export interface AuthOptions {
  authRepo: AuthRepository;
  oauthRepo: OAuthRepository;
  /** Canonical MCP server URL; agent tokens must have been issued for it. */
  mcpResource: string;
  sealer: Sealer;
  oidc?: OidcProvider;
  localLogin: boolean;
  appUrl: string;
  cookieSecure: boolean;
  sessionHours: number;
  /** Sign a browser session out after this many minutes without a request. 0 turns it off. Default 60. */
  sessionIdleMinutes?: number;
  /** Refuse OIDC sign-in to people the IdP has not provisioned over SCIM. */
  scimRequired?: boolean;
  /** Paths under /api that stay public (exact match). */
  publicPaths: string[];
  /** Paths under /api that skip session auth because the route checks its own credential. */
  publicPatterns?: RegExp[];
}

const SESSION_COOKIE = "lp_session";
const LOGIN_COOKIE = "lp_login";
const ISSUER_LABEL = "Agentic Launchpad";

// Verifying against a fixed hash keeps unknown-user logins as slow as real ones.
const DUMMY_HASH = await hash(randomToken());

const LocalLogin = z.object({ email: z.string().email(), password: z.string().min(1).max(1024) });
const MfaCode = z.object({ code: z.string().regex(/^\d{6}$/) });

export async function hashPassword(password: string): Promise<string> {
  return hash(password);
}

/** Creates the built-in local admin on first start if it does not exist yet. */
export async function ensureLocalAdmin(repo: AuthRepository, email: string, password: string): Promise<User> {
  if (password.length < 14) throw new Error("LAUNCHPAD_ADMIN_PASSWORD must be at least 14 characters");
  const existing = await repo.findLocalUser(email);
  if (existing) return existing;
  return repo.createLocalUser({ email, name: "Local admin", passwordHash: await hashPassword(password) });
}

function safeReturnTo(value: unknown): string {
  // Only same-site relative paths, never protocol-relative or absolute URLs.
  return typeof value === "string" && /^\/(?!\/)[\w\-./?=&%]*$/.test(value) ? value : "/";
}

export async function registerAuth(app: FastifyInstance, options: AuthOptions): Promise<void> {
  const { authRepo, sealer } = options;
  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  const cookieBase = { path: "/", httpOnly: true, secure: options.cookieSecure, sameSite: "lax" as const };

  async function startSession(reply: FastifyReply, userId: string, mfaVerified: boolean) {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + options.sessionHours * 3_600_000);
    await authRepo.createSession({ tokenHash: sha256(token), userId, expiresAt, mfaVerified });
    void reply.setCookie(SESSION_COOKIE, token, { ...cookieBase, expires: expiresAt });
  }

  async function loadSession(request: FastifyRequest) {
    const token = request.cookies[SESSION_COOKIE];
    if (!token) return undefined;
    return authRepo.findSession(sha256(token));
  }

  // Agents call with OAuth access tokens from the built-in authorization server.
  // The MCP server forwards them here; both are the same protected resource.
  async function principalFromToken(request: FastifyRequest): Promise<Principal | undefined | "invalid"> {
    const header = request.headers.authorization;
    if (!header) return undefined;
    const match = /^Bearer (lp_at_[\w-]{20,})$/.exec(header);
    if (!match) return "invalid";
    const found = await options.oauthRepo.findAccessToken(sha256(match[1]!));
    if (!found || found.grant.resource !== options.mcpResource) return "invalid";
    return {
      userId: found.user.id,
      email: found.user.email,
      name: found.user.name,
      groups: [...new Set([...found.user.groups, ...found.user.scimGroups])],
      source: found.user.source,
      via: "agent",
      clientId: found.grant.clientId,
    };
  }

  // Every /api route needs a fully signed-in user or a valid agent access
  // token, unless listed as public. A bad token never falls back to the cookie.
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (!path.startsWith("/api/") || options.publicPaths.includes(path)) return;
    if (options.publicPatterns?.some((pattern) => pattern.test(path))) return;
    const fromToken = await principalFromToken(request);
    if (fromToken === "invalid") {
      return reply.code(401).header("www-authenticate", 'Bearer error="invalid_token"').send({ error: "invalid_token" });
    }
    if (fromToken) {
      request.principal = fromToken;
      return;
    }
    const found = await loadSession(request);
    const complete = found && (found.user.source === "oidc" || found.session.mfaVerified);
    if (!found || !complete) {
      return reply.code(401).send({ error: "unauthenticated" });
    }
    const idleMs = (options.sessionIdleMinutes ?? 60) * 60_000;
    const lastSeen = (found.session.lastSeenAt ?? found.session.createdAt).getTime();
    const now = Date.now();
    if (idleMs > 0 && now - lastSeen > idleMs) {
      await authRepo.revokeSession(found.session.tokenHash);
      void reply.clearCookie(SESSION_COOKIE, cookieBase);
      return reply.code(401).send({ error: "session_idle", message: "signed out after a period without activity" });
    }
    if (now - lastSeen > 60_000) await authRepo.touchSession(found.session.tokenHash, new Date(now));
    request.principal = {
      userId: found.user.id,
      email: found.user.email,
      name: found.user.name,
      groups: [...new Set([...found.user.groups, ...found.user.scimGroups])],
      source: found.user.source,
      via: "session",
    };
  });

  app.get("/auth/providers", async () => ({ oidc: Boolean(options.oidc), local: options.localLogin }));

  if (options.oidc) {
    const oidc = options.oidc;

    app.get<{ Querystring: { returnTo?: string } }>("/auth/login", async (request, reply) => {
      const { url, transaction } = await oidc.start(safeReturnTo(request.query.returnTo));
      void reply.setCookie(LOGIN_COOKIE, sealer.seal(JSON.stringify(transaction)), {
        ...cookieBase,
        path: "/auth",
        maxAge: 600,
      });
      return reply.redirect(url);
    });

    app.get("/auth/callback", async (request, reply) => {
      const sealed = request.cookies[LOGIN_COOKIE];
      const opened = sealed ? sealer.open(sealed) : undefined;
      void reply.clearCookie(LOGIN_COOKIE, { ...cookieBase, path: "/auth" });
      if (!opened) return reply.code(400).send({ error: "login_expired" });
      const transaction = JSON.parse(opened) as LoginTransaction;
      const callbackUrl = new URL(request.url, options.appUrl);
      let identity;
      try {
        identity = await oidc.finish(callbackUrl, transaction);
      } catch (error) {
        request.log.warn({ err: error }, "OIDC callback rejected");
        await authRepo.auditAuth({ actor: "unknown", action: "login.oidc", decision: "deny" });
        return reply.code(401).send({ error: "login_failed" });
      }
      const user = await authRepo.upsertOidcUser(identity);
      if (user.disabled) return reply.code(403).send({ error: "disabled" });
      if (options.scimRequired && !user.scimManaged) {
        await authRepo.auditAuth({ actor: user.email, action: "login.oidc", decision: "deny" });
        return reply.code(403).send({ error: "not_provisioned", message: "Your account has not been provisioned to Launchpad. Ask your identity team to assign you the Launchpad application." });
      }
      await startSession(reply, user.id, true);
      await authRepo.auditAuth({ actor: user.email, action: "login.oidc", decision: "allow" });
      return reply.redirect(new URL(transaction.returnTo, options.appUrl).href);
    });
  }

  if (options.localLogin) {
    app.post(
      "/auth/local/login",
      { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
      async (request, reply) => {
        const parsed = LocalLogin.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
        const { email, password } = parsed.data;
        const user = await authRepo.findLocalUser(email);
        const ok = await verify(user?.passwordHash ?? DUMMY_HASH, password);
        if (!user || !ok || user.disabled) {
          await authRepo.auditAuth({ actor: email, action: "login.local", decision: "deny" });
          return reply.code(401).send({ error: "invalid_credentials" });
        }
        await startSession(reply, user.id, false);
        await authRepo.auditAuth({ actor: user.email, action: "login.local.password", decision: "allow" });

        // MFA is mandatory for the local account. Enroll on first sign-in.
        if (!user.totpConfirmedAt) {
          const secret = newTotpSecret();
          await authRepo.setTotpSecret(user.id, sealer.seal(secret));
          const label = encodeURIComponent(`${ISSUER_LABEL}:${user.email}`);
          return {
            mfa: "enroll",
            secret,
            otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(ISSUER_LABEL)}`,
          };
        }
        return { mfa: "verify" };
      },
    );

    app.post(
      "/auth/local/mfa",
      { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
      async (request, reply) => {
        const found = await loadSession(request);
        const parsed = MfaCode.safeParse(request.body);
        if (!found || found.user.source !== "local") return reply.code(401).send({ error: "unauthenticated" });
        if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
        const secret = found.user.totpSecret ? sealer.open(found.user.totpSecret) : undefined;
        if (!secret || !verifyTotp(secret, parsed.data.code)) {
          await authRepo.auditAuth({ actor: found.user.email, action: "login.local.mfa", decision: "deny" });
          return reply.code(401).send({ error: "invalid_code" });
        }
        if (!found.user.totpConfirmedAt) await authRepo.confirmTotp(found.user.id);
        await authRepo.markSessionMfa(found.session.tokenHash);
        await authRepo.recordLogin(found.user.id);
        await authRepo.auditAuth({ actor: found.user.email, action: "login.local.mfa", decision: "allow" });
        return { ok: true };
      },
    );
  }

  app.post("/auth/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await authRepo.revokeSession(sha256(token));
    void reply.clearCookie(SESSION_COOKIE, cookieBase);
    return { ok: true };
  });

  // Ends every browser session of the signed-in user, on every device.
  app.post("/auth/logout-all", async (request, reply) => {
    const found = await loadSession(request);
    if (!found) return reply.code(401).send({ error: "unauthenticated" });
    const ended = await authRepo.revokeUserSessions(found.user.id);
    await authRepo.auditAuth({ actor: found.user.email, action: "logout.all", decision: "allow", detail: { sessions: ended } });
    void reply.clearCookie(SESSION_COOKIE, cookieBase);
    return { ok: true, sessions: ended };
  });

  app.get("/api/v1/me", async (request) => request.principal);
}
