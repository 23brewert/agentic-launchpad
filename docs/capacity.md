# Cluster capacity and alerts

Launchpad watches how full each cluster is, whether its agent and platform components are healthy, and refuses (or warns about) placements that would not fit. Alerts go to the portal, Slack, Microsoft Teams, email, generic webhooks or Alertmanager.

## What the cluster agent reports

Every `LAUNCHPAD_CAPACITY_INTERVAL` (default 5 minutes) the agent adds two sections to its status report:

- **Capacity**: per node pool and for the whole cluster, capacity, allocatable, requested, limits and (with metrics-server) used CPU, memory, pods, ephemeral storage and extended resources such as GPUs. Only ready, schedulable nodes count toward allocatable. Requests follow the scheduler's rules: init containers take the maximum, sidecars and pod overhead add. Also storage classes (claims, requested, bound, backend capacity from CSIStorageCapacity or Longhorn, volume use from Prometheus), environment quotas by tier (sleeping environments excluded), and pending pods by reason and namespace.
- **Components**: Kubernetes version and distribution, and whether the Fleet agent, Cilium, Hubble Relay, Tetragon, cert-manager, External Secrets, OpenCost, metrics-server and CloudNativePG are installed, ready and at a supported version. cert-manager also reports certificates that are not ready or expire within 14 days, External Secrets reports ExternalSecrets that do not sync, and each storage class's CSI driver is checked.

| Agent setting | Default | Meaning |
| --- | --- | --- |
| `LAUNCHPAD_CAPACITY_INTERVAL` | `5m` | How often capacity is collected (at least 30s) |
| `LAUNCHPAD_NODE_POOL_LABELS` | `node.kubernetes.io/pool,node-role.kubernetes.io/*` | Node labels that name a node's pool, first match wins |
| `LAUNCHPAD_COMPONENTS` | built in | Extra or replacement probes, `name=namespace/workload` or `name=Kind/namespace/workload`, comma separated |
| `LAUNCHPAD_PROMETHEUS_URL` | unset | Enables measured volume use |
| `LAUNCHPAD_HEALTH_ADDR` | `:8080` | `/healthz`, `/readyz` and Prometheus `/metrics`; `off` disables |

The agent needs the read-only rules in `deploy/cluster-agent/rbac.yaml`. Its `/metrics` exposes `launchpad_agent_info`, sync and report counters, and the time of the last successful sync, report and capacity collection, so your own monitoring can watch the agent too.

## Where to see it

- **Admin, Clusters**: CPU, memory and storage bars, component state and open alerts per cluster.
- **Cluster page** (`/admin/clusters/<name>`): Overview, Node pools (with every node), Storage, Trends (hourly for 14 days, daily for 13 months, with a forecast once there are 14 days of history), Components and Alerts.
- **Alerts** in the top bar and at `/alerts`, filtered to what you may see: everything with `cluster.read`, otherwise your projects' alerts.
- Agents: the `get_cluster_headroom`, `check_placement`, `list_alerts` and `get_cluster_health` MCP tools, and the `check-capacity-before-deploy` skill.

The `cluster_viewer` role (global) reads all of this and can acknowledge and silence alerts, without being able to change clusters.

## Placement checks

When an environment is placed on a cluster (`PUT /api/v1/projects/:id/environments/:tier/cluster`) or deployed (`POST .../deploy`), Launchpad checks that its requests fit:

- On deploy, the requests come from the rendered manifests: replicas times container requests, catalog instances (CloudNativePG, MinIO, Redis) and claimed storage per class.
- On placement, before any spec exists, the tier's quota is used.
- The environment lands on the pool with the most room. It must stay below the **critical** CPU and memory thresholds, and with N+1 on, the pool must still absorb losing its largest node. Storage must fit in its class. Recent placements reserve their room for 15 minutes so two at once cannot both take the last space.
- A cluster whose agent is silent is refused, because its numbers are stale. A cluster that never reported, and a redeploy of an environment that already runs there, are only warned about.

The result is `fits`, `warn` or `refuse`. In **refuse** mode (the default on new installs) a refusal answers `409 insufficient_capacity` with the shortfalls and the clusters where it would fit. A platform admin can go ahead by sending `capacityOverride: { "reason": "..." }`; project maintainers may too in dev when the company allows it. In **warn** mode nothing is refused. Overrides (`placement.override`) and warnings (`placement.warned`) are in the audit log.

`POST /api/v1/placement/check` with `projectId`, `tier`, an optional `cluster` and an optional `spec` (launchpad.yaml) answers the same question without changing anything. Callers without `cluster.read` get bands and rounded free amounts only.

## Placement by cost and traits

Every cluster can carry its own prices and a list of traits, so environments go where they are cheapest and allowed. A platform admin sets both under **Admin > Clusters > Prices and traits** (`PUT /api/v1/clusters/:name/placement` with `costRates` and `traits`, audited as `cluster.placement.update`).

- **Prices** are per CPU core hour, memory GiB hour and storage GiB month, in the company currency. A cloud cluster gets its on-demand or committed prices; an on-premises cluster gets your internal chargeback rate. A cluster without its own prices uses the company's estimate rates (**Spend > Estimate rates**).
- **Traits** are lower-case labels for what the cluster offers or is approved for: `region-eu`, `gpu`, `pci`, `internet-facing`. They mean whatever your company agrees they mean.
- `POST /api/v1/placement/check` without `cluster` now answers with each cluster's `monthlyCost` for the environment (requests around the clock plus storage), its `traits` and any `missingTraits`, ordered cheapest first among clusters with room, and `recommended`: the cheapest cluster with room and every required trait. With `cluster`, it also names a `cheaper` cluster with room when one costs at least 10% less.
- Apps declare what they need in launchpad.yaml:

  ```yaml
  placement:
    requires: [region-eu]
  ```

  Placement checks with the spec skip clusters without those traits, and a deploy to such a cluster is refused with `409 cluster_traits_missing`.
- On the project page, each environment's cluster list shows the monthly price on every cluster and names the cheapest one with room. Agents use `check_placement` and then `place_environment`.

The estimate is for comparing clusters, not a bill: it prices requests, not use, and leaves out network and load balancer charges. OpenCost (see [costs.md](costs.md)) reports what each environment actually cost.

## Alerts

The API evaluates alerts every `LAUNCHPAD_ALERT_EVALUATE_SECONDS` (default 60; one replica at a time). Each alert has warning and critical levels and a "for" duration; it is **pending** until the value stays past the level for that long, then **firing**, and **resolved** once it is 5 points clear for 10 minutes. Anyone with `alert.respond` can **acknowledge** an alert (notifications stop until it escalates) or **silence** it for up to 30 days with a reason.

| Metric | Default warning / critical | For |
| --- | --- | --- |
| CPU or memory requested | 80% / 90% | 15 min |
| Memory used | 85% / 95% | 10 min |
| Pods | 85% / 95% | 15 min |
| Storage requested of backend capacity | 75% / 90% | 30 min |
| Volume fill (measured) | 80% / 95% | 10 min |
| Quota overcommit | 150% / 200% | 60 min |
| Pending pods for lack of resources | 1 / 5 | 10 min |
| Pool cannot lose its largest node | yes | 30 min |
| Days until a pool reaches critical | 30 / 14 days | |
| Agent silent | 5 / 15 min | |
| Agent outside the supported version window | yes | |
| Component not ready | 5 / 15 min (critical at 5 on clusters with prod) | |
| Component older than supported | yes | |
| Environment pods pending | 1 / 3 | 10 min |

Thresholds are layered like gate thresholds: the company sets defaults and marks which lower levels may loosen, a cluster may adjust any of them, and org units and projects may only tighten the rest. A key such as `capacity.cpu_requested_pct@pool:gpu` sets a level for one pool. Edit them under Admin, Capacity and alerts, or with `PUT /api/v1/alert-thresholds/company`, `/api/v1/clusters/:name/alert-thresholds`, `/api/v1/org-units/:id/alert-thresholds` and `/api/v1/projects/:id/alert-thresholds`.

When an agent goes silent, its cluster's capacity and component alerts are held back: only the agent alert speaks for it.

## Notifications

Admin, Notifications holds **channels** (where) and **routes** (which alerts). A route names a channel, a scope (company, an org unit or a project), the lowest severity and optional categories. Each alert goes to the routes nearest its scope: the project's, then its team's and departments', then company-wide. Critical alerts repeat every 4 hours and warnings daily while they fire. More than five at once go out as one digest.

| Kind | Sends | Secret |
| --- | --- | --- |
| Slack | Block Kit message with Open, Acknowledge and Silence buttons | Incoming webhook URL |
| Microsoft Teams | Adaptive Card with the same buttons | Workflow webhook URL |
| Email | Plain text over SMTP with STARTTLS or TLS; warnings can be a digest | SMTP password, if any |
| Webhook | JSON (or `{"text": ...}`), optionally signed: `x-launchpad-signature: sha256=HMAC(secret, timestamp + "." + body)` with `x-launchpad-timestamp` | URL, and the signing secret |
| Alertmanager | Alertmanager v2 alerts, so existing routing and paging apply | none |

Secrets never enter the database. Put them in one Kubernetes Secret, one key each, set `secrets.channels.name` in the chart (mounted at `LAUNCHPAD_CHANNEL_SECRETS_DIR`), and name the key on the channel:

```sh
kubectl -n launchpad create secret generic launchpad-channels \
  --from-literal=slack-platform=https://hooks.slack.com/services/... \
  --from-literal=smtp-password=...
```

Webhook, Slack and Teams URLs must be https. The API needs egress to those hosts; add them to `networkPolicy.egress`. The buttons open the alert in the portal, so the person acting is signed in and checked like any other request. The legacy `LAUNCHPAD_NOTIFY_WEBHOOK_URL` keeps getting auto-teardown messages and also receives every warning and critical alert notification.
