import { z } from "zod";
import { fieldReferenceMarkdown } from "./field-reference.js";
import { LaunchpadSpec, SPEC_API_VERSION } from "./spec.js";

/**
 * The launchpad.yaml reference agents read through get_config_reference, so
 * they never have to probe the schema. The examples match the files in
 * packages/deploy/examples (a test keeps them equal).
 */
const INTRO = "# launchpad.yaml reference\n\nlaunchpad.yaml sits at the root of the app's repository and says what the app\nneeds to run. Every service is a container image. Call validate_config with\nthe file after every change: issues come with a path and usually a fix, and\nwarnings point out routing mistakes that would still deploy.\n\nThe field tables below are generated from the schema validate_config uses, so\nthey list every field and value it accepts. \"One per level\" means a single\nvalue for every environment, or a map keyed by environment level, such as\n`{ dev: 1, prod: 3 }`; levels left out use the default.\n\n## Fields\n\n";

const NARRATIVE = "## Set by the platform, not in this file\n\nThese are deliberately not fields. validate_config rejects them as unknown keys: that means \"the platform decides\", not \"unsupported\". Do not try to add them.\n\n| Topic | Who sets it | Where an agent can see it |\n| --- | --- | --- |\n| HTTPS: certificates, issuer, HTTP to HTTPS redirect | Platform admins, per cluster or install-wide (cert-manager) | `get_policy` `routing.tls`, and https URLs in get_environments |\n| Hostnames and base domain | The cluster's base domain; `ingress.host` only picks the first label | get_environments, the deploy answer |\n| Ingress class and controller | The cluster | get_policy `routing` |\n| Namespaces | `<project>-<environment>`, one per environment | create_project, get_environments |\n| Image tags and digests | The gates: only a registered digest that passed them is deployed | get_gate_status, get_image |\n| Network policy, security context, service accounts | The platform: deny by default, non-root, read-only root filesystem | get_policy `runtime` |\n| Secret values | People, in the org's secret store | list_secret_stores |\n| Input values | People, in the portal, per environment | get_environments |\n| Catalog images and operators | Platform admins | get_service_catalog |\n\n## Routing between services\n\nEach environment is one namespace. Inside it:\n\n- Every service with a `port` gets a Kubernetes Service named after it on **port 80**. Call it at `http://<name>`, never `localhost` and never the container port: `http://api`, not `http://api:9000` or `http://localhost:9000`.\n- The platform sets these variables in every service, so nothing is hard-coded per tier:\n  - `LAUNCHPAD_<NAME>_URL`: the in-cluster URL, for example `LAUNCHPAD_API_URL=http://api`.\n  - `LAUNCHPAD_<NAME>_PUBLIC_URL`: the public URL of a service with an ingress, for example `https://app-todo-dev.apps.example.com/api`.\n  `<NAME>` is the service name in upper case with `-` as `_`.\n- Traffic between services in the same environment is allowed. Other namespaces and the internet are not, unless listed under `egress`.\n- To lock a service down, set `network.from` on it to the services that may call it (`[]` for none), and `network.egress` for networks or hosts only it may call. Egress rules take a `cidr`, or a `host` such as `api.stripe.com` on clusters that run Cilium.\n- Dependencies are not services: read their injected variables (get_service_catalog lists them), for example `ORDERS_DB_URL` for a postgres dependency named `orders-db`.\n\n## Exposing services (ingress)\n\nA service with `ingress` is served at `https://<host>-<project>-<tier>.<cluster base domain>` (`<host>-<project>.<base domain>` in prod). `host` defaults to the service name. HTTPS is set by the platform for each cluster (see below), so the URL may start with http:// on a cluster without a certificate issuer; get_environments and the deploy answer show the real URL.\n\n- `path` is a prefix match and is passed to the app unchanged: a service on `path: /api` must answer `/api/...` itself. Set `stripPath: true` to remove the prefix instead, so `/api/orders` arrives as `/orders` (Traefik and ingress-nginx clusters only).\n- To put a front end and an API on one origin, give both the same `host` and different paths, such as `/` and `/api`. The longest matching path wins. The browser then calls `/api` relatively: no CORS and no per-tier URL in the bundle.\n- To give the API its own hostname instead, leave `host` out or set a different one, and pass the front end `LAUNCHPAD_API_PUBLIC_URL` at runtime; the API then needs CORS for the front end's origin.\n- Two services cannot claim the same host and path.\n- Only HTTP(S) on the ingress. For other TCP or UDP ports, list them under `ports`: other services reach them at `<service>:<port>`, and `public: true` exposes them outside the cluster through a LoadBalancer Service `<service>-public`, on clusters where an admin allows load balancers (get_policy `routing.loadBalancers`). NodePort services are never allowed.\n- Long-lived connections (server-sent events, WebSockets) work through the cluster's ingress controller with its own timeouts; Launchpad does not change them. Traefik (the RKE2 default) streams unbuffered with no read timeout. ingress-nginx buffers and closes idle connections after 60 s: send an SSE comment line every 30 s with the header `X-Accel-Buffering: no`, and WebSocket pings more often than that.\n\n## Common app shapes\n\n- **One web service**: one service with `port` and `ingress: { path: / }`.\n- **Front end and API on one host**: see the fullstack example: `web` on `/`, `api` on `/api`, both `host: app`.\n- **Server-rendered front end calling a private API**: the front end has the ingress and calls `http://api` (or `LAUNCHPAD_API_URL`) from server code; the API has a `port` and no ingress.\n- **Static single-page app**: serve the build from an unprivileged web server listening on 8080 (the container runs as a non-root UID, so not port 80). Point API calls at a relative path on the same host.\n- **API plus background worker**: the worker has no `port` and `uses` the same queue or database.\n- **Scheduled work**: a `jobs` entry with a cron `schedule` runs a container to completion (a CronJob). It reads the same `uses`, `secretEnv` and `inputEnv` as a service. Use `suspend: { dev: true }` to skip it in some environments.\n- **Database migrations before start**: an `initContainers` entry on the service, usually the same image with `args: [migrate]`. It gets the service's dependency variables.\n- **A proxy or log shipper beside the app**: a `sidecars` entry. Sidecars start before init containers and the app, and share the pod's network (call them at `localhost`).\n- **Two projects on one PostgreSQL**: the owner lists the other project under its dependency's `shareWith`; the other declares `dependencies: [{ name: orders-db, kind: postgres, from: { project: orders, dependency: orders-db } }]`. Both environments must have the same name and run on the same cluster, and the owner deploys first. The consumer logs in as its own role, a member of the owner's `app` role.\n- Every image (sidecars, init containers and jobs too) must pass the gates for the environment.\n- **Not supported yet**: WebSocket-specific ingress settings, and sharing Redis or buckets between apps.\n\n## Images, versions and test results\n\nlaunchpad.yaml names repositories only. Each build is pushed with a version tag (`1.4.2`, `1.5.0-main.42`) and registered with register_image as `repo:version@sha256:...`; `latest` and `main` may exist as extra tags but are never registered or deployed. The gates also need test results: CI attests `{\"metrics\":{\"quality.tests_failed\":0}}` to the digest with `cosign attest --type https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1`, signed by the trusted identity. Without it dev only warns and test and later fail. The ship-a-release skill has the full CI step.\n\n## Runtime contract\n\nNumeric non-root user, read-only root filesystem with a writable `/tmp`, configuration from environment variables, logs to stdout and stderr, a health endpoint that answers 2xx when ready, and a clean exit within 30 seconds of SIGTERM. get_policy has the full list.\n";

/** The full markdown reference: the generated field tables between the introduction and the routing guide. */
export const CONFIG_REFERENCE = `${INTRO}${fieldReferenceMarkdown()}\n\n${NARRATIVE}`;

export interface ConfigExample {
  name: string;
  description: string;
  yaml: string;
}

export const CONFIG_EXAMPLES: ConfigExample[] = [
  { name: "minimal", description: "One web service exposed at /.", yaml: "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata:\n  name: hello\nservices:\n  - name: web\n    image: ghcr.io/example/hello\n    port: 8080\n    healthCheck:\n      path: /healthz\n    ingress:\n      path: /\n" },
  {
    name: "fullstack",
    description: "Front end and API on one host (/ and /api), a background worker, PostgreSQL and Redis.",
    yaml: "# Example launchpad.yaml: a browser front end, an API behind it on the same\n# host under /api, and a background worker, with PostgreSQL and Redis.\n#\n# Routing:\n#   https://app-todo-dev.<base domain>/      -> web\n#   https://app-todo-dev.<base domain>/api   -> api (path kept: the API serves /api/...)\n#   worker                               -> not reachable; reads jobs from Redis\n# Inside the namespace, services call each other at http://<name> (port 80):\n# web's server code can call http://api, also given as LAUNCHPAD_API_URL.\napiVersion: launchpad/v1alpha1\nkind: App\nmetadata:\n  name: todo\nservices:\n  - name: web\n    image: ghcr.io/example/todo-web\n    port: 8080\n    healthCheck:\n      path: /healthz\n    ingress:\n      host: app\n      path: /\n    env:\n      # The browser calls the API on the same origin, so no CORS and no\n      # per-tier URL in the bundle.\n      API_BASE_PATH: /api\n  - name: api\n    image: ghcr.io/example/todo-api\n    port: 9000\n    healthCheck:\n      path: /api/healthz\n    ingress:\n      host: app\n      path: /api\n    replicas:\n      dev: 1\n      prod: 3\n    uses: [todo-db, jobs]\n  - name: worker\n    image: ghcr.io/example/todo-worker\n    # No port: a background worker gets no Service, ingress or probes.\n    uses: [todo-db, jobs]\ndependencies:\n  - name: todo-db\n    kind: postgres\n    storage:\n      dev: 1Gi\n      prod: 20Gi\n  - name: jobs\n    kind: redis\n",
  },
  {
    name: "shop",
    description: "Front end and private API on separate services, PostgreSQL, Redis, a bucket and egress.",
    yaml: "# Example launchpad.yaml: a web front end and an API with PostgreSQL, Redis\n# and a bucket. Images are repositories only; the platform pins the digest\n# that passed the gates for each environment.\napiVersion: launchpad/v1alpha1\nkind: App\nmetadata:\n  name: shop\nservices:\n  - name: web\n    image: ghcr.io/example/shop-web\n    port: 8080\n    healthCheck:\n      path: /healthz\n    ingress:\n      path: /\n    uses: [api-cache]\n    env:\n      LOG_LEVEL: info\n  - name: api\n    image: ghcr.io/example/shop-api\n    port: 9000\n    replicas:\n      dev: 1\n      prod: 3\n    resources:\n      cpu: 500m\n      memory: 512Mi\n    healthCheck:\n      path: /ready\n    uses: [orders-db, api-cache, uploads]\ndependencies:\n  - name: orders-db\n    kind: postgres\n    storage:\n      dev: 2Gi\n      prod: 50Gi\n  - name: api-cache\n    kind: redis\n  - name: uploads\n    kind: bucket\negress:\n  - cidr: 203.0.113.0/24\n    ports: [443]\n",
  },
];

/**
 * docs/launchpad-yaml.md: the same reference plus the examples, for the docs
 * site. A test fails when the file is out of date; regenerate it with
 * `pnpm --filter @launchpad/deploy docs:reference`.
 */
export function configReferencePage(): string {
  const [title, ...rest] = CONFIG_REFERENCE.split("\n");
  const examples = CONFIG_EXAMPLES.map((e) => `### ${e.name}\n\n${e.description}\n\n\`\`\`yaml\n${e.yaml.trimEnd()}\n\`\`\``).join("\n\n");
  return [
    title,
    "",
    "<!-- Generated from packages/deploy/src/spec.ts by `pnpm --filter @launchpad/deploy docs:reference`. Do not edit by hand. -->",
    ...rest,
  ]
    .join("\n")
    .trimEnd()
    .concat(`\n\n## Examples\n\n${examples}\n`);
}

/** Everything get_config_reference returns. */
export function configReference() {
  return {
    apiVersion: SPEC_API_VERSION,
    reference: CONFIG_REFERENCE,
    examples: CONFIG_EXAMPLES,
    jsonSchema: z.toJSONSchema(LaunchpadSpec, { io: "input", unrepresentable: "any" }),
  };
}
