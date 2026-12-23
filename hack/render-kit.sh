#!/bin/bash
# The install kit a client gets: compose files, the Kubernetes manifests, the example resources and the docs, with
# every image reference set to the signed digests of one release.
#
#   REGISTRY=<host>/<org> VERSION=0.1.0 DIGESTS=<images.digests> hack/render-kit.sh <checkout> <out dir>
#
# DIGESTS holds "<registry>/<org>/<image>@sha256:…" lines (hack/publish-images.sh writes them). The result is
# <out dir>/dop-kit-<version>.tar.gz and its .sha256. The sources keep registry.example.com/dop as a placeholder.
set -euo pipefail
SRC=$(cd "${1:?checkout}" && pwd); OUT=$(mkdir -p "${2:?out dir}" && cd "$2" && pwd)
: "${REGISTRY:?}" "${VERSION:?}" "${DIGESTS:?}"
DIGESTS=$(cd "$(dirname "$DIGESTS")" && pwd)/$(basename "$DIGESTS")
K=dop-kit-$VERSION
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/$K"
cd "$SRC"
cp -r compose*.yaml kubernetes examples demo README.md CHANGELOG.md LICENSE NOTICE cosign.pub "$T/$K/"
mkdir -p "$T/$K/keyring" && cp keyring/README.md "$T/$K/keyring/"
mkdir -p "$T/$K/docs"
for f in docs/*.md; do case $(basename "$f") in SPEC.md|IMPL-v0.1.md|release-0.1.md) ;; *) cp "$f" "$T/$K/docs/";; esac; done
echo "$VERSION" > "$T/$K/VERSION"
dig() { grep -E "^$REGISTRY/$1@sha256:[0-9a-f]{64}$" "$DIGESTS" | head -1 | grep . || { echo "no digest for $1 in $DIGESTS" >&2; exit 1; }; }
CORE=$(dig dop); TOOLBOX=$(dig dop-toolbox); DB=$(dig dop-db-runner)
find "$T/$K" -type f \( -name '*.yaml' -o -name '*.yml' -o -name '*.md' \) -print0 | xargs -0 sed -i -E \
  -e "s#registry\.example\.com/dop/dop-toolbox(:[A-Za-z0-9._-]+|@sha256:[^ \"'}]*)?#$TOOLBOX#g" \
  -e "s#registry\.example\.com/dop/dop-db-runner(:[A-Za-z0-9._-]+|@sha256:[^ \"'}]*)?#$DB#g" \
  -e "s#registry\.example\.com/dop/dop(:[A-Za-z0-9._-]+|@sha256:[^ \"'}]*)?#$CORE#g" \
  -e "s#registry\.example\.com/dop#$REGISTRY#g"
tar -C "$T" -czf "$OUT/$K.tar.gz" "$K"
(cd "$OUT" && sha256sum "$K.tar.gz" > "$K.tar.gz.sha256")
echo "$OUT/$K.tar.gz"
