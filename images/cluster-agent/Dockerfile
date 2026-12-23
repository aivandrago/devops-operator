# The DOP Cluster Agent (SPEC §5.10.16): one static Go binary, read-only, outbound only.
#   docker build -f images/cluster-agent/Dockerfile --build-arg VERSION=0.1.1 .
FROM golang:1.26 AS build
ARG VERSION=0.1.1-dev
ARG TARGETARCH=amd64
WORKDIR /src
COPY cluster-agent/ ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -trimpath \
      -ldflags "-s -w -X hypersurgery.dev/dop-cluster-agent/internal/agent.Version=$VERSION" \
      -o /out/dop-cluster-agent ./cmd/dop-cluster-agent

FROM gcr.io/distroless/static:nonroot
ARG VERSION=0.1.1-dev
LABEL org.opencontainers.image.title="DOP Cluster Agent" \
      org.opencontainers.image.description="Read-only agent that lets dop read another Kubernetes cluster; outbound HTTPS only" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /out/dop-cluster-agent /dop-cluster-agent
USER 65532:65532
ENTRYPOINT ["/dop-cluster-agent"]
CMD ["run"]
