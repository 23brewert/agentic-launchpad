import { SECRET_PROVIDERS } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { draftFrom, draftToInput, emptyDraft, preview, switchProvider, toYaml } from "./secretStores.js";

const vault = SECRET_PROVIDERS.find((p) => p.id === "vault")!;
const azure = SECRET_PROVIDERS.find((p) => p.id === "azure-key-vault")!;

describe("secret store form", () => {
  it("explains what is missing before the settings are valid", () => {
    const result = preview(emptyDraft(vault), vault);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join(" ")).toMatch(/Server URL is required/);
  });

  it("previews the store a cluster gets and the credentials command", () => {
    const draft = { ...emptyDraft(vault), name: "corp", method: "token", secretName: "vault-token", config: { server: "https://vault.example.internal" } };
    const result = preview(draft, vault, "eso");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.yaml).toContain("kind: ClusterSecretStore");
    expect(result.yaml).toContain("server: https://vault.example.internal");
    expect(result.yaml).toMatch(/tokenSecretRef:\n\s+name: vault-token\n\s+key: token\n\s+namespace: eso/);
    expect(result.yaml).toMatch(/conditions:\n\s+- namespaces:\n\s+- example-dev/);
    expect(result.keyPrefix).toBe("example/dev/");
    expect(result.credentials).toContain("kubectl -n eso create secret generic vault-token");
  });

  it("drops settings the chosen sign-in method does not use", () => {
    const draft = {
      ...emptyDraft(azure),
      name: "kv",
      config: { vaultUrl: "https://example.vault.azure.net", tenantId: " " },
      method: "workloadIdentity",
      serviceAccount: "eso-azure",
      secretName: "left-over",
      params: { identityId: "left-over" },
    };
    const input = draftToInput(draft, azure);
    expect(input.auth).toEqual({ method: "workloadIdentity", serviceAccount: "eso-azure", params: {} });
    expect(input.config).toEqual({ vaultUrl: "https://example.vault.azure.net" });
    expect(preview(draft, azure).ok).toBe(true);
  });

  it("keeps the name and scope when switching provider", () => {
    const draft = { ...emptyDraft(vault), name: "corp", scopeType: "project" as const, scopeId: "p1", config: { server: "x" } };
    const next = switchProvider(draft, azure);
    expect(next).toMatchObject({ name: "corp", scopeType: "project", scopeId: "p1", provider: "azure-key-vault", config: {}, keyPrefix: "{project}-{tier}-" });
  });

  it("round-trips a saved store, keeping the provider's default prefix", () => {
    const draft = draftFrom({
      name: "corp",
      description: "",
      provider: "vault",
      config: { server: "https://v" },
      auth: { method: "token", secretName: "t", params: {} },
      tiers: ["prod"],
      refreshInterval: "1h",
      scope: { type: "global" },
    });
    expect(draft.keyPrefix).toBe("{project}/{tier}/");
    expect(draftToInput(draft, vault)).toMatchObject({ tiers: ["prod"], auth: { method: "token", secretName: "t" } });
  });

  it("quotes YAML scalars Kubernetes would misread", () => {
    expect(toYaml({ a: "on", b: "1.0", c: "plain", d: "has space" })).toBe('a: "on"\nb: "1.0"\nc: plain\nd: "has space"\n');
  });
});
