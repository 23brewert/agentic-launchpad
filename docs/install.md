# Installing Launchpad on RKE2

On AWS, Azure or Google Cloud, [terraform.md](terraform.md) creates the
cluster, database, TLS and the install below in one step. To deploy Launchpad
with Harness CD, see [harness.md](harness.md). For a lab with an external
PostgreSQL VM, authentik and an internal CA, follow [homelab.md](homelab.md).

The Helm chart in [`deploy/helm/launchpad`](../deploy/helm/launchpad) installs the
Launchpad control plane. It is written for RKE2 and works on any Kubernetes
1.33 or newer.

| Component | Image | What it does |
| --- | --- | --- |
| API | `ghcr.io/23brewert/agentic-launchpad/api` | REST API, sign-in and the OAuth server. Applies database migrations on start. |
| Gate worker | `ghcr.io/23brewert/agentic-launchpad/gate-worker` | Collects signature, SBOM, scan and policy evidence for registered images. |
| MCP server | `ghcr.io/23brewert/agentic-launchpad/mcp-server` | Agents connect here, at `/mcp`. |
| Web | `ghcr.io/23brewert/agentic-launchpad/web` | The portal: static files served by unprivileged nginx. |

The cluster agent (`ghcr.io/23brewert/agentic-launchpad/cluster-agent`) is not
part of the chart. It runs in each workload cluster and is installed from the
portal when you register that cluster (step 6).

Every image is signed and has an SBOM and build provenance. Check them before
you install; see [supply-chain.md](supply-chain.md#verifying-launchpad-images).

## What you need

See [prerequisites.md](prerequisites.md) for the full list of required and
optional infrastructure, sizing, network access and setup order. In short:

- An RKE2 cluster (or any Kubernetes 1.33+) and `kubectl` access to it.
- [Helm](https://helm.sh/docs/intro/install/) 4.
- An ingress controller. New RKE2 clusters run Traefik, which is the chart's
  default ingress class. Clusters that still run ingress-nginx use
  `ingress.className: nginx`.
- A DNS name for the portal, for example `launchpad.example.com`, pointing at
  the ingress controller, and a TLS certificate for it (cert-manager works).
- PostgreSQL. Launchpad is developed and tested against PostgreSQL 19. The
  chart does not bundle a database; the recommended way to run one in the
  cluster is [CloudNativePG](https://cloudnative-pg.io/), shown below.
- Optional: an OIDC provider (PingOne, authentik, Entra ID, Keycloak or any
  other) and a GitHub repository for GitOps deploys (see [deploy.md](deploy.md)).

## 1. Create the namespace

The chart's pods meet the restricted Pod Security Standard, so enforce it:

```sh
kubectl create namespace launchpad
kubectl label namespace launchpad pod-security.kubernetes.io/enforce=restricted
```

## 2. Create the database

Install the CloudNativePG operator ([install guide](https://cloudnative-pg.io/documentation/current/installation_upgrade/)),
then create a cluster for Launchpad:

```yaml
# launchpad-db.yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: launchpad-db
  namespace: launchpad
spec:
  instances: 3
  storage:
    size: 20Gi
  bootstrap:
    initdb:
      database: launchpad
      owner: launchpad
```

```sh
kubectl apply -f launchpad-db.yaml
kubectl -n launchpad wait cluster/launchpad-db --for=condition=Ready --timeout=10m
```

CloudNativePG creates the Secret `launchpad-db-app`. Its `uri` key is the
connection string Launchpad needs, so point the chart at it (step 4). Set up
[backups](https://cloudnative-pg.io/documentation/current/backup/) before you
rely on it.

With an external PostgreSQL instead, store the connection URI yourself:

```sh
kubectl -n launchpad create secret generic launchpad-database \
  --from-literal=uri='postgresql://launchpad:<password>@db.example.internal:5432/launchpad'
```

## 3. Create the secrets

The chart only references Secrets; it never renders a secret from values.

```sh
# Required: seals sessions and tokens. Keep it stable across upgrades.
kubectl -n launchpad create secret generic launchpad-secret-key \
  --from-literal=LAUNCHPAD_SECRET_KEY="$(openssl rand -base64 32)"

# Optional: the built-in local admin for first setup and break-glass access (14+ characters, MFA enforced).
kubectl -n launchpad create secret generic launchpad-admin \
  --from-literal=LAUNCHPAD_ADMIN_PASSWORD='<a long password>'

# Optional: OIDC client secret.
kubectl -n launchpad create secret generic launchpad-oidc \
  --from-literal=OIDC_CLIENT_SECRET='<client secret>'

# Optional: a fine-grained token with contents read and write on the GitOps repository only.
kubectl -n launchpad create secret generic launchpad-gitops --from-literal=token='<token>'
# Or, preferred, a GitHub App with Contents: read and write, installed on that repository only.
# Set gitops.githubApp.appId and .installationId and secrets.gitopsApp; see homelab.md, step 4.
kubectl -n launchpad create secret generic launchpad-gitops-app --from-file=private-key.pem=<app>.private-key.pem
```

Use your usual secret tooling (External Secrets, Sealed Secrets, SOPS) instead
of `kubectl create secret` if you have one; only the Secret names and keys matter.

## 4. Write your values

```yaml
# launchpad-values.yaml
appUrl: https://launchpad.example.com

secrets:
  database: { name: launchpad-db-app, key: uri }
  secretKey: { name: launchpad-secret-key, key: LAUNCHPAD_SECRET_KEY }
  adminPassword: { name: launchpad-admin }
  oidc: { name: launchpad-oidc }
  gitops: { name: launchpad-gitops }

auth:
  adminEmail: admin@example.com
  adminGroup: launchpad-admins

oidc:
  issuer: https://idp.example.com/application/o/launchpad/
  clientId: launchpad

gitops:
  repository: platform/deployments

# HTTPS for environments on every cluster: a cert-manager ClusterIssuer.
# Clusters can override it on their Network tab. Leave out for plain HTTP.
tls:
  clusterIssuer: letsencrypt
  redirect: true

worker:
  verifierConfig:
    trust:
      - kind: keyless
        # Builds from main only. To also trust release tags, end with
        # @refs/(heads/main|tags/v[0-9].*)$ and protect v* tags in the repository.
        identityRegexp: "^https://github\\.com/example-org/.+/\\.github/workflows/.+@refs/heads/main$"
        issuer: https://token.actions.githubusercontent.com
    scanner: trivy
    policies:
      dirs: [/etc/launchpad/policies/gates]

ingress:
  className: traefik
  hosts: [launchpad.example.com]
  tls:
    - secretName: launchpad-tls
      hosts: [launchpad.example.com]
```

Register `https://launchpad.example.com/auth/callback` as the redirect URI with
your IdP. Every option, with its default and meaning, is in
[helm-values.md](helm-values.md).

Images default to the chart's `appVersion`. Every image Launchpad publishes
has a version tag: releases are `X.Y.Z` (preview and rc builds `X.Y.Z-preview.N`
and `X.Y.Z-rc.N`), and each build from `main` is `X.Y.Z-main.<run>`. Set
`image.tag` to one of those to run something other than the chart's release.
The moving tags `main` and `latest` also install, pulled on every pod start
(`imagePullPolicy: Always`), and Helm's notes warn about them: fine for a
single lab install, but environments you compare should run versions you can
name. For production, also pin each component by digest with
`<component>.image.digest`.

## 5. Install

From the published chart (every release pushes it to ghcr.io, signed):

```sh
helm install launchpad oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad \
  --version 0.2.0 --namespace launchpad -f launchpad-values.yaml
kubectl -n launchpad rollout status deployment/launchpad-api
```

Or from a checkout of the release tag you are installing:

```sh
helm install launchpad ./deploy/helm/launchpad --namespace launchpad -f launchpad-values.yaml
kubectl -n launchpad rollout status deployment/launchpad-api
```

Open `https://launchpad.example.com` and sign in through your IdP, or as the
local admin (you enroll a TOTP authenticator on first sign-in).

## 6. Register clusters

In the portal, go to **Admin > Clusters > Add a cluster**. The wizard walks you
through GKE, EKS, AKS, RKE2 on premises or any other cluster: it registers the
cluster, gives you one manifest with the cluster agent to `kubectl apply`, and
waits for the agent's first report. The cluster Launchpad runs on can be
registered too. See [deploy.md](deploy.md) for how deploys reach each cluster.

Fleet then needs a **root GitRepo** on each Fleet manager that watches the
deployments repository (`gitops.repository`), and a read-only Git secret when
that repository is private. Without them, deploys commit and nothing ever
runs. The cluster's **Fleet** tab shows the exact GitRepo to apply and checks
that it is watching. [first-cluster.md](first-cluster.md) lists every step a
workload cluster needs, with a check for each: Fleet, ingress class and DNS,
HTTPS, operators, mirrors and secret stores.

## 7. Set up integrations

Each workload cluster needs the catalog operators and catalog images your
projects use, and optionally cert-manager, trust-manager, Cilium with Hubble
and Tetragon, OpenCost, metrics, the External Secrets Operator and alert
channels. [integrations.md](integrations.md) installs and connects each one,
with a check and what you lose without it.

## Routing

The portal, API and MCP server share one host. The Ingress routes by path; the
web container serves only the portal and never proxies:

| Path prefix | Service |
| --- | --- |
| `/api`, `/auth`, `/oauth`, `/scim`, `/.well-known/oauth-authorization-server` | API (port 8080) |
| `/mcp`, `/.well-known/oauth-protected-resource` | MCP server (port 8081) |
| `/` | Web (port 8080) |

If you route with something other than the chart's Ingress (a Gateway API
`HTTPRoute`, or a Traefik `IngressRoute`), set `ingress.enabled: false` and
send the same prefixes to the same services.

## Network policies

The chart denies all inbound traffic to its pods, then allows the ingress
controller to reach the API, MCP server and web, and the MCP server to reach
the API. The gate worker accepts no traffic. RKE2 runs its ingress controller
in `kube-system`; if yours runs elsewhere, set
`networkPolicy.ingressController.namespaceSelector`.

Outbound traffic is open by default, because the API calls your IdP,
PostgreSQL and the GitOps host, and the gate worker pulls images from any
registry your org uses. To restrict it, list egress rules under
`networkPolicy.egress`; DNS and traffic between Launchpad's own pods stay
allowed. Set `networkPolicy.enabled: false` to manage policies yourself.

## Private CA

If your IdP, PostgreSQL (with `sslmode=verify-full`), GitOps host, registries
or OpenCost use certificates from a private CA, give Launchpad the CA bundle.
It is added to the public roots, not used instead of them.

From a Secret:

```sh
kubectl -n launchpad create secret generic launchpad-ca --from-file=ca.crt=./ca.crt
```

```yaml
trustedCA:
  secret: { name: launchpad-ca, key: ca.crt }
```

Or from a ConfigMap, such as the one a trust-manager Bundle writes (see
[`deploy/trust/ca-bundle.yaml`](../deploy/trust/ca-bundle.yaml)):

```yaml
trustedCA:
  configMap: { name: launchpad-system-ca, key: ca.crt }
```

The API, MCP server and gate worker mount the bundle at
`/etc/launchpad/ca/ca.crt` and get `NODE_EXTRA_CA_CERTS` (Node.js) and
`SSL_CERT_DIR` (cosign, syft, trivy and crane in the worker). The pods restart
to pick up a changed bundle. Hosted apps opt in separately with `trustCA` in
`launchpad.yaml`; see [deploy.md](deploy.md#private-ca-for-hosted-apps).

## Upgrading

See [upgrading.md](upgrading.md): backups, verifying the release, `helm upgrade`, cluster agents and rollback.

## Gate worker caches

The worker keeps scanner databases and cosign's cache in an `emptyDir`
(`worker.cacheSizeLimit`, 4Gi by default), so a restarted worker downloads
them again. Point the scanner at a mirror with the verifier config's `env`
block (for example `TRIVY_DB_REPOSITORY`) when the cluster has no internet access.
