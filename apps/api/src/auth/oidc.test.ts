import { OAuth2Server } from "oauth2-mock-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, sessionCookie } from "../test-utils.js";
import { OidcProvider } from "./oidc.js";

let idp: OAuth2Server;

beforeAll(async () => {
  idp = new OAuth2Server();
  await idp.issuer.keys.generate("RS256");
  await idp.start(0, "127.0.0.1");
  idp.service.on("beforeTokenSigning", (token) => {
    token.payload.email = "dev@example.com";
    token.payload.name = "Dev Eloper";
    token.payload.groups = ["launchpad-developers"];
  });
});

afterAll(async () => {
  await idp.stop();
});

async function provider() {
  return OidcProvider.discover({
    issuer: idp.issuer.url!,
    clientId: "launchpad",
    clientSecret: "secret",
    redirectUri: "http://localhost:5173/auth/callback",
    scopes: "openid profile email",
    groupsClaim: "groups",
    allowInsecure: true,
  });
}

describe("OIDC sign-in", () => {
  it("runs the code flow with PKCE and creates a session", async () => {
    const t = await createTestApp({ oidc: await provider() });

    const start = await t.app.inject({ method: "GET", url: "/auth/login?returnTo=/projects" });
    expect(start.statusCode).toBe(302);
    const authorizeUrl = new URL(start.headers.location as string);
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizeUrl.searchParams.get("nonce")).toBeTruthy();
    const loginCookie = (start.headers["set-cookie"] as string).split(";")[0]!;

    // The mock IdP signs the user in and redirects back with a code.
    const idpRes = await fetch(authorizeUrl, { redirect: "manual" });
    const callback = new URL(idpRes.headers.get("location")!);

    const done = await t.app.inject({
      method: "GET",
      url: `${callback.pathname}${callback.search}`,
      headers: { cookie: loginCookie },
    });
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe("http://localhost:5173/projects");

    const cookie = sessionCookie(done.headers["set-cookie"]);
    const me = await t.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.json()).toMatchObject({ email: "dev@example.com", groups: ["launchpad-developers"], source: "oidc" });
    await t.close();
  });

  it("rejects a callback without the login cookie or with a forged state", async () => {
    const t = await createTestApp({ oidc: await provider() });
    const start = await t.app.inject({ method: "GET", url: "/auth/login" });
    const loginCookie = (start.headers["set-cookie"] as string).split(";")[0]!;
    const idpRes = await fetch(new URL(start.headers.location as string), { redirect: "manual" });
    const callback = new URL(idpRes.headers.get("location")!);

    const noCookie = await t.app.inject({ method: "GET", url: `${callback.pathname}${callback.search}` });
    expect(noCookie.statusCode).toBe(400);

    callback.searchParams.set("state", "forged");
    const forged = await t.app.inject({
      method: "GET",
      url: `${callback.pathname}${callback.search}`,
      headers: { cookie: loginCookie },
    });
    expect(forged.statusCode).toBe(401);
    await t.close();
  });

  it("never redirects off-site after login", async () => {
    const t = await createTestApp({ oidc: await provider() });
    const start = await t.app.inject({ method: "GET", url: "/auth/login?returnTo=//evil.example.com" });
    const opened = t.sealer.open(decodeURIComponent((start.headers["set-cookie"] as string).split(";")[0]!.split("=")[1]!));
    expect(JSON.parse(opened!).returnTo).toBe("/");
    await t.close();
  });
});
