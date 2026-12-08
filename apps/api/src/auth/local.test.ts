import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_EMAIL, ADMIN_PASSWORD, createTestApp, sessionCookie, signInAsAdmin, type TestApp } from "../test-utils.js";
import { totp } from "./crypto.js";

let t: TestApp;

beforeEach(async () => {
  t = await createTestApp();
});

afterEach(async () => {
  await t.close();
});

function login(password = ADMIN_PASSWORD) {
  return t.app.inject({ method: "POST", url: "/auth/local/login", payload: { email: ADMIN_EMAIL, password } });
}

describe("local admin sign-in", () => {
  it("rejects a wrong password", async () => {
    expect((await login("wrong-password-123")).statusCode).toBe(401);
    const unknown = await t.app.inject({
      method: "POST",
      url: "/auth/local/login",
      payload: { email: "nobody@example.com", password: ADMIN_PASSWORD },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it("requires MFA before the session can call the API", async () => {
    const res = await login();
    expect(res.json()).toMatchObject({ mfa: "enroll" });
    expect(res.json().otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    const cookie = sessionCookie(res.headers["set-cookie"]);
    expect(res.headers["set-cookie"]).toEqual(expect.stringContaining("HttpOnly"));

    const blocked = await t.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(blocked.statusCode).toBe(401);

    const wrong = await t.app.inject({ method: "POST", url: "/auth/local/mfa", headers: { cookie }, payload: { code: "000000" } });
    expect(wrong.statusCode).toBe(401);

    const ok = await t.app.inject({
      method: "POST",
      url: "/auth/local/mfa",
      headers: { cookie },
      payload: { code: totp(res.json().secret) },
    });
    expect(ok.statusCode).toBe(200);

    const me = await t.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.json()).toMatchObject({ email: ADMIN_EMAIL, source: "local" });
  });

  it("asks for a code, not a new secret, after enrollment", async () => {
    await signInAsAdmin(t.app);
    expect((await login()).json()).toEqual({ mfa: "verify" });
  });

  it("revokes the session on logout", async () => {
    const cookie = await signInAsAdmin(t.app);
    await t.app.inject({ method: "POST", url: "/auth/logout", headers: { cookie } });
    const me = await t.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });

  it("can be turned off", async () => {
    const off = await createTestApp({ localLogin: false });
    const res = await off.app.inject({ method: "POST", url: "/auth/local/login", payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
    expect(res.statusCode).toBe(404);
    expect((await off.app.inject({ method: "GET", url: "/auth/providers" })).json()).toEqual({ oidc: false, local: false });
    await off.close();
  });
});
