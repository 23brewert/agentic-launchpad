import type { EnvVar } from "./catalog.js";
import { RenderError, type K8sObject, type RenderContext } from "./context.js";
import { commonLabels } from "./labels.js";
import { forTier, type LaunchpadSpec, type Service } from "./spec.js";

const ESO_API = "external-secrets.io/v1";

/** Kubernetes Secret an ExternalSecret writes, kept apart from catalog secret names. */
export function externalSecretTarget(name: string): string {
  return `ext-${name}`;
}

/** Per-environment ClusterSecretStore, usable only from that environment's namespace. */
export function secretStoreObjectName(ns: string, store: string): string {
  return `${ns}-${store}`;
}

/** Data key inside the synced Secret for a single-value secret. */
export const SINGLE_VALUE_KEY = "value";

export function secretEnvVars(svc: Service, spec: LaunchpadSpec): EnvVar[] {
  const declared = new Map(spec.secrets.map((s) => [s.name, s]));
  return Object.entries(svc.secretEnv).map(([name, use]) => {
    const [secret, property] = use.split(/\.(.*)/s, 2) as [string, string | undefined];
    if (!declared.has(secret)) throw new RenderError(`secretEnv ${name} uses undeclared secret "${secret}"`);
    return { name, valueFrom: { secretKeyRef: { name: externalSecretTarget(secret), key: property ?? SINGLE_VALUE_KEY } } };
  });
}

/**
 * ExternalSecret objects for the spec's secrets, plus one ClusterSecretStore
 * per store used. Each store object is limited to this namespace, and every
 * key sits under the store's prefix for the project and tier, so one project
 * cannot read another's secrets through a shared store.
 */
export function secretObjects(spec: LaunchpadSpec, ctx: RenderContext, ns: string): K8sObject[] {
  if (spec.secrets.length === 0) return [];
  const labels = commonLabels(ctx);
  const stores = ctx.secretStores ?? {};
  const objects: K8sObject[] = [];
  const used = new Set<string>();

  for (const secret of spec.secrets) {
    const store = stores[secret.store];
    if (!store) {
      throw new RenderError(
        `secret "${secret.name}" uses store "${secret.store}", which ${ctx.project} cannot use in ${ctx.tier}; list_secret_stores shows the stores it can use`,
      );
    }
    const key = forTier<string | undefined>(secret.key, ctx.tier, undefined);
    if (!key) throw new RenderError(`secret "${secret.name}" has no key for ${ctx.tier}`);
    const remoteKey = `${store.keyPrefix}${key}`;
    used.add(secret.store);
    objects.push({
      apiVersion: ESO_API,
      kind: "ExternalSecret",
      metadata: { name: secret.name, namespace: ns, labels },
      spec: {
        refreshInterval: store.refreshInterval,
        secretStoreRef: { kind: "ClusterSecretStore", name: secretStoreObjectName(ns, secret.store) },
        target: { name: externalSecretTarget(secret.name), creationPolicy: "Owner", deletionPolicy: "Retain" },
        data: secret.properties
          ? secret.properties.map((property) => ({ secretKey: property, remoteRef: { key: remoteKey, property } }))
          : [{ secretKey: SINGLE_VALUE_KEY, remoteRef: { key: remoteKey } }],
      },
    });
  }

  const storeObjects = [...used].sort().map(
    (name): K8sObject => ({
      apiVersion: ESO_API,
      kind: "ClusterSecretStore",
      metadata: { name: secretStoreObjectName(ns, name), labels },
      spec: {
        provider: stores[name]!.provider,
        conditions: [{ namespaces: [ns] }],
      },
    }),
  );
  return [...storeObjects, ...objects];
}
