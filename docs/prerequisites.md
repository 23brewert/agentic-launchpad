# Prerequisites

What you need before installing Agentic Launchpad, what is optional, and the
order to set it up in. [install.md](install.md) then walks through the
install itself.

Launchpad has two parts:

- **The control plane**: API, gate worker, MCP server and portal, installed
  once with the Helm chart. It needs PostgreSQL and nothing else to start.
- **Workload clusters**: the clusters where project environments run. Each one
  gets a small cluster agent that reports to the control plane, and Fleet
  deploys to it from a Git repository.

The control plane can run in one of the workload clusters or on its own.

On AWS, Azure or Google Cloud, the Terraform examples in
[terraform.md](terraform.md) create the control plane's cluster, PostgreSQL,
load balancer and certificate for you.

## At a glance

| Component | Required? | Needed for | Tested version |
| --- | --- | --- | --- |
| Kubernetes for the control plane | Required | Running Launchpad | 1.33 or newer; RKE2 recommended |
| Helm | Required | Installing the chart | 4 |
| Ingress controller and DNS name | Required | Reaching the portal, API and MCP server | Traefik (RKE2 default) or ingress-nginx |
| TLS certificate | Required in production | HTTPS for the portal and OAuth | cert-manager or your own certificate |
| PostgreSQL | Required | All Launchpad data | 19 (CloudNativePG recommended) |
| Container registry | Required | Images your teams build and Launchpad verifies | Any OCI registry (GHCR, Artifactory, Harbor, ECR, ACR, GAR) |
| OIDC identity provider | Recommended | Single sign-on and group-based access | PingOne, Entra ID, Okta, Keycloak, authentik, any OIDC provider |
| Rancher Manager with Fleet | Required for deploys | Delivering environments to workload clusters | Current Rancher release |
| GitOps repository on GitHub | Required for deploys | The repository Fleet watches; Launchpad commits to it | github.com or GitHub Enterprise Server |
| Workload clusters | Required for deploys | Running project environments | Kubernetes 1.33 or newer: RKE2, EKS, AKS, GKE or other |
| CloudNativePG, Redis and MinIO operators | Per catalog service | Databases, caches and object storage for projects | Current releases |
| External Secrets Operator | Optional | Secrets from Vault, Akeyless, Infisical, cloud key vaults | 2.15 |
| Cilium with Hubble and Hubble Relay | Optional | Traffic, policy drops and the connection map | 1.20 |
| Tetragon | Optional | Runtime findings for the prod gate | 1.8 |
| Prometheus | Optional | Longer metric history; needed by OpenCost | Any recent release |
| OpenCost | Optional | Spend per project and budgets | 1.121 |
| Chat webhook | Optional | Auto-teardown warnings | Slack, Teams or any incoming webhook |

## Control plane

### Kubernetes

Any conformant Kubernetes 1.33 or newer. Launchpad is written for RKE2 and
its docs use RKE2 examples. The `launchpad` namespace should enforce the
restricted Pod Security Standard; every chart pod meets it.

### Sizing

The chart's default resource requests add up to about 0.6 CPU and 2 GiB of
memory:

| Pod | Replicas | Requests each | Limits each |
| --- | --- | --- | --- |
| API | 2 | 100m CPU, 256 MiB | 1 CPU, 512 MiB |
| Gate worker | 1 | 250m CPU, 1 GiB | 2 CPU, 4 GiB |
| MCP server | 2 | 50m CPU, 128 MiB | 500m CPU, 256 MiB |
| Web | 2 | 10m CPU, 32 MiB | 200m CPU, 128 MiB |

Plan for PostgreSQL on top: three CloudNativePG instances with 20 GiB of
storage each is a sound start for a single organization. The gate worker
also uses up to 4 GiB of ephemeral storage for scanner databases.

A small production control plane fits on three nodes with 4 vCPU and 8 GiB
each, shared with PostgreSQL. For evaluation, one node with 2 vCPU and 8 GiB
is enough.

### PostgreSQL

Launchpad is tested against PostgreSQL 19 and applies its own migrations on
start. Run it in the cluster with
[CloudNativePG](https://cloudnative-pg.io/) (shown in
[install.md](install.md#2-create-the-database)) or use a managed or existing
server. Launchpad needs one database and a user that owns it. Set up backups
before you rely on it.

Launchpad's database is for Launchpad only. Projects never reach it; their
databases are separate per-environment instances created by the operators
below.

### Ingress, DNS and TLS

One hostname, for example `launchpad.example.com`, serves the portal, API and
MCP server; the ingress routes by path. Point the name at your ingress
controller and give it a certificate. OAuth for agents and OIDC sign-in need
HTTPS in production.

### Identity provider

Launchpad has a built-in local admin (password plus enforced TOTP) for first
setup and break-glass access. For everyone else, register an OIDC client:

- Redirect URI: `https://launchpad.example.com/auth/callback`
- Scopes: `openid profile email`
- A claim that carries the user's groups (`groups` by default), so roles can
  be bound to IdP groups. See [rbac.md](rbac.md).

Agents sign in through Launchpad's own OAuth server, so the IdP needs no extra
configuration for them.

### Container registry

Launchpad does not build images. Teams build on their machines or in CI and
push to your registry; Launchpad verifies signatures, SBOMs and scans before
an image may be promoted. The gate worker needs pull access to every registry
your teams use. See [gates.md](gates.md) and [supply-chain.md](supply-chain.md).

## Deploys to workload clusters

### Rancher Manager and Fleet

Launchpad deploys by committing rendered environments to a Git repository
that Fleet watches. Run Rancher Manager (Fleet is built in) and import every
workload cluster into Rancher under the same name you give it in Launchpad.

### GitOps repository

A GitHub repository (github.com or GitHub Enterprise Server) for Fleet to
watch, and a fine-grained token with contents read and write on that
repository only. Launchpad commits to it; Fleet reads it. See
[deploy.md](deploy.md).

### Workload clusters

Each workload cluster needs:

- Kubernetes 1.33 or newer, with an ingress controller and a wildcard DNS
  name for environment URLs (for example `*.apps.example.internal`).
- cert-manager if environments should get TLS certificates.
- The operators for the catalog services your projects use:
  [CloudNativePG](https://cloudnative-pg.io/) for PostgreSQL, the
  OT-Container-Kit Redis operator, and the MinIO operator.
- The Launchpad cluster agent, installed from **Admin > Clusters > Add a
  cluster** in the portal. It needs about 50m CPU and 64 MiB of memory.

The cluster agent only makes outbound calls to the control plane, so workload
clusters need no inbound access from Launchpad.

## Optional features

| Feature | What to install | Guide |
| --- | --- | --- |
| Secret stores | External Secrets Operator 2.15 on each workload cluster, plus your secret manager | [secrets.md](secrets.md) |
| Runtime monitoring and prod soak gate | Cilium with Hubble, Tetragon 1.8 | [runtime.md](runtime.md) |
| Connection map | Cilium with Hubble Relay; optionally the DNS visibility policy | [runtime.md](runtime.md#connection-map) |
| Idle teardown | Hubble metrics or Traefik or ingress-nginx request metrics | [teardown.md](teardown.md) |
| Spend and budgets | Prometheus and OpenCost on each workload cluster | [costs.md](costs.md) |
| Dependency upgrade policy | Renovate on your Git host | [upgrade-policy.md](upgrade-policy.md) |

Each feature is off until its sensor or setting is present, and missing data
is shown as missing, never as zero. [integrations.md](integrations.md) sets up
each one step by step.

## Network access

Inbound to the control plane:

| From | To | Port | Purpose |
| --- | --- | --- | --- |
| Users' browsers and AI agents | Ingress | 443 | Portal, API, OAuth and MCP |
| Cluster agents | Ingress | 443 | Status reports (`/api/v1/clusters/<name>/status`) |

Outbound from the control plane:

| From | To | Port | Purpose |
| --- | --- | --- | --- |
| API | PostgreSQL | 5432 | Launchpad data |
| API | Identity provider | 443 | OIDC sign-in |
| API | GitHub API | 443 | Deploy commits to the GitOps repository |
| API | OpenCost on each cluster | 9003 | Spend collection, when enabled |
| API | Chat webhook | 443 | Teardown warnings, when enabled |
| Gate worker | Your registries | 443 | Pull image manifests, signatures and SBOMs |
| Gate worker | Scanner database mirrors and Sigstore | 443 | Vulnerability databases and signature transparency logs, unless mirrored |
| MCP server | API (in cluster) | 8080 | Every tool call |

Inside each workload cluster, the cluster agent reaches the Kubernetes API,
Hubble metrics (9965), Hubble Relay (80), Tetragon metrics (2112) and
Prometheus when those features are on. Fleet agents reach Rancher Manager and
the GitOps repository.

Air-gapped installs mirror Launchpad's images, the scanner databases and the
operator charts into internal registries; see
[install.md](install.md#gate-worker-caches).

## Configuration you will need

Have these ready before installing. [install.md](install.md) shows where each
goes in the chart values; [`.env.example`](../.env.example) lists every
setting with comments.

| Setting | Required? | Example |
| --- | --- | --- |
| `LAUNCHPAD_APP_URL` | Required | `https://launchpad.example.com` |
| `DATABASE_URL` | Required | From the CloudNativePG `launchpad-db-app` secret |
| `LAUNCHPAD_SECRET_KEY` | Required | `openssl rand -base64 32`; keep it stable across upgrades |
| `LAUNCHPAD_ADMIN_EMAIL`, `LAUNCHPAD_ADMIN_PASSWORD` | Recommended | Local admin for first setup, 14+ characters |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Recommended | Your IdP's issuer URL and client |
| `LAUNCHPAD_ADMIN_GROUP` | Recommended | IdP group whose members become platform admins |
| `LAUNCHPAD_GITOPS_REPOSITORY`, `LAUNCHPAD_GITOPS_TOKEN` | For deploys | `platform/deployments` and a fine-grained token |
| `LAUNCHPAD_ESO_NAMESPACE` | For secret stores | `external-secrets` |
| `LAUNCHPAD_NOTIFY_WEBHOOK_URL` | Optional | Incoming webhook URL |

## Order of setup

1. Control-plane cluster with an ingress controller, DNS name and certificate.
2. PostgreSQL.
3. OIDC client in your identity provider (you can start with the local admin
   and add OIDC later).
4. Install Launchpad with Helm ([install.md](install.md)) and sign in.
5. Rancher Manager with Fleet, the GitOps repository and its token.
6. On each workload cluster: ingress, wildcard DNS, cert-manager and the
   catalog operators. Import it into Rancher.
7. Register each workload cluster in **Admin > Clusters** and apply the agent
   manifest it gives you.
8. In the portal, set up the org structure, roles, allowed images and gate
   thresholds, then create the first project.
9. Add optional features as you need them: secret stores, runtime monitoring,
   the connection map, spend.

## Building from source

Only needed to develop Launchpad or build your own images: Node.js 26 LTS,
pnpm 12, Go 1.27 for the cluster agent, and Docker or another OCI builder.
The [README](../README.md#quick-start) has a local quick start with
PostgreSQL and authentik in Docker Compose.
