import { describe, expect, it } from "vitest";
import {
  buildStoreProvider,
  credentialsCommand,
  keyPrefixFor,
  SECRET_PROVIDERS,
  SecretStoreInput,
  summarizeStore,
  type SecretStoreInputRaw,
} from "./secrets.js";

const target = { project: "shop", tier: "dev" as const };

function store(raw: Partial<SecretStoreInputRaw> & Pick<SecretStoreInputRaw, "provider" | "auth">) {
  return SecretStoreInput.parse({ name: "corp", scope: { type: "global" }, ...raw });
}

/** A valid store for every provider and sign-in method, using defaults and example values. */
function sample(providerId: string, methodId: string) {
  const provider = SECRET_PROVIDERS.find((p) => p.id === providerId)!;
  const method = provider.auth.find((a) => a.id === methodId)!;
  const config = Object.fromEntries(provider.fields.filter((f) => f.required).map((f) => [f.key, f.placeholder ?? "x"]));
  const params = Object.fromEntries(method.params.filter((p) => p.required).map((p) => [p.key, "x"]));
  return store({
    provider: providerId,
    config,
    auth: {
      method: methodId,
      ...(method.secretKeys.length ? { secretName: "creds" } : {}),
      ...(method.serviceAccount ? { serviceAccount: "eso-reader" } : {}),
      params,
    },
  });
}

describe("secret stores", () => {
  it("builds a provider block for every provider and sign-in method, with credentials only as references", () => {
    for (const provider of SECRET_PROVIDERS) {
      for (const method of provider.auth) {
        const built = buildStoreProvider(sample(provider.id, method.id), target);
        expect(Object.keys(built), `${provider.id}/${method.id}`).toEqual([provider.esoProvider]);
        const text = JSON.stringify(built);
        for (const key of method.secretKeys) {
          expect(text, `${provider.id}/${method.id}`).toContain(`{"name":"creds","key":"${key}","namespace":"external-secrets"}`);
        }
        if (method.serviceAccount === "required") expect(text).toContain('"name":"eso-reader","namespace":"external-secrets"');
        expect(text).not.toContain("undefined");
      }
    }
  });

  it("renders Vault Kubernetes auth with an audience", () => {
    const built = buildStoreProvider(
      store({
        provider: "vault",
        config: { server: "https://vault.example.internal:8200" },
        auth: { method: "kubernetes", serviceAccount: "eso", params: { role: "launchpad" } },
      }),
      { ...target, namespace: "eso" },
    );
    expect(built).toEqual({
      vault: {
        server: "https://vault.example.internal:8200",
        path: "secret",
        version: "v2",
        auth: {
          kubernetes: {
            mountPath: "kubernetes",
            role: "launchpad",
            serviceAccountRef: { name: "eso", namespace: "eso", audiences: ["vault"] },
          },
        },
      },
    });
  });

  it("fills {project} and {tier} in settings and key prefixes", () => {
    const s = store({
      provider: "infisical",
      config: { projectSlug: "{project}", environmentSlug: "{tier}" },
      auth: { method: "universal", secretName: "infisical" },
    });
    const built = buildStoreProvider(s, target) as { infisical: { secretsScope: Record<string, string> } };
    expect(built.infisical.secretsScope).toEqual({ projectSlug: "shop", environmentSlug: "dev", secretsPath: "/" });
    expect(keyPrefixFor(sample("vault", "token"), target)).toBe("shop/dev/");
    expect(keyPrefixFor(sample("azure-key-vault", "workloadIdentity"), target)).toBe("shop-dev-");
  });

  it("checks settings against the provider", () => {
    const bad = (raw: object) => SecretStoreInput.safeParse({ name: "corp", scope: { type: "global" }, ...raw }).success;
    expect(bad({ provider: "vault", config: {}, auth: { method: "token", secretName: "t" } })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v", bogus: "1" }, auth: { method: "token", secretName: "t" } })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v" }, auth: { method: "token" } })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v" }, auth: { method: "nope" } })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v" }, auth: { method: "token", secretName: "t" }, keyPrefix: "../x" })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v" }, auth: { method: "token", secretName: "t" }, keyPrefix: "{team}/" })).toBe(false);
    expect(bad({ provider: "vault", config: { server: "https://v" }, auth: { method: "token", secretName: "t" } })).toBe(true);
  });

  it("prints a credentials command with placeholders only", () => {
    const cmd = credentialsCommand(sample("azure-key-vault", "servicePrincipal"));
    expect(cmd).toContain("kubectl -n external-secrets create secret generic creds");
    expect(cmd).toContain("--from-literal=ClientSecret='<ClientSecret>'");
    expect(credentialsCommand(sample("azure-key-vault", "workloadIdentity"))).toBeUndefined();
  });

  it("summarizes a store for agents without where it is or how it signs in", () => {
    const summary = summarizeStore(sample("vault", "token"), "shop");
    expect(summary.keyPrefix).toEqual({ dev: "shop/dev/", test: "shop/test/", stage: "shop/stage/", prod: "shop/prod/" });
    expect(JSON.stringify(summary)).not.toMatch(/server|creds|vault\.example/);
  });
});
