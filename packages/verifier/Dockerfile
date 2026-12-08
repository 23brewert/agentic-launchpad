# syntax=docker/dockerfile:1
#
# Verifier image: Node.js plus the supply-chain tools the gate engine drives.
# Tools are built from source with `go install`, so every module is checked
# against the Go checksum database (sum.golang.org) before it compiles; a
# tampered release cannot slip in. Bump versions together with Renovate.
#
# Build from the repository root:
#   docker build -f packages/verifier/Dockerfile -t launchpad-verifier .

ARG GO_VERSION=1.27.4
ARG NODE_VERSION=26

FROM golang:${GO_VERSION}-alpine AS tools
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
RUN go install -ldflags="-s -w" github.com/sigstore/cosign/v3/cmd/cosign@${COSIGN_VERSION} \
 && go install -ldflags="-s -w" github.com/anchore/syft/cmd/syft@${SYFT_VERSION} \
 && go install -ldflags="-s -w" github.com/anchore/grype/cmd/grype@${GRYPE_VERSION} \
 && go install -ldflags="-s -w" github.com/aquasecurity/trivy/cmd/trivy@${TRIVY_VERSION} \
 && go install -ldflags="-s -w" github.com/google/go-containerregistry/cmd/crane@${CRANE_VERSION}

FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /src
RUN npm install --global --prefix /opt/pnpm pnpm@12
ENV PATH=/opt/pnpm/bin:$PATH
COPY . .
RUN pnpm install --frozen-lockfile --filter @launchpad/verifier... \
 && pnpm --filter @launchpad/verifier... run build \
 && pnpm --filter @launchpad/verifier deploy --prod /out

FROM node:${NODE_VERSION}-alpine
RUN apk add --no-cache ca-certificates \
 && addgroup -S -g 10001 verifier && adduser -S -u 10001 -G verifier -h /home/verifier verifier
COPY --from=tools /go/bin/ /usr/local/bin/
COPY --from=build /out /app
USER 10001:10001
# Scanner databases live here; mount a volume to keep them between runs.
ENV XDG_CACHE_HOME=/home/verifier/.cache
WORKDIR /app
ENTRYPOINT ["node", "/app/dist/cli.js"]
