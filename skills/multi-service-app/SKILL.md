---
name: multi-service-app
description: Build or deploy an app with more than one service (front end and API, API and worker), including how they reach each other and which ones are public
---
# Apps with more than one service

Use this when an app has a front end and a backend, an API and a worker, or any other set of containers that talk to each other. Every rule below is enforced or checked by the platform; `get_config_reference` has the full field list. Do not probe the schema by trial and error.

## 1. Decide the shape first

Ask yourself which services exist, which ones people open in a browser, and how each one reaches the others. Pick one of these shapes, and tell the user which one you chose:

| Shape | Services | Public |
| --- | --- | --- |
| A. Front end and API on one host (default) | `web` on `/`, `api` on `/api`, same `ingress.host` | both, one origin |
| B. Server-rendered front end, private API | `web` (SSR or backend-for-frontend), `api` | `web` only; it calls `http://api` from server code |
| C. Separate hostnames | `web` and `api`, each with its own host | both; the API needs CORS for the front end's origin |
| D. Any of the above plus a worker | add `worker` with no `port` | worker is never public |

Choose A unless the user asks otherwise: the browser calls `/api` on the same origin, so there is no CORS and no per-environment URL baked into the front end bundle.

## 2. Wire the services together

- Each service with a `port` is reachable inside the environment at `http://<service name>` on **port 80**. Not `localhost` (each service is its own pod) and not the container port: `http://api`, never `http://api:9000`.
- The platform sets in every service, for every service:
  - `LAUNCHPAD_<NAME>_URL`: the in-cluster URL, such as `LAUNCHPAD_API_URL=http://api`.
  - `LAUNCHPAD_<NAME>_PUBLIC_URL`: the public URL of a service with an ingress, correct for each environment.
  Read these instead of hard-coding hosts. `<NAME>` is the service name upper-cased with `-` as `_`.
- No `depends_on` or `links`: services can always reach each other inside the environment. `uses` is only for catalog dependencies (postgres, redis, bucket), which inject their own variables such as `ORDERS_DB_URL`.
- Start-up order is not guaranteed. A service must retry its dependencies instead of exiting, and its health check should answer only once it can serve.

## 3. Route public traffic

- `ingress: { path: /api, host: app }` serves the service at `https://app-<project>-<tier>.<cluster domain>/api` (no `-<tier>` in prod). `host` defaults to the service name.
- HTTPS, certificates and the HTTP to HTTPS redirect are set by the platform for each cluster, never in launchpad.yaml: there is no `tls` field, and `get_policy` `routing.clusters` says whether a cluster serves HTTPS. The URL scheme in `get_environments` is the real one.
- `path` is a prefix and reaches the app unchanged. A service on `/api` must handle `/api/...` itself, health check included (`healthCheck.path: /api/healthz`), or set the framework's base path. `stripPath: true` removes the prefix instead, on clusters where `get_policy` shows `stripPath: true`.
- Two services may share a host with different paths; the longest path wins. They may not claim the same host and path.
- Only HTTP(S) goes through the ingress. Other TCP or UDP ports go under `ports`, and `public: true` needs a cluster that allows load balancers. NodePort is never allowed.

## 4. Front end specifics

- Shape A: build the front end to call relative URLs (`fetch("/api/todos")`). In local development, use the dev server's proxy to the API so the code is the same.
- Shape C: a static bundle cannot read environment variables at runtime. Serve a small `/config.json` from the front end's web server built from `LAUNCHPAD_API_PUBLIC_URL` at container start, or use shape A.
- A static front end runs an unprivileged web server on a port above 1024, such as 8080, because containers run as a non-root UID.

## 5. Worked example (shape A plus a worker)

```yaml
apiVersion: launchpad/v1alpha1
kind: App
metadata:
  name: todo
services:
  - name: web
    image: ghcr.io/example/todo-web
    port: 8080
    healthCheck: { path: /healthz }
    ingress: { host: app, path: / }
    env:
      API_BASE_PATH: /api
  - name: api
    image: ghcr.io/example/todo-api
    port: 9000
    healthCheck: { path: /api/healthz }
    ingress: { host: app, path: /api }
    replicas: { dev: 1, prod: 3 }
    uses: [todo-db, jobs]
  - name: worker
    image: ghcr.io/example/todo-worker
    uses: [todo-db, jobs]
dependencies:
  - name: todo-db
    kind: postgres
  - name: jobs
    kind: redis
```

Each service is its own image: register and promote each image (`register_image` per service). One image can also serve several services with different `command`s, such as an API and its worker.

## 6. Check before you ship

1. `validate_config` with the file. Fix every issue using its `fix`, then read the `warnings`: they catch calls to `localhost`, to a container port, or to a service name that does not exist.
2. `check_compliance` with the Dockerfiles of every service and launchpad.yaml.
3. After the first deploy to dev, `get_environments` shows each service's public URL, and `get_connections` shows which service actually called which, so you can confirm the wiring.

## Other shapes

- **Scheduled work**: a `jobs` entry with a cron `schedule`, not a worker with a timer.
- **Migrations before start**: an `initContainers` entry on the service, usually the same image with migrate arguments.
- **A proxy or log shipper beside the app**: a `sidecars` entry; the app calls it at `localhost`.
- **gRPC, AMQP or UDP ports**: `ports` on the service. `public: true` exposes one outside the cluster only where `get_policy` shows `loadBalancers: true` for the cluster; otherwise tell the user an admin must allow it.
- **One database used by two projects**: the owner adds the other project to the dependency's `shareWith` and deploys first; the other declares the dependency with `from`. Same environment name, same cluster, PostgreSQL only.
- **Releasing gradually**: `rollout: { strategy: canary }` or `{ strategy: blueGreen }` on the service, usually with `tiers: [stage, prod]`. Needs Argo Rollouts on the cluster.
- Every image (sidecars, init containers, jobs) must be registered and pass the gates like a service image.

Not supported: sharing Redis or buckets between projects. Say so plainly and offer one project with both services.

## Long-lived connections

Server-sent events and WebSockets go through the cluster's ingress controller, with its timeouts; launchpad.yaml has no setting for them. Traefik (RKE2's default) streams responses unbuffered and keeps WebSockets open without a read timeout. ingress-nginx buffers responses and closes idle connections after 60 seconds, so make the app safe for both: for SSE send a comment line (`: ping`) at least every 30 seconds and the response header `X-Accel-Buffering: no`; for WebSockets send pings more often than every 30 seconds and reconnect on close.
