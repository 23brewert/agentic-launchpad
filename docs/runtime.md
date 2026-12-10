# Runtime monitoring

Before an image reaches prod, Launchpad can require that the same digest ran
in stage under runtime monitoring without suspicious behaviour. The cluster
agent reads three kinds of signal in each managed cluster and reports them per
environment with its status:

| Signal | Sensor | Used for |
| --- | --- | --- |
| Inbound traffic | Hubble flow metrics, or Traefik or ingress-nginx request metrics | Idle detection for auto-teardown; shown on environment cards |
| Runtime findings | Tetragon TracingPolicies in [`deploy/runtime`](../deploy/runtime) | Gate checks before prod; shown on environment cards |
| Network policy drops | Hubble drop metrics | Gate check for undeclared egress; shown on environment cards |
| Connection map | Hubble Relay flow stream | Who each workload talks to, on which port, and what policy dropped; portal page per environment |

Everything is optional and off by default. Missing data is reported as
missing, never as zero: an environment without traffic data is never idle, and
an environment without a sensor is never clean.

## How the agent reads the sensors

The agent reads counters, never raw events, so it handles no request contents,
command lines or file contents. It has two ways to read them:

- **Scrape the exporters (default).** Hubble metrics on every Cilium agent and
  Tetragon metrics on every node are found through headless Services by DNS
  (`dns+http://...`). The agent keeps a sliding window in memory. After an
  agent restart the window starts again, and the report says how many hours it
  covers (`coverageHours`), so a fresh agent never looks like a clean day.
- **Query Prometheus.** Set `LAUNCHPAD_PROMETHEUS_URL` (Prometheus, Thanos,
  Mimir or VictoriaMetrics) and the agent asks for `increase()` over the window
  instead. History survives agent restarts. Use this when the cluster already
  runs Rancher Monitoring or another Prometheus that scrapes Hubble and
  Tetragon.

Neither way needs Kubernetes API access: the agent's RBAC is unchanged except
for listing ReplicaSets, which tells it when each service's current version
started (see [Least privilege](#least-privilege)).

## Enable on RKE2 with Cilium

RKE2 ships Cilium as a CNI choice. Select it at install time in
`/etc/rancher/rke2/config.yaml` on every server:

```yaml
cni: cilium
```

A cluster already running Canal (RKE2's default) needs a new install with
Cilium. Changing the CNI in place is possible but risky and not recommended;
see [cilium-migration.md](cilium-migration.md).

1. **Hubble.** Apply [`deploy/runtime/rke2-cilium-config.yaml`](../deploy/runtime/rke2-cilium-config.yaml)
   (copy it to `/var/lib/rancher/rke2/server/manifests/` or `kubectl apply` it).
   It is a `HelmChartConfig` for the bundled `rke2-cilium` chart that turns on
   Hubble, Hubble Relay and these metrics with namespace labels only:

   ```
   flow:labelsContext=source_namespace,destination_namespace
   drop:labelsContext=source_namespace,destination_namespace
   ```

   The Cilium chart then creates the headless Service `hubble-metrics` in
   `kube-system` on port 9965. Verified against Cilium 1.20.

2. **Tetragon.** Install it next to Cilium with Helm (Tetragon 1.8):

   ```sh
   helm repo add cilium https://helm.cilium.io
   helm install tetragon cilium/tetragon --version 1.8.0 -n kube-system \
     -f deploy/runtime/tetragon-values.yaml
   kubectl apply -f deploy/runtime/tetragon-metrics-service.yaml
   # The operator creates the TracingPolicy CRD shortly after install.
   kubectl wait --for condition=established --timeout=120s crd/tracingpolicies.cilium.io
   kubectl apply -f deploy/runtime/tracing-policies.yaml
   ```

   The chart's own metrics Service is a ClusterIP, which would load balance
   across nodes; `tetragon-metrics-service.yaml` adds a headless one so the
   agent reads every node.

3. **Agent.** Add to the cluster agent's Deployment
   ([`deploy/cluster-agent/agent.yaml`](../deploy/cluster-agent/agent.yaml)):

   ```yaml
   - name: LAUNCHPAD_TRAFFIC_SOURCE
     value: hubble
   - name: LAUNCHPAD_RUNTIME_SOURCES
     value: tetragon,hubble-drops
   ```

   Check with `kubectl -n launchpad-system logs deploy/cluster-agent`: the start
   line shows `runtimeMonitoring: true`, and a source that cannot be read logs
   `reading runtime signal` with the reason.

### Traffic from Hubble or from the ingress controller

With `LAUNCHPAD_TRAFFIC_SOURCE=hubble`, traffic is the count of forwarded flows
into the environment from the ingress controller's namespace
(`LAUNCHPAD_TRAFFIC_INGRESS_NAMESPACES`, default `kube-system`, where RKE2 runs
Traefik and ingress-nginx). Flows from monitoring, probes and other namespaces
do not count, so a scraper does not keep an unused app alive. Hubble counts
flows, not HTTP requests, and may see one connection at both ends; treat the
number as activity, not as a request rate.

For request counts, read the ingress controller instead:

| `LAUNCHPAD_TRAFFIC_SOURCE` | Metric | Namespace from |
| --- | --- | --- |
| `traefik` (RKE2 default since 1.36) | `traefik_service_requests_total` | the service name `<namespace>-<ingress>-<service>-<port>@kubernetes` |
| `ingress-nginx` | `nginx_ingress_controller_requests` | the `namespace` label |

Both need `LAUNCHPAD_INGRESS_METRICS_URL` (for example
`dns+http://traefik-metrics.kube-system.svc:9100/metrics` behind a headless
Service you create for the Traefik pods, with metrics turned on in the
`rke2-traefik` HelmChartConfig) or `LAUNCHPAD_PROMETHEUS_URL`.

`requests24h` is only reported once the source has covered a full day;
`lastRequestAt` as soon as a request is seen. Idle auto-teardown acts only on
environments that report both.

## EKS, AKS, GKE and other CNIs

Cilium may not be the CNI on a managed cluster: EKS uses the VPC CNI by
default, and where AKS (Azure CNI powered by Cilium) or GKE (Dataplane V2) run
a Cilium based dataplane, Hubble comes as the provider's add-on with its own
setup and metric names. Check those before pointing the agent at them.

- **Tetragon does not need Cilium.** Install it with the same Helm values and
  policies. Findings and the runtime soak gate work the same.
- **Traffic falls back to the ingress controller**: set
  `LAUNCHPAD_TRAFFIC_SOURCE=traefik` or `ingress-nginx`, or point
  `LAUNCHPAD_PROMETHEUS_URL` at the provider's managed Prometheus (Amazon
  Managed Service for Prometheus, Azure Monitor managed Prometheus, Google
  Managed Service for Prometheus) if it scrapes your ingress controller.
- **Policy drops** need Hubble. Without it, leave `hubble-drops` out of
  `LAUNCHPAD_RUNTIME_SOURCES`; the `security.runtime_egress_denied` check then
  fails closed if a threshold asks for it, so do not set that threshold there.

## What the policies detect

All policies select only pods with the `launchpad/service` label (app
Deployments; catalog services and cluster components are excluded) and only
observe: none kills a process or blocks a call. Each is rate limited per
thread so a loop cannot flood the counters.

| Policy | Severity | Fires when |
| --- | --- | --- |
| `launchpad-crypto-mining` | critical | a known miner binary runs, or a connection goes to a common stratum port |
| `launchpad-shell-exec` | high | the app itself starts a shell (entrypoint scripts and `kubectl exec` run through runc and are excluded) |
| `launchpad-privilege-escalation` | high | `setuid(0)`, `setresuid` to root, or `setns` |
| `launchpad-sensitive-file-write` | high | a write to `/etc`, binary or library directories, `/root/.ssh` or service account paths |
| `launchpad-cloud-metadata-access` | high | a connection to an instance metadata address such as 169.254.169.254 |
| `launchpad-network-tool-exec` | medium | `curl`, `wget`, `nc`, `socat`, `nmap`, `ssh` and similar start in the container |
| `launchpad-public-egress` | low | a TCP connection to a public address (a baseline, including declared egress) |

Override a severity with `LAUNCHPAD_RUNTIME_SEVERITIES`, for example
`launchpad-network-tool-exec=high,launchpad-mytool=low`. Your own policies
count as findings when their name starts with `launchpad-` (medium unless
overridden). Undeclared egress is already denied by the environment's
NetworkPolicies; Hubble counts those denials as policy drops.

Check an image whose entrypoint is a shell in a dev environment first: if your
container runtime execs through a binary other than `runc` or `crun`, add it to
the `NotPostfix` list in `launchpad-shell-exec`.

## What the report contains

Per environment, in `ClusterStatusReport` (`packages/deploy/src/status.ts`):

```json
"traffic": { "source": "hubble", "lastRequestAt": "2026-12-08T03:58:00Z", "requests24h": 1234 },
"runtime": {
  "windowHours": 24,
  "findings": {
    "source": "tetragon", "coverageHours": 24, "critical": 0, "high": 2, "medium": 0, "low": 5,
    "rules": [{ "policy": "launchpad-shell-exec", "severity": "high", "count": 2, "lastSeenAt": "2026-12-07T22:10:00Z" }]
  },
  "policyDrops": { "source": "hubble", "coverageHours": 24, "ingress": 0, "egress": 3 }
}
```

Each service also carries `runningSince`: when the ReplicaSet of its current
version was created. `GET /api/v1/projects/:id/environments` and the MCP tool
`get_environments` return all of it; the portal shows traffic, the worst
finding and the top rules on each environment card.

## Connection map

The connection map shows, per environment, every workload's connections over
the last 24 hours: callers, destinations (workloads, cluster services and
addresses outside the cluster with the DNS names Cilium saw), port, protocol,
traffic type, flow counts, HTTP request and error counts, and flows network
policy dropped. Open it from an environment card in the portal
(`/projects/<id>/connections/<tier>`), call `GET
/api/v1/projects/:id/environments/:tier/connections`, or use the MCP tool
`get_connections`.

Connections are flagged when policy dropped them, when they use a remote
administration protocol (SSH, Telnet, RDP, VNC), when unencrypted traffic
leaves the cluster, or when a workload reaches a database outside the cluster.
Counts cover 24 hours, so drops from before a policy fix stay in the count.
When traffic on a connection was allowed after its last drop (for example after
setting the cluster's ingress or monitoring namespaces and redeploying), the
map shows the drops as stopped and no longer flags them.
The traffic type comes from Cilium's L7 parser where it ran, and otherwise from
the port number; the page says which.

### Turn it on

1. **Hubble Relay.** [`deploy/runtime/rke2-cilium-config.yaml`](../deploy/runtime/rke2-cilium-config.yaml)
   already enables it. On other Cilium installs set `hubble.relay.enabled=true`.
2. **The agent.** Set `LAUNCHPAD_FLOW_SOURCE=hubble-relay` on the cluster
   agent (commented out in [`deploy/cluster-agent/agent.yaml`](../deploy/cluster-agent/agent.yaml)).
   The agent opens one long-lived gRPC stream to Hubble Relay and needs no
   extra Kubernetes RBAC.
3. **DNS names (optional, recommended).** Apply
   [`deploy/runtime/dns-visibility.yaml`](../deploy/runtime/dns-visibility.yaml).
   It sends DNS lookups of Launchpad workloads through Cilium's DNS proxy so
   external addresses carry names. It never blocks traffic.
4. **HTTP detail (optional).** HTTP methods and status codes appear for
   traffic that a Cilium L7 policy already sends through the Envoy proxy. The
   map does not add L7 policies of its own, because they add latency.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LAUNCHPAD_FLOW_SOURCE` | unset (off) | `hubble-relay` turns the connection map on |
| `LAUNCHPAD_HUBBLE_RELAY_ADDR` | `hubble-relay.kube-system.svc:80` | Relay address, `host:port` |
| `LAUNCHPAD_HUBBLE_RELAY_CA_FILE` | unset | CA bundle when Relay serves TLS (`hubble.relay.tls.server.enabled`); plaintext otherwise |
| `LAUNCHPAD_HUBBLE_RELAY_SERVER_NAME` | the address host | TLS server name to verify |

If a NetworkPolicy restricts the agent's namespace, allow egress to Hubble
Relay on port 80 (or 443 with TLS).

### How flows become connections

- Each forwarded flow is counted once: at egress when the source is a pod,
  otherwise at ingress. Replies are not counted. Dropped flows are always
  counted.
- Peers are named by the `launchpad/service` or `launchpad/dependency` label,
  then the owning workload, then the pod. Addresses outside the cluster keep
  their IP and up to five DNS names.
- Counts are kept in hourly buckets for 24 hours in memory. After an agent
  restart the window starts again and the report says how many hours it
  covers. If the stream to Relay drops, the agent reconnects with backoff and
  the page shows the map as stale until it is back.
- At most 300 connections per environment are reported: every connection with
  drops, then the busiest.

## Privacy

- The agent reads counters labelled by namespace, policy and, from Tetragon,
  workload. It never reads request bodies, headers, URLs, command lines,
  arguments or file contents, and sends none of them to Launchpad.
- With the connection map on, the agent also reads flow metadata from Hubble
  Relay and sends Launchpad the IP addresses and DNS names of peers outside the
  cluster, plus HTTP methods and status codes. It never sends URLs, paths,
  headers or bodies. Leave `LAUNCHPAD_FLOW_SOURCE` unset where that is not
  acceptable.
- Tetragon keeps full events (process, arguments, file paths, addresses) on
  each node in its JSON export (`exportFilename`) for investigation by cluster
  admins. Set retention for that file and its log shipping to your policy, or
  set `exportFilename: ""` to keep only counters.
- The Hubble metrics are configured with namespace labels only. Do not add
  `source_ip`, `destination_ip` or pod labels to `labelsContext` unless you
  need them: they add personal data and cardinality.

## How gates use it

The runtime threshold keys read the latest report of the environment one tier
below the target (stage for prod), for the digest being promoted. They are
observed in the cluster, never taken from CI attestations: a CI metric with
one of these keys is ignored.

| Key | Value |
| --- | --- |
| `reliability.runtime_soak_hours` | Hours every service has run this digest, capped by `findings.coverageHours`, so findings always cover the whole soak |
| `security.runtime_findings_critical`, `_high`, `_medium` | Findings in the window |
| `security.runtime_egress_denied` | Egress flows denied by network policy in the window |

They are not in the default company thresholds, because a cluster without
Tetragon would block every prod promotion. Once stage clusters run Tetragon,
add them to the company layer (`RECOMMENDED_RUNTIME_THRESHOLDS` in
`packages/core/src/runtime.ts`):

```sh
curl -X PUT https://launchpad.example.com/api/v1/org-units/$COMPANY/thresholds \
  -H 'content-type: application/json' --cookie "$SESSION" -d '{"layer": {
    "reliability.runtime_soak_hours@prod": {"value": 24, "direction": "min", "overridable": true},
    "security.runtime_findings_critical@prod": {"value": 0, "direction": "max", "overridable": false},
    "security.runtime_findings_high@prod": {"value": 0, "direction": "max", "overridable": true}
  }}'
```

(Include the rest of your company layer in the same call: a layer replaces the
stored one.) A soak longer than the agent's window (`LAUNCHPAD_RUNTIME_WINDOW`,
default `24h`, at most `720h`) can never pass, so raise the window with the
soak. Checks fail closed with a reason when stage is not placed, its agent is
silent, it does not run the digest, or it has no Tetragon findings. A failing
runtime check can be waived like any other check.
