/* eslint-disable @typescript-eslint/no-explicit-any -- tests read deep into untyped Kubernetes objects */
import { describe, expect, it } from "vitest";
import type { RenderContext } from "./context.js";
import { renderEnvironment } from "./render.js";
import { credentialEnvIssues, parseSpec } from "./spec.js";

const DIGEST = "sha256:" + "b".repeat(64);

const YAML = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    env: { LOG_LEVEL: info }
    secretEnv:
      STRIPE_KEY: stripe.api_key
      STRIPE_WEBHOOK_SECRET: stripe.webhook_secret
      SENTRY_DSN: sentry
secrets:
  - name: stripe
    store: corp-vault
    key: stripe
    properties: [api_key, webhook_secret]
  - name: sentry
    store: corp-vault
    key: { dev: sentry-dev, prod: sentry }
`;

function spec(text = YAML) {
  const parsed = parseSpec(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.spec;
}

function ctx(overrides: Partial<RenderContext> = {}): RenderContext {
  return {
    project: "shop",
    tier: "dev",
    images: { api: `ghcr.io/example/shop-api@${DIGEST}` },
    baseDomain: "apps.example.internal",
    secretStores: {
      "corp-vault": {
        provider: { vault: { server: "https://vault.example.internal", auth: { tokenSecretRef: { name: "v", key: "token", namespace: "external-secrets" } } } },
        keyPrefix: "shop/dev/",
        refreshInterval: "15m",
      },
    },
    ...overrides,
  };
}

describe("secrets", () => {
  it("syncs declared secrets with ExternalSecrets and reads them through secretKeyRef", () => {
    const { objects } = renderEnvironment(spec(), ctx());
    const stores = objects.filter((o) => o.kind === "ClusterSecretStore") as any[];
    expect(stores).toHaveLength(1);
    expect(stores[0].metadata.name).toBe("shop-dev-corp-vault");
    expect(stores[0].metadata.namespace).toBeUndefined();
    expect(stores[0].spec.conditions).toEqual([{ namespaces: ["shop-dev"] }]);

    const ext = objects.filter((o) => o.kind === "ExternalSecret") as any[];
    expect(ext.map((e) => e.metadata.name)).toEqual(["stripe", "sentry"]);
    expect(ext[0].spec.secretStoreRef).toEqual({ kind: "ClusterSecretStore", name: "shop-dev-corp-vault" });
    expect(ext[0].spec.refreshInterval).toBe("15m");
    expect(ext[0].spec.data).toEqual([
      { secretKey: "api_key", remoteRef: { key: "shop/dev/stripe", property: "api_key" } },
      { secretKey: "webhook_secret", remoteRef: { key: "shop/dev/stripe", property: "webhook_secret" } },
    ]);
    expect(ext[1].spec.data).toEqual([{ secretKey: "value", remoteRef: { key: "shop/dev/sentry-dev" } }]);

    const deploy = objects.find((o) => o.kind === "Deployment") as any;
    const env = deploy.spec.template.spec.containers[0].env;
    expect(env).toContainEqual({ name: "STRIPE_KEY", valueFrom: { secretKeyRef: { name: "ext-stripe", key: "api_key" } } });
    expect(env).toContainEqual({ name: "SENTRY_DSN", valueFrom: { secretKeyRef: { name: "ext-sentry", key: "value" } } });
  });

  it("never writes a secret value into the rendered output", () => {
    const { objects } = renderEnvironment(spec(), ctx());
    expect(objects.some((o) => o.kind === "Secret")).toBe(false);
  });

  it("refuses a store the project cannot use in this tier", () => {
    expect(() => renderEnvironment(spec(), ctx({ secretStores: {} }))).toThrow(/cannot use in dev.*list_secret_stores/);
  });

  it("refuses a per-tier key with no entry for the tier", () => {
    expect(() => renderEnvironment(spec(), ctx({ tier: "test" }))).toThrow(/no key for test/);
  });

  it("rejects credentials written as plain env values", () => {
    expect(credentialEnvIssues(spec())).toEqual([]);
    const issues = credentialEnvIssues(spec(YAML.replace("LOG_LEVEL: info", "LOG_LEVEL: info, DB_PASSWORD: hunter2, GITHUB_TOKEN: ''")));
    expect(issues).toEqual([{ path: "services[0].env.DB_PASSWORD", message: expect.stringMatching(/looks like a credential/) }]);
  });

  it("checks secretEnv against declared secrets and their properties", () => {
    const cases: [string, RegExp][] = [
      ["STRIPE_KEY: stripe.api_key", /./],
      ["STRIPE_KEY: nope", /not declared under secrets/],
      ["STRIPE_KEY: stripe", /has properties/],
      ["STRIPE_KEY: stripe.other", /not listed in the properties/],
      ["STRIPE_KEY: sentry.field", /single value/],
    ];
    for (const [line, message] of cases.slice(1)) {
      const parsed = parseSpec(YAML.replace(cases[0]![0], line));
      expect(parsed.ok, line).toBe(false);
      if (!parsed.ok) expect(parsed.issues.map((i) => i.message).join("\n")).toMatch(message);
    }
  });

  it("keeps keys inside the store's prefix", () => {
    for (const key of ["/etc/passwd", "../other/stripe", "a/../../b"]) {
      const parsed = parseSpec(YAML.replace("key: stripe", `key: "${key}"`));
      expect(parsed.ok, key).toBe(false);
    }
  });
});

describe("private registry credentials", () => {
  const vault = ctx().secretStores!["corp-vault"]!;
  const ghcr = { name: "ghcr", registry: "ghcr.io/example", storeName: "corp-vault", store: vault, key: "registries/ghcr", usernameProperty: "username", passwordProperty: "token" };
  const other = { ...ghcr, name: "quay", registry: "quay.io/example" };

  it("syncs a dockerconfigjson pull secret and attaches it to the service account of matching images", () => {
    const { objects } = renderEnvironment(spec(), ctx({ registryCredentials: [ghcr, other] }));
    const pull = objects.find((o) => o.kind === "ExternalSecret" && o.metadata.name === "registry-ghcr") as any;
    expect(pull).toBeDefined();
    expect(pull.spec.secretStoreRef.name).toBe("shop-dev-corp-vault");
    expect(pull.spec.target.template.type).toBe("kubernetes.io/dockerconfigjson");
    expect(pull.spec.target.template.data[".dockerconfigjson"]).toContain('"ghcr.io"');
    // The key is the admin's full key, not under the project's prefix.
    expect(pull.spec.data).toEqual([
      { secretKey: "username", remoteRef: { key: "registries/ghcr", property: "username" } },
      { secretKey: "password", remoteRef: { key: "registries/ghcr", property: "token" } },
    ]);
    expect(objects.some((o) => o.metadata.name === "registry-quay")).toBe(false);
    const sa = objects.find((o) => o.kind === "ServiceAccount" && o.metadata.name === "api") as any;
    expect(sa.imagePullSecrets).toEqual([{ name: "registry-ghcr" }]);
    expect(objects.filter((o) => o.kind === "ClusterSecretStore")).toHaveLength(1);
  });

  it("works without any app secrets and leaves public images alone", () => {
    const plain = spec(`
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - { name: api, image: ghcr.io/example/shop-api, port: 8080 }
`);
    const { objects } = renderEnvironment(plain, ctx({ secretStores: {}, registryCredentials: [ghcr] }));
    expect(objects.filter((o) => o.kind === "ClusterSecretStore").map((o) => o.metadata.name)).toEqual(["shop-dev-corp-vault"]);
    const sa = objects.find((o) => o.kind === "ServiceAccount") as any;
    expect(sa.imagePullSecrets).toEqual([{ name: "registry-ghcr" }]);

    const publicImage = renderEnvironment(plain, ctx({ secretStores: {}, registryCredentials: [other] }));
    expect(publicImage.objects.some((o) => o.kind === "ExternalSecret")).toBe(false);
    expect((publicImage.objects.find((o) => o.kind === "ServiceAccount") as any).imagePullSecrets).toBeUndefined();
  });
});
