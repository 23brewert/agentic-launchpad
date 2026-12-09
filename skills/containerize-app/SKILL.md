---
name: containerize-app
description: Write or fix a Dockerfile for an app in any language so it passes Launchpad policy, with notes per runtime
---
# Containerize an app (any language)

Every Launchpad workload is a container. These rules apply to every language; the notes below cover the common runtimes. Always call `get_policy` first: the allowed base images there decide which images you may use.

## Rules every Dockerfile follows

1. **Multi-stage.** Build in one stage with the full toolchain; copy only the runtime artifacts into a small final stage.
2. **Allowed, pinned bases.** Every `FROM` uses an explicit version and a digest: `image:tag@sha256:...`. Never `latest`. The final stage's base must be on the org's allowed list (`get_policy`, `baseImages`). Get a digest with `docker buildx imagetools inspect <image:tag>`.
3. **Numeric non-root user.** End the final stage with `USER <uid>` using a number (10001, or 65532 on distroless `nonroot` images). Names fail because Kubernetes cannot prove they are non-root.
4. **Read-only filesystem.** At runtime only `/tmp` is writable. Send caches and temp files there; store data in a catalog database or bucket.
5. **No secrets in the image.** No secrets in `ENV`, `ARG`, copied files or `.env`. Use `RUN --mount=type=secret` for private package registries during the build.
6. **Lockfile installs.** Install dependencies from the lockfile so builds are reproducible.
7. **Record the base.** Add `LABEL org.opencontainers.image.base.name="<final base image>"` so the gate can check the allowlist.
8. **One port, health endpoint, stdout logs.** `EXPOSE` the port in launchpad.yaml; answer GET /healthz; log to stdout and stderr; exit cleanly on SIGTERM.
9. **.dockerignore** with at least `.git`, `.env`, `.env.*` and build output folders.

## Runtime notes

Pick the allowed images for your runtime from `get_policy`. The examples use public names so you can see the shape; substitute the allowed ones and add digests.

- **Node.js**: build with the Node LTS image, `npm ci` / `pnpm install --frozen-lockfile` / `yarn install --immutable`, prune dev dependencies or copy only the production install. Run on a distroless Node or slim Node image. Run `node` directly (not `npm start`) so signals reach the app.
- **Python**: build wheels in a full image (`pip wheel` or `uv`/`poetry export` from the lockfile), install into a virtualenv, copy the venv into a slim or distroless Python image. Use gunicorn or uvicorn bound to `0.0.0.0:<port>`. Set `PYTHONDONTWRITEBYTECODE=1` (read-only filesystem).
- **Go**: build with `CGO_ENABLED=0` and `-trimpath`, copy the single binary into `distroless/static` (`USER 65532`). No shell in the final image.
- **Java / Kotlin**: build with Maven (`mvn -B package`) or Gradle (`gradle build`) using the wrapper. Run on a JRE-only image (no JDK). Set `-XX:MaxRAMPercentage=75` so the heap follows the container limit. For Spring Boot, use layered jars to keep layers cacheable.
- **.NET**: `dotnet restore` with the lockfile, `dotnet publish -c Release -o /out`, run on the ASP.NET or runtime-deps image (chiseled variants are non-root by default). Set `ASPNETCORE_HTTP_PORTS` to the service port.
- **Rust**: `cargo build --release --locked`, copy the binary to distroless `cc` or `static` (musl).
- **Ruby**: `bundle config set deployment true` and `bundle install` in the build stage, copy `vendor/bundle` and the app into a slim Ruby image. Precompile assets in the build stage.
- **PHP**: install with `composer install --no-dev --classmap-authoritative`, run php-fpm behind a web server in the same image, or a single-process server such as FrankenPHP, as a non-root user.
- **Static front ends** (React, Vue, Angular): build in a Node stage, serve the output with an unprivileged web server image listening on a port above 1024 (for example 8080). Call the API with relative URLs (`/api/...`) and route `/api` to the API service on the same host; a static bundle cannot read environment variables at runtime. See the `multi-service-app` skill. Single-page apps need the web server to fall back to `index.html` for unknown paths.

### nginx for static front ends

The official `nginx` image fails the runtime contract as is: its entrypoint scripts rewrite `/etc/nginx/conf.d` and it writes its pid file and temp files under `/var`, which the read-only root filesystem refuses, and it listens on port 80 as root. Use `nginxinc/nginx-unprivileged` (when allowed) or give the official image a config that keeps everything in `/tmp`:

```dockerfile
FROM nginx:<version>-alpine@sha256:<digest>
LABEL org.opencontainers.image.base.name="nginx:<version>-alpine"
COPY nginx.conf /etc/nginx/nginx.conf
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 8080
USER 101
# Run nginx directly: the image's entrypoint scripts write to /etc/nginx.
ENTRYPOINT ["nginx", "-g", "daemon off;"]
```

```nginx
pid /tmp/nginx.pid;
events {}
http {
  include /etc/nginx/mime.types;
  client_body_temp_path /tmp/client_temp;
  proxy_temp_path /tmp/proxy_temp;
  fastcgi_temp_path /tmp/fastcgi_temp;
  uwsgi_temp_path /tmp/uwsgi_temp;
  scgi_temp_path /tmp/scgi_temp;
  access_log /dev/stdout;
  error_log /dev/stderr;
  server {
    listen 8080;
    root /usr/share/nginx/html;
    location = /healthz { return 200 "ok"; }
    location / { try_files $uri /index.html; }
  }
}
```

The `try_files` line is the single-page-app fallback. Do not proxy `/api` from nginx: give the API service `ingress: { path: /api }` on the same host instead (see `multi-service-app`).

## Example

```dockerfile
# syntax=docker/dockerfile:1
FROM golang:<version>@sha256:<digest> AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -o /out/app ./cmd/app

FROM gcr.io/distroless/static-debian13:nonroot@sha256:<digest>
LABEL org.opencontainers.image.base.name="gcr.io/distroless/static-debian13:nonroot"
COPY --from=build /out/app /app
EXPOSE 8080
USER 65532
ENTRYPOINT ["/app"]
```

Finish by calling `check_compliance` with the projectId and the Dockerfile, .dockerignore, launchpad.yaml and renovate.json (from `get_renovate_config`). Renovate keeps the pinned base image digests current, so the digest pins above do not go stale.
