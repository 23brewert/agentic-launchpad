import {
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  RegistryCredentialInput,
  type RegistryCredentialInputRaw,
  registryCovers,
  type SecretStoreScope,
} from "@launchpad/core";

/** Form state for a registry credential. Empty strings mean "not set". */
export interface RegistryDraft {
  name: string;
  description: string;
  registry: string;
  store: string;
  key: string;
  usernameProperty: string;
  passwordProperty: string;
  tiers: EnvironmentTier[];
  scopeType: SecretStoreScope["type"];
  scopeId: string;
}

export function emptyRegistryDraft(store = ""): RegistryDraft {
  return {
    name: "",
    description: "",
    registry: "",
    store,
    key: "",
    usernameProperty: "username",
    passwordProperty: "password",
    tiers: [...ENVIRONMENT_TIERS],
    scopeType: "global",
    scopeId: "",
  };
}

export function registryDraftFrom(c: RegistryCredentialInput): RegistryDraft {
  return {
    name: c.name,
    description: c.description,
    registry: c.registry,
    store: c.store,
    key: c.key,
    usernameProperty: c.usernameProperty,
    passwordProperty: c.passwordProperty,
    tiers: [...c.tiers],
    scopeType: c.scope.type,
    scopeId: c.scope.type === "global" ? "" : c.scope.id,
  };
}

export function registryDraftToInput(d: RegistryDraft): RegistryCredentialInputRaw {
  return {
    name: d.name.trim(),
    description: d.description.trim(),
    registry: d.registry.trim().replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    store: d.store,
    key: d.key.trim(),
    usernameProperty: d.usernameProperty.trim() || "username",
    passwordProperty: d.passwordProperty.trim() || "password",
    tiers: d.tiers,
    scope: d.scopeType === "global" ? { type: "global" } : { type: d.scopeType, id: d.scopeId },
  };
}

export type RegistryCheck = { ok: true; secretName: string; example: string; covers: boolean } | { ok: false; issues: string[] };

/**
 * What the form would save: the pull secret each environment gets, and
 * whether an example image is covered, so admins can check the prefix.
 */
export function checkRegistryDraft(d: RegistryDraft, exampleImage: string): RegistryCheck {
  const parsed = RegistryCredentialInput.safeParse(registryDraftToInput(d));
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`) };
  return {
    ok: true,
    secretName: `registry-${parsed.data.name}`,
    example: exampleImage,
    covers: exampleImage.trim() !== "" && registryCovers(parsed.data.registry, exampleImage.trim()),
  };
}
