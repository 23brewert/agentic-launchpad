import {
  buildStoreProvider,
  credentialsCommand,
  DEFAULT_SECRETS_NAMESPACE,
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  keyPrefixFor,
  type SecretProviderSpec,
  SecretStoreInput,
  type SecretStoreInputRaw,
  type SecretStoreScope,
  secretProvider,
} from "@launchpad/core";

/** Form state for a secret store. Empty strings mean "not set". */
export interface StoreDraft {
  name: string;
  description: string;
  provider: string;
  config: Record<string, string>;
  method: string;
  secretName: string;
  serviceAccount: string;
  params: Record<string, string>;
  keyPrefix: string;
  tiers: EnvironmentTier[];
  refreshInterval: string;
  scopeType: SecretStoreScope["type"];
  scopeId: string;
}

export function emptyDraft(provider: SecretProviderSpec): StoreDraft {
  return {
    name: "",
    description: "",
    provider: provider.id,
    config: {},
    method: provider.auth[0]!.id,
    secretName: "",
    serviceAccount: "",
    params: {},
    keyPrefix: provider.defaultKeyPrefix,
    tiers: [...ENVIRONMENT_TIERS],
    refreshInterval: "1h",
    scopeType: "global",
    scopeId: "",
  };
}

export function draftFrom(store: SecretStoreInput): StoreDraft {
  return {
    name: store.name,
    description: store.description,
    provider: store.provider,
    config: { ...store.config },
    method: store.auth.method,
    secretName: store.auth.secretName ?? "",
    serviceAccount: store.auth.serviceAccount ?? "",
    params: { ...store.auth.params },
    keyPrefix: store.keyPrefix ?? secretProvider(store.provider)?.defaultKeyPrefix ?? "",
    tiers: [...store.tiers],
    refreshInterval: store.refreshInterval,
    scopeType: store.scope.type,
    scopeId: store.scope.type === "global" ? "" : store.scope.id,
  };
}

/** Switching provider keeps the name, scope and tiers and resets everything provider specific. */
export function switchProvider(draft: StoreDraft, provider: SecretProviderSpec): StoreDraft {
  const fresh = emptyDraft(provider);
  return { ...fresh, name: draft.name, description: draft.description, tiers: draft.tiers, refreshInterval: draft.refreshInterval, scopeType: draft.scopeType, scopeId: draft.scopeId };
}

function nonEmpty(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v !== ""));
}

/** The request body for the API, dropping settings the chosen sign-in method does not use. */
export function draftToInput(draft: StoreDraft, provider: SecretProviderSpec): SecretStoreInputRaw {
  const method = provider.auth.find((a) => a.id === draft.method);
  const paramKeys = new Set(method?.params.map((p) => p.key));
  const scope: SecretStoreScope = draft.scopeType === "global" ? { type: "global" } : { type: draft.scopeType, id: draft.scopeId };
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    provider: draft.provider,
    config: nonEmpty(draft.config),
    auth: {
      method: draft.method,
      ...(method?.secretKeys.length && draft.secretName.trim() ? { secretName: draft.secretName.trim() } : {}),
      ...(method?.serviceAccount && draft.serviceAccount.trim() ? { serviceAccount: draft.serviceAccount.trim() } : {}),
      params: nonEmpty(Object.fromEntries(Object.entries(draft.params).filter(([k]) => paramKeys.has(k)))),
    },
    keyPrefix: draft.keyPrefix.trim(),
    tiers: draft.tiers,
    refreshInterval: draft.refreshInterval.trim() || "1h",
    scope,
  };
}

/** Minimal YAML for previews: plain maps, lists and strings, which is all a store object holds. */
export function toYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  const scalar = (v: unknown) => {
    const s = String(v);
    return /^[A-Za-z0-9_./:@-]+$/.test(s) && !/^(true|false|yes|no|on|off|null|~|[0-9.]+)$/i.test(s) ? s : JSON.stringify(s);
  };
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          const inner = toYaml(item, indent + 2).trimStart();
          return `${pad}- ${inner}`;
        }
        return `${pad}- ${scalar(item)}\n`;
      })
      .join("");
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        if (v !== null && typeof v === "object") {
          const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
          return empty ? `${pad}${k}: ${Array.isArray(v) ? "[]" : "{}"}\n` : `${pad}${k}:\n${toYaml(v, indent + 2)}`;
        }
        return `${pad}${k}: ${scalar(v)}\n`;
      })
      .join("");
  }
  return `${pad}${scalar(value)}\n`;
}

export type Preview =
  | { ok: true; yaml: string; keyPrefix: string; credentials?: string }
  | { ok: false; issues: string[] };

/**
 * What the store looks like on a cluster for an example project's dev
 * environment, and the command that creates its credentials, or the reasons
 * the settings are not valid yet.
 */
export function preview(draft: StoreDraft, provider: SecretProviderSpec, namespace = DEFAULT_SECRETS_NAMESPACE): Preview {
  const raw = draftToInput(draft, provider);
  // Scope ids are checked by the API; preview only the provider settings.
  const parsed = SecretStoreInput.safeParse({ ...raw, name: raw.name || "example", scope: { type: "global" } });
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.filter((i) => i.path[0] !== "name").map((i) => i.message) };
  }
  const target = { project: "example", tier: "dev" as const, namespace };
  const object = {
    apiVersion: "external-secrets.io/v1",
    kind: "ClusterSecretStore",
    metadata: { name: `example-dev-${parsed.data.name}` },
    spec: { provider: buildStoreProvider(parsed.data, target), conditions: [{ namespaces: ["example-dev"] }] },
  };
  const credentials = credentialsCommand(parsed.data, namespace);
  return { ok: true, yaml: toYaml(object), keyPrefix: keyPrefixFor(parsed.data, target), ...(credentials ? { credentials } : {}) };
}
