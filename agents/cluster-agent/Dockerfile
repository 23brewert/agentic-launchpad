# syntax=docker/dockerfile:1
#
# Static, non-root image for the cluster agent.
#
# Build from this directory:
#   docker build -t launchpad-cluster-agent agents/cluster-agent

# renovate: datasource=docker depName=golang
ARG GO_IMAGE=golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280
# renovate: datasource=docker depName=gcr.io/distroless/static-debian13
ARG RUNTIME_IMAGE=gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

FROM ${GO_IMAGE} AS build
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download && go mod verify
COPY . .
ARG VERSION=dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -ldflags "-s -w -X github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/version.Version=${VERSION}" \
    -o /out/cluster-agent ./cmd/cluster-agent

FROM ${RUNTIME_IMAGE}
ARG RUNTIME_IMAGE
LABEL org.opencontainers.image.base.name="${RUNTIME_IMAGE}" \
      org.opencontainers.image.title="Launchpad cluster agent" \
      org.opencontainers.image.source="https://github.com/23brewert/agentic-launchpad" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /out/cluster-agent /cluster-agent
USER 65532:65532
ENTRYPOINT ["/cluster-agent"]
