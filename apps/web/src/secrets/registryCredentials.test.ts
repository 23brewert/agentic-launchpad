import { describe, expect, it } from "vitest";
import { checkRegistryDraft, emptyRegistryDraft, registryDraftFrom, registryDraftToInput } from "./registryCredentials.js";

describe("registry credential form", () => {
  it("tidies pasted URLs and fills default property names", () => {
    const draft = { ...emptyRegistryDraft("corp-vault"), name: "ghcr", registry: "https://ghcr.io/example/", key: "registries/ghcr", usernameProperty: "", passwordProperty: "token" };
    expect(registryDraftToInput(draft)).toMatchObject({ registry: "ghcr.io/example", usernameProperty: "username", passwordProperty: "token", scope: { type: "global" } });
  });

  it("checks which images the prefix covers", () => {
    const draft = { ...emptyRegistryDraft("corp-vault"), name: "ghcr", registry: "ghcr.io/example", key: "registries/ghcr" };
    expect(checkRegistryDraft(draft, "ghcr.io/example/web:1.0.0")).toMatchObject({ ok: true, secretName: "registry-ghcr", covers: true });
    expect(checkRegistryDraft(draft, "ghcr.io/example-other/web:1.0.0")).toMatchObject({ ok: true, covers: false });
  });

  it("explains what is missing", () => {
    const result = checkRegistryDraft({ ...emptyRegistryDraft("corp-vault"), name: "ghcr", key: "../x" }, "");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join(" ")).toMatch(/registry/);
  });

  it("round-trips a saved credential", () => {
    const saved = { name: "ghcr", description: "", registry: "ghcr.io", store: "s", key: "k", usernameProperty: "u", passwordProperty: "p", tiers: ["dev" as const], scope: { type: "project" as const, id: "abc" } };
    expect(registryDraftToInput(registryDraftFrom(saved))).toEqual(saved);
  });
});
