# dop-pollers (SPEC §11.1.1): core's pollers as one static Go binary, read-only, no database, no shell.
#   docker buildx build --platform linux/amd64,linux/arm64 -f images/pollers/Dockerfile --build-arg VERSION=0.1.0 -t dop-pollers .
#   docker build -f images/pollers/Dockerfile -t dop-pollers .          (one arch, the builder's)
# The builder runs on the build host's own platform and cross-compiles for the target: no emulation needed.
FROM --platform=$BUILDPLATFORM golang:1.26 AS build
ARG VERSION=0.1.0-dev
ARG TARGETOS=linux
ARG TARGETARCH=amd64
WORKDIR /src
COPY pollers/go.mod ./
RUN go mod download
COPY pollers/ ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
      -ldflags "-s -w -X hypersurgery.dev/dop-pollers/internal/poller.Version=$VERSION" \
      -o /out/dop-pollers ./cmd/dop-pollers

FROM gcr.io/distroless/static:nonroot
ARG VERSION=0.1.0-dev
LABEL org.opencontainers.image.title="dop-pollers" \
      org.opencontainers.image.description="The pollers of devops-operator core in pods of their own: read-only, no database, the same protocol as the Node pollers" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /out/dop-pollers /dop-pollers
USER 65532:65532
# the same arguments as the Node image: poller --core … --group … --token-file …
ENTRYPOINT ["/dop-pollers"]
