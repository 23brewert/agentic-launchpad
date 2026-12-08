import { DEFAULT_UPGRADE_POLICY } from "@launchpad/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, signInAsOidcUser, type TestApp } from "./test-utils.js";

let t: TestApp;
let admin: string;

async function call(cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) {
  const res = await t.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

beforeEach(async () => {
  t = await createTestApp();
  admin = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

describe("branding settings", () => {
  it("applies saved overrides to the public branding and resets them", async () => {
    expect((await call("", "GET", "/api/v1/branding")).body.productName).toBe("Agentic Launchpad");
    const saved = await call(admin, "PUT", "/api/v1/admin/branding", {
      productName: "Example Platform",
      poweredBy: true,
      accent: { light: "#1F5FAD" },
    });
    expect(saved.status).toBe(200);
    const pub = await call("", "GET", "/api/v1/branding");
    expect(pub.body.productName).toBe("Example Platform");
    expect(pub.body.accent.light).toBe("#1F5FAD");
    expect(pub.body.poweredBy).toBe(true);

    expect((await call(admin, "DELETE", "/api/v1/admin/branding")).status).toBe(204);
    expect((await call("", "GET", "/api/v1/branding")).body.productName).toBe("Agentic Launchpad");
  });

  it("refuses a low contrast accent and non admins", async () => {
    expect((await call(admin, "PUT", "/api/v1/admin/branding", { accent: { light: "#FFFF00" } })).status).toBe(400);
    const { cookie } = await signInAsOidcUser(t, { email: "dev@example.com" });
    expect((await call(cookie, "PUT", "/api/v1/admin/branding", { productName: "Nope" })).status).toBe(403);
  });
});

describe("upgrade policy", () => {
  it("returns the default until saved, then the saved policy", async () => {
    const { cookie } = await signInAsOidcUser(t, { email: "dev@example.com" });
    const initial = await call(cookie, "GET", "/api/v1/admin/upgrade-policy");
    expect(initial.body).toMatchObject({ policy: DEFAULT_UPGRADE_POLICY, isDefault: true });

    const policy = { ...DEFAULT_UPGRADE_POLICY, autoMerge: "all_patches", releaseAgeDays: 5 };
    expect((await call(cookie, "PUT", "/api/v1/admin/upgrade-policy", policy)).status).toBe(403);
    expect((await call(admin, "PUT", "/api/v1/admin/upgrade-policy", policy)).status).toBe(200);
    const after = await call(cookie, "GET", "/api/v1/admin/upgrade-policy");
    expect(after.body.policy.releaseAgeDays).toBe(5);
    expect(after.body.isDefault).toBe(false);

    const audit = await call(admin, "GET", "/api/v1/audit?resourceType=setting&resourceId=upgrade_policy");
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual(["setting.update"]);
  });

  it("rejects an invalid policy", async () => {
    const bad = { ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 99 };
    expect((await call(admin, "PUT", "/api/v1/admin/upgrade-policy", bad)).status).toBe(400);
  });
});

describe("registry mirrors", () => {
  it("creates, lists and deletes mirrors for admins only", async () => {
    const input = { name: "Docker Hub", kind: "artifactory", endpoint: "registry.example.com/dockerhub", upstream: "docker.io" };
    const created = await call(admin, "POST", "/api/v1/admin/registry-mirrors", input);
    expect(created.status).toBe(201);
    expect((await call(admin, "POST", "/api/v1/admin/registry-mirrors", input)).status).toBe(409);

    const { cookie } = await signInAsOidcUser(t, { email: "dev@example.com" });
    expect((await call(cookie, "GET", "/api/v1/admin/registry-mirrors")).body.items).toHaveLength(1);
    expect((await call(cookie, "DELETE", `/api/v1/admin/registry-mirrors/${created.body.id}`)).status).toBe(403);
    expect((await call(admin, "DELETE", `/api/v1/admin/registry-mirrors/${created.body.id}`)).status).toBe(204);
    expect((await call(admin, "GET", "/api/v1/admin/registry-mirrors")).body.items).toEqual([]);
  });
});
