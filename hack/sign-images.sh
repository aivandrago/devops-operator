#!/bin/bash
# Sign pushed images by digest with cosign and a key pair (the private key stays on the signing machine).
#
#   COSIGN_KEY=<path to cosign.key> COSIGN_PASSWORD_FILE=<file> REGISTRY_USER=<user> \
#     hack/sign-images.sh <image>@sha256:<digest> ... < token
#
# The registry token comes on stdin into a Docker config for this run only. Each digest is signed, then verified
# against cosign.pub of this repository. No transparency log (--tlog-upload=false): the key alone vouches for the
# images; verify with --insecure-ignore-tlog (docs/release.md).
set -euo pipefail
: "${COSIGN_KEY:?}" "${COSIGN_PASSWORD_FILE:?}" "${REGISTRY_USER:?}"
COSIGN=${COSIGN:-cosign}
HERE=$(cd "$(dirname "$0")/.." && pwd)
[ $# -gt 0 ] || { echo "usage: sign-images.sh <image>@sha256:… ..." >&2; exit 2; }
export DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
TOKEN=$(cat)
COSIGN_PASSWORD=$(cat "$COSIGN_PASSWORD_FILE"); export COSIGN_PASSWORD
for ref in "$@"; do
  [[ $ref == *@sha256:* ]] || { echo "$ref: sign by digest only" >&2; exit 2; }
  printf %s "$TOKEN" | "$COSIGN" login "${ref%%/*}" -u "$REGISTRY_USER" --password-stdin >/dev/null 2>&1
  "$COSIGN" sign --yes --key "$COSIGN_KEY" --tlog-upload=false "$ref" >/dev/null 2>&1
  "$COSIGN" verify --key "$HERE/cosign.pub" --insecure-ignore-tlog=true "$ref" >/dev/null 2>&1 && echo "signed and verified: $ref"
done
