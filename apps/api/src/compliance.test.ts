import { afterEach, describe, expect, it } from "vitest";
import { createTestApp, signInAsAdmin, type TestApp } from "./test-utils.js";

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe("policy and compliance API", () => {
  it("serves policy with the org's base images, and the service catalog", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    await t.app.inject({
      method: "POST",
      url: "/api/v1/admin/base-images",
      headers: { cookie },
      payload: { repository: "gcr.io/distroless/*" },
    });
    const policy = (await t.app.inject({ method: "GET", url: "/api/v1/policy", headers: { cookie } })).json() as {
      rules: { id: string }[];
      baseImages: { repository: string }[];
    };
    expect(policy.rules.map((r) => r.id)).toContain("runtime.non_root");
    expect(policy.baseImages.map((b) => b.repository)).toEqual(["gcr.io/distroless/*"]);
    const catalog = (await t.app.inject({ method: "GET", url: "/api/v1/catalog", headers: { cookie } })).json() as {
      services: { kind: string }[];
    };
    expect(catalog.services.map((s) => s.kind)).toEqual(["postgres", "redis", "bucket"]);
  });

  it("checks files against the allowlist and validates launchpad.yaml", async () => {
    t = await createTestApp();
    const cookie = await signInAsAdmin(t.app);
    const check = await t.app.inject({
      method: "POST",
      url: "/api/v1/compliance/check",
      headers: { cookie },
      payload: { files: { Dockerfile: "FROM node:latest\nCMD node index.js\n" } },
    });
    expect(check.json()).toMatchObject({ compliant: false });

    const invalid = await t.app.inject({
      method: "POST",
      url: "/api/v1/config/validate",
      headers: { cookie },
      payload: { text: "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: Bad }\nservices: []\n" },
    });
    expect(invalid.json()).toMatchObject({ valid: false });

    const typo = await t.app.inject({
      method: "POST",
      url: "/api/v1/config/validate",
      headers: { cookie },
      payload: { text: "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\nservices:\n  - { name: web, image: x, ports: [8080] }\n" },
    });
    expect(typo.json().issues[0]).toMatchObject({ path: "services[0].ports", fix: expect.stringMatching(/^use port/) });

    const routed = await t.app.inject({
      method: "POST",
      url: "/api/v1/config/validate",
      headers: { cookie },
      payload: { text: "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\nservices:\n  - { name: web, image: x, port: 8080, ingress: {}, env: { API: http://api:9000 } }\n  - { name: api, image: y, port: 9000 }\n" },
    });
    expect(routed.json()).toMatchObject({ valid: true, warnings: [{ rule: "config.service_url", path: "services[0].env.API" }] });

    const reference = await t.app.inject({ method: "GET", url: "/api/v1/config/reference", headers: { cookie } });
    expect(reference.json().reference).toContain("## Routing between services");
    expect(reference.json().examples.map((e: { name: string }) => e.name)).toEqual(["minimal", "fullstack", "shop"]);
  });

  it("requires sign-in", async () => {
    t = await createTestApp();
    expect((await t.app.inject({ method: "GET", url: "/api/v1/policy" })).statusCode).toBe(401);
  });
});
