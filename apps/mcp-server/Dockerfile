# syntax=docker/dockerfile:1
#
# Launchpad MCP server (Streamable HTTP on /mcp) with the org skills from skills/.
# Mount your own skills over /app/skills or point SKILLS_DIR elsewhere.
#
# Build from the repository root:
#   docker build -f apps/mcp-server/Dockerfile -t launchpad-mcp-server .

# renovate: datasource=docker depName=node
ARG NODE_IMAGE=node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install --global --prefix /opt/pnpm pnpm@12.26.0
ENV PATH=/opt/pnpm/bin:$PATH
COPY . .
RUN pnpm install --frozen-lockfile --filter @launchpad/mcp-server... \
 && pnpm turbo run build --filter=@launchpad/mcp-server... \
 && pnpm --filter @launchpad/mcp-server deploy --legacy --prod /out

FROM ${NODE_IMAGE}
ARG NODE_IMAGE
# Image version from CI (images.yml); get_server_info and whoami report it.
ARG VERSION=dev
LABEL org.opencontainers.image.base.name="${NODE_IMAGE}" \
      org.opencontainers.image.title="Launchpad MCP server" \
      org.opencontainers.image.source="https://github.com/23brewert/agentic-launchpad" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /out /app
COPY skills /app/skills
ENV NODE_ENV=production MCP_PORT=8081 SKILLS_DIR=/app/skills LAUNCHPAD_IMAGE_VERSION=${VERSION}
WORKDIR /app
EXPOSE 8081
USER 10001:10001
ENTRYPOINT ["node"]
CMD ["/app/dist/index.js"]
