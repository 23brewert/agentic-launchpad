import { z } from "zod";
import { ENVIRONMENT_TIERS, EnvironmentTier } from "./environments.js";
import { SecretStoreName, SecretStoreScope } from "./secrets.js";

/**
 * Registry credentials: how environments pull images from a private registry.
 * Launchpad stores only where the username and token live in a secret store;
 * External Secrets syncs them into each environment as a
 * kubernetes.io/dockerconfigjson Secret that the services' ServiceAccounts use
 * as an image pull secret.
 */

/** A registry host, optionally with a path prefix: ghcr.io, ghcr.io/example-org, registry.example.internal:5000/team. */
export const RegistryPrefix = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9._-]+)*$/, {
    message: "use a registry host with an optional path, such as ghcr.io or ghcr.io/example-org",
  });

const Property = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, { message: "use letters, digits, - _ and ." });

export const RegistryCredentialInput = z
  .object({
    /** Object name in each environment: registry-<name>. */
    name: z
      .string()
      .min(1)
      .max(40)
      .regex(/^[a-z]([-a-z0-9]*[a-z0-9])?$/, { message: "use lowercase letters, digits and hyphens, starting with a letter" }),
    description: z.string().max(500).default(""),
    registry: RegistryPrefix,
    /** A secret store connected under Admin, Secret stores. */
    store: SecretStoreName,
    /** Full key in the store. Unlike app secrets it is not under the project's prefix: one admin-set key serves every project in scope. */
    key: z
      .string()
      .min(1)
      .max(300)
      .regex(/^[A-Za-z0-9_.\-/]+$/, { message: "use letters, digits, - _ . and /" })
      .refine((v) => !v.split("/").includes(".."), { message: "a key cannot contain .." }),
    usernameProperty: Property.default("username"),
    passwordProperty: Property.default("password"),
    tiers: z.array(EnvironmentTier).min(1).default([...ENVIRONMENT_TIERS]),
    scope: SecretStoreScope,
  })
  .strict();
export type RegistryCredentialInput = z.infer<typeof RegistryCredentialInput>;
export type RegistryCredentialInputRaw = z.input<typeof RegistryCredentialInput>;

/** The image's registry and repository path, with Docker Hub spelled out: nginx becomes docker.io/library/nginx. */
export function normalizeImageRepository(ref: string): string {
  const withoutDigest = ref.split("@")[0]!;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  const repo = (colon > lastSlash ? withoutDigest.slice(0, colon) : withoutDigest).toLowerCase();
  const first = repo.split("/")[0]!;
  const hasHost = repo.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  if (hasHost) return repo;
  return repo.includes("/") ? `docker.io/${repo}` : `docker.io/library/${repo}`;
}

/** Whether a credential for this registry prefix covers the image. */
export function registryCovers(registry: string, imageRef: string): boolean {
  const repo = normalizeImageRepository(imageRef);
  const prefix = registry.toLowerCase().replace(/\/+$/, "");
  return repo === prefix || repo.startsWith(`${prefix}/`);
}

/** The host part of a registry prefix: the key in .dockerconfigjson auths. */
export function registryHost(registry: string): string {
  return registry.split("/")[0]!;
}

/** What projects and agents see of a credential: no store or key. */
export interface RegistryCredentialSummary {
  name: string;
  description: string;
  registry: string;
  tiers: EnvironmentTier[];
  scope: SecretStoreScope["type"];
}
