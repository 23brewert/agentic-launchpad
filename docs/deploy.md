# Deploying to RKE2 with Fleet

Launchpad turns an app's `launchpad.yaml` into Kubernetes objects for one
project environment, writes them to a Fleet GitOps repository, and lets Fleet
apply them to the cluster that environment is placed on. The renderer lives in
`packages/deploy` and is pure: the same spec and context always give the same
output, so a deploy is a reviewable Git diff.

## launchpad.yaml

The agent (or a person) writes it next to the app. It is language agnostic:
every service is a container image and a port. See
[`packages/deploy/examples/shop.launchpad.yaml`](../packages/deploy/examples/shop.launchpad.yaml).
Every field, with its type, default, allowed values and an example, is in
[launchpad-yaml.md](launchpad-yaml.md), generated from the schema; the summary
below is the short version.

| Field | Meaning |
| --- | --- |
| `services[].image` | Image repository. The platform pins the digest that passed the gates for each environment; tags are never deployed. |
| `services[].port`, `healthCheck` | Container port and HTTP health path (probes fall back to a TCP check). `healthCheck.livenessPath` gives the liveness probe its own path, so a dependency outage takes pods out of traffic without restarting them. Leave `port` out for a background worker: it gets no Service, ingress or probes. |
| `services[].replicas`, `dependencies[].replicas`, `storage` | A number, or a map by tier such as `{ dev: 1, prod: 3 }`. |
| `services[].ingress` | Expose the service at `<host>-<project>-<tier>.<cluster base domain>` (no tier in prod); `host` defaults to the service name. See [Routing between services](#routing-between-services). |
| `services[].uses` | Catalog dependencies to inject as env vars. |
| `dependencies[]` | `postgres`, `redis` or `bucket`. |
| `services[].trustCA` | Also trust the organization's private CA. Mounts the `launchpad-ca-bundle` ConfigMap at `/etc/launchpad/ca` and sets `NODE_EXTRA_CA_CERTS` and `SSL_CERT_DIR`. See [Private CA for hosted apps](#private-ca-for-hosted-apps). |
| `egress[]` | External CIDRs and ports the app may reach. Everything else outbound is denied. |
| `secrets[]`, `services[].secretEnv` | Secrets synced from an admin-connected secret store by the External Secrets Operator, read as env vars. Values never appear in this file or in Git. See [secrets.md](secrets.md). |
| `inputs[]`, `services[].inputEnv` | Plain settings a person must set for each environment before it deploys, such as a partner account id. Never credentials. See [secrets.md](secrets.md#inputs-values-a-person-sets). |

`parseSpec` returns issues with a path, a plain message and, where there is a
likely fix, a `fix`: for example `services[0].ports: unknown field "ports"`
with `use port (one number)`. Field names borrowed from Compose or Kubernetes
are mapped to the Launchpad field. Agents read the whole reference, with
examples and a JSON Schema, from the MCP tool `get_config_reference` or
`GET /api/v1/config/reference`; `validate_config` also returns warnings for
routing mistakes in a valid file.

### Routing between services

Each environment is one namespace. Every service with a `port` has a
Kubernetes Service named after it on port 80, so other services call
`http://<name>`, never `localhost` or the container port. Every service gets
`LAUNCHPAD_<NAME>_URL` (in-cluster) and, for services with an ingress,
`LAUNCHPAD_<NAME>_PUBLIC_URL` for each service of the app, so nothing is
hard-coded per tier. Two services can share an ingress `host` with different
paths, such as a front end on `/` and an API on `/api`; the path reaches the
app unchanged unless `ingress.stripPath` is set. See
[`packages/deploy/examples/fullstack.launchpad.yaml`](../packages/deploy/examples/fullstack.launchpad.yaml).
Sidecars, init containers, scheduled jobs, TCP and UDP ports, path stripping
and shared PostgreSQL are described below.

## What each environment gets

- A namespace `<project>-<tier>` enforcing the restricted Pod Security Standard, labelled with project, tier, team and cost center for usage and cost reports.
- A ResourceQuota (per-tier defaults, overridable by org admins) and a LimitRange with container defaults. LoadBalancer and NodePort services are blocked.
- Network policies: deny all, then allow traffic inside the namespace, DNS, the ingress controller to exposed services, catalog operators to their instances, Kubernetes API access for PostgreSQL and MinIO pods, the declared egress, and the cluster's monitoring namespaces to every pod when set. Set the ingress controller and monitoring namespaces on the cluster's **Network** tab (`PUT /api/v1/clusters/:name/network` with `ingressNamespaces` and `monitoringNamespaces`). The ingress default is `kube-system`, where RKE2's bundled Traefik runs; a Traefik or ingress-nginx you installed yourself usually runs in its own namespace, and requests from it time out until you add that namespace.
  A service can narrow this with `network` in launchpad.yaml, below.
- HTTPS on every Ingress when the cluster has an issuer: the cluster's own setting on its **Network** tab (`PUT /api/v1/clusters/:name/tls` with `{ mode: "on", issuer, issuerKind, redirect }`, `{ mode: "off" }`, or `null` for the install default), else the chart's `tls.clusterIssuer`. The Ingress gets the cert-manager annotation and a `<service>-tls` secret; with `redirect`, a Traefik class also gets a `launchpad-https-redirect` Middleware and ingress-nginx gets `force-ssl-redirect`. launchpad.yaml has no TLS field.
- For declared secrets: a ClusterSecretStore per store, usable only from this namespace, and an ExternalSecret per secret whose keys sit under the store's prefix for the project and tier.
- Per service: a ServiceAccount without a token, a Deployment (non-root, read-only root filesystem, all capabilities dropped, image pinned by digest), a Service, an Ingress when asked, and a PodDisruptionBudget when it runs more than one replica.

## Per-service network rules

By default every pod in an environment can reach every other pod in it. To lock a service down, give it `network`:

```yaml
services:
  - name: web
    image: ghcr.io/example/web
    port: 8080
    expose: true
  - name: api
    image: ghcr.io/example/api
    port: 8080
    network:
      from: [web]            # only web may connect to api
      egress:
        - cidr: 203.0.113.0/24
          ports: [443]
        - host: api.stripe.com   # needs Cilium
          ports: [443]
        - host: "*.s3.amazonaws.com"
          ports: [443]
```

- `from` lists the services in the same environment that may connect. Once any service sets it, same-namespace traffic is split: services without `from` still accept everyone, and each restricted service gets its own `allow-to-<service>` policy. The ingress controller, monitoring namespaces and catalog operators keep their access. Environments where no service sets `from` render exactly as before.
- `egress` rules apply to that service only (`allow-egress-<service>`), next to the environment-wide `egress` list. Give either `cidr` or `host`, plus ports.
- `host` rules need Cilium: they render as a CiliumNetworkPolicy with a DNS rule through kube-dns, because a plain NetworkPolicy cannot match names. On a cluster without Cilium, the operator check refuses the deploy with the missing CRD. `*.example.com` matches one label.

Check the result on the project's connection map ([runtime.md](runtime.md)): blocked flows show as denied.

## Sidecars and init containers

A service can run more containers in its pod:

```yaml
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    uses: [orders-db]
    initContainers:
      - name: migrate
        image: ghcr.io/example/shop-api   # often the same image
        args: [migrate, up]
    sidecars:
      - name: log-shipper
        image: ghcr.io/example/vector
        resources: { cpu: 100m, memory: 128Mi }
```

- `initContainers` run in order, each to completion, before the service starts. A failing one stops the rollout, so a broken migration never reaches traffic.
- `sidecars` run for the pod's whole life. They render as Kubernetes native sidecars (init containers with `restartPolicy: Always`, Kubernetes 1.29 and later), start before the init containers and the app, and stop after the app. They share the pod's network: the app calls them at `localhost`.
- Both get the service's dependency variables (`ORDERS_DB_URL` above), the `LAUNCHPAD_*_URL` variables and the private CA when `trustCA` is on, plus their own `env` and `secretEnv`. They run with the same hardening as the service: non-root, read-only root filesystem with a writable `/tmp`.
- Every image must pass the gates for the environment, like a service image. The deploy pins each one by digest and refuses with `images_not_admitted`, naming `api/migrate` style slots, when one has not passed.

## Scheduled jobs

```yaml
jobs:
  - name: nightly-report
    image: ghcr.io/example/shop-jobs
    schedule: "15 2 * * *"
    timeZone: Europe/Berlin
    args: [report, --yesterday]
    uses: [orders-db]
    suspend: { dev: true }      # only runs outside dev
```

Each job is a CronJob with the same hardening as a service and its own ServiceAccount without an API token. `concurrency` (default `Forbid`), `timeoutSeconds` (default 3600), `retries` (default 1), `secretEnv`, `inputEnv`, `trustCA` and per-job `egress` work as on services. Finished runs are kept for a day. Job images pass the gates like any other.

## TCP and UDP ports

`port` is the HTTP port. List others under `ports`:

```yaml
services:
  - name: broker
    image: ghcr.io/example/broker
    port: 8080
    ports:
      - { name: amqp, port: 5672 }                    # in-cluster only: broker:5672
      - name: syslog
        port: 5514
        protocol: UDP
        public: true                                   # outside the cluster
        sourceRanges: [203.0.113.0/24]
```

Ports without `public` are added to the service's ClusterIP Service: other services in the environment reach them at `<service>:<port>`.

`public: true` creates a LoadBalancer Service `<service>-public` with those ports, `externalTrafficPolicy: Local` so the app sees client addresses, and a network policy that lets clients in on those ports only (from `sourceRanges`, or anywhere). Get its address from `kubectl get svc <service>-public` or the cluster's load balancer. Load balancers are off by default: a platform admin turns on **Allow load balancers** on the cluster's **Network** tab (`PUT /api/v1/clusters/:name/network` with `loadBalancers: true`). The cluster needs a load balancer implementation such as MetalLB, kube-vip or the cloud's. Deploys with public ports to other clusters are refused with `load_balancers_not_allowed`. NodePort Services stay blocked.

## Path stripping

`ingress.stripPath: true` removes the path prefix before the request reaches the app, so a service on `/api` receives `/api/orders` as `/orders`. On Traefik it renders a `<service>-strip-path` Middleware; on ingress-nginx a regex path with `rewrite-target`. Other ingress classes refuse the deploy with `strip_path_unsupported`. `get_policy` shows `stripPath: true` for clusters where it works.

## Sharing a PostgreSQL between projects

One project owns the database and names who may use it; the others point at it.

```yaml
# orders/launchpad.yaml (the owner)
dependencies:
  - name: orders-db
    kind: postgres
    shareWith: [billing]

# billing/launchpad.yaml (a consumer)
services:
  - { name: web, image: ghcr.io/example/billing, port: 8080, uses: [orders] }
dependencies:
  - name: orders
    kind: postgres
    from: { project: orders, dependency: orders-db }
```

- The environments share by name: billing's `dev` uses orders' `dev`. Both must run on the same cluster.
- The owner deploys first. A consumer deploy is refused with `dependency_not_shared` until the owner's last successful deploy of that environment lists the consumer.
- Each consumer gets its own PostgreSQL login role, `share_<project>`, a member of the owner's `app` role, so it can read and write the owner's tables. CloudNativePG creates the role (a managed role) with a password the cluster agent generates in the owner's namespace.
- The consumer reads its credentials with External Secrets: a `SecretStore` with the Kubernetes provider and the service account `launchpad-shared-reader`, which a Role in the owner's namespace lets read that one secret. Services see `<NAME>_URL` as with their own database.
- Network policies let the consumer's pods reach the owner's database pods on 5432, and nothing else in the owner's namespace.
- Removing a consumer from `shareWith` and deploying the owner revokes its access: the Role goes, and the consumer's External Secret stops refreshing. Drop the role in PostgreSQL if you want it gone at once.
- The owner's schema changes now affect other projects. Treat the tables they use as an API.
- Only PostgreSQL can be shared. Cluster agents must be this release or newer, so the password secret gets the type and label CloudNativePG needs.

## Canary and blue-green releases

A service with `rollout` replaces its pods gradually instead of with a rolling update. Launchpad renders an Argo Rollouts `Rollout` in place of the Deployment, with the same pod template, so everything else (probes, sidecars, network rules) stays the same.

```yaml
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    ingress: { path: / }
    rollout:
      strategy: canary
      steps:
        - { weight: 10, pause: manual }   # wait for a person
        - { weight: 50, pause: 10m }      # then wait 10 minutes
      tiers: [stage, prod]                # dev and test keep rolling updates
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    rollout: { strategy: blueGreen, autoPromote: 15m }
```

- **Install Argo Rollouts** on each cluster that runs these services: `helm upgrade --install argo-rollouts argo/argo-rollouts --version 2.44.0 --namespace argo-rollouts --create-namespace`. Without it, deploys are refused with `operators_missing` and these commands. The cluster's **Components** tab shows it.
- **Canary** moves the share of traffic in `steps` (default: 20% then wait for a person, 50% for 5 minutes, then 100%). On ingress-nginx clusters, the ingress splits requests by weight with a `<service>-canary` Service. On Traefik and other classes, the split follows the share of pods: with 4 replicas, 25% is one pod. Raise `replicas` for finer steps.
- **Blue-green** starts the new version beside the old one. The Service `<service>` keeps sending traffic to the old version until it is promoted; `<service>-preview` reaches the new one. `preview: true` also serves it at `<host>-preview-<project>-<tier>.<base domain>` so people can check it first. `autoPromote: 15m` switches on its own once the new version has been ready that long. The old pods stay 30 seconds after the switch.
- **Promote and abort.** The environment card on the project page shows each release: strategy, weight, step and whether it waits. **Promote** ends the current pause, **Promote fully** skips the remaining steps, **Abort** sends all traffic back to the stable version, **Retry release** starts an aborted release again. Agents use the `control_rollout` MCP tool; the API is `POST /api/v1/projects/:id/environments/:env/rollouts/:service/:action` with `promote`, `promoteFull`, `abort` or `retry`. Everything is audited as `rollout.<action>`.
- **Who may do what.** Abort and retry need `project.deploy`, so anyone who can ship can stop a bad release. Promoting in a prod-level environment needs `promotion.approve`, which only people hold: agents ask a person.
- **Deployment runs** succeed once every service runs its new image and is ready, or is a release waiting to be promoted (the rollout step says which). A release that is aborted fails the run.
- Automated analysis (promote only if error rates stay low) is not built in yet. Watch the connection map, logs and your own metrics, and abort when the new version looks worse.
- The cluster agent needs the `argoproj.io` rollouts permissions in `deploy/cluster-agent/rbac.yaml` to report and control releases; re-apply it when you upgrade the agent.

## Private CA for hosted apps

Apps that call services behind an internal CA (an IdP, an internal API, a
registry) set `trustCA: true` on the service. The pod mounts the ConfigMap
`launchpad-ca-bundle` (key `ca.crt`) from its namespace and gets:

- `NODE_EXTRA_CA_CERTS=/etc/launchpad/ca/ca.crt` for Node.js, which adds the
  bundle to the built-in roots.
- `SSL_CERT_DIR=/etc/ssl/certs:/etc/launchpad/ca` for Go, OpenSSL based
  runtimes (Python, Ruby, PHP) and curl, which read both directories.

Java and .NET do not read these variables: import the bundle into the trust
store at startup, or build it into the image.

The ConfigMap is optional for the pod, so a service still starts where it is
missing, but calls to private hosts then fail TLS verification. Fill it in
every project namespace with [trust-manager](https://cert-manager.io/docs/trust/trust-manager/):
[`deploy/trust/ca-bundle.yaml`](../deploy/trust/ca-bundle.yaml) targets every
namespace with the `launchpad/project` label. Without trust-manager, create
the ConfigMap yourself in each project namespace.

## Service catalog

| Kind | Operator | dev and test | stage and prod |
| --- | --- | --- | --- |
| `postgres` | CloudNativePG `Cluster` | 1 instance | 3 instances with a PDB |
| `redis` | OT-Container-Kit `Redis` / `RedisReplication` | standalone | 3 replicas with Sentinel |
| `bucket` | MinIO `Tenant` (one per environment, one bucket per dependency) | 1 server, 1 drive | 3 servers, 2 drives each |

Org admins can change the tier defaults. Catalog images come from the org's
allowed images list; PostgreSQL and MinIO fall back to the operator's default,
Redis has none and must be allowed explicitly.

Connection settings reach the app as env vars named after the dependency,
for example `ORDERS_DB_URL`, `API_CACHE_HOST` / `_PORT` / `_PASSWORD`, and
`UPLOADS_ENDPOINT` / `_BUCKET` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY`.

Secrets never go to Git. The renderer writes a `launchpad-generated-secrets`
ConfigMap listing the secrets each environment needs; the cluster agent
creates any that are missing with random values. CloudNativePG creates its own.

## Fleet layout

```
projects/<project>/<tier>/fleet.yaml       bundle options (default namespace, labels)
projects/<project>/<tier>/manifests.yaml   rendered objects
fleet/gitrepos/<project>-<tier>.yaml        GitRepo, for clusters a central Rancher manages
fleet/clusters/<cluster>/gitrepos/...        GitRepo, for a cluster that runs its own Rancher
```

One GitRepo per environment targets exactly one cluster, with drift correction
on, so dev and prod of one project can run on different clusters. A root
GitRepo on each Fleet manager applies one of those folders.

### One Rancher, or one per cluster

Each registered cluster says how Fleet reaches it (its **Fleet** tab, or
`fleet` when registering through the API). Both kinds can be mixed.

| | Central | Standalone |
| --- | --- | --- |
| Rancher | One Rancher imports many clusters | Each cluster runs its own Rancher |
| Fleet cluster name | The Launchpad name, unless set | `local`, unless set |
| Workspace | `gitops.fleetWorkspace` (default `fleet-default`), unless set | `fleet-local`, unless set |
| GitRepo folder | `fleet/gitrepos` | `fleet/clusters/<launchpad name>/gitrepos` |
| Root GitRepo | One, on the central Rancher | One per cluster, on that cluster |

Launchpad names stay unique (for example `home-a`, `home-b`) even when every
Rancher calls its cluster `local`. When an environment moves to another
cluster, its next deploy writes the GitRepo to the new folder and deletes it
from every other folder in the same commit, so the old cluster stops running
it. Changing a cluster's Fleet settings also takes effect on each environment's
next deploy. The Fleet tab shows the root GitRepo to apply, with the right
folder, workspace and credentials secret.

The Fleet tab also checks it is applied. A cluster agent on Rancher's own
cluster reports the GitRepos there, and the tab warns when none watches the
cluster's folder in the GitOps repository, when one watches it in another
repository (a common slip is the agentic-launchpad code repository), another
folder or another branch, or when the GitRepo is not ready. For a central
Rancher, run an agent on Rancher's cluster too so the check has something to
read.

## Cluster agent

`agents/cluster-agent` runs in each managed cluster (manifests in
`deploy/cluster-agent`). Every sync, 30 seconds by default, it:

1. Creates any secret listed in a `launchpad-generated-secrets` ConfigMap that
   does not exist yet, with 256 bits of randomness per key. It never updates or
   deletes a secret, and its role has no read access to secrets at all.
2. Reports every environment (namespaces labelled `launchpad/project`) to
   `POST /api/v1/clusters/<cluster>/status`: each service's rollout and each
   catalog service's health, rolled up into a phase of `ready`, `progressing`
   or `degraded`. The JSON shape is `ClusterStatusReport` in
   `packages/deploy/src/status.ts`.

| Variable | Meaning |
| --- | --- |
| `LAUNCHPAD_CLUSTER_NAME` | Required. The cluster's name in Launchpad, which may differ from Fleet's name for it. |
| `LAUNCHPAD_API_URL` | Control plane base URL. When unset the agent only logs. |
| `LAUNCHPAD_AGENT_TOKEN_FILE` | File with the agent's bearer token, re-read on every sync. |
| `LAUNCHPAD_SYNC_INTERVAL` | Time between syncs, default `30s`. |
| `LAUNCHPAD_CA_DIR` | Extra PEM CA certificates trusted for `LAUNCHPAD_API_URL`, default `/etc/launchpad/ca`. |

`cluster-agent --once --print` runs one sync and prints the report.

Optionally the agent also reports inbound traffic, Tetragon runtime findings
and Hubble policy drops per environment, and each service's `runningSince`.
See [runtime.md](runtime.md) for the `LAUNCHPAD_TRAFFIC_*`,
`LAUNCHPAD_RUNTIME_*` and `LAUNCHPAD_PROMETHEUS_*` variables.

### Private CA for the cluster agent

When Launchpad is served with a certificate from an internal CA, the agent
needs that CA or every report fails with `x509: certificate signed by unknown
authority`. The agent trusts every PEM certificate in `/etc/launchpad/ca` on
top of the system roots, and its manifest mounts the optional ConfigMap
`launchpad-ca` there. Paste the CA into the wizard's **Private CA** field to
include the ConfigMap in the manifest, or create it yourself:

```sh
kubectl -n launchpad-system create configmap launchpad-ca --from-file=ca.crt=ca.crt
kubectl -n launchpad-system rollout restart deployment/cluster-agent
```

With trust-manager, a Bundle that targets ConfigMap `launchpad-ca` in
`launchpad-system` works the same way. The agent logs `trusting extra CA
certificates` with the file names it loaded, and refuses to start if a file in
the folder holds no certificate.

## Registering a cluster

The easiest way is the portal: **Admin > Clusters > Add a cluster** walks a
platform admin through GKE, EKS, AKS, RKE2 on premises or any other cluster. It
lists the provider's prerequisites and kubectl access commands, registers the
cluster, hands over one manifest (namespace, RBAC, token secret and agent) to
`kubectl apply`, and waits until the agent's first report arrives. It also asks
which Rancher deploys to the cluster: a central one, where the cluster must be
imported under the same name (or set its Fleet cluster name), or the cluster's
own (see [One Rancher, or one per cluster](#one-rancher-or-one-per-cluster)).

With the API instead, a platform admin registers each cluster and gets its agent token once:

```sh
curl -X POST https://launchpad.example.com/api/v1/clusters \
  -H 'content-type: application/json' --cookie "$SESSION" \
  -d '{"name":"rke2-dev","baseDomain":"apps.example.internal"}'
# => { "cluster": {...}, "token": "lp_ca_..." }
```

Put the token in the `cluster-agent-token` secret (see `deploy/cluster-agent/agent.yaml`).
`POST /api/v1/clusters/:name/token` rotates it. Only a SHA-256 of the token is stored.

Place an environment with `PUT /api/v1/projects/:id/environments/:tier/cluster`
and `{"cluster":"rke2-dev"}`. An agent can only report on environments placed on
its own cluster; anything else in its report is ignored.

`GET /api/v1/projects/:id/environments` returns each tier with its namespace,
cluster, and the latest status (phase, URLs, services, dependencies, and
`stale` when no report arrived for five minutes).

## Deploying

`POST /api/v1/projects/:id/environments/:tier/deploy` with `{"spec": "<launchpad.yaml text>"}`
(needs `project.deploy`):

1. Validates the spec and returns `invalid_spec` with readable issues.
2. Pins each service to the newest image the gates admitted to that tier,
   matched by repository. A service with no admitted image stops the deploy
   (`images_not_admitted`), so nothing reaches a tier without passing its gates.
3. Renders the environment for the cluster it is placed on (base domain and
   ingress class come from the cluster).
4. Commits the Fleet bundle and GitRepo in one commit to the GitOps
   repository. Re-deploying unchanged config makes no commit. Fleet applies it.

The answer lists the commit, namespace, pinned images, public URLs and the
secrets the cluster agent will generate, plus `runId` and `applied: pending`:
Fleet applies the commit on its next poll. `get_environments` then shows
`gitops.state` for each environment (`synced`, `pending`, `error`, `missing`,
`unknown` when Fleet runs on a central Rancher the agent cannot see, or
`not_deployed`) and, for a service or dependency that is not ready,
`podProblem`: why its pods are not ready, such as an image pull, a crash loop
or a failing health check. When nothing changed
since the last deploy it also has `unchanged: true` and a `note`: no commit was
made, so check the cluster's Fleet tab or `get_deployment` instead of waiting
for a rollout. Every deploy is audited as `environment.deploy`.

### Deployment runs

Each deploy is a run you can follow, with these steps:

| Step | Done when |
| --- | --- |
| `validate` | launchpad.yaml parses and passes the rules. |
| `inputs` | Required environment inputs are set. |
| `approval` | A second person approved it, or none was needed (skipped). |
| `images` | Every service has an image its gates admitted. |
| `render` | Manifests rendered for the cluster. |
| `capacity` | The placement check passed. |
| `commit` | The bundle is committed to the GitOps repository. |
| `sync` | The cluster agent reports the new image digests applied. |
| `rollout` | Every service reports ready. |

A run is `running`, `waiting_approval`, `rolling_out`, `succeeded`, `failed`,
`aborted` or `superseded` (a newer deploy of the same environment replaced it).
The cluster agent's reports move `sync` and `rollout` on; a rollout that is not
ready after 15 minutes fails with the services that never came up.

**Deployments** in the portal shows the queue across every project you can
read, and the project page shows its own runs. With `project.deploy` you can:

- **Abort** a run waiting for approval (the approval is rejected) or rolling
  out. Aborting a rollout redeploys the environment's last successful run,
  unless you untick that.
- **Retry** a failed, aborted or replaced run with the same launchpad.yaml.
- **Roll back** to any successful run: it redeploys that launchpad.yaml with
  the exact image digests it used.

API: `GET /api/v1/deployments` (`projectId`, `environment`, `active`,
`limit`), `GET /api/v1/deployments/:id`, and `POST .../abort`
(`{reason, rollback}`), `.../retry` and `.../rollback`. MCP tools:
`list_deployments`, `get_deployment`, `abort_deployment`, `retry_deployment`
and `rollback_deployment`. Aborts, retries and rollbacks are audited as
`deployment.abort`, `deployment.retry` and `deployment.rollback`.

| Variable | Meaning |
| --- | --- |
| `LAUNCHPAD_GITOPS_REPOSITORY` | `owner/name` of the repository Fleet watches. Deploys answer 503 until set. |
| `LAUNCHPAD_GITOPS_BRANCH` | Branch to commit to, default `main`. |
| `LAUNCHPAD_GITOPS_TOKEN` / `_TOKEN_FILE` | Token with contents read and write on that repository only. |
| `LAUNCHPAD_GITOPS_API_URL` | GitHub Enterprise Server API base. |
| `LAUNCHPAD_GITOPS_FLEET_REPO_URL` | URL Fleet clones, when it differs from the GitHub URL. |
| `LAUNCHPAD_GITOPS_FLEET_CLIENT_SECRET` | Secret in the Fleet workspace with Git credentials, for a private repository. Each GitRepo references it as `clientSecretName`. |
| `LAUNCHPAD_GITOPS_FLEET_WORKSPACE` | Fleet workspace for the GitRepos, default `fleet-default`. Use `fleet-local` to deploy to the cluster Rancher runs on. |
| `LAUNCHPAD_CATALOG_IMAGES` | Allowed catalog images as JSON, by kind and version. |

## Cluster prerequisites

Install once per cluster: CloudNativePG, the OT-Container-Kit Redis operator,
the MinIO operator, an ingress controller, cert-manager if you want TLS, and the
External Secrets Operator if projects read from a secret store.
The operator namespaces default to `cnpg-system`, `redis-operator` and
`minio-operator` and can be changed in the render context.

The cluster agent reports which APIs the cluster serves. A deploy whose
manifests need an API the cluster lacks (for example a `redis` dependency
without the Redis operator) is refused with `operators_missing`, the operator's
name and its Helm install commands, before anything is committed. The
cluster's **Components** tab lists each catalog operator as installed or not,
and the Clusters list counts the missing ones. Agents older than this check
report no APIs, and deploys to their clusters skip it.

The agent also reports the cluster's IngressClasses. A deploy with an exposed
service is refused with `ingress_class_missing` when the cluster's ingress
class (its **Network** tab) is not one of them, or when no class is set and
none is the default: such an app would deploy and never be reachable.
[first-cluster.md](first-cluster.md) lists every step a cluster needs, with a
check for each.

## Try it

```sh
pnpm turbo run build --filter=@launchpad/deploy
node packages/deploy/dist/cli.js --spec packages/deploy/examples/shop.launchpad.yaml --tier dev \
  --image web=ghcr.io/example/shop-web@sha256:<digest> --image api=ghcr.io/example/shop-api@sha256:<digest> \
  --catalog-image redis=<allowed redis image>
```

`packages/deploy/e2e/run.sh` deploys a fixture into a kind cluster and checks
readiness, network isolation and every custom resource against the real CRDs.
With `CLUSTER_AGENT` set it also runs the agent under its own service account
and checks the generated secret, the report, and that the agent cannot read
secrets.
CI runs it (`.github/workflows/deploy-e2e.yml`) on pull requests that touch the deploy package, the cluster agent or its manifests, and on every push to main. It installs only CloudNativePG; the Redis, MinIO and Fleet checks need just their CRDs.
