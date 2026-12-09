import { type Action, MOVING_TAGS, parseImageRef } from "@launchpad/core";
import type { Actor, Resource, SettingsRepository } from "@launchpad/db";
import { BUILTIN_CATALOG_IMAGES, type RenderContext } from "@launchpad/deploy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

export type CatalogImageMap = NonNullable<RenderContext["catalogImages"]>;

export const CATALOG_IMAGE_KINDS = ["postgres", "redis", "redis-sentinel", "bucket"] as const;
const SETTING = "catalog_images" as const;

/** An image reference with a version tag or a digest, never a moving tag such as latest. */
const PinnedCatalogImage = z
  .string()
  .min(1)
  .max(512)
  .superRefine((value, ctx) => {
    try {
      const ref = parseImageRef(value);
      if (!ref.tag && !ref.digest) ctx.addIssue({ code: "custom", message: `${value} needs a version tag or a digest, for example quay.io/opstree/redis:v8.0.3` });
      if (ref.tag && !ref.digest && (MOVING_TAGS as readonly string[]).includes(ref.tag.toLowerCase())) {
        ctx.addIssue({ code: "custom", message: `"${ref.tag}" moves with every release; use a version tag or a digest` });
      }
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });

/** Version key: "default" (used when launchpad.yaml names no version) or a major version such as "18". */
const VersionKey = z.string().regex(/^(default|\d+(\.\d+)*)$/, { message: 'use "default" or a version such as "18"' });

export const CatalogImages = z.partialRecord(z.enum(CATALOG_IMAGE_KINDS), z.record(VersionKey, PinnedCatalogImage));

/**
 * Catalog images come from three places, later ones winning for the same kind
 * and version: Launchpad's built-in images, the chart's catalogImages
 * (LAUNCHPAD_CATALOG_IMAGES), and what platform admins set on Admin > Images
 * and mirrors. A fresh install can run every catalog service without any of
 * the last two.
 */
export function catalogImageSource(settings: SettingsRepository, seed: CatalogImageMap | undefined) {
  async function saved(): Promise<CatalogImageMap> {
    const row = await settings.getSetting(SETTING);
    const parsed = CatalogImages.safeParse(row?.value ?? {});
    return parsed.success ? (parsed.data as CatalogImageMap) : {};
  }
  return {
    saved,
    async effective(): Promise<CatalogImageMap> {
      const portal = await saved();
      const out: CatalogImageMap = {};
      for (const kind of CATALOG_IMAGE_KINDS) {
        const merged = { ...BUILTIN_CATALOG_IMAGES[kind], ...(seed?.[kind] ?? {}), ...(portal[kind] ?? {}) };
        if (Object.keys(merged).length) out[kind] = merged;
      }
      return out;
    },
  };
}
export type CatalogImageSource = ReturnType<typeof catalogImageSource>;

export function registerCatalogImageRoutes(
  app: FastifyInstance,
  deps: {
    settings: SettingsRepository;
    seed: CatalogImageMap | undefined;
    source: CatalogImageSource;
    authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
    actorOf(request: FastifyRequest): Actor;
  },
) {
  const PLATFORM: Resource = { type: "global" };

  app.get("/api/v1/admin/catalog-images", async () => {
    const [portal, effective] = await Promise.all([deps.source.saved(), deps.source.effective()]);
    const rows = CATALOG_IMAGE_KINDS.flatMap((kind) =>
      Object.entries(effective[kind] ?? {}).map(([version, image]) => ({
        kind,
        version,
        image,
        source:
          portal[kind]?.[version] !== undefined
            ? ("portal" as const)
            : deps.seed?.[kind]?.[version] !== undefined
              ? ("chart" as const)
              : ("built-in" as const),
        ...(portal[kind]?.[version] !== undefined && (deps.seed?.[kind]?.[version] ?? BUILTIN_CATALOG_IMAGES[kind][version])
          ? { replaces: deps.seed?.[kind]?.[version] ?? BUILTIN_CATALOG_IMAGES[kind][version] }
          : {}),
      })),
    );
    return { items: rows, kinds: CATALOG_IMAGE_KINDS };
  });

  /** Replaces the portal's catalog images. Chart values still apply where the portal sets nothing. */
  app.put("/api/v1/admin/catalog-images", async (request, reply) => {
    const parsed = z.object({ images: CatalogImages }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await deps.authorize(request, "org.manage", PLATFORM);
    await deps.settings.putSetting(deps.actorOf(request), SETTING, parsed.data.images as Record<string, unknown>);
    return { images: await deps.source.saved() };
  });
}
