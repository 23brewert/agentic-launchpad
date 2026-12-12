# launchpad.yaml reference

<!-- Generated from packages/deploy/src/spec.ts by `pnpm --filter @launchpad/deploy docs:reference`. Do not edit by hand. -->

launchpad.yaml sits at the root of the app's repository and says what the app
needs to run. Every service is a container image. Call validate_config with
the file after every change: issues come with a path and usually a fix, and
warnings point out routing mistakes that would still deploy.

The field tables below are generated from the schema validate_config uses, so
they list every field and value it accepts. "One per level" means a single
value for every environment, or a map keyed by environment level, such as
`{ dev: 1, prod: 3 }`; levels left out use the default.

## Fields

### Top level

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `apiVersion` | `launchpad/v1alpha1` | yes |  |  | Version of this file format. |  |
| `kind` | `App` | yes |  |  | Always App. |  |
| `metadata` | object | yes |  |  | About the app. |  |
| `services` | list of objects | yes |  | at least 1 | The containers the app runs, at least one. |  |
| `jobs` | list of objects | no | `[]` |  | Containers that run on a schedule and exit (CronJobs). |  |
| `dependencies` | list of objects | no | `[]` |  | Managed PostgreSQL, Redis and buckets from the service catalog. |  |
| `egress` | list of objects | no | `[]` |  | External networks the app may call. All other outbound traffic is denied; DNS, catalog services and other services in the app are always allowed. |  |
| `secrets` | list of objects | no | `[]` |  | Secrets synced from the org's secret stores. |  |
| `inputs` | list of objects | no | `[]` |  | Plain settings a person provides per environment before it deploys. |  |
| `placement` | object | no |  |  | Placement rules for every environment of the app. Among the clusters that qualify, check_placement recommends the cheapest one with room. |  |

### `metadata`

About the app.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | App name. Hosts, namespaces and GitOps paths use it. | `shop` |

### `services[]`

The containers the app runs, at least one.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Unique in the app, across services and dependencies. Other services reach it at `http://<name>` on port 80. | `web`, `api` |
| `image` | string | yes |  | an image repository such as ghcr.io/acme/shop-web | Image repository. The platform deploys the digest that passed the gates for each environment, never a tag. A digest written here is used only when the platform has none. | `ghcr.io/acme/shop-web` |
| `port` | whole number | no |  | a whole number from 1 to 65535 | Port the container listens on. Leave it out for a background worker: it then gets no Service, ingress or probes. The container runs as a non-root user, so use a port above 1023. | `8080` |
| `command` | list of strings | no |  |  | Overrides the image's entrypoint. | `[node, dist/server.js]` |
| `args` | list of strings | no |  |  | Overrides the image's arguments. | `[--port, 8080]` |
| `replicas` | whole number, or one per level | no |  | a whole number from 0 to 50; or per level, a map with any of dev, test, stage, prod as keys | Running copies. Defaults to 1 in dev and test and 2 in stage and prod. | `2`, `{ dev: 1, prod: 3 }` |
| `resources` | object | no | each field's default |  | CPU and memory for each replica. Requests equal limits. |  |
| `healthCheck` | object | no |  |  | Startup, readiness and liveness probes. Without it, a TCP check on port. |  |
| `env` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Plain settings, NAME: value. Never credentials: names that look like one (PASSWORD, TOKEN, API_KEY...) are refused. `LAUNCHPAD_<SERVICE>_URL` and `LAUNCHPAD_<SERVICE>_PUBLIC_URL` are set by the platform. | `{ LOG_LEVEL: info }` |
| `secretEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit; values: `<secret>` or `<secret>.<property>`, naming an entry under secrets | Variables filled from secrets: `<secret>` for a single value, `<secret>.<property>` for a field. | `{ STRIPE_KEY: stripe.api_key }` |
| `inputEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit; values: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Variables filled from inputs a person sets per environment, by input name. | `{ PARTNER_ID: partner-id }` |
| `ingress` | object | no |  |  | Expose the service over HTTP(S) on the cluster's ingress. HTTPS, certificates and redirects are set by the platform per cluster; there is no TLS field here. |  |
| `build` | object | no |  |  | Where the image is built from. The platform never builds; check_compliance pairs the service with this Dockerfile and CI templates read it. |  |
| `uses` | list of strings | no | `[]` | each: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Dependencies this service connects to, by name. Their connection variables are injected. | `[orders-db]` |
| `tmpSize` | string | no | `64Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Size of the writable /tmp. The root filesystem is read only. | `64Mi`, `512Mi` |
| `trustCA` | boolean | no | `false` |  | Also trust the org's private CA: mounts it at /etc/launchpad/ca and sets NODE_EXTRA_CA_CERTS and SSL_CERT_DIR. |  |
| `network` | object | no |  |  | Network rules for one service: who may call it and what else it may call. |  |
| `ports` | list of objects | no | `[]` |  | More TCP or UDP ports beyond port, for gRPC, syslog, game servers and the like. |  |
| `sidecars` | list of objects | no | `[]` |  | Containers that run beside the service in the same pod for its whole life, such as a proxy or log shipper. They start before the service and stop after it. |  |
| `rollout` | object | no |  |  | Release a new version gradually (canary) or side by side (blueGreen) instead of a rolling update. |  |
| `initContainers` | list of objects | no | `[]` |  | Containers that run to completion, in order, before the service starts, such as database migrations. A failure stops the rollout. |  |

### `services[].resources`

CPU and memory for each replica. Requests equal limits.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cpu` | string | no | `250m` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | CPU the container requests and is limited to, in cores (250m is a quarter core). | `250m`, `1` |
| `memory` | string | no | `256Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Memory the container requests and is limited to. | `256Mi`, `1Gi` |

### `services[].healthCheck`

Startup, readiness and liveness probes. Without it, a TCP check on port.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `path` | string | no | `/healthz` | a path starting with / | HTTP path that answers 2xx when the service is ready. Kubernetes calls the pod directly on the container port, not through the ingress, so use the app's own path and never let it depend on a catalog service being up. | `/healthz` |
| `livenessPath` | string | no |  | a path starting with / | Path for the liveness probe only, which restarts the pod when it fails. Defaults to path. Set it to an endpoint that does not check dependencies when path does, so a database outage takes pods out of traffic without restarting them. | `/livez` |
| `port` | whole number | no |  | a whole number from 1 to 65535 | Port to probe. Defaults to the service's port. |  |

### `services[].ingress`

Expose the service over HTTP(S) on the cluster's ingress. HTTPS, certificates and redirects are set by the platform per cluster; there is no TLS field here.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `path` | string | no | `/` | a path starting with / | Path prefix this service serves. Passed to the app unchanged unless stripPath is true; the longest matching prefix wins. | `/`, `/api` |
| `host` | string | no |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Host label. The public host is `<host>-<project>-<tier>.<base-domain>` (no tier in prod). Defaults to the service name, so services that should share one origin need the same host. | `app` |
| `stripPath` | boolean | no | `false` |  | Remove path from the request before it reaches the app, so a request for /api/orders arrives as /orders. Works on Traefik and ingress-nginx clusters; deploys to other ingress classes are refused. |  |

### `services[].build`

Where the image is built from. The platform never builds; check_compliance pairs the service with this Dockerfile and CI templates read it.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `context` | string | no | `.` |  | Build context directory, relative to the repository root. | `.`, `backend` |
| `dockerfile` | string | no |  |  | Dockerfile path, relative to the repository root. Defaults to `<context>/Dockerfile`. | `backend/Dockerfile` |

### `services[].network`

Network rules for one service: who may call it and what else it may call.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `from` | list of strings | no |  | each: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Services in this app that may call this one. Leave it out to accept every service in the app; [] accepts none. The ingress controller (for a service with ingress), monitoring and catalog operators are still let in. | `[web]`, `[]` |
| `egress` | list of objects | no | `[]` |  | External networks or hosts only this service may call, on top of the app-wide egress. |  |

### `services[].network.egress[]`

External networks or hosts only this service may call, on top of the app-wide egress.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cidr` | string | no |  | IPv4 or IPv6 CIDR | External network the app calls. Give cidr or host, not both. | `203.0.113.0/24` |
| `host` | string | no |  | a hostname, or *. followed by a domain | External hostname the app calls, or *.domain for its subdomains. Needs Cilium on the cluster (rendered as a CiliumNetworkPolicy); deploys to other clusters are refused. Give cidr or host, not both. | `api.stripe.com`, `*.s3.amazonaws.com` |
| `ports` | list of whole numbers | yes |  | each: a whole number from 1 to 65535; at least 1 | TCP ports on that network or host. | `[443]` |

### `services[].ports[]`

More TCP or UDP ports beyond port, for gRPC, syslog, game servers and the like.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Port name, unique in the service. http is taken by the main port. | `grpc`, `syslog` |
| `port` | whole number | yes |  | a whole number from 1 to 65535 | Port the container listens on. Other services reach it at `<service>:<port>`. | `9000`, `5514` |
| `protocol` | `TCP` or `UDP` | no | `TCP` | one of TCP, UDP | TCP or UDP. |  |
| `public` | boolean | no | `false` |  | Reachable from outside the cluster through a LoadBalancer Service named `<service>-public`, on the same port. Only on clusters where an admin allows load balancers; other deploys are refused. HTTP belongs on ingress instead. |  |
| `sourceRanges` | list of strings | no |  |  | With public: only these client networks may connect. Leave it out to allow any address. | `[203.0.113.0/24]` |

### `services[].sidecars[]`

Containers that run beside the service in the same pod for its whole life, such as a proxy or log shipper. They start before the service and stop after it.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Container name, unique in the pod and different from the service name. | `proxy`, `migrate` |
| `image` | string | yes |  |  | Image repository. Like a service image, it must pass the gates for the environment: register and promote it, and the platform pins the digest. | `ghcr.io/acme/shop-api` |
| `command` | list of strings | no |  |  | Overrides the image's entrypoint. |  |
| `args` | list of strings | no |  |  | Overrides the image's arguments. | `[migrate, up]` |
| `env` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Plain settings. The service's catalog connections and LAUNCHPAD_*_URL variables are set too. |  |
| `secretEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Variables filled from secrets, as on a service. |  |
| `resources` | object | no | each field's default |  | CPU and memory for each replica. Requests equal limits. |  |

### `services[].sidecars[].resources`

CPU and memory for each replica. Requests equal limits.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cpu` | string | no | `250m` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | CPU the container requests and is limited to, in cores (250m is a quarter core). | `250m`, `1` |
| `memory` | string | no | `256Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Memory the container requests and is limited to. | `256Mi`, `1Gi` |

### `services[].rollout`

Release a new version gradually (canary) or side by side (blueGreen) instead of a rolling update.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `strategy` | `canary` or `blueGreen` | yes |  | one of canary, blueGreen | canary moves traffic to the new version in steps; blueGreen starts the new version beside the old one and switches all traffic at once when promoted. Both need Argo Rollouts on the cluster. |  |
| `steps` | list of objects | no |  | 1 to 10 entries | Canary steps, in order. Defaults to 20% then wait for a person, then 50% for 5 minutes. After the last step the new version gets all traffic. | `[{ weight: 10, pause: manual }, { weight: 50, pause: 10m }]` |
| `preview` | boolean | no | `false` |  | blueGreen only: serve the waiting new version at `<host>-preview-<project>-<tier>.<base` domain> so people can check it before promoting. Needs ingress. |  |
| `autoPromote` | string | no |  | a whole number followed by s, m or h | blueGreen only: switch traffic automatically after the new version has been ready this long. Without it, a person promotes. | `10m` |
| `tiers` | list of `dev` or `test` or `stage` or `prod` | no |  | each: one of dev, test, stage, prod | Environment levels that use this strategy. Others keep a rolling update. Defaults to every level. | `[stage, prod]` |

### `services[].rollout.steps[]`

Canary steps, in order. Defaults to 20% then wait for a person, then 50% for 5 minutes. After the last step the new version gets all traffic.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `weight` | whole number | yes |  | 1 to 100 | Percent of traffic (or of pods, without a traffic router) the new version gets. | `10`, `50` |
| `pause` | any | no | `manual` |  | How long to wait before the next step, or manual to wait until a person promotes it in the portal. | `5m`, `manual` |

### `services[].initContainers[]`

Containers that run to completion, in order, before the service starts, such as database migrations. A failure stops the rollout.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Container name, unique in the pod and different from the service name. | `proxy`, `migrate` |
| `image` | string | yes |  |  | Image repository. Like a service image, it must pass the gates for the environment: register and promote it, and the platform pins the digest. | `ghcr.io/acme/shop-api` |
| `command` | list of strings | no |  |  | Overrides the image's entrypoint. |  |
| `args` | list of strings | no |  |  | Overrides the image's arguments. | `[migrate, up]` |
| `env` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Plain settings. The service's catalog connections and LAUNCHPAD_*_URL variables are set too. |  |
| `secretEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Variables filled from secrets, as on a service. |  |
| `resources` | object | no | each field's default |  | CPU and memory for each replica. Requests equal limits. |  |

### `services[].initContainers[].resources`

CPU and memory for each replica. Requests equal limits.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cpu` | string | no | `250m` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | CPU the container requests and is limited to, in cores (250m is a quarter core). | `250m`, `1` |
| `memory` | string | no | `256Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Memory the container requests and is limited to. | `256Mi`, `1Gi` |

### `jobs[]`

Containers that run on a schedule and exit (CronJobs).

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Unique in the app, across services, jobs and dependencies. | `nightly-report` |
| `image` | string | yes |  |  | Image repository. Must pass the gates for the environment, like a service image. | `ghcr.io/acme/shop-jobs` |
| `schedule` | string | yes |  |  | Cron schedule, five fields, in timeZone. | `15 2 * * *`, `@hourly` |
| `timeZone` | string | no |  |  | IANA time zone for the schedule. Defaults to UTC. | `Europe/Berlin` |
| `command` | list of strings | no |  |  | Overrides the image's entrypoint. |  |
| `args` | list of strings | no |  |  | Overrides the image's arguments. | `[report, --yesterday]` |
| `env` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Plain settings. |  |
| `secretEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit | Variables filled from secrets, as on a service. |  |
| `inputEnv` | map of name to string | no | `{}` | names: letters, digits and underscores, not starting with a digit; values: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Variables filled from inputs, as on a service. |  |
| `uses` | list of strings | no | `[]` | each: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Dependencies the job connects to, by name. |  |
| `resources` | object | no | each field's default |  | CPU and memory for each replica. Requests equal limits. |  |
| `tmpSize` | string | no | `64Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Size of the writable /tmp. |  |
| `trustCA` | boolean | no | `false` |  | Also trust the org's private CA, as on a service. |  |
| `concurrency` | `Forbid` or `Replace` or `Allow` | no | `Forbid` | one of Forbid, Replace, Allow | When a run is still going at the next scheduled time: Forbid skips the new run, Replace stops the old one, Allow runs both. |  |
| `timeoutSeconds` | whole number | no | `3600` | 30 to 86400 | Stop a run that takes longer than this. |  |
| `retries` | whole number | no | `1` | 0 to 10 | Times a failed run is retried before it counts as failed. |  |
| `suspend` | boolean, or one per level | no |  | per level, a map with any of dev, test, stage, prod as keys | Do not start new runs. Set per environment to run a job only in some. | `{ dev: true }` |
| `egress` | list of objects | no | `[]` |  | External networks or hosts only this job may call, on top of the app-wide egress. |  |

### `jobs[].resources`

CPU and memory for each replica. Requests equal limits.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cpu` | string | no | `250m` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | CPU the container requests and is limited to, in cores (250m is a quarter core). | `250m`, `1` |
| `memory` | string | no | `256Mi` | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi | Memory the container requests and is limited to. | `256Mi`, `1Gi` |

### `jobs[].egress[]`

External networks or hosts only this job may call, on top of the app-wide egress.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cidr` | string | no |  | IPv4 or IPv6 CIDR | External network the app calls. Give cidr or host, not both. | `203.0.113.0/24` |
| `host` | string | no |  | a hostname, or *. followed by a domain | External hostname the app calls, or *.domain for its subdomains. Needs Cilium on the cluster (rendered as a CiliumNetworkPolicy); deploys to other clusters are refused. Give cidr or host, not both. | `api.stripe.com`, `*.s3.amazonaws.com` |
| `ports` | list of whole numbers | yes |  | each: a whole number from 1 to 65535; at least 1 | TCP ports on that network or host. | `[443]` |

### `dependencies[]`

Managed PostgreSQL, Redis and buckets from the service catalog.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Unique in the app. Prefix of the injected variables: orders-db gives ORDERS_DB_URL. Buckets need at least 3 characters. | `orders-db` |
| `kind` | `postgres` or `redis` or `bucket` | yes |  | one of postgres, redis, bucket | postgres (CloudNativePG), redis (Redis Operator) or bucket (MinIO). get_service_catalog shows which ones this org can run. |  |
| `version` | string | no |  | digits and dots, such as "18" | Major version, quoted. The org's allowed catalog images decide the exact image. | `18` |
| `storage` | string, or one per level | no |  | a Kubernetes quantity: a number with an optional suffix m, k, M, G, T, Ki, Mi, Gi or Ti, such as 250m, 1, 512Mi or 10Gi; or per level, a map with any of dev, test, stage, prod as keys | Volume size. | `1Gi`, `{ dev: 1Gi, prod: 50Gi }` |
| `replicas` | whole number, or one per level | no |  | a whole number from 1 to 9; or per level, a map with any of dev, test, stage, prod as keys | Instances. Defaults to 1 in dev and test and a replicated set in stage and prod; org admins can change the defaults. |  |
| `shareWith` | list of strings | no | `[]` | each: 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Other projects (by name) whose environment of the same name may connect to this PostgreSQL. They declare it with from. Only postgres can be shared, and both environments must run on the same cluster. | `[billing]` |
| `from` | object | no |  |  | Use another project's PostgreSQL instead of running one. The owner must list this project in shareWith. version, storage and replicas are the owner's; leave them out. | `{ project: orders, dependency: orders-db }` |

### `dependencies[].from`

Use another project's PostgreSQL instead of running one. The owner must list this project in shareWith. version, storage and replicas are the owner's; leave them out.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `project` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Project that owns the database. |  |
| `dependency` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | The dependency's name in that project. |  |

### `egress[]`

External networks the app may call. All other outbound traffic is denied; DNS, catalog services and other services in the app are always allowed.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `cidr` | string | no |  | IPv4 or IPv6 CIDR | External network the app calls. Give cidr or host, not both. | `203.0.113.0/24` |
| `host` | string | no |  | a hostname, or *. followed by a domain | External hostname the app calls, or *.domain for its subdomains. Needs Cilium on the cluster (rendered as a CiliumNetworkPolicy); deploys to other clusters are refused. Give cidr or host, not both. | `api.stripe.com`, `*.s3.amazonaws.com` |
| `ports` | list of whole numbers | yes |  | each: a whole number from 1 to 65535; at least 1 | TCP ports on that network or host. | `[443]` |

### `secrets[]`

Secrets synced from the org's secret stores.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Secret name in this file; services read it with secretEnv. | `stripe` |
| `store` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | A secret store an admin connected. list_secret_stores shows the ones this project may use. | `corp-vault` |
| `key` | string, or one per level | yes |  | letters, digits and - _ . /, up to 200 characters; no leading / and no ..; or per level, a map with any of dev, test, stage, prod as keys | Key in the store, under the store's prefix for the project and environment (by default `<project>/<tier>/`). | `stripe`, `{ dev: stripe-test, prod: stripe }` |
| `properties` | list of strings | no |  | each: letters, digits and - _ .; 1 to 50 entries | Fields of a structured secret (JSON or key/value), 1 to 50. Leave out for a single value. | `[api_key, webhook_secret]` |

### `inputs[]`

Plain settings a person provides per environment before it deploys.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `name` | string | yes |  | 1 to 30 lowercase letters, digits and hyphens; starts with a letter, ends with a letter or digit | Input name; services read it with inputEnv. | `partner-id` |
| `description` | string | yes |  | 1 to 500 characters | What the person should enter, shown next to the field. |  |
| `tiers` | list of `dev` or `test` or `stage` or `prod` | no |  | each: one of dev, test, stage, prod; at least 1 | Environment levels that need it. All when left out. |  |
| `example` | string | no |  |  | Example value shown to the person filling it in. |  |

### `placement`

Placement rules for every environment of the app. Among the clusters that qualify, check_placement recommends the cheapest one with room.

| Field | Type | Required | Default | Allowed values | Meaning | Example |
| --- | --- | --- | --- | --- | --- | --- |
| `requires` | list of strings | yes |  | 1 to 10 entries | Traits every cluster running this app must have, such as region-eu, gpu or pci. Admins set traits per cluster; check_placement lists them. A deploy to a cluster without them is refused with cluster_traits_missing. | `[region-eu]`, `[pci]` |

## Set by the platform, not in this file

These are deliberately not fields. validate_config rejects them as unknown keys: that means "the platform decides", not "unsupported". Do not try to add them.

| Topic | Who sets it | Where an agent can see it |
| --- | --- | --- |
| HTTPS: certificates, issuer, HTTP to HTTPS redirect | Platform admins, per cluster or install-wide (cert-manager) | `get_policy` `routing.tls`, and https URLs in get_environments |
| Hostnames and base domain | The cluster's base domain; `ingress.host` only picks the first label | get_environments, the deploy answer |
| Ingress class and controller | The cluster | get_policy `routing` |
| Namespaces | `<project>-<environment>`, one per environment | create_project, get_environments |
| Image tags and digests | The gates: only a registered digest that passed them is deployed | get_gate_status, get_image |
| Network policy, security context, service accounts | The platform: deny by default, non-root, read-only root filesystem | get_policy `runtime` |
| Secret values | People, in the org's secret store | list_secret_stores |
| Input values | People, in the portal, per environment | get_environments |
| Catalog images and operators | Platform admins | get_service_catalog |

## Routing between services

Each environment is one namespace. Inside it:

- Every service with a `port` gets a Kubernetes Service named after it on **port 80**. Call it at `http://<name>`, never `localhost` and never the container port: `http://api`, not `http://api:9000` or `http://localhost:9000`.
- The platform sets these variables in every service, so nothing is hard-coded per tier:
  - `LAUNCHPAD_<NAME>_URL`: the in-cluster URL, for example `LAUNCHPAD_API_URL=http://api`.
  - `LAUNCHPAD_<NAME>_PUBLIC_URL`: the public URL of a service with an ingress, for example `https://app-todo-dev.apps.example.com/api`.
  `<NAME>` is the service name in upper case with `-` as `_`.
- Traffic between services in the same environment is allowed. Other namespaces and the internet are not, unless listed under `egress`.
- To lock a service down, set `network.from` on it to the services that may call it (`[]` for none), and `network.egress` for networks or hosts only it may call. Egress rules take a `cidr`, or a `host` such as `api.stripe.com` on clusters that run Cilium.
- Dependencies are not services: read their injected variables (get_service_catalog lists them), for example `ORDERS_DB_URL` for a postgres dependency named `orders-db`.

## Exposing services (ingress)

A service with `ingress` is served at `https://<host>-<project>-<tier>.<cluster base domain>` (`<host>-<project>.<base domain>` in prod). `host` defaults to the service name. HTTPS is set by the platform for each cluster (see below), so the URL may start with http:// on a cluster without a certificate issuer; get_environments and the deploy answer show the real URL.

- `path` is a prefix match and is passed to the app unchanged: a service on `path: /api` must answer `/api/...` itself. Set `stripPath: true` to remove the prefix instead, so `/api/orders` arrives as `/orders` (Traefik and ingress-nginx clusters only).
- To put a front end and an API on one origin, give both the same `host` and different paths, such as `/` and `/api`. The longest matching path wins. The browser then calls `/api` relatively: no CORS and no per-tier URL in the bundle.
- To give the API its own hostname instead, leave `host` out or set a different one, and pass the front end `LAUNCHPAD_API_PUBLIC_URL` at runtime; the API then needs CORS for the front end's origin.
- Two services cannot claim the same host and path.
- Only HTTP(S) on the ingress. For other TCP or UDP ports, list them under `ports`: other services reach them at `<service>:<port>`, and `public: true` exposes them outside the cluster through a LoadBalancer Service `<service>-public`, on clusters where an admin allows load balancers (get_policy `routing.loadBalancers`). NodePort services are never allowed.
- Long-lived connections (server-sent events, WebSockets) work through the cluster's ingress controller with its own timeouts; Launchpad does not change them. Traefik (the RKE2 default) streams unbuffered with no read timeout. ingress-nginx buffers and closes idle connections after 60 s: send an SSE comment line every 30 s with the header `X-Accel-Buffering: no`, and WebSocket pings more often than that.

## Common app shapes

- **One web service**: one service with `port` and `ingress: { path: / }`.
- **Front end and API on one host**: see the fullstack example: `web` on `/`, `api` on `/api`, both `host: app`.
- **Server-rendered front end calling a private API**: the front end has the ingress and calls `http://api` (or `LAUNCHPAD_API_URL`) from server code; the API has a `port` and no ingress.
- **Static single-page app**: serve the build from an unprivileged web server listening on 8080 (the container runs as a non-root UID, so not port 80). Point API calls at a relative path on the same host.
- **API plus background worker**: the worker has no `port` and `uses` the same queue or database.
- **Scheduled work**: a `jobs` entry with a cron `schedule` runs a container to completion (a CronJob). It reads the same `uses`, `secretEnv` and `inputEnv` as a service. Use `suspend: { dev: true }` to skip it in some environments.
- **Database migrations before start**: an `initContainers` entry on the service, usually the same image with `args: [migrate]`. It gets the service's dependency variables.
- **A proxy or log shipper beside the app**: a `sidecars` entry. Sidecars start before init containers and the app, and share the pod's network (call them at `localhost`).
- **Two projects on one PostgreSQL**: the owner lists the other project under its dependency's `shareWith`; the other declares `dependencies: [{ name: orders-db, kind: postgres, from: { project: orders, dependency: orders-db } }]`. Both environments must have the same name and run on the same cluster, and the owner deploys first. The consumer logs in as its own role, a member of the owner's `app` role.
- **Region, hardware or compliance rules**: `placement: { requires: [region-eu] }` keeps every environment on clusters that admins marked with those traits. check_placement recommends the cheapest such cluster with room; place_environment puts an environment there.
- **Gradual releases**: `rollout: { strategy: canary }` on a service sends 20% of traffic to the new version, waits for a person to promote it, then 50% for 5 minutes, then all of it. `strategy: blueGreen` starts the new version beside the old one and switches all traffic when promoted; `preview: true` serves it first at a `-preview` host. Both need Argo Rollouts on the cluster (deploys say `operators_missing` otherwise). get_environments shows `rollout` per service; control_rollout promotes or aborts. Use `tiers: [stage, prod]` to keep rolling updates in dev.
- Every image (sidecars, init containers and jobs too) must pass the gates for the environment.
- **Not supported yet**: WebSocket-specific ingress settings, and sharing Redis or buckets between apps.

## Images, versions and test results

launchpad.yaml names repositories only. Each build is pushed with a version tag (`1.4.2`, `1.5.0-main.42`) and registered with register_image as `repo:version@sha256:...`; `latest` and `main` may exist as extra tags but are never registered or deployed. The gates also need test results: CI attests `{"metrics":{"quality.tests_failed":0}}` to the digest with `cosign attest --type https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1`, signed by the trusted identity. Without it dev only warns and test and later fail. The ship-a-release skill has the full CI step.

## Runtime contract

Numeric non-root user, read-only root filesystem with a writable `/tmp`, configuration from environment variables, logs to stdout and stderr, a health endpoint that answers 2xx when ready, and a clean exit within 30 seconds of SIGTERM. get_policy has the full list.

## Examples

### minimal

One web service exposed at /.

```yaml
apiVersion: launchpad/v1alpha1
kind: App
metadata:
  name: hello
services:
  - name: web
    image: ghcr.io/example/hello
    port: 8080
    healthCheck:
      path: /healthz
    ingress:
      path: /
```

### fullstack

Front end and API on one host (/ and /api), a background worker, PostgreSQL and Redis.

```yaml
# Example launchpad.yaml: a browser front end, an API behind it on the same
# host under /api, and a background worker, with PostgreSQL and Redis.
#
# Routing:
#   https://app-todo-dev.<base domain>/      -> web
#   https://app-todo-dev.<base domain>/api   -> api (path kept: the API serves /api/...)
#   worker                               -> not reachable; reads jobs from Redis
# Inside the namespace, services call each other at http://<name> (port 80):
# web's server code can call http://api, also given as LAUNCHPAD_API_URL.
apiVersion: launchpad/v1alpha1
kind: App
metadata:
  name: todo
services:
  - name: web
    image: ghcr.io/example/todo-web
    port: 8080
    healthCheck:
      path: /healthz
    ingress:
      host: app
      path: /
    env:
      # The browser calls the API on the same origin, so no CORS and no
      # per-tier URL in the bundle.
      API_BASE_PATH: /api
  - name: api
    image: ghcr.io/example/todo-api
    port: 9000
    healthCheck:
      path: /api/healthz
    ingress:
      host: app
      path: /api
    replicas:
      dev: 1
      prod: 3
    uses: [todo-db, jobs]
  - name: worker
    image: ghcr.io/example/todo-worker
    # No port: a background worker gets no Service, ingress or probes.
    uses: [todo-db, jobs]
dependencies:
  - name: todo-db
    kind: postgres
    storage:
      dev: 1Gi
      prod: 20Gi
  - name: jobs
    kind: redis
```

### shop

Front end and private API on separate services, PostgreSQL, Redis, a bucket and egress.

```yaml
# Example launchpad.yaml: a web front end and an API with PostgreSQL, Redis
# and a bucket. Images are repositories only; the platform pins the digest
# that passed the gates for each environment.
apiVersion: launchpad/v1alpha1
kind: App
metadata:
  name: shop
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    healthCheck:
      path: /healthz
    ingress:
      path: /
    uses: [api-cache]
    env:
      LOG_LEVEL: info
  - name: api
    image: ghcr.io/example/shop-api
    port: 9000
    replicas:
      dev: 1
      prod: 3
    resources:
      cpu: 500m
      memory: 512Mi
    healthCheck:
      path: /ready
    uses: [orders-db, api-cache, uploads]
dependencies:
  - name: orders-db
    kind: postgres
    storage:
      dev: 2Gi
      prod: 50Gi
  - name: api-cache
    kind: redis
  - name: uploads
    kind: bucket
egress:
  - cidr: 203.0.113.0/24
    ports: [443]
```
