#!/bin/bash
# Build the images (core, toolbox, db-runner; cluster-agent when named) from this checkout and push them to the registry; print their digests.
#
#   REGISTRY=<host>/<org> VERSION=0.1.0 hack/publish-images.sh <checkout> [core|toolbox|db-runner ...]
#
# Runs on a machine with Docker, one architecture, amd64 by default: ARCH=arm64 for the other. The core image needs
# BuildKit (Docker 23+, buildx: its npm cache is a cache mount) and is built for linux/$ARCH; the others keep the
# classic builder. The registry login comes from REGISTRY_USER and a token on stdin, into a Docker config
# made for this run and deleted after it: nothing is left on the machine.
#   printf %s "$TOKEN" | REGISTRY=… REGISTRY_USER=… VERSION=… hack/publish-images.sh .
# Tags: <version> and <short commit>. The digests go to stdout as "<image>@sha256:…" lines, and to
# <checkout>/images.digests. Sign them afterwards with hack/sign-images.sh (the key never comes here).
# Releases go to registry.hypersurgery.dev/public (anonymous pull, docs/release.md).
# PUSH_VIA=<host:port>: push through another address of the same registry (e.g. the registry's own port on the
# machine, when a proxy in front limits the size of an upload); the names and digests printed are those of REGISTRY.
set -euo pipefail
SRC=$(cd "${1:?checkout}" && pwd); shift || true
: "${REGISTRY:?REGISTRY=<host>/<org>}" "${VERSION:?VERSION=x.y.z}" "${REGISTRY_USER:?REGISTRY_USER}"
ARCH=${ARCH:-amd64}
WHICH=("$@"); [ ${#WHICH[@]} -gt 0 ] || WHICH=(core toolbox db-runner)
COMMIT=$(git -C "$SRC" rev-parse --short=12 HEAD 2>/dev/null || cat "$SRC/.commit")
DATE=$(date -u +%F)
export DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
PUSH=${PUSH_VIA:+$PUSH_VIA/${REGISTRY#*/}}; PUSH=${PUSH:-$REGISTRY}
docker login --username "$REGISTRY_USER" --password-stdin "${PUSH%%/*}" >/dev/null
OUT="$SRC/images.digests"; : > "$OUT"
for x in "${WHICH[@]}"; do
  case $x in
    core)      name=dop;           file=images/core/Dockerfile;      ctx=$SRC ;;
    toolbox)   name=dop-toolbox;   file=images/toolbox/Dockerfile;   ctx=$SRC/images/toolbox ;;
    db-runner) name=dop-db-runner; file=images/db-runner/Dockerfile; ctx=$SRC ;;
    cluster-agent) name=dop-cluster-agent; file=images/cluster-agent/Dockerfile; ctx=$SRC ;;
    *) echo "unknown image $x" >&2; exit 2 ;;
  esac
  ref=$REGISTRY/$name
  bk=0; plat=(); [ "$x" = core ] && { bk=1; plat=(--platform "linux/$ARCH"); }
  DOCKER_BUILDKIT=$bk docker build -q --pull "${plat[@]}" -f "$SRC/$file" \
    --build-arg TARGETARCH="$ARCH" --build-arg VERSION="$VERSION" --build-arg DOP_VERSION="$VERSION" --build-arg DOP_COMMIT="$COMMIT" --build-arg DOP_BUILD_DATE="$DATE" \
    -t "$ref:$VERSION" -t "$ref:$COMMIT" "$ctx" >/dev/null
  via=$PUSH/$name
  for t in "$VERSION" "$COMMIT"; do
    [ "$via" = "$ref" ] || docker tag "$ref:$t" "$via:$t"
    docker push -q "$via:$t" >/dev/null
  done
  digest=$ref@$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$via:$VERSION" | grep "^$via@" | head -1 | cut -d@ -f2)
  echo "$digest" | tee -a "$OUT"
done
