# syntax=docker/dockerfile:1
#
# Launchpad portal: the static Vite build served by unprivileged nginx on :8080.
# The container serves only the portal. The ingress routes /api, /auth, /oauth,
# /.well-known and /mcp on the same host to the API and MCP server (see
# docs/install.md); nginx here never proxies them.
#
# Build from the repository root:
#   docker build -f apps/web/Dockerfile -t launchpad-web .

# renovate: datasource=docker depName=node
ARG NODE_IMAGE=node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb
# renovate: datasource=docker depName=nginxinc/nginx-unprivileged
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install --global --prefix /opt/pnpm pnpm@12.26.0
ENV PATH=/opt/pnpm/bin:$PATH
COPY . .
RUN pnpm install --frozen-lockfile --filter @launchpad/web... \
 && pnpm turbo run build --filter=@launchpad/web...

FROM ${NGINX_IMAGE}
ARG NGINX_IMAGE
LABEL org.opencontainers.image.base.name="${NGINX_IMAGE}" \
      org.opencontainers.image.title="Launchpad web portal" \
      org.opencontainers.image.source="https://github.com/23brewert/agentic-launchpad" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
# nginx-unprivileged's user; it writes only to /tmp (pid file and temp paths).
USER 101:101
