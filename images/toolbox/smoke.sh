#!/bin/bash
# Smoke test: every tool answers inside a container hardened like a worker (SPEC §4).
# Usage: images/toolbox/smoke.sh <image>
set -euo pipefail
IMAGE="${1:?usage: smoke.sh <image>}"
docker run --rm --read-only \
  --tmpfs /work:rw,nosuid,nodev,size=512m,mode=1777 --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777 \
  --cap-drop ALL --security-opt no-new-privileges --network none --pids-limit 256 --memory 1g \
  --user 10001:10001 "$IMAGE" bash -euo pipefail -c '
    test "$(id -u)" = 10001
    if touch /usr/local/bin/x 2>/dev/null; then echo "root is writable" >&2; exit 1; fi
    aws --version
    gcloud --version | head -1
    gke-gcloud-auth-plugin --version | head -1
    kubectl version --client=true | head -1
    terraform version | head -1
    gh --version | head -1
    git --version
    jq --version
    yq --version
    ssh -V 2>&1
    timeout --version | head -1
    echo "toolbox ok"
  '
