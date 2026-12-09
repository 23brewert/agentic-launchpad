import { BUILTIN_CATALOG_IMAGES } from "@launchpad/deploy";
import { describe, expect, it } from "vitest";
import { CatalogImages, catalogImageSource } from "./catalog-images.js";

function settingsWith(value: unknown) {
  return { getSetting: async () => (value === undefined ? undefined : { value }) } as never;
}

describe("catalogImageSource", () => {
  it("runs Redis on a fresh install with no chart or portal images", async () => {
    const images = await catalogImageSource(settingsWith(undefined), undefined).effective();
    expect(images.redis?.default).toBe(BUILTIN_CATALOG_IMAGES.redis.default);
    expect(images["redis-sentinel"]?.default).toBeDefined();
    expect(images.postgres?.["18"]).toMatch(/cloudnative-pg\/postgresql:18\./);
  });

  it("lets the chart replace a built-in image and the portal replace both", async () => {
    const seed = { redis: { default: "registry.example.com/opstree/redis:v8.2.1" } };
    expect((await catalogImageSource(settingsWith(undefined), seed).effective()).redis?.default).toBe(seed.redis.default);
    const portal = { redis: { default: "registry.example.internal/redis:v8.2.1" } };
    expect((await catalogImageSource(settingsWith(portal), seed).effective()).redis?.default).toBe(portal.redis.default);
  });

  it("refuses moving tags", () => {
    expect(CatalogImages.safeParse({ redis: { default: "quay.io/opstree/redis:latest" } }).success).toBe(false);
    expect(CatalogImages.safeParse({ redis: { default: "quay.io/opstree/redis" } }).success).toBe(false);
    expect(CatalogImages.safeParse({ redis: { "8": "quay.io/opstree/redis:v8.2.1" } }).success).toBe(true);
  });
});
