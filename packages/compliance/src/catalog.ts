import { CATALOG_KINDS, type CatalogKind, DEFAULT_CATALOG_REPLICAS, envPrefix } from "@launchpad/deploy";

export interface CatalogEntry {
  kind: CatalogKind;
  title: string;
  description: string;
  /** Environment variables injected into each service that `uses` the dependency; NAME is the dependency name in upper case. */
  env: string[];
  example: string;
}

/**
 * Managed services an app can declare under `dependencies` in launchpad.yaml.
 * Each environment gets its own instance: one pod in dev and test, a
 * replicated set in stage and prod unless the org changes that.
 */
export const SERVICE_CATALOG: CatalogEntry[] = [
  {
    kind: "postgres",
    title: "PostgreSQL",
    description: "A PostgreSQL database run by CloudNativePG, with backups in stage and prod.",
    env: ["NAME_URL (postgresql:// connection URI with credentials)"],
    example: "- name: db\n  kind: postgres\n  storage: { dev: 5Gi, prod: 50Gi }",
  },
  {
    kind: "redis",
    title: "Redis",
    description: "A Redis cache or queue run by the OT-Container-Kit operator, with Sentinel failover in stage and prod.",
    env: ["NAME_HOST", "NAME_PORT", "NAME_PASSWORD"],
    example: "- name: cache\n  kind: redis",
  },
  {
    kind: "bucket",
    title: "Object storage bucket",
    description: "An S3-compatible bucket on the environment's MinIO tenant. Use it for uploads and files instead of the container filesystem.",
    env: ["NAME_ENDPOINT", "NAME_BUCKET", "NAME_ACCESS_KEY_ID", "NAME_SECRET_ACCESS_KEY"],
    example: "- name: uploads\n  kind: bucket\n  storage: 20Gi",
  },
];

if (SERVICE_CATALOG.length !== CATALOG_KINDS.length) throw new Error("SERVICE_CATALOG is missing a catalog kind");

export function catalogForAgents() {
  return {
    defaults: { replicas: DEFAULT_CATALOG_REPLICAS },
    envNaming: `Variables are prefixed with the dependency name in upper case, hyphens as underscores (for example "order-db" becomes ${envPrefix("order-db")}_URL).`,
    services: SERVICE_CATALOG,
  };
}
