---
name: check-capacity-before-deploy
description: Make sure an environment fits on its cluster before deploying, and pick another cluster or tell the user when it does not
---
# Check capacity before you deploy

Launchpad refuses to place or deploy an environment on a cluster that is too full, unless a person overrides it in the portal. Check first, so the user hears about it before a deploy fails.

## 1. Check the placement

Call `check_placement` with the projectId, the tier and the full launchpad.yaml as `spec`. Leave out `cluster` to rank every cluster, or pass the environment's cluster to check just that one.

Each result is one of:

- **fits**: go ahead.
- **warn**: it fits, but the cluster will be busy (above the warning level, no room to lose a node, or no recent data from its agent). Deploy, and tell the user what the warning said.
- **refuse**: it does not fit. Read the `shortfalls` (for example "needs 4 CPU, 1.2 free in pool workers") and the `alternatives`.

Without `cluster`, the answer also has `recommended`: the cheapest cluster with room and every trait the app's `placement.requires` asks for. Each cluster shows `monthlyCost` (requests at that cluster's prices), `traits` and `missingTraits`. To place a new environment, tell the user the recommended cluster and its monthly cost, then call `place_environment` with it unless they pick another. With `cluster`, `cheaper` names a cluster with room that costs noticeably less: mention it, but never move an environment that already runs without the user's yes, since its data does not move with it.

If the app must stay in a region or on approved hardware, add `placement.requires` (for example `[region-eu]`) to launchpad.yaml rather than choosing by name. A deploy to a cluster without those traits is refused with `cluster_traits_missing`.

## 2. When it is refused

Do not try to get around a refusal: do not shrink requests below what the app needs, split services across environments, or retry in a loop. Instead:

1. Tell the user which resource is short and by how much.
2. Offer the alternatives `check_placement` listed, if any. Moving an environment to another cluster is the user's choice.
3. If nothing fits, say so. A platform admin can add capacity, or override with a reason in the portal; overrides are audited.

## 3. When things look unhealthy

`list_alerts` shows open alerts for a cluster, and `get_cluster_health` shows its agent, Kubernetes version and platform components (needs cluster read access). If the cluster agent is silent, capacity data is stale: tell the user, and do not deploy to prod until the agent reports again.

`get_cluster_headroom` gives a quick band (plenty, limited, full) per cluster when the user asks where there is room.
