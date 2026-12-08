import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, type TestApp } from "../test-utils.js";

const APP = "http://localhost:5173";
const MCP = "http://localhost:5173/mcp";
const REDIRECT = "http://127.0.0.1:33418/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function form(body: Record<string, string>) {
  return { payload: new URLSearchParams(body).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } };
}

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function register(app: TestApp["app"], redirectUris = [REDIRECT]) {
  const res = await app.inject({
    method: "POST",
    url: "/oauth/register",
    payload: { client_name: "Test agent", redirect_uris: redirectUris },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { client_id: string }).client_id;
}

/** Runs authorize, consent and token exchange; returns the token response. */
async function authorize(
  app: TestApp["app"],
  clientId: string,
  cookie: string,
  redirectUri = REDIRECT,
  verifierOverride?: string,
) {
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: MCP,
    scope: "launchpad",
  });
  const start = await app.inject({ method: "GET", url: `/oauth/authorize?${query}` });
  expect(start.statusCode).toBe(302);
  const consent = new URL(start.headers.location!);
  expect(consent.pathname).toBe("/approve-agent");
  const request = consent.searchParams.get("request")!;

  const info = await app.inject({
    method: "GET",
    url: `/api/v1/oauth/request?request=${encodeURIComponent(request)}`,
    headers: { cookie },
  });
  expect(info.json()).toMatchObject({ clientId, scope: "launchpad" });

  const decision = await app.inject({
    method: "POST",
    url: "/api/v1/oauth/decision",
    headers: { cookie },
    payload: { request, approve: true },
  });
  const back = new URL((decision.json() as { redirectTo: string }).redirectTo);
  expect(back.searchParams.get("state")).toBe("xyz");
  expect(back.searchParams.get("iss")).toBe(APP);
  const code = back.searchParams.get("code")!;

  const token = await app.inject({
    method: "POST",
    url: "/oauth/token",
    ...form({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifierOverride ?? verifier,
      resource: MCP,
    }),
  });
  return { token, code, verifier };
}

describe("OAuth server for agents", () => {
  it("publishes authorization server metadata", async () => {
    t = await createTestApp();
    const res = await t.app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
    expect(res.json()).toMatchObject({
      issuer: APP,
      authorization_endpoint: `${APP}/oauth/authorize`,
      token_endpoint: `${APP}/oauth/token`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("issues tokens that act as the user, and refresh tokens that rotate", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app);
    const { token, code, verifier } = await authorize(t.app, clientId, cookie);
    expect(token.statusCode).toBe(200);
    const body = token.json() as { access_token: string; refresh_token: string; token_type: string };
    expect(body.token_type).toBe("Bearer");

    const me = await t.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(me.json()).toMatchObject({ email: "admin@example.com", via: "agent", clientId });

    // The code is single use.
    const replay = await t.app.inject({
      method: "POST",
      url: "/oauth/token",
      ...form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }),
    });
    expect(replay.statusCode).toBe(400);

    // Replaying the code revoked the grant, so the access token is dead too.
    const after = await t.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it("rotates refresh tokens and revokes the grant when a spent one is reused", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app);
    const first = (await authorize(t.app, clientId, cookie)).token.json() as { refresh_token: string };

    const refreshed = await t.app.inject({
      method: "POST",
      url: "/oauth/token",
      ...form({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }),
    });
    expect(refreshed.statusCode).toBe(200);
    const second = refreshed.json() as { access_token: string };

    const reused = await t.app.inject({
      method: "POST",
      url: "/oauth/token",
      ...form({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }),
    });
    expect(reused.statusCode).toBe(400);
    const me = await t.app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${second.access_token}` },
    });
    expect(me.statusCode).toBe(401);
  });

  it("rejects a wrong PKCE verifier and a different resource", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app);
    const { challenge } = pkce();
    const wrongResource = await t.app.inject({
      method: "GET",
      url: `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://other.example.com/mcp",
      })}`,
    });
    expect(new URL(wrongResource.headers.location!).searchParams.get("error")).toBe("invalid_target");

    const { token } = await authorize(t.app, clientId, cookie, REDIRECT, pkce().verifier);
    expect(token.statusCode).toBe(400);
    expect(token.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("refuses unregistered redirect URIs without redirecting, but allows any loopback port", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app, ["http://127.0.0.1/callback"]);
    const { challenge } = pkce();
    const bad = await t.app.inject({
      method: "GET",
      url: `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://attacker.example.com/cb",
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers.location).toBeUndefined();

    const { token } = await authorize(t.app, clientId, cookie, "http://127.0.0.1:49152/callback");
    expect(token.statusCode).toBe(200);
  });

  it("accepts clients identified by a metadata document URL", async () => {
    const docUrl = "https://agent.example.com/oauth/client.json";
    const stub = (async (input: URL | string | Request) => {
      expect(String(input)).toBe(docUrl);
      return new Response(JSON.stringify({ client_id: docUrl, client_name: "Example agent", redirect_uris: [REDIRECT] }));
    }) as typeof fetch;
    t = await createTestApp({}, { fetch: stub });
    const cookie = await signInAsAdmin(t.app);
    const { token } = await authorize(t.app, docUrl, cookie);
    expect(token.statusCode).toBe(200);

    const agents = await t.app.inject({ method: "GET", url: "/api/v1/oauth/agents", headers: { cookie } });
    expect(agents.json()).toMatchObject({ items: [{ clientId: docUrl, clientName: "Example agent" }] });
  });

  it("lets the user revoke a connected agent", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app);
    const access = ((await authorize(t.app, clientId, cookie)).token.json() as { access_token: string }).access_token;
    const agents = (await t.app.inject({ method: "GET", url: "/api/v1/oauth/agents", headers: { cookie } })).json() as {
      items: { id: string }[];
    };
    const del = await t.app.inject({ method: "DELETE", url: `/api/v1/oauth/agents/${agents.items[0]!.id}`, headers: { cookie } });
    expect(del.statusCode).toBe(204);
    const me = await t.app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${access}` } });
    expect(me.statusCode).toBe(401);
  });

  it("does not let an agent approve its own consent", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const clientId = await register(t.app);
    const access = ((await authorize(t.app, clientId, cookie)).token.json() as { access_token: string }).access_token;
    const res = await t.app.inject({
      method: "POST",
      url: "/api/v1/oauth/decision",
      headers: { authorization: `Bearer ${access}` },
      payload: { request: "x", approve: true },
    });
    expect(res.statusCode).toBe(403);
  });
});
