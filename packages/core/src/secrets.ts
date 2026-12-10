import { z } from "zod";
import { ENVIRONMENT_TIERS, EnvironmentTier } from "./environments.js";

/**
 * Secret stores: the org's secret managers (Vault, Akeyless, Infisical, Azure
 * Key Vault and so on), connected to clusters through the External Secrets
 * Operator. Launchpad stores only where a manager is and how the cluster signs
 * in to it. Credentials stay in a Kubernetes Secret the cluster admin creates
 * in the operator's namespace, and secret values never pass through Launchpad,
 * its API or the agents that use it.
 */

/** External Secrets Operator release the docs, wizard and rendered objects target. */
export const EXTERNAL_SECRETS_CHART_VERSION = "2.15.0";
export const EXTERNAL_SECRETS_API_VERSION = "external-secrets.io/v1";
/** Namespace the operator runs in, and where store credentials live. */
export const DEFAULT_SECRETS_NAMESPACE = "external-secrets";

export interface SecretFieldSpec {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: readonly string[];
  default?: string;
}

export interface SecretAuthSpec {
  id: string;
  label: string;
  help: string;
  /**
   * Keys of the credentials Secret the cluster admin creates in the operator
   * namespace. Empty when the method uses an identity instead of a secret.
   */
  secretKeys: readonly string[];
  /** Kubernetes ServiceAccount in the operator namespace whose identity signs in. */
  serviceAccount?: "required" | "optional";
  /** Non-secret settings of this sign-in method. */
  params: readonly SecretFieldSpec[];
}

export interface SecretProviderSpec {
  id: string;
  label: string;
  /** Key under spec.provider in the External Secrets store. */
  esoProvider: string;
  docsUrl: string;
  fields: readonly SecretFieldSpec[];
  auth: readonly SecretAuthSpec[];
  /**
   * Default prefix for every key a project reads. {project} and {tier} are
   * replaced, so a store shared by many projects only reaches each project's
   * own secrets. Admins can change it.
   */
  defaultKeyPrefix: string;
  /** What a key looks like in this manager, for agents and people. */
  keyHint: string;
  /** Whether a key can name a field inside a structured secret. */
  properties: boolean;
}

const vaultAuth: SecretAuthSpec[] = [
  {
    id: "kubernetes",
    label: "Kubernetes auth",
    help: "The operator signs in with a ServiceAccount token bound to a Vault role. No static credentials.",
    secretKeys: [],
    serviceAccount: "required",
    params: [
      { key: "role", label: "Role", required: true, placeholder: "launchpad" },
      { key: "mountPath", label: "Auth mount path", default: "kubernetes" },
      { key: "audience", label: "Token audience", default: "vault", help: "Vault 1.21 and later require an audience on Kubernetes roles." },
    ],
  },
  {
    id: "approle",
    label: "AppRole",
    help: "Role ID here, secret ID in the credentials Secret.",
    secretKeys: ["secret-id"],
    params: [
      { key: "roleId", label: "Role ID", required: true },
      { key: "mountPath", label: "Auth mount path", default: "approle" },
    ],
  },
  { id: "token", label: "Token", help: "A Vault token in the credentials Secret. Prefer Kubernetes auth.", secretKeys: ["token"], params: [] },
];

const vaultFields: SecretFieldSpec[] = [
  { key: "server", label: "Server URL", required: true, placeholder: "https://vault.example.internal:8200" },
  { key: "path", label: "KV mount", default: "secret" },
  { key: "version", label: "KV version", options: ["v2", "v1"], default: "v2" },
  { key: "namespace", label: "Namespace", help: "Enterprise namespaces only." },
];

const awsAuth: SecretAuthSpec[] = [
  {
    id: "podIdentity",
    label: "EKS Pod Identity",
    help: "Uses the operator's own pod identity. Associate an IAM role with the operator's ServiceAccount.",
    secretKeys: [],
    params: [],
  },
  {
    id: "irsa",
    label: "IAM roles for service accounts",
    help: "A ServiceAccount annotated with eks.amazonaws.com/role-arn.",
    secretKeys: [],
    serviceAccount: "required",
    params: [],
  },
  {
    id: "accessKey",
    label: "Access key",
    help: "Static IAM user keys. Use only off AWS, and rotate them.",
    secretKeys: ["access-key", "secret-access-key"],
    params: [],
  },
];

const awsFields: SecretFieldSpec[] = [
  { key: "region", label: "Region", required: true, placeholder: "us-east-1" },
  { key: "role", label: "Role to assume", placeholder: "arn:aws:iam::123456789012:role/launchpad-secrets" },
];

const infisicalIdentity = (id: string, label: string, help: string): SecretAuthSpec => ({
  id,
  label,
  help,
  secretKeys: ["identityId"],
  params: [],
});

export const SECRET_PROVIDERS: readonly SecretProviderSpec[] = [
  {
    id: "vault",
    label: "HashiCorp Vault",
    esoProvider: "vault",
    docsUrl: "https://external-secrets.io/latest/provider/hashicorp-vault/",
    fields: vaultFields,
    auth: vaultAuth,
    defaultKeyPrefix: "{project}/{tier}/",
    keyHint: "Path inside the KV mount, for example stripe",
    properties: true,
  },
  {
    id: "openbao",
    label: "OpenBao",
    esoProvider: "vault",
    docsUrl: "https://external-secrets.io/latest/provider/hashicorp-vault/",
    fields: vaultFields.map((f) => (f.key === "server" ? { ...f, placeholder: "https://openbao.example.internal:8200" } : f)),
    auth: vaultAuth,
    defaultKeyPrefix: "{project}/{tier}/",
    keyHint: "Path inside the KV mount, for example stripe",
    properties: true,
  },
  {
    id: "akeyless",
    label: "Akeyless",
    esoProvider: "akeyless",
    docsUrl: "https://external-secrets.io/latest/provider/akeyless/",
    fields: [
      { key: "akeylessGWApiURL", label: "Gateway API URL", default: "https://api.akeyless.io", help: "Your gateway's URL, or the public API." },
    ],
    auth: [
      {
        id: "kubernetes",
        label: "Kubernetes auth",
        help: "The operator signs in with its ServiceAccount through a gateway Kubernetes auth config.",
        secretKeys: [],
        serviceAccount: "optional",
        params: [
          { key: "accessID", label: "Access ID", required: true, placeholder: "p-xxxxxxxx" },
          { key: "k8sConfName", label: "Gateway Kubernetes auth config", required: true },
        ],
      },
      {
        id: "accessKey",
        label: "Access ID and key or cloud identity",
        help: "accessType is one of api_key, access_key, aws_iam, gcp, azure_ad or k8s.",
        secretKeys: ["accessId", "accessType", "accessTypeParam"],
        serviceAccount: "optional",
        params: [],
      },
    ],
    defaultKeyPrefix: "/{project}/{tier}/",
    keyHint: "Item path, for example stripe",
    properties: true,
  },
  {
    id: "infisical",
    label: "Infisical",
    esoProvider: "infisical",
    docsUrl: "https://external-secrets.io/latest/provider/infisical/",
    fields: [
      { key: "hostAPI", label: "API URL", default: "https://app.infisical.com", help: "Self-hosted: the base URL without /api." },
      { key: "projectSlug", label: "Project slug", required: true, placeholder: "{project}", help: "{project} and {tier} are replaced per environment." },
      { key: "environmentSlug", label: "Environment slug", required: true, placeholder: "{tier}" },
      { key: "secretsPath", label: "Secrets path", default: "/" },
      { key: "organizationSlug", label: "Organization slug", help: "Sub-organizations only." },
    ],
    auth: [
      {
        id: "universal",
        label: "Universal auth",
        help: "A machine identity's client ID and secret.",
        secretKeys: ["clientId", "clientSecret"],
        params: [],
      },
      infisicalIdentity("kubernetes", "Kubernetes auth", "A machine identity that trusts the operator's ServiceAccount token."),
      infisicalIdentity("aws", "AWS IAM auth", "A machine identity that trusts the operator's AWS role."),
      infisicalIdentity("azure", "Azure auth", "A machine identity that trusts the operator's managed identity."),
      infisicalIdentity("gcp", "GCP ID token auth", "A machine identity that trusts the operator's GCP service account."),
    ],
    defaultKeyPrefix: "",
    keyHint: "Secret name in the project environment, for example STRIPE_KEY",
    properties: false,
  },
  {
    id: "azure-key-vault",
    label: "Azure Key Vault",
    esoProvider: "azurekv",
    docsUrl: "https://external-secrets.io/latest/provider/azure-key-vault/",
    fields: [
      { key: "vaultUrl", label: "Vault URL", required: true, placeholder: "https://example-vault.vault.azure.net" },
      { key: "tenantId", label: "Tenant ID", help: "Required for a service principal." },
      { key: "environmentType", label: "Cloud", options: ["PublicCloud", "USGovernmentCloud", "ChinaCloud", "GermanCloud"], default: "PublicCloud" },
    ],
    auth: [
      {
        id: "workloadIdentity",
        label: "Workload identity",
        help: "A ServiceAccount annotated with azure.workload.identity/client-id. No static credentials.",
        secretKeys: [],
        serviceAccount: "required",
        params: [],
      },
      {
        id: "servicePrincipal",
        label: "Service principal",
        help: "Client ID and secret of an app registration.",
        secretKeys: ["ClientID", "ClientSecret"],
        params: [],
      },
      {
        id: "managedIdentity",
        label: "Managed identity",
        help: "The node's managed identity.",
        secretKeys: [],
        params: [{ key: "identityId", label: "Identity client ID", help: "Only when the node has more than one identity." }],
      },
    ],
    defaultKeyPrefix: "{project}-{tier}-",
    keyHint: "Secret name (letters, digits and dashes), for example stripe-key",
    properties: true,
  },
  {
    id: "aws-secrets-manager",
    label: "AWS Secrets Manager",
    esoProvider: "aws",
    docsUrl: "https://external-secrets.io/latest/provider/aws-secrets-manager/",
    fields: awsFields,
    auth: awsAuth,
    defaultKeyPrefix: "{project}/{tier}/",
    keyHint: "Secret name, for example stripe",
    properties: true,
  },
  {
    id: "aws-parameter-store",
    label: "AWS Systems Manager Parameter Store",
    esoProvider: "aws",
    docsUrl: "https://external-secrets.io/latest/provider/aws-parameter-store/",
    fields: awsFields,
    auth: awsAuth,
    defaultKeyPrefix: "/{project}/{tier}/",
    keyHint: "Parameter name, for example stripe-key",
    properties: true,
  },
  {
    id: "gcp-secret-manager",
    label: "Google Cloud Secret Manager",
    esoProvider: "gcpsm",
    docsUrl: "https://external-secrets.io/latest/provider/google-secrets-manager/",
    fields: [
      { key: "projectID", label: "Project ID", required: true },
      { key: "location", label: "Location", help: "Regional secrets only, for example us-east1." },
    ],
    auth: [
      {
        id: "workloadIdentity",
        label: "Workload Identity",
        help: "A ServiceAccount bound to a Google service account. On GKE the cluster fields fill themselves in.",
        secretKeys: [],
        serviceAccount: "required",
        params: [
          { key: "clusterProjectID", label: "Cluster project ID" },
          { key: "clusterLocation", label: "Cluster location" },
          { key: "clusterName", label: "Cluster name" },
        ],
      },
      {
        id: "serviceAccountKey",
        label: "Service account key",
        help: "A JSON key file. Use only off Google Cloud, and rotate it.",
        secretKeys: ["secret-access-credentials"],
        params: [],
      },
    ],
    defaultKeyPrefix: "{project}-{tier}-",
    keyHint: "Secret ID (letters, digits, dashes and underscores), for example stripe-key",
    properties: true,
  },
  {
    id: "conjur",
    label: "CyberArk Conjur",
    esoProvider: "conjur",
    docsUrl: "https://external-secrets.io/latest/provider/conjur/",
    fields: [
      { key: "url", label: "URL", required: true, placeholder: "https://conjur.example.internal" },
      { key: "account", label: "Account", required: true },
      { key: "caBundle", label: "CA bundle", help: "Base64 PEM, for a private CA." },
    ],
    auth: [
      {
        id: "jwt",
        label: "JWT",
        help: "The operator's ServiceAccount token through an authn-jwt service.",
        secretKeys: [],
        serviceAccount: "required",
        params: [
          { key: "serviceID", label: "authn-jwt service ID", required: true },
          { key: "audience", label: "Token audience" },
        ],
      },
      { id: "apikey", label: "API key", help: "A host ID and API key.", secretKeys: ["hostid", "apikey"], params: [] },
    ],
    defaultKeyPrefix: "{project}/{tier}/",
    keyHint: "Variable ID, for example stripe-key",
    properties: false,
  },
  {
    id: "1password",
    label: "1Password",
    esoProvider: "onepasswordSDK",
    docsUrl: "https://external-secrets.io/latest/provider/1password-sdk/",
    fields: [{ key: "vault", label: "Vault", required: true }],
    auth: [
      {
        id: "serviceAccount",
        label: "Service account token",
        help: "A 1Password service account with read access to the vault.",
        secretKeys: ["token"],
        params: [],
      },
    ],
    defaultKeyPrefix: "",
    keyHint: "Item and field, for example stripe/credential",
    properties: false,
  },
  {
    id: "doppler",
    label: "Doppler",
    esoProvider: "doppler",
    docsUrl: "https://external-secrets.io/latest/provider/doppler/",
    fields: [
      { key: "project", label: "Project", help: "Required for OIDC. {project} is replaced." },
      { key: "config", label: "Config", help: "Required for OIDC. {tier} is replaced, for example {tier}." },
    ],
    auth: [
      {
        id: "oidc",
        label: "Service account identity (OIDC)",
        help: "The operator's ServiceAccount token. No static credentials.",
        secretKeys: [],
        serviceAccount: "required",
        params: [{ key: "identity", label: "Identity ID", required: true }],
      },
      { id: "serviceToken", label: "Service token", help: "A token scoped to one config.", secretKeys: ["dopplerToken"], params: [] },
    ],
    defaultKeyPrefix: "",
    keyHint: "Secret name, for example STRIPE_KEY",
    properties: false,
  },
  {
    id: "bitwarden",
    label: "Bitwarden Secrets Manager",
    esoProvider: "bitwardensecretsmanager",
    docsUrl: "https://external-secrets.io/latest/provider/bitwarden-secrets-manager/",
    fields: [
      { key: "organizationID", label: "Organization ID", required: true },
      { key: "projectID", label: "Project ID", required: true },
      {
        key: "bitwardenServerSDKURL",
        label: "SDK server URL",
        default: "https://bitwarden-sdk-server.external-secrets.svc.cluster.local:9998",
        help: "Install the operator with bitwarden-sdk-server.enabled=true.",
      },
      { key: "caBundle", label: "SDK server CA bundle", help: "Base64 PEM of the SDK server's CA." },
      { key: "apiURL", label: "API URL", placeholder: "https://api.bitwarden.com" },
      { key: "identityURL", label: "Identity URL", placeholder: "https://identity.bitwarden.com" },
    ],
    auth: [
      { id: "accessToken", label: "Machine account token", help: "A machine account with access to the project.", secretKeys: ["token"], params: [] },
    ],
    defaultKeyPrefix: "",
    keyHint: "Secret name or ID",
    properties: false,
  },
  {
    id: "kubernetes",
    label: "Kubernetes Secrets",
    esoProvider: "kubernetes",
    docsUrl: "https://external-secrets.io/latest/provider/kubernetes/",
    fields: [
      { key: "remoteNamespace", label: "Namespace to read from", required: true, placeholder: "app-secrets" },
      { key: "url", label: "API server URL", help: "Leave empty for this cluster." },
    ],
    auth: [
      {
        id: "serviceAccount",
        label: "ServiceAccount",
        help: "A ServiceAccount allowed to get, list and watch Secrets in that namespace.",
        secretKeys: [],
        serviceAccount: "required",
        params: [],
      },
      { id: "token", label: "Bearer token", help: "A token for another cluster.", secretKeys: ["token"], params: [] },
    ],
    defaultKeyPrefix: "{project}-{tier}-",
    keyHint: "Secret name, for example stripe",
    properties: true,
  },
];

export const SECRET_PROVIDER_IDS = SECRET_PROVIDERS.map((p) => p.id) as [string, ...string[]];

export function secretProvider(id: string): SecretProviderSpec | undefined {
  return SECRET_PROVIDERS.find((p) => p.id === id);
}

/** DNS label: store names appear in launchpad.yaml and in Kubernetes object names. */
export const SecretStoreName = z
  .string()
  .min(1)
  .max(30)
  .regex(/^[a-z]([-a-z0-9]*[a-z0-9])?$/, { message: "use lowercase letters, digits and hyphens, starting with a letter" });

const K8sName = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, { message: "use a Kubernetes object name" });

/** Key prefixes may use {project} and {tier} and must not climb out of their path. */
const KeyPrefix = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_.\-/{}]*$/, { message: "use letters, digits, - _ . / and the placeholders {project} and {tier}" })
  .refine((v) => !v.split("/").includes(".."), { message: "a prefix cannot contain .." })
  .refine((v) => (v.match(/\{[^}]*\}/g) ?? []).every((p) => p === "{project}" || p === "{tier}"), {
    message: "the only placeholders are {project} and {tier}",
  });

const Duration = z.string().regex(/^([0-9]+(s|m|h))+$/, { message: 'use a duration such as "15m" or "1h"' });

export const SecretStoreScope = z.discriminatedUnion("type", [
  z.object({ type: z.literal("global") }).strict(),
  z.object({ type: z.literal("org_unit"), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("project"), id: z.string().uuid() }).strict(),
]);
export type SecretStoreScope = z.infer<typeof SecretStoreScope>;

export const SecretStoreAuth = z
  .object({
    method: z.string().min(1),
    /** Secret in the operator namespace that holds this method's secretKeys. */
    secretName: K8sName.optional(),
    serviceAccount: K8sName.optional(),
    params: z.record(z.string(), z.string().max(500)).default({}),
  })
  .strict();
export type SecretStoreAuth = z.infer<typeof SecretStoreAuth>;

export const SecretStoreInput = z
  .object({
    name: SecretStoreName,
    description: z.string().max(500).default(""),
    provider: z.enum(SECRET_PROVIDER_IDS),
    config: z.record(z.string(), z.string().max(4096)).default({}),
    auth: SecretStoreAuth,
    /** Defaults to the provider's defaultKeyPrefix. */
    keyPrefix: KeyPrefix.optional(),
    tiers: z.array(EnvironmentTier).min(1).default([...ENVIRONMENT_TIERS]),
    refreshInterval: Duration.default("1h"),
    scope: SecretStoreScope,
  })
  .strict()
  .superRefine((input, ctx) => {
    const provider = secretProvider(input.provider)!;
    const known = new Set(provider.fields.map((f) => f.key));
    for (const key of Object.keys(input.config)) {
      if (!known.has(key)) ctx.addIssue({ code: "custom", path: ["config", key], message: `${provider.label} has no setting "${key}"` });
    }
    for (const field of provider.fields) {
      const value = input.config[field.key] ?? field.default;
      if (field.required && !value) ctx.addIssue({ code: "custom", path: ["config", field.key], message: `${field.label} is required` });
      if (value && field.options && !field.options.includes(value)) {
        ctx.addIssue({ code: "custom", path: ["config", field.key], message: `${field.label} is one of ${field.options.join(", ")}` });
      }
    }
    const method = provider.auth.find((a) => a.id === input.auth.method);
    if (!method) {
      ctx.addIssue({
        code: "custom",
        path: ["auth", "method"],
        message: `${provider.label} signs in with ${provider.auth.map((a) => a.id).join(", ")}`,
      });
      return;
    }
    if (method.secretKeys.length > 0 && !input.auth.secretName) {
      ctx.addIssue({ code: "custom", path: ["auth", "secretName"], message: "name the Secret that holds the credentials" });
    }
    if (method.secretKeys.length === 0 && input.auth.secretName) {
      ctx.addIssue({ code: "custom", path: ["auth", "secretName"], message: `${method.label} uses no credentials Secret` });
    }
    if (method.serviceAccount === "required" && !input.auth.serviceAccount) {
      ctx.addIssue({ code: "custom", path: ["auth", "serviceAccount"], message: "name the ServiceAccount the operator signs in as" });
    }
    if (!method.serviceAccount && input.auth.serviceAccount) {
      ctx.addIssue({ code: "custom", path: ["auth", "serviceAccount"], message: `${method.label} uses no ServiceAccount` });
    }
    const params = new Set(method.params.map((p) => p.key));
    for (const key of Object.keys(input.auth.params)) {
      if (!params.has(key)) ctx.addIssue({ code: "custom", path: ["auth", "params", key], message: `${method.label} has no setting "${key}"` });
    }
    for (const p of method.params) {
      if (p.required && !(input.auth.params[p.key] ?? p.default)) {
        ctx.addIssue({ code: "custom", path: ["auth", "params", p.key], message: `${p.label} is required` });
      }
    }
  });
export type SecretStoreInput = z.infer<typeof SecretStoreInput>;
export type SecretStoreInputRaw = z.input<typeof SecretStoreInput>;

export interface StoreTarget {
  project: string;
  tier: EnvironmentTier;
  /**
   * The environment's name. {tier} in a prefix is replaced with it, so two
   * environments on one level (qa and sit) never share keys. Defaults to the level.
   */
  environment?: string;
  /** Operator namespace, where credentials and ServiceAccounts live. */
  namespace?: string;
}

function fill(value: string, target: StoreTarget): string {
  return value
    .replaceAll("{project}", target.project)
    .replaceAll("{tier}", target.environment ?? target.tier);
}

/** The key prefix a project environment's keys are read under. */
export function keyPrefixFor(store: Pick<SecretStoreInput, "provider" | "keyPrefix">, target: StoreTarget): string {
  const prefix = store.keyPrefix ?? secretProvider(store.provider)?.defaultKeyPrefix ?? "";
  return fill(prefix, target);
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ""));
}

/**
 * The External Secrets spec.provider block for one project environment.
 * Credentials are references into the operator namespace; nothing secret is
 * in the output.
 */
export function buildStoreProvider(store: SecretStoreInput, target: StoreTarget): Record<string, unknown> {
  const spec = secretProvider(store.provider);
  if (!spec) throw new Error(`unknown secret provider ${store.provider}`);
  const namespace = target.namespace ?? DEFAULT_SECRETS_NAMESPACE;
  const cfg = (key: string): string | undefined => {
    const field = spec.fields.find((f) => f.key === key);
    const value = store.config[key] ?? field?.default;
    return value ? fill(value, target) : undefined;
  };
  const method = spec.auth.find((a) => a.id === store.auth.method);
  const param = (key: string): string | undefined =>
    store.auth.params[key] ?? method?.params.find((p) => p.key === key)?.default;
  const ref = (key: string) => ({ name: store.auth.secretName!, key, namespace });
  const sa = store.auth.serviceAccount ? { name: store.auth.serviceAccount, namespace } : undefined;
  const m = store.auth.method;

  let body: Record<string, unknown>;
  switch (store.provider) {
    case "vault":
    case "openbao": {
      const auth =
        m === "kubernetes"
          ? { kubernetes: { mountPath: param("mountPath"), role: param("role"), serviceAccountRef: { ...sa, audiences: [param("audience") ?? "vault"] } } }
          : m === "approle"
            ? { appRole: { path: param("mountPath"), roleId: param("roleId"), secretRef: ref("secret-id") } }
            : { tokenSecretRef: ref("token") };
      body = compact({ server: cfg("server"), path: cfg("path"), version: cfg("version"), namespace: cfg("namespace"), auth });
      break;
    }
    case "akeyless": {
      const authSecretRef =
        m === "kubernetes"
          ? { kubernetesAuth: compact({ accessID: param("accessID"), k8sConfName: param("k8sConfName"), serviceAccountRef: sa }) }
          : compact({
              secretRef: { accessID: ref("accessId"), accessType: ref("accessType"), accessTypeParam: ref("accessTypeParam") },
              serviceAccountRef: sa,
            });
      body = { akeylessGWApiURL: cfg("akeylessGWApiURL"), authSecretRef };
      break;
    }
    case "infisical": {
      const auth =
        m === "universal"
          ? { universalAuthCredentials: { clientId: ref("clientId"), clientSecret: ref("clientSecret") } }
          : m === "kubernetes"
            ? { kubernetesAuthCredentials: { identityId: ref("identityId") } }
            : m === "aws"
              ? { awsAuthCredentials: { identityId: ref("identityId") } }
              : m === "azure"
                ? { azureAuthCredentials: { identityId: ref("identityId") } }
                : { gcpIdTokenAuthCredentials: { identityId: ref("identityId") } };
      body = {
        hostAPI: cfg("hostAPI"),
        auth,
        secretsScope: compact({
          projectSlug: cfg("projectSlug"),
          environmentSlug: cfg("environmentSlug"),
          secretsPath: cfg("secretsPath"),
          organizationSlug: cfg("organizationSlug"),
        }),
      };
      break;
    }
    case "azure-key-vault": {
      const auth =
        m === "workloadIdentity"
          ? { authType: "WorkloadIdentity", serviceAccountRef: sa }
          : m === "managedIdentity"
            ? { authType: "ManagedIdentity", identityId: param("identityId") }
            : { authType: "ServicePrincipal", authSecretRef: { clientId: ref("ClientID"), clientSecret: ref("ClientSecret") } };
      body = compact({ vaultUrl: cfg("vaultUrl"), tenantId: cfg("tenantId"), environmentType: cfg("environmentType"), ...auth });
      break;
    }
    case "aws-secrets-manager":
    case "aws-parameter-store": {
      const auth =
        m === "irsa"
          ? { jwt: { serviceAccountRef: sa } }
          : m === "accessKey"
            ? { secretRef: { accessKeyIDSecretRef: ref("access-key"), secretAccessKeySecretRef: ref("secret-access-key") } }
            : undefined;
      body = compact({
        service: store.provider === "aws-secrets-manager" ? "SecretsManager" : "ParameterStore",
        region: cfg("region"),
        role: cfg("role"),
        auth,
      });
      break;
    }
    case "gcp-secret-manager": {
      const auth =
        m === "workloadIdentity"
          ? {
              workloadIdentity: compact({
                clusterProjectID: param("clusterProjectID"),
                clusterLocation: param("clusterLocation"),
                clusterName: param("clusterName"),
                serviceAccountRef: sa,
              }),
            }
          : { secretRef: { secretAccessKeySecretRef: ref("secret-access-credentials") } };
      body = compact({ projectID: cfg("projectID"), location: cfg("location"), auth });
      break;
    }
    case "conjur": {
      const auth =
        m === "jwt"
          ? {
              jwt: {
                account: cfg("account"),
                serviceID: param("serviceID"),
                serviceAccountRef: param("audience") ? { ...sa, audiences: [param("audience")] } : sa,
              },
            }
          : { apikey: { account: cfg("account"), userRef: ref("hostid"), apiKeyRef: ref("apikey") } };
      body = compact({ url: cfg("url"), caBundle: cfg("caBundle"), auth });
      break;
    }
    case "1password":
      body = { vault: cfg("vault"), auth: { serviceAccountSecretRef: ref("token") } };
      break;
    case "doppler": {
      const auth =
        m === "oidc"
          ? { oidcConfig: { identity: param("identity"), serviceAccountRef: sa } }
          : { secretRef: { dopplerToken: ref("dopplerToken") } };
      body = compact({ auth, project: cfg("project"), config: cfg("config") });
      break;
    }
    case "bitwarden":
      body = compact({
        apiURL: cfg("apiURL"),
        identityURL: cfg("identityURL"),
        bitwardenServerSDKURL: cfg("bitwardenServerSDKURL"),
        caBundle: cfg("caBundle"),
        organizationID: cfg("organizationID"),
        projectID: cfg("projectID"),
        auth: { secretRef: { credentials: ref("token") } },
      });
      break;
    case "kubernetes": {
      const url = cfg("url");
      // In-cluster: trust the cluster's own CA from the root CA ConfigMap.
      const server = url ? { url } : { caProvider: { type: "ConfigMap", name: "kube-root-ca.crt", key: "ca.crt", namespace } };
      const auth = m === "token" ? { token: { bearerToken: ref("token") } } : { serviceAccount: sa };
      body = { remoteNamespace: cfg("remoteNamespace"), server, auth };
      break;
    }
    default:
      throw new Error(`no builder for secret provider ${store.provider}`);
  }
  return { [spec.esoProvider]: body };
}

/**
 * The command a cluster admin runs to create a store's credentials Secret.
 * Values are placeholders: the real ones are typed on the admin's machine and
 * never reach Launchpad.
 */
export function credentialsCommand(store: Pick<SecretStoreInput, "provider" | "auth">, namespace = DEFAULT_SECRETS_NAMESPACE): string | undefined {
  const method = secretProvider(store.provider)?.auth.find((a) => a.id === store.auth.method);
  if (!method || method.secretKeys.length === 0 || !store.auth.secretName) return undefined;
  const literals = method.secretKeys.map((k) => `  --from-literal=${k}='<${k}>'`).join(" \\\n");
  return `kubectl -n ${namespace} create secret generic ${store.auth.secretName} \\\n${literals}`;
}

/** What an agent may know about a store: enough to reference keys, nothing about where or how it signs in. */
export interface SecretStoreSummary {
  name: string;
  description: string;
  provider: string;
  providerLabel: string;
  tiers: EnvironmentTier[];
  /** The prefix keys are read under, per tier the store serves. */
  keyPrefix: Partial<Record<EnvironmentTier, string>>;
  keyHint: string;
  properties: boolean;
  scope: SecretStoreScope["type"];
}

export function summarizeStore(store: SecretStoreInput, project: string): SecretStoreSummary {
  const spec = secretProvider(store.provider)!;
  return {
    name: store.name,
    description: store.description,
    provider: spec.id,
    providerLabel: spec.label,
    tiers: store.tiers,
    keyPrefix: Object.fromEntries(store.tiers.map((tier) => [tier, keyPrefixFor(store, { project, tier })])),
    keyHint: spec.keyHint,
    properties: spec.properties,
    scope: store.scope.type,
  };
}
