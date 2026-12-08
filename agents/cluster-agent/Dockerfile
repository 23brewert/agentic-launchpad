# Static, non-root image for the cluster agent.
FROM golang:1.27.4 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath \
    -ldflags "-s -w -X github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/version.Version=${VERSION}" \
    -o /out/cluster-agent ./cmd/cluster-agent

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/cluster-agent /cluster-agent
USER 65532:65532
ENTRYPOINT ["/cluster-agent"]
