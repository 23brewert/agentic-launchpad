import {
  type Action,
  Branding,
  BrandingOverrides,
  CreateRegistryMirrorInput,
  OverridableFields,
  UpgradePolicy,
} from "@launchpad/core";
import { type Actor, companyPolicyFrom, type Repository, type Resource, type SettingsRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";

export interface SettingsRouteDeps {
  repo: Repository;
  settings: SettingsRepository;
  /** Branding from LAUNCHPAD_BRAND_* settings; the portal's saved overrides apply on top. */
  envBranding: Branding;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
// Platform-wide settings: only a binding at global scope grants org.manage here, which means platform admins.
const PLATFORM: Resource = { type: "global" };

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
  return undefined;
}

/** Effective branding: environment defaults with the portal's saved overrides on top. */
export async function effectiveBranding(settings: SettingsRepository, envBranding: Branding): Promise<Branding> {
  const saved = await settings.getSetting("branding");
  if (!saved) return envBranding;
  const overrides = BrandingOverrides.safeParse(saved.value);
  if (!overrides.success) return envBranding;
  const merged = Branding.safeParse({ ...envBranding, ...overrides.data, accent: { ...envBranding.accent, ...overrides.data.accent } });
  return merged.success ? merged.data : envBranding;
}

/** Admin settings: branding, upgrade policy and registry mirrors. */
export function registerSettingsRoutes(app: FastifyInstance, deps: SettingsRouteDeps): void {
  const { settings, authorize, actorOf } = deps;

  app.get("/api/v1/admin/branding", async () => {
    const saved = await settings.getSetting("branding");
    return {
      overrides: saved?.value ?? {},
      defaults: deps.envBranding,
      effective: await effectiveBranding(settings, deps.envBranding),
      updatedBy: saved?.updatedBy ?? null,
      updatedAt: saved?.updatedAt ?? null,
    };
  });

  app.put("/api/v1/admin/branding", async (request, reply) => {
    const input = parse(BrandingOverrides, request.body, reply);
    if (!input) return reply;
    await authorize(request, "org.manage", PLATFORM);
    // Validate the combination too, so a saved override can never break the sign-in page.
    const combined = Branding.safeParse({ ...deps.envBranding, ...input, accent: { ...deps.envBranding.accent, ...input.accent } });
    if (!combined.success) return reply.code(400).send({ error: "invalid_request", issues: combined.error.issues });
    await settings.putSetting(actorOf(request), "branding", input as Record<string, unknown>);
    return effectiveBranding(settings, deps.envBranding);
  });

  app.delete("/api/v1/admin/branding", async (request, reply) => {
    await authorize(request, "org.manage", PLATFORM);
    await settings.deleteSetting(actorOf(request), "branding");
    return reply.code(204).send();
  });

  // Readable by every signed-in user and agent: skills follow it when they open upgrade PRs.
  app.get("/api/v1/admin/upgrade-policy", async () => {
    const saved = await settings.getSetting("upgrade_policy");
    const { policy, overridable, isDefault } = companyPolicyFrom(saved?.value);
    return {
      policy,
      // Fields teams and projects may loosen or change; the rest they may only tighten.
      overridable,
      isDefault,
      updatedBy: saved?.updatedBy ?? null,
      updatedAt: saved?.updatedAt ?? null,
    };
  });

  app.put("/api/v1/admin/upgrade-policy", async (request, reply) => {
    const input = parse(UpgradePolicy, request.body, reply);
    if (!input) return reply;
    const body = (request.body ?? {}) as { overridable?: unknown };
    const overridable = body.overridable === undefined ? undefined : parse(OverridableFields, body.overridable, reply);
    if (body.overridable !== undefined && !overridable) return reply;
    const company = await deps.repo.getCompany();
    // Company-level policy: platform admins, or org unit admins on the company.
    await authorize(request, "org.manage", company ? { type: "org_unit", id: company.id } : PLATFORM);
    // Saving without overridable keeps the list already stored.
    const kept = companyPolicyFrom((await settings.getSetting("upgrade_policy"))?.value).overridable;
    const value = { ...input, overridable: overridable ?? kept };
    await settings.putSetting(actorOf(request), "upgrade_policy", value as unknown as Record<string, unknown>);
    return { policy: input, overridable: value.overridable, isDefault: false };
  });

  app.get("/api/v1/admin/registry-mirrors", async () => ({ items: await settings.listMirrors() }));

  app.post("/api/v1/admin/registry-mirrors", async (request, reply) => {
    const input = parse(CreateRegistryMirrorInput, request.body, reply);
    if (!input) return reply;
    await authorize(request, "org.manage", PLATFORM);
    return reply.code(201).send(await settings.createMirror(actorOf(request), input));
  });

  app.delete<{ Params: { id: string } }>("/api/v1/admin/registry-mirrors/:id", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "org.manage", PLATFORM);
    await settings.deleteMirror(actorOf(request), request.params.id);
    return reply.code(204).send();
  });
}
