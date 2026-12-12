# Secret stores

Apps need credentials that the service catalog does not create: payment provider keys, third-party API tokens, signing keys. Launchpad connects the organization's existing secret managers to every environment through the [External Secrets Operator](https://external-secrets.io) (ESO). Values never pass through Launchpad, its API, Git or the agents that write `launchpad.yaml`.

```
secret manager  <-- ESO on the cluster (credentials in its own namespace)
                     |
                     v  syncs into
         Secret ext-<name> in <project>-<tier>  -->  env var in the app
```

## Supported providers

| Provider | Sign-in methods | Default key prefix |
| --- | --- | --- |
| HashiCorp Vault | Kubernetes auth, AppRole, token | `{project}/{tier}/` |
| OpenBao | Kubernetes auth, AppRole, token | `{project}/{tier}/` |
| Akeyless | Kubernetes auth, access ID and key or cloud identity | `/{project}/{tier}/` |
| Infisical | Universal auth, Kubernetes, AWS IAM, Azure, GCP ID token | none (scope with project and environment slugs) |
| Azure Key Vault | Workload identity, service principal, managed identity | `{project}-{tier}-` |
| AWS Secrets Manager | EKS Pod Identity, IRSA, access key | `{project}/{tier}/` |
| AWS Parameter Store | EKS Pod Identity, IRSA, access key | `/{project}/{tier}/` |
| Google Cloud Secret Manager | Workload Identity, service account key | `{project}-{tier}-` |
| CyberArk Conjur | JWT, API key | `{project}/{tier}/` |
| 1Password | Service account token | none (scope with the vault) |
| Doppler | Service account identity (OIDC), service token | none (scope with project and config) |
| Bitwarden Secrets Manager | Machine account token | none (scope with the project) |
| Kubernetes Secrets | ServiceAccount, bearer token | `{project}-{tier}-` |

Private registry tokens use the same stores: see [Private registries and source repositories](private-repositories.md).

Prefer the identity-based methods (Kubernetes auth, workload identity, IRSA, OIDC). They need no long-lived credential on the cluster. Provider settings are in `SECRET_PROVIDERS` in `packages/core/src/secrets.ts`.

## Setting up a store

1. On every cluster that runs project environments, install the operator:

   ```sh
   helm repo add external-secrets https://charts.external-secrets.io
   helm upgrade --install external-secrets external-secrets/external-secrets \
     --namespace external-secrets --create-namespace --version 2.15.0
   ```

   For Bitwarden, add `--set bitwarden-sdk-server.enabled=true`.

2. In the portal, open **Admin, Secret stores** and connect a store: a name agents will use, the provider, its settings, how clusters sign in, who can use it and which environments it serves.
3. Create what the sign-in method needs in the operator namespace on each cluster. For a credentials Secret, the dialog shows a `kubectl create secret` command with placeholders; type the real values on your own machine. For an identity method, create or annotate the ServiceAccount the dialog names.

Launchpad stores only non-secret settings: server URLs, the method, and the names of the Secret and ServiceAccount. Set `LAUNCHPAD_ESO_NAMESPACE` (Helm: `externalSecrets.namespace`) if the operator runs somewhere other than `external-secrets`.

## Example: HashiCorp Vault in the cluster

A Vault (or OpenBao) running in the cluster, here in namespace `vault`, with
Kubernetes auth so no static credential exists anywhere.

1. Create the ServiceAccount External Secrets signs in as:

   ```sh
   kubectl -n external-secrets create serviceaccount launchpad-vault
   ```

2. In Vault (`kubectl -n vault exec -it vault-0 -- sh`, then `vault login`):

   ```sh
   vault secrets enable -path=secret kv-v2          # skip if it exists
   vault auth enable kubernetes                      # skip if it exists
   vault write auth/kubernetes/config \
     kubernetes_host="https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT"

   vault policy write launchpad - <<'POLICY'
   path "secret/data/*"     { capabilities = ["read"] }
   path "secret/metadata/*" { capabilities = ["read", "list"] }
   POLICY

   vault write auth/kubernetes/role/launchpad \
     bound_service_account_names=launchpad-vault \
     bound_service_account_namespaces=external-secrets \
     audience=vault policies=launchpad ttl=1h
   ```

3. In the portal, **Admin > Secret stores > Connect store**: provider
   HashiCorp Vault, server `http://vault.vault.svc:8200` (`https://` when the
   listener has TLS; a private CA must be trusted), KV mount `secret`, version
   `v2`, sign-in **Kubernetes auth** with role `launchpad`, auth mount
   `kubernetes`, audience `vault` and ServiceAccount `launchpad-vault`. Keep
   the default key prefix `{project}/{tier}/` and tick the environments it
   serves.

4. Put a value where a project reads it. For project `shop` in `dev`, key
   `stripe` with two fields:

   ```sh
   vault kv put secret/shop/dev/stripe api_key=... webhook_secret=...
   ```

The policy reads all of `secret/`; Launchpad keeps each environment to its own
prefix with a per-environment store that only its namespace may use. To have
Vault enforce the split as well, create one role and policy per project with
paths such as `secret/data/shop/*`, and one store per project.

## Scope, environments and key prefixes

- **Scope.** A store serves the whole organization, one department or team (and everything below it), or one project. Managing a store needs `secret_store.manage` at its scope: platform admins and security admins everywhere, org unit admins in their units.
- **Environments.** A store serves only the tiers ticked for it, so a production vault can be limited to prod.
- **Key prefix.** Every key a project reads sits under the store's prefix, with `{project}` and `{tier}` filled in. With the default `{project}/{tier}/`, the shop project's dev environment reads `shop/dev/stripe` for key `stripe` and cannot reach another project's keys. Keys in `launchpad.yaml` cannot start with `/` or contain `..`. Leave the prefix empty only when the store itself is limited to one project, for example an Infisical project or a 1Password vault.
- **Isolation on the cluster.** Each environment gets its own `ClusterSecretStore` named `<project>-<tier>-<store>`, whose `conditions` allow only that environment's namespace.

## Using secrets in launchpad.yaml

```yaml
secrets:
  - name: stripe
    store: corp-vault          # from list_secret_stores or the project page
    key: stripe                # under the store's prefix for each tier
    properties: [api_key, webhook_secret]   # fields of a structured secret
  - name: sentry
    store: corp-vault
    key: { dev: sentry-dev, prod: sentry }  # per tier, like other fields
services:
  - name: api
    secretEnv:
      STRIPE_KEY: stripe.api_key
      SENTRY_DSN: sentry       # a single-value secret
```

- Omit `properties` for a secret that holds one value. Read it as `<name>`; with properties, read `<name>.<property>`.
- `check_compliance` and deploy reject plain `env` values whose names look like credentials (`*_PASSWORD`, `*_TOKEN`, `*_API_KEY`, `*_SECRET` and similar), so an agent cannot paste one in by mistake.
- Deploying fails with a clear message when the project cannot use the store in that tier.
- The operator refreshes values on the store's interval (default one hour). Pods read env vars at start, so restart a deployment to pick up a rotated value.

## Waiting for secret values

Launchpad never reads secret values, so it cannot check a key before the first
deploy. The cluster confirms instead:

1. The cluster agent reads the `Ready` condition of every ExternalSecret in
   each environment and reports it with the environment's status.
2. While a secret cannot be read (for example `SecretSyncedError` because the
   key does not exist yet), the project page shows **Waiting for secret
   values** with the secret's name and the operator's message, and the
   `environment.secrets_missing` alert fires. Its routes notify the project's
   owners, so the person who must add the value hears about it.
3. A deploy answer lists `secretsWaiting` when the last report showed missing
   values, and the agent tells the user where to put them.
4. Once the value is in the store, the operator syncs it on its next refresh
   (or right away after `kubectl annotate externalsecret <name>
   force-sync=$(date +%s) --overwrite`), the agent reports it ready and the
   alert resolves.

The alert's default thresholds: warning at 1 missing secret, no critical. Change
them like any other alert threshold.

## Inputs: values a person sets

Some settings are not credentials but still only a person knows them, such as
an account id a partner assigned to each environment. Declare them as inputs
instead of hard-coding them, and Launchpad asks for them:

```yaml
inputs:
  - name: partner-account
    description: Account id the payment partner gave this environment
    example: acct_123
    tiers: [stage, prod]       # optional; default every tier
services:
  - name: api
    inputEnv:
      PARTNER_ACCOUNT: partner-account
```

- The first deploy to a tier without the values is refused with
  `inputs_required` and a link; the project page shows a form for them.
- Only a person can set inputs (`PUT /api/v1/projects/:id/environments/:tier/inputs`,
  `project.deploy`). Agents can read them with `get_environment_inputs`.
- Inputs are stored in Launchpad's database and rendered into the manifests in
  Git, so they must not be credentials. Names that look like credentials are
  rejected; use `secrets` for those.
- Setting an input is audited as `environment.inputs.set` with the names, not
  the values.

## Agents

Agents call `list_secret_stores` with the project id. It returns each store's name, provider, tiers, key prefix per tier, a key hint and a `launchpad.yaml` example, but no server URLs or sign-in details. The agent declares the secret and tells the person where to put the value. No tool reads or writes a value.

## API

| Method and path | Permission |
| --- | --- |
| `GET /api/v1/secret-providers` | Any signed-in user |
| `GET /api/v1/secret-stores` | Lists only the stores the caller can manage |
| `POST /api/v1/secret-stores`, `GET`, `PUT`, `DELETE /api/v1/secret-stores/:id` | `secret_store.manage` at the store's scope (both scopes when moving it) |
| `GET /api/v1/projects/:id/secret-stores` | `project.read` |

Every change is written to the audit log as `secret_store.create`, `secret_store.update` or `secret_store.delete`.
