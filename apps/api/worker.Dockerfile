# syntax=docker/dockerfile:1
#
# Gate worker image: the API package's worker (node dist/worker.js) plus the
# supply-chain tools it drives and the default Kyverno gate policies. Tools are compiled with `go install`, which
# checks every module against the Go checksum database (sum.golang.org), so a
# tampered release cannot slip in. Renovate bumps the versions and digests.
#
# Build from the repository root:
#   docker build -f apps/api/worker.Dockerfile -t launchpad-gate-worker .

# renovate: datasource=docker depName=golang
ARG GO_IMAGE=golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280
# renovate: datasource=docker depName=node
ARG NODE_IMAGE=node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

FROM ${GO_IMAGE} AS tools
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local GOSUMDB=sum.golang.org
# renovate: datasource=go depName=github.com/sigstore/cosign/v3
ARG COSIGN_VERSION=v3.1.6
# renovate: datasource=go depName=github.com/anchore/syft
ARG SYFT_VERSION=v1.57.2
# renovate: datasource=go depName=github.com/anchore/grype
ARG GRYPE_VERSION=v0.122.1
# renovate: datasource=go depName=github.com/aquasecurity/trivy
ARG TRIVY_VERSION=v0.77.0
# renovate: datasource=go depName=github.com/google/go-containerregistry
ARG CRANE_VERSION=v0.22.1
# renovate: datasource=go depName=github.com/kyverno/kyverno
ARG KYVERNO_VERSION=v1.20.0
# Module downloads and checksum lookups go over the network and fail now and
# then (sum.golang.org stream resets). `retry` reruns a step up to three times;
# the module cache mount keeps what already downloaded, and every retry still
# verifies against the checksum database.
COPY --chmod=0755 <<'EOF' /usr/local/bin/retry
#!/bin/sh
n=1
until "$@"; do
  [ "$n" -ge 3 ] && exit 1
  echo "retry: attempt $n of $* failed, trying again in $((n * 15))s" >&2
  sleep $((n * 15))
  n=$((n + 1))
done
EOF
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    retry go install -ldflags="-s -w" github.com/sigstore/cosign/v3/cmd/cosign@${COSIGN_VERSION} \
 && retry go install -ldflags="-s -w" github.com/anchore/syft/cmd/syft@${SYFT_VERSION} \
 && retry go install -ldflags="-s -w" github.com/anchore/grype/cmd/grype@${GRYPE_VERSION} \
 && retry go install -ldflags="-s -w" github.com/aquasecurity/trivy/cmd/trivy@${TRIVY_VERSION} \
 && retry go install -ldflags="-s -w" github.com/google/go-containerregistry/cmd/crane@${CRANE_VERSION}
# Kyverno's go.mod has replace directives, so `go install pkg@version` refuses
# it. Download the module (checked against sum.golang.org) and build inside it.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    retry go mod download github.com/kyverno/kyverno@${KYVERNO_VERSION} \
 && dir=$(go mod download -json github.com/kyverno/kyverno@${KYVERNO_VERSION} | grep '"Dir"' | cut -d '"' -f 4) \
 && test -n "$dir" && cp -r "$dir" /tmp/kyverno && chmod -R u+w /tmp/kyverno && cd /tmp/kyverno \
 && retry go mod download \
 && go build -mod=mod -ldflags="-s -w" -o /go/bin/kyverno ./cmd/cli/kubectl-kyverno \
 && rm -rf /tmp/kyverno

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
      org.opencontainers.image.title="Launchpad gate worker" \
      org.opencontainers.image.source="https://github.com/23brewert/agentic-launchpad" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apk add --no-cache ca-certificates \
 && addgroup -S -g 10001 launchpad && adduser -S -u 10001 -G launchpad -h /home/launchpad launchpad
COPY --from=tools /go/bin/ /usr/local/bin/
COPY --from=build /out /app
# Default platform policies; mount your own over this path or add directories in the verifier config.
COPY policies/gates /etc/launchpad/policies/gates
USER 10001:10001
# Scanner databases live here; mount a volume to keep them between restarts.
ENV XDG_CACHE_HOME=/home/launchpad/.cache NODE_ENV=production
WORKDIR /app
# The worker by default; `launchpad-verify` (node node_modules/@launchpad/verifier/dist/cli.js) is also available.
ENTRYPOINT ["node"]
CMD ["/app/dist/worker.js"]
