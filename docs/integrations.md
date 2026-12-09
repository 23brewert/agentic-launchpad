# Setting up integrations

Launchpad's core (projects, gates, deploys through Fleet) needs only what
[install.md](install.md) covers. Everything else comes from tools you install
on each workload cluster and connect to Launchpad. This page sets each one up
in order, says how to check it, and what you lose without it. Each feature
stays off until its source is present, and missing data shows as missing,
never as zero.

Hostnames below are examples. Run the cluster steps on every workload
cluster that runs project environments, unless a step says otherwise.

| Integration | Needed for | Without it |
| --- | --- | --- |
| [Catalog operators](#1-catalog-operators) | PostgreSQL, Redis and buckets in `launchpad.yaml` | Apps cannot declare those dependencies |
| [Catalog images](#2-catalog-images) | Replacing the built-in PostgreSQL and Redis images, for example with your own registry | Environments run the images Launchpad ships with |
| [cert-manager and trust-manager](#3-cert-manager-and-trust-manager) | TLS for environment URLs; private CA for apps and the agent | Plain HTTP environments; apps cannot call internal HTTPS hosts |
| [Cilium, Hubble and Tetragon](#4-container-networking-and-runtime-monitoring) | Runtime findings, prod soak gate, connection map, idle teardown | No runtime gate, no connection map, teardown has no traffic signal |
| [Prometheus and OpenCost](#5-spend-with-opencost) | Spend per project, budgets | Spend pages stay empty; budgets never alert |
| [Capacity metrics](#6-capacity-metrics) | Used CPU and memory, volume use | Capacity shows requests only |
| [External Secrets Operator](#7-secret-stores) | Third-party secrets in apps | Apps can use only catalog credentials and inputs |
| [Alert channels](#8-alert-channels) | Slack, Teams, email, webhook or Alertmanager notifications | Alerts show only in the portal |

## 1. Catalog operators

`launchpad.yaml` dependencies are rendered as custom resources for these
operators. Install the ones your projects use:

```sh
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo add ot-helm https://ot-container-kit.github.io/helm-charts
helm repo add minio-operator https://operator.min.io
helm repo update

# PostgreSQL (kind: postgres)
helm upgrade --install cnpg cnpg/cloudnative-pg --version 0.29.2 \
  --namespace cnpg-system --create-namespace
# Redis (kind: redis), Sentinel included for replicated tiers
helm upgrade --install redis-operator ot-helm/redis-operator --version 0.28.0 \
  --namespace redis-operator --create-namespace
# Buckets (kind: bucket)
helm upgrade --install minio-operator minio-operator/operator --version 7.1.1 \
  --namespace minio-operator --create-namespace
```

Versions are the current releases at the time of writing; use the newest
stable release of each.

**Check:** `kubectl get crd clusters.postgresql.cnpg.io redis.redis.redis.opstreelabs.in tenants.minio.min.io`
lists all three, and the cluster's **Components** tab in the portal shows
CloudNativePG as ready.

## 2. Catalog images

Catalog services run the images their operators are built for, so they are
separate from the image allowlist, which says what apps may build on. The
Redis operator in particular needs its own Redis images: it configures Redis
through their entrypoint, and the official `docker.io/library/redis` image
cannot run under it. Allowing `docker.io/library/redis` in the allowlist does
not give apps Redis.

Launchpad ships working images, so a fresh install needs no setup here:

| Kind | Version | Built-in image |
| --- | --- | --- |
| `postgres` | `16`, `17`, `18` | `ghcr.io/cloudnative-pg/postgresql:<version>-standard-trixie` (pinned minor) |
| `postgres` | none | the CloudNativePG operator's default |
| `redis` | none, `8` | `quay.io/opstree/redis:v8.2.1` |
| `redis` | `7` | `quay.io/opstree/redis:v7.0.15` |
| `redis-sentinel` | any | `quay.io/opstree/redis-sentinel:v7.0.15` (Sentinel 7 monitors Redis 8) |
| `bucket` | none | the MinIO operator's default |

To pull from your own registry or pin other versions, replace an entry in the
portal under **Admin > Images and mirrors > Catalog service images**, or seed
replacements with the chart:

```yaml
catalogImages:
  redis:
    default: registry.example.com/opstree/redis:v8.2.1
  redis-sentinel:
    default: registry.example.com/opstree/redis-sentinel:v7.0.15
```

Entries set in the portal win over the chart's, and both win over the
built-in images, for the same kind and version. `default` is used when a
dependency names no `version`. Use a version tag or a digest; `latest` and
other moving tags are refused.

**Check:** `get_service_catalog` (or `GET /api/v1/catalog`) lists every kind
with `available: true`. If nodes cannot reach `quay.io` or `ghcr.io`,
configure a mirror for them (below) or replace the images.

### Registry mirrors on the nodes

**Admin > Images and mirrors > Registry mirrors** records which mirrors your
builds and nodes use, and allowlist rules can name them. Launchpad does not
rewrite image references, so the cluster's container runtime must be set up
to pull through each mirror. On RKE2, write `/etc/rancher/rke2/registries.yaml`
on every node and restart `rke2-server` or `rke2-agent`:

```yaml
mirrors:
  docker.io:
    endpoint:
      - "https://mirror.gcr.io"
  quay.io:
    endpoint:
      - "https://registry.example.com"
    rewrite:
      "^(.*)$": "quay-proxy/$1"
  ghcr.io:
    endpoint:
      - "https://registry.example.com"
    rewrite:
      "^(.*)$": "ghcr-proxy/$1"
```

The `rewrite` lines suit a registry that serves each upstream under a
project path (Harbor proxy cache projects, Artifactory remote repositories);
leave them out for a mirror that serves the upstream at its root.

The runtime tries each endpoint in order and falls back to the upstream
registry, so a pull-through cache that lacks an image does not break pulls.
`mirror.gcr.io` only mirrors Docker Hub; the catalog images live on `quay.io`
and `ghcr.io`, which need their own mirror or direct access. Rancher can
manage this file for clusters it provisions (cluster **Registries** settings).

## 3. cert-manager and trust-manager

cert-manager issues TLS certificates for environment URLs. trust-manager
copies your private CA to the namespaces that need it.

```sh
helm repo add jetstack https://charts.jetstack.io
helm repo update
helm upgrade --install cert-manager jetstack/cert-manager --version v1.21.3 \
  --namespace cert-manager --create-namespace --set crds.enabled=true
helm upgrade --install trust-manager jetstack/trust-manager --version v0.26.0 \
  --namespace cert-manager
```

1. Create a ClusterIssuer: ACME for public names, or a
   [CA issuer](https://cert-manager.io/docs/configuration/ca/) backed by your
   internal CA, with the same name on every cluster. Set that name in the
   chart's `tls.clusterIssuer` (env `LAUNCHPAD_TLS_CLUSTER_ISSUER`) so
   environment ingresses get certificates and URLs use https.
2. Private CA for hosted apps: follow the steps at the top of
   [`deploy/trust/ca-bundle.yaml`](../deploy/trust/ca-bundle.yaml). Services
   opt in with `trustCA: true`.
3. Private CA for the cluster agent: create the ConfigMap `launchpad-ca` in
   `launchpad-system` (or paste the CA into the add-cluster wizard). See
   [deploy.md](deploy.md#private-ca-for-the-cluster-agent).

**Check:** `kubectl get clusterissuer` shows `READY True`; a deployed
environment's URL serves a valid certificate; the agent log has no
`x509: certificate signed by unknown authority`.

## 4. Container networking and runtime monitoring

Cilium is the CNI, Hubble observes flows, Hubble Relay serves them to the
agent, and Tetragon reports process and file events. On RKE2, choose Cilium at
install time (`cni: cilium` in `/etc/rancher/rke2/config.yaml`).

1. Turn on Hubble, Hubble Relay and the flow metrics:
   `kubectl apply -f deploy/runtime/rke2-cilium-config.yaml`
   (or copy it to `/var/lib/rancher/rke2/server/manifests/`).
2. Install Tetragon and the detection policies:

   ```sh
   helm repo add cilium https://helm.cilium.io
   helm upgrade --install tetragon cilium/tetragon --version 1.8.0 -n kube-system \
     -f deploy/runtime/tetragon-values.yaml
   kubectl apply -f deploy/runtime/tetragon-metrics-service.yaml
   kubectl apply -f deploy/runtime/tracing-policies.yaml
   ```

3. Optional, recommended: name external addresses in the connection map with
   `kubectl apply -f deploy/runtime/dns-visibility.yaml`.
4. Turn the sources on in the cluster agent (the lines are commented out in
   [`deploy/cluster-agent/agent.yaml`](../deploy/cluster-agent/agent.yaml)):

   ```yaml
   - name: LAUNCHPAD_TRAFFIC_SOURCE
     value: hubble
   - name: LAUNCHPAD_RUNTIME_SOURCES
     value: tetragon,hubble-drops
   - name: LAUNCHPAD_FLOW_SOURCE
     value: hubble-relay
   ```

   If Hubble Relay serves TLS (`hubble.relay.tls.server.enabled`), mount its CA
   and set `LAUNCHPAD_HUBBLE_RELAY_CA_FILE` (and
   `LAUNCHPAD_HUBBLE_RELAY_SERVER_NAME` if the certificate name differs from
   the address).

**Check:** the agent's start line logs `runtimeMonitoring: true` and
`connectionMap: true`; a source it cannot read logs `reading runtime signal`
with the reason. An environment's **Connections** page fills within a minute of
traffic. Other CNIs and managed clusters: see [runtime.md](runtime.md).

## 5. Spend with OpenCost

OpenCost prices each pod from Prometheus metrics. Launchpad reads it once an
hour per cluster.

```sh
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add opencost https://opencost.github.io/opencost-helm-chart
helm repo update
helm upgrade --install prometheus prometheus-community/prometheus \
  --namespace prometheus-system --create-namespace \
  --set prometheus-pushgateway.enabled=false --set alertmanager.enabled=false \
  -f https://raw.githubusercontent.com/opencost/opencost/develop/kubernetes/prometheus/extraScrapeConfigs.yaml
helm upgrade --install opencost opencost/opencost --version 2.5.35 \
  --namespace opencost --create-namespace
```

With Rancher Monitoring, point OpenCost at it instead of installing
Prometheus, and set your own prices for on-premises clusters: both are in
[costs.md](costs.md#install-opencost).

1. Give the Launchpad API a URL it can reach: `http://opencost.opencost.svc:9003`
   when Launchpad runs in the same cluster, otherwise an internal-only ingress
   such as `https://opencost.cluster-a.example.internal` limited to the API's
   addresses (OpenCost has no authentication).
2. Set it on the cluster in the portal (**Admin > Clusters > OpenCost**), and
   allow the API's egress to it if the chart's network policy is on.
3. Set `LAUNCHPAD_COST_CURRENCY` (chart: `costs.currency`) to the currency
   OpenCost prices in.

**Check:** **Collect now** on the Spend page lists each cluster with the days
it read. Projects show spend from the next collection.

## 6. Capacity metrics

The agent reports requests and allocatable from the Kubernetes API with no
extra setup. For measured use:

- **metrics-server** for used CPU and memory. RKE2 ships it; elsewhere install
  `kubernetes-sigs/metrics-server`.
- **Prometheus** for volume use: set `LAUNCHPAD_PROMETHEUS_URL` on the agent,
  for example
  `http://prometheus-server.prometheus-system.svc` or Rancher Monitoring's
  `http://rancher-monitoring-prometheus.cattle-monitoring-system.svc:9090`.
- **Node pools:** label nodes with `node.kubernetes.io/pool=<name>`, or set
  `LAUNCHPAD_NODE_POOL_LABELS` to the label you already use.
- **Storage backends:** CSI drivers that publish CSIStorageCapacity, and
  Longhorn, report free space without setup.

**Check:** the cluster's **Node pools** tab shows used values, and
**Storage** shows volume use. See [capacity.md](capacity.md).

## 7. Secret stores

```sh
helm repo add external-secrets https://charts.external-secrets.io
helm upgrade --install external-secrets external-secrets/external-secrets \
  --namespace external-secrets --create-namespace --version 2.15.0
```

Then connect your secret manager under **Admin > Secret stores** and create
what its sign-in method needs on each cluster; the dialog shows the commands.
Provider details are in [secrets.md](secrets.md).

**Check:** `kubectl -n external-secrets get pods` is ready, the store shows
**Ready** in the portal, and the cluster's **Components** tab shows External
Secrets with no failing syncs.

## 8. Alert channels

Alerts are evaluated by the API. Add channels under **Admin > Notifications**:

1. Put channel secrets in one Kubernetes Secret, one key each, and set
   `secrets.channels.name` in the chart:

   ```sh
   kubectl -n launchpad create secret generic launchpad-channels \
     --from-literal=slack-platform=https://hooks.slack.com/services/... \
     --from-literal=smtp-password=...
   ```

2. Create the channel (Slack, Teams, email, webhook or Alertmanager) and name
   its key, then add a route: scope, lowest severity and categories.
3. Allow the API's egress to the channel hosts in `networkPolicy.egress`.

**Check:** **Send test** on the channel delivers a message. See
[capacity.md](capacity.md#notifications).

## Long-lived connections (SSE and WebSockets)

Environments are served through the cluster's ingress controller, and
Launchpad does not change its timeouts. Traefik (RKE2's default from 1.36)
streams responses unbuffered and keeps WebSockets open with no read timeout by
default. ingress-nginx buffers responses and closes idle connections after
60 seconds: for server-sent events, send a comment line at least every 30
seconds and the `X-Accel-Buffering: no` response header; for WebSockets, send
pings more often than the timeout. Change controller-wide defaults in the
controller's own configuration.
