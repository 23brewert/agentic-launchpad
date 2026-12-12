import { describe, expect, it } from "vitest";
import { normalizeImageRepository, RegistryCredentialInput, registryCovers, registryHost } from "./registry.js";

describe("registry credentials", () => {
  it("normalizes image references", () => {
    expect(normalizeImageRepository("nginx")).toBe("docker.io/library/nginx");
    expect(normalizeImageRepository("bitnami/redis:7")).toBe("docker.io/bitnami/redis");
    expect(normalizeImageRepository("ghcr.io/Example/Web:1.2@sha256:abc")).toBe("ghcr.io/example/web");
    expect(normalizeImageRepository("registry.example.internal:5000/team/app@sha256:abc")).toBe("registry.example.internal:5000/team/app");
  });

  it("matches a registry prefix only on path boundaries", () => {
    expect(registryCovers("ghcr.io/example", "ghcr.io/example/web@sha256:abc")).toBe(true);
    expect(registryCovers("ghcr.io", "ghcr.io/other/web:1")).toBe(true);
    expect(registryCovers("ghcr.io/example", "ghcr.io/example-other/web:1")).toBe(false);
    expect(registryCovers("docker.io/library", "nginx:1")).toBe(true);
    expect(registryHost("registry.example.internal:5000/team")).toBe("registry.example.internal:5000");
  });

  it("validates input and fills defaults", () => {
    const parsed = RegistryCredentialInput.parse({ name: "ghcr", registry: "GHCR.io/Example", store: "corp-vault", key: "registries/ghcr", scope: { type: "global" } });
    expect(parsed).toMatchObject({ registry: "ghcr.io/example", usernameProperty: "username", passwordProperty: "password", tiers: ["dev", "test", "stage", "prod"] });
    expect(RegistryCredentialInput.safeParse({ name: "x", registry: "https://ghcr.io", store: "s", key: "k", scope: { type: "global" } }).success).toBe(false);
    expect(RegistryCredentialInput.safeParse({ name: "x", registry: "ghcr.io", store: "s", key: "../k", scope: { type: "global" } }).success).toBe(false);
  });
});
