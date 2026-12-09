# syntax=docker/dockerfile:1
#
# Launchpad REST API (Fastify). Applies database migrations on start.
#
# Build from the repository root:
#   docker build -f apps/api/Dockerfile -t launchpad-api .

# renovate: datasource=docker depName=node
ARG NODE_IMAGE=node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install --global --prefix /opt/pnpm pnpm@12.26.0
ENV PATH=/opt/pnpm/bin:$PATH
COPY . .
RUN pnpm install --frozen-lockfile --filter @launchpad/api... \
 && pnpm turbo run build --filter=@launchpad/api... \
 && pnpm --filter @launchpad/api deploy --legacy --prod /out

FROM ${NODE_IMAGE}
ARG NODE_IMAGE
LABEL org.opencontainers.image.base.name="${NODE_IMAGE}" \
      org.opencontainers.image.title="Launchpad API" \
      org.opencontainers.image.source="https://github.com/23brewert/agentic-launchpad" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /out /app
ARG VERSION=dev
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 LAUNCHPAD_IMAGE_VERSION=${VERSION}
WORKDIR /app
EXPOSE 8080
USER 10001:10001
ENTRYPOINT ["node"]
CMD ["/app/dist/index.js"]
