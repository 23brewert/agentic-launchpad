import { createHash } from "node:crypto";
import type { AuthRepository, OAuthClient, OAuthRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomToken, type Sealer, sha256 } from "../auth/crypto.js";
import { fetchClientMetadata, isMetadataDocumentUrl, redirectUriAllowed, validRedirectUri } from "./clients.js";

/** The one scope agents need today; RBAC on the user decides what they may actually do. */
export const MCP_SCOPE = "launchpad";
const SUPPORTED_SCOPES = [MCP_SCOPE, "offline_access"];

export const ACCESS_TOKEN_PREFIX = "lp_at_";
const REFRESH_TOKEN_PREFIX = "lp_rt_";
const ACCESS_TTL_SECONDS = 3600;
const REFRESH_TTL_MS = 30 * 86_400_000;
const CODE_TTL_MS = 60_000;
const REQUEST_TTL_MS = 10 * 60_000;

export interface OAuthServerOptions {
  oauthRepo: OAuthRepository;
  authRepo: AuthRepository;
  sealer: Sealer;
  /** Issuer identifier; the portal's public URL. */
  issuer: string;
  /** Canonical URL of the MCP server, the only resource tokens are issued for. */
  mcpUrl: string;
  /** Allow https client_id URLs (Client ID Metadata Documents). */
  metadataDocuments: boolean;
  fetch?: typeof fetch;
}

/** An authorization request waiting for the user's decision, sealed into the consent URL. */
interface PendingRequest {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: number;
}

/** Compares resource URIs the way RFC 8707 clients send them: case-insensitive scheme and host, no trailing slash. */
export function canonicalResource(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.hash) return undefined;
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return undefined;
  }
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

const AuthorizeQuery = z.object({
  response_type: z.string(),
  client_id: z.string().min(1).max(2048),
  redirect_uri: z.string().min(1).max(2048),
  code_challenge: z.string().regex(/^[\w-]{43,128}$/).optional(),
  code_challenge_method: z.string().optional(),
  scope: z.string().max(1024).optional(),
  state: z.string().max(2048).optional(),
  resource: z.string().max(2048).optional(),
});

const Registration = z.object({
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
  client_name: z.string().trim().min(1).max(200).optional(),
});

const Decision = z.object({ request: z.string().min(1).max(8192), approve: z.boolean() });

const TokenRequest = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string().min(1),
    redirect_uri: z.string().min(1),
    client_id: z.string().min(1),
    code_verifier: z.string().regex(/^[\w.~-]{43,128}$/),
    resource: z.string().optional(),
  }),
  z.object({
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().min(1),
    client_id: z.string().min(1),
    resource: z.string().optional(),
    scope: z.string().optional(),
  }),
]);

/**
 * Launchpad's built-in OAuth 2.1 authorization server for MCP clients.
 * People still sign in through the organization's IdP (or the local admin);
 * this server only asks them to approve an agent and issues tokens that are
 * valid for the Launchpad MCP server and nothing else.
 */
export async function registerOAuthServer(app: FastifyInstance, options: OAuthServerOptions): Promise<void> {
  const { oauthRepo, authRepo, sealer } = options;
  const issuer = options.issuer.replace(/\/$/, "");
  const resource = canonicalResource(options.mcpUrl)!;
  const endpoint = (path: string) => `${issuer}${path}`;
  const fetchImpl = options.fetch ?? fetch;

  // OAuth token and revocation requests are form encoded.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer,
    authorization_endpoint: endpoint("/oauth/authorize"),
    token_endpoint: endpoint("/oauth/token"),
    registration_endpoint: endpoint("/oauth/register"),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SUPPORTED_SCOPES,
    client_id_metadata_document_supported: options.metadataDocuments,
    authorization_response_iss_parameter_supported: true,
  }));

  async function resolveClient(clientId: string): Promise<OAuthClient | undefined> {
    if (isMetadataDocumentUrl(clientId)) {
      if (!options.metadataDocuments) return undefined;
      const metadata = await fetchClientMetadata(clientId, fetchImpl);
      if (!metadata) return undefined;
      return oauthRepo.upsertClient({ ...metadata, source: "metadata_document" });
    }
    return oauthRepo.getClient(clientId);
  }

  function errorRedirect(reply: FastifyReply, redirectUri: string, error: string, state?: string) {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    if (state) url.searchParams.set("state", state);
    url.searchParams.set("iss", issuer);
    return reply.redirect(url.href);
  }

  // Dynamic Client Registration (RFC 7591), kept for clients without metadata documents.
  app.post(
    "/oauth/register",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const parsed = Registration.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_client_metadata", error_description: "redirect_uris is required" });
      }
      const bad = parsed.data.redirect_uris.find((uri) => !validRedirectUri(uri));
      if (bad) {
        return reply
          .code(400)
          .send({ error: "invalid_redirect_uri", error_description: "Use https, a loopback http address or an app scheme" });
      }
      const client = await oauthRepo.upsertClient({
        clientId: `lp_client_${randomToken(16)}`,
        clientName: parsed.data.client_name ?? "Unnamed agent",
        redirectUris: parsed.data.redirect_uris,
        source: "dynamic",
      });
      return reply.code(201).send({
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    },
  );

  app.get("/oauth/authorize", async (request, reply) => {
    const parsed = AuthorizeQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const query = parsed.data;

    // Until the client and redirect URI check out, never redirect anywhere.
    const client = await resolveClient(query.client_id);
    if (!client) return reply.code(400).send({ error: "invalid_client", error_description: "Unknown client_id" });
    if (!redirectUriAllowed(query.redirect_uri, client.redirectUris)) {
      return reply.code(400).send({ error: "invalid_request", error_description: "redirect_uri is not registered" });
    }

    if (query.response_type !== "code") return errorRedirect(reply, query.redirect_uri, "unsupported_response_type", query.state);
    if (!query.code_challenge || query.code_challenge_method !== "S256") {
      return errorRedirect(reply, query.redirect_uri, "invalid_request", query.state);
    }
    // Clients must name the MCP server; tolerate omission by defaulting to it, reject anything else.
    const requested = query.resource ? canonicalResource(query.resource) : resource;
    if (requested !== resource) return errorRedirect(reply, query.redirect_uri, "invalid_target", query.state);
    const scopes = (query.scope ?? MCP_SCOPE).split(" ").filter(Boolean);
    if (scopes.some((s) => !SUPPORTED_SCOPES.includes(s))) {
      return errorRedirect(reply, query.redirect_uri, "invalid_scope", query.state);
    }
    if (!scopes.includes(MCP_SCOPE)) scopes.push(MCP_SCOPE);

    const pending: PendingRequest = {
      clientId: client.clientId,
      redirectUri: query.redirect_uri,
      ...(query.state ? { state: query.state } : {}),
      codeChallenge: query.code_challenge,
      resource,
      scope: scopes.join(" "),
      expiresAt: Date.now() + REQUEST_TTL_MS,
    };
    const consent = new URL("/approve-agent", `${issuer}/`);
    consent.searchParams.set("request", sealer.seal(JSON.stringify(pending)));
    return reply.redirect(consent.href);
  });

  function openPending(sealed: string): PendingRequest | undefined {
    const opened = sealer.open(sealed);
    if (!opened) return undefined;
    const pending = JSON.parse(opened) as PendingRequest;
    return pending.expiresAt > Date.now() ? pending : undefined;
  }

  function requireBrowserSession(request: FastifyRequest, reply: FastifyReply): boolean {
    if (request.principal?.via === "session") return true;
    void reply.code(403).send({ error: "session_required" });
    return false;
  }

  // The consent page reads what it is approving from here.
  app.get<{ Querystring: { request?: string } }>("/api/v1/oauth/request", async (request, reply) => {
    if (!requireBrowserSession(request, reply)) return reply;
    const pending = request.query.request ? openPending(request.query.request) : undefined;
    if (!pending) return reply.code(400).send({ error: "request_expired" });
    const client = await oauthRepo.getClient(pending.clientId);
    if (!client) return reply.code(400).send({ error: "request_expired" });
    return {
      clientName: client.clientName,
      clientId: client.clientId,
      verifiedClientId: client.source === "metadata_document",
      redirectTo: new URL(pending.redirectUri).origin,
      scope: pending.scope,
      resource: pending.resource,
    };
  });

  app.post("/api/v1/oauth/decision", async (request, reply) => {
    if (!requireBrowserSession(request, reply)) return reply;
    const parsed = Decision.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const pending = openPending(parsed.data.request);
    if (!pending) return reply.code(400).send({ error: "request_expired" });
    const principal = request.principal!;
    const url = new URL(pending.redirectUri);
    if (pending.state) url.searchParams.set("state", pending.state);
    url.searchParams.set("iss", issuer);

    if (!parsed.data.approve) {
      url.searchParams.set("error", "access_denied");
      await authRepo.auditAuth({
        actor: principal.email,
        action: "oauth.deny",
        decision: "deny",
        detail: { clientId: pending.clientId },
      });
      return { redirectTo: url.href };
    }

    const code = randomToken();
    const grant = await oauthRepo.createGrantWithCode({
      userId: principal.userId,
      clientId: pending.clientId,
      resource: pending.resource,
      scope: pending.scope,
      codeHash: sha256(code),
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    await authRepo.auditAuth({
      actor: principal.email,
      action: "oauth.grant",
      decision: "allow",
      detail: { clientId: pending.clientId, grantId: grant.id },
    });
    url.searchParams.set("code", code);
    return { redirectTo: url.href };
  });

  async function issue(reply: FastifyReply, grantId: string, scope: string) {
    const accessToken = ACCESS_TOKEN_PREFIX + randomToken();
    const refreshToken = REFRESH_TOKEN_PREFIX + randomToken();
    await oauthRepo.issueTokens({
      grantId,
      accessHash: sha256(accessToken),
      accessExpiresAt: new Date(Date.now() + ACCESS_TTL_SECONDS * 1000),
      refreshHash: sha256(refreshToken),
      refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    });
    return reply.header("cache-control", "no-store").send({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    });
  }

  function tokenError(reply: FastifyReply, error: string, description?: string) {
    return reply
      .code(error === "invalid_client" ? 401 : 400)
      .header("cache-control", "no-store")
      .send({ error, ...(description ? { error_description: description } : {}) });
  }

  app.post(
    "/oauth/token",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const parsed = TokenRequest.safeParse(request.body);
      if (!parsed.success) {
        const grantType = (request.body as { grant_type?: unknown } | undefined)?.grant_type;
        return grantType && grantType !== "authorization_code" && grantType !== "refresh_token"
          ? tokenError(reply, "unsupported_grant_type")
          : tokenError(reply, "invalid_request");
      }
      const body = parsed.data;
      if (body.resource !== undefined && canonicalResource(body.resource) !== resource) {
        return tokenError(reply, "invalid_target");
      }

      if (body.grant_type === "authorization_code") {
        const found = await oauthRepo.consumeCode(sha256(body.code));
        if (!found || found === "replayed") return tokenError(reply, "invalid_grant");
        const { code, grant } = found;
        if (grant.clientId !== body.client_id || code.redirectUri !== body.redirect_uri) {
          return tokenError(reply, "invalid_grant");
        }
        if (s256(body.code_verifier) !== code.codeChallenge) {
          return tokenError(reply, "invalid_grant", "PKCE verification failed");
        }
        return issue(reply, grant.id, grant.scope);
      }

      if (!body.refresh_token.startsWith(REFRESH_TOKEN_PREFIX)) return tokenError(reply, "invalid_grant");
      const grant = await oauthRepo.useRefreshToken(sha256(body.refresh_token));
      if (!grant || grant === "replayed" || grant.clientId !== body.client_id) {
        return tokenError(reply, "invalid_grant");
      }
      return issue(reply, grant.id, grant.scope);
    },
  );

  // Agents the signed-in user has approved, so they can see and revoke them.
  app.get("/api/v1/oauth/agents", async (request) => ({
    items: await oauthRepo.listConnectedAgents(request.principal!.userId),
  }));

  app.delete<{ Params: { id: string } }>("/api/v1/oauth/agents/:id", async (request, reply) => {
    if (!requireBrowserSession(request, reply)) return reply;
    const principal = request.principal!;
    const id = request.params.id;
    const revoked = /^[0-9a-f-]{36}$/i.test(id) && (await oauthRepo.revokeGrant(principal.userId, id));
    if (!revoked) return reply.code(404).send({ error: "not_found" });
    await authRepo.auditAuth({ actor: principal.email, action: "oauth.revoke", decision: "allow", detail: { grantId: id } });
    return reply.code(204).send();
  });
}
