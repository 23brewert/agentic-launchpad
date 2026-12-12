# Spend and budgets

Launchpad shows what every project environment costs, rolls it up to teams, departments, the company and cost centers, and compares it with monthly budgets. Costs come from [OpenCost](https://opencost.io), running in each workload cluster. People see spend on the portal's Spend page and on each project page; agents call the `get_costs` and `get_budget_status` MCP tools before deploying.

## How it works

1. OpenCost runs in each cluster and prices CPU, memory, GPU, storage and network per pod from Prometheus metrics and the cloud's (or your custom) price list.
2. A platform admin sets the cluster's OpenCost URL in the portal (Admin, Clusters, OpenCost) or with `PUT /api/v1/clusters/:name/opencost`.
3. The API reads each cluster's OpenCost every `LAUNCHPAD_COST_COLLECT_MINUTES` (default 60). It asks for daily cost per namespace:

   ```
   GET <opencost-url>/allocation?window=<start>,<now>&aggregate=namespace&step=1d&accumulate=false&includeIdle=false&shareIdle=false
   ```

4. Each namespace is matched to the project environment placed on that cluster (`<project>-<tier>`, see [deploy.md](deploy.md)). The cost is stored as one row per day, cluster, project and tier (`cost_daily`).
5. Reports roll the rows up on read: a project counts toward its team, every unit above the team, and its cost center.

On its first run for a cluster the collector reads from the start of the current month. After that it re-reads from the last stored day, because that day was still in progress, and always includes yesterday so a day is completed after midnight UTC. A day is rewritten until it is complete, so collecting twice never double counts.

With several API replicas, only one collects per interval: they share a lease in the `settings` table. A platform admin can also collect at once with Collect now on the Spend page, or `POST /api/v1/costs/collect`, which answers with what each cluster returned.

### Why pull, and why the API process

The collector runs inside the API process on a timer, not in the gate worker. The gate worker image carries cosign, syft and scanners and scales by queue depth; cost collection is one small HTTP call per cluster per hour and needs none of that. Running it in the API means no extra deployment, and the lease keeps replicas from repeating work. Because rows are upserted, a missed or repeated run is harmless.

Pulling needs the API to reach each cluster's OpenCost. When that is not possible (clusters behind NAT, strict egress), a later release can have the cluster agent read OpenCost in-cluster and push the same rows, the way it already pushes environment status.

### Why aggregate by namespace

Every Launchpad environment has its own namespace, and every object Launchpad renders also carries the labels `launchpad/project`, `launchpad/tier`, `launchpad/team` and `launchpad/cost-center`. The collector aggregates by namespace because it is exact and does not depend on how Prometheus and kube-state-metrics rewrite label names (`launchpad/cost-center` becomes `label_launchpad_cost_center`, and only labels on an allowlist are exported). The labels are still useful in the OpenCost UI and for your own reports.

Team and cost center come from Launchpad's records at report time, not from the labels, so renaming a team or moving a project shows the whole month under the new owner.

## What is and is not attributed

| Cost | Where it goes |
| --- | --- |
| Pods in a Launchpad environment namespace | That project and tier |
| Persistent volumes claimed in that namespace | That project and tier |
| Network egress OpenCost prices for those pods | That project and tier |
| Other namespaces (kube-system, ingress, monitoring) | Not stored. `POST /api/v1/costs/collect` lists the biggest ones per cluster as `unattributed`. |
| Idle capacity (allocatable but unrequested) | Left out by default. Set `LAUNCHPAD_COST_SHARE_IDLE=true` to spread it over workloads in proportion to their cost, so project spend adds up to the cluster bill. |
| Load balancers, cloud services outside the cluster | Only what OpenCost reports on the namespace. Managed databases and buckets need OpenCost cloud cost integration and are not shown yet. |

## Budgets

A budget is a monthly amount on one org unit (company, department or team), cost center or project, with alert thresholds in percent (default 80 and 100). One budget per scope; change it instead of adding another.

| State | When |
| --- | --- |
| `ok` | Spend is below every threshold and the forecast is below the budget |
| `at_risk` | Spend reached a threshold below 100, or the forecast reaches the budget |
| `over` | Spend reached the budget |

The forecast is linear: spend so far divided by the time elapsed in the month, times the days in the month. Early in a month it moves a lot; read it with the day count shown beside it. Months are calendar months in UTC.

Budgets use the platform currency (`LAUNCHPAD_COST_CURRENCY`, default `USD`), which must match the currency OpenCost prices in. Launchpad does not convert currencies.

Who can do what:

| Action | Roles |
| --- | --- |
| See spend and budgets of an org unit and everything below it | Any role bound at that unit or above that allows `cost.read` (all roles do) |
| See a project's spend | Anyone who can read the project |
| Set, change or remove a budget | `budget.manage`: org unit admins at or above the scope, and platform admins. For a cost center, the scope is its owning unit. |
| Set a cluster's OpenCost URL, collect now | Platform admins (`cluster.manage`) |

A project page lists every budget that governs the project: its own, its team's, the units above, and its cost center's. Budgets above the caller's reach show only the state and percentages, not the amounts.

## Estimates before a deploy

Every deploy estimates what the environment will cost a month from what it asks for: CPU and memory requests times replicas, persistent volumes, and the requests of catalog instances (PostgreSQL, Redis, MinIO). The deploy answer carries it as `costEstimate`, next to `previousMonthly`, the estimate of the last deploy of that environment. Agents can ask first, without deploying, with the `estimate_cost` MCP tool or `POST /api/v1/projects/:id/environments/:tier/estimate` with `{ "spec": "<launchpad.yaml>" }`.

Estimates use the company's prices: CPU per core hour, memory per GiB hour, and storage per GiB month, over 730 hours. Until an admin sets them on the Spend page (**Estimate rates**, or `PUT /api/v1/admin/cost-rates`), Launchpad uses OpenCost's default on-demand prices. Set them to what your clusters really cost (OpenCost's custom pricing, or your cloud bill divided by capacity) so estimates and OpenCost agree.

An estimate is what an environment asks for, not what it uses. OpenCost measures the real spend afterwards; the two differ when pods use more or less than they request, and estimates leave out network, GPUs and load balancers.

## Hard caps

A budget is an alert by default. Tick **Hard cap** on a budget (`"hardCap": true`) to also refuse deploys that would take it over:

1. Launchpad takes the deploy's estimated monthly cost minus the environment's previous estimate. A deploy that costs the same or less is never refused, so scaling down, fixing a bug or rolling back always works.
2. It charges that increase for the rest of the month (an increase on the 20th of a 30-day month adds a third of a month).
3. If this month's forecast plus that amount goes over any hard-capped budget that covers the project (its own, its cost center's, its team's or any unit above), the deploy is refused with `409 budget_cap_exceeded`. The answer lists each breached budget with its amount and projected spend, and how to fix it.

A person who has `budget.manage` on every breached budget can deploy anyway from the portal with a reason (at least 10 characters), or with `budgetOverride: { "reason": "..." }` in the deploy request. Agents never can: an agent sending `budgetOverride` gets `403 human_only`. Refusals (`budget.cap_refused`) and overrides (`budget.cap_override`, with the reason) are written to the audit log.

A hard cap uses estimates, so it only sees what deploys ask for. Spend that grows without a deploy, such as an autoscaler adding nodes, still shows only as an alert.

## API

| Call | Returns |
| --- | --- |
| `GET /api/v1/costs/summary?month=YYYY-MM` | Month-to-date spend and forecast per org unit, cost center and project the caller can see, each with its budget status. `total` is set only for callers who can see the company. |
| `GET /api/v1/projects/:id/costs?month=YYYY-MM` | The project's spend, spend per tier and per day, the governing budgets, and `overBudget` and `atRisk` flags. |
| `GET /api/v1/budgets` | Budgets the caller can see, with this month's status. |
| `POST /api/v1/budgets` | `{ "scopeType": "org_unit" \| "cost_center" \| "project", "scopeId": "<uuid>", "amount": 5000, "thresholds": [80, 100], "hardCap": false }` |
| `PATCH /api/v1/budgets/:id` | `{ "amount": 6000, "thresholds": [50, 90, 100], "hardCap": true }`, every field optional |
| `GET /api/v1/cost-rates` | The prices estimates use, and OpenCost's defaults |
| `PUT /api/v1/admin/cost-rates` | `{ "cpuCoreHour": 0.03, "memoryGiBHour": 0.004, "storageGiBMonth": 0.08 }`, needs `budget.manage` on the company |
| `POST /api/v1/projects/:id/environments/:tier/estimate` | `{ "spec": "<launchpad.yaml>" }`: the monthly estimate, per workload, without deploying |
| `DELETE /api/v1/budgets/:id` | Removes the budget |
| `PUT /api/v1/clusters/:name/opencost` | `{ "url": "http://opencost.example.internal:9003" }`, or `null` to stop collecting |
| `POST /api/v1/costs/collect` | Collects now and returns the result per cluster |

Budget changes and OpenCost URL changes are written to the audit log.

## Install OpenCost

OpenCost is installed with its Helm chart (chart `opencost/opencost` 2.5.x, OpenCost 1.121 at the time of writing; check [the chart repository](https://github.com/opencost/opencost-helm-chart) for the current version). It needs Prometheus for metrics. The chart can also run without Prometheus using its collector data source (`opencost.exporter.collectorDataSource.enabled`), which keeps about two weeks of daily data; enable persistence if you use it.

### RKE2

RKE2 does not ship Prometheus. If you run Rancher Monitoring (`rancher-monitoring`), point OpenCost at it. Otherwise install Prometheus first:

```sh
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add opencost https://opencost.github.io/opencost-helm-chart
helm repo update

helm install prometheus prometheus-community/prometheus \
  --namespace prometheus-system --create-namespace \
  --set prometheus-pushgateway.enabled=false \
  --set alertmanager.enabled=false \
  -f https://raw.githubusercontent.com/opencost/opencost/develop/kubernetes/prometheus/extraScrapeConfigs.yaml

helm install opencost opencost/opencost --namespace opencost --create-namespace
```

With Rancher Monitoring instead, set the in-cluster Prometheus in the OpenCost values:

```yaml
opencost:
  prometheus:
    internal:
      enabled: true
      serviceName: rancher-monitoring-prometheus
      namespaceName: cattle-monitoring-system
      port: 9090
```

and add the OpenCost scrape job (from `extraScrapeConfigs.yaml` above) to Rancher Monitoring's additional scrape configs.

On-premises clusters have no cloud price list, so OpenCost uses its built-in defaults (based on a public cloud region). Set your own rates so the numbers mean something. The values below are OpenCost's defaults; read the units in the OpenCost on-premises pricing page before changing them:

```yaml
opencost:
  customPricing:
    enabled: true
    provider: custom
    costModel:
      description: On-premises rates
      CPU: "0.031611"
      RAM: "0.004237"
      GPU: "0.95"
      storage: "0.00005479452"
      zoneNetworkEgress: "0"
      regionNetworkEgress: "0"
      internetNetworkEgress: "0"
```

### EKS, AKS and GKE

Install the same way. OpenCost detects the cloud and uses its public on-demand prices. For your negotiated rates, reserved instances and savings plans, configure the cloud integration in the OpenCost chart (`opencost.cloudIntegrationSecret` and `opencost.cloudCost.enabled`); see the OpenCost documentation for each cloud. If you already run a managed Prometheus (Amazon Managed Service for Prometheus, Azure Monitor managed Prometheus, Google Managed Prometheus), set `opencost.prometheus.external.enabled=true` and `opencost.prometheus.external.url`.

### Make it reachable from Launchpad

The OpenCost API listens on port 9003 of the `opencost` service in the `opencost` namespace. Check it from inside the cluster:

```sh
kubectl -n opencost port-forward service/opencost 9003
curl -G http://localhost:9003/allocation --data-urlencode window=1d --data-urlencode aggregate=namespace
```

Then give the Launchpad API a URL it can reach:

- Launchpad in the same cluster: `http://opencost.opencost.svc:9003`. If the Launchpad chart's network policy is on, allow egress to it.
- Launchpad elsewhere: expose the API on an internal-only ingress or load balancer, for example `https://opencost.rke2-dev.example.internal`, and restrict it to the Launchpad API's addresses with a network policy or firewall rule. The OpenCost API has no authentication of its own, and cost data reveals what runs where.

Set the URL on the cluster in the portal, then press Collect now on the Spend page to check it.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `LAUNCHPAD_COST_COLLECT_MINUTES` | `60` | How often the API reads OpenCost. `0` turns collection off. |
| `LAUNCHPAD_COST_CURRENCY` | `USD` | ISO 4217 code OpenCost prices in. Budgets use it. |
| `LAUNCHPAD_COST_SHARE_IDLE` | `false` | Ask OpenCost to spread idle capacity over workloads. |

In the Launchpad Helm chart these are `costs.collectMinutes`, `costs.currency` and `costs.shareIdle`.
