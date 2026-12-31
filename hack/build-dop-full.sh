#!/bin/bash
# The full dop as release packages (docs/laptop.md §Native, install.sh --full): one tarball per platform,
#   dop-full-<version>-<os>-<arch>.tar.gz   (linux-x64, linux-arm64, darwin-arm64, darwin-x64)
# each the built packages (dist, the dashboard's ui), their production node_modules for that platform (the Claude
# Agent SDK carries a native binary per platform, so one package does not fit all), the example resources,
# the store module (a native addon, checked against hack/store-module.json), and
# bin/dop, a launcher that runs it with the system's Node (22.13 or newer). No sources, tests or source maps.
#   hack/build-dop-full.sh <out dir>
# Built in a node container (no Node on the host needed); the linux package of the host's architecture is run once.
set -euo pipefail
OUT=${1:?usage: hack/build-dop-full.sh <out dir>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
NODE=${NODE_IMAGE:-node:22-bookworm}
VERSION=$(sed -n "s/^export const VERSION = '\(.*\)';$/\1/p" "$ROOT/packages/cli/src/tui/remote.ts")
COMMIT=${DOP_COMMIT:-$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)}
EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct 2>/dev/null || date +%s)}
TARGETS=${DOP_FULL_TARGETS:-linux-x64 linux-arm64 darwin-arm64 darwin-x64}
mkdir -p "$OUT"
# the store module's archives from a folder of this machine instead of its release (their checksums must still match)
MODULE=(); [ -z "${DOP_STORE_MODULE_DIR:-}" ] || MODULE=(-v "$(cd "$DOP_STORE_MODULE_DIR" && pwd):/store-module:ro" -e DOP_STORE_MODULE_URL=/store-module)
docker run --rm --cpus "${DOP_BUILD_CPUS:-3}" --memory 6g ${MODULE[@]+"${MODULE[@]}"} -v "$ROOT:/src:ro" -v "$(cd "$OUT" && pwd):/out" \
  -e VERSION="$VERSION" -e COMMIT="$COMMIT" -e EPOCH="$EPOCH" -e TARGETS="$TARGETS" -e NPM_CONFIG_UPDATE_NOTIFIER=false \
  "$NODE" bash -euo pipefail -c '
  mkdir -p /tmp/w && cd /src
  cp -r package.json package-lock.json tsconfig.json tsconfig.base.json LICENSE NOTICE /tmp/w/
  mkdir -p /tmp/w/packages /tmp/w/examples
  for p in resources state policy core cli; do
    mkdir -p /tmp/w/packages/$p && cp -r packages/$p/package.json packages/$p/tsconfig.json packages/$p/src /tmp/w/packages/$p/
  done
  cp -r packages/cli/ui packages/cli/ui-src /tmp/w/packages/cli/ && cp -r examples/agents /tmp/w/examples/
  cd /tmp/w
  npm ci --no-audit --no-fund --loglevel=error >/dev/null
  npm run build >/dev/null
  date=$(date -u -d "@$EPOCH" +%Y-%m-%dT%H:%M:%SZ)
  for t in $TARGETS; do
    os=${t%-*}; cpu=${t#*-}
    name=dop-full-$VERSION-$t; S=/tmp/stage/$name
    mkdir -p $S/packages $S/bin $S/examples
    cp package.json package-lock.json LICENSE NOTICE $S/
    for p in resources state policy core cli; do
      mkdir -p $S/packages/$p && cp -r packages/$p/package.json packages/$p/dist $S/packages/$p/
    done
    cp -r packages/cli/ui $S/packages/cli/ && cp -r examples/agents $S/examples/
    (cd $S && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error --os=$os --cpu=$cpu >/dev/null)
    # only this platform: the other Agent SDK binaries (and the musl ones) out
    for d in $S/node_modules/@anthropic-ai/claude-agent-sdk-*; do
      [ "$(basename $d)" = "claude-agent-sdk-$os-$cpu" ] || rm -rf "$d"
    done
    [ -d $S/node_modules/@anthropic-ai/claude-agent-sdk-$os-$cpu ] || { echo "no claude-agent-sdk-$os-$cpu in $name" >&2; exit 1; }
    node /src/hack/fetch-store-module.mjs $t $S/node_modules
    find $S/packages \( -name "*.map" -o -name "*.tsbuildinfo" \) -delete
    printf "{\"version\":\"%s\",\"commit\":\"%s\",\"date\":\"%s\"}\n" "$VERSION" "$COMMIT" "$date" > $S/build.json
    printf "{\"version\":\"%s\",\"os\":\"%s\",\"arch\":\"%s\"}\n" "$VERSION" "$os" "$cpu" > $S/FULL.json
    cp /src/hack/full/dop $S/bin/dop && chmod 755 $S/bin/dop $S/packages/cli/dist/main.js
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$EPOCH" -C /tmp/stage -cf - $name | gzip -n -9 > /out/$name.tar.gz
    echo "$name.tar.gz $(du -h /out/$name.tar.gz | cut -f1)"
  done
  here=linux-$(node -p "process.arch")
  if [ -d /tmp/stage/dop-full-$VERSION-$here ]; then
    /tmp/stage/dop-full-$VERSION-$here/bin/dop version | grep -q "^dop $VERSION" && echo "dop-full-$VERSION-$here runs: $(/tmp/stage/dop-full-$VERSION-$here/bin/dop version)"
    (cd /tmp/stage/dop-full-$VERSION-$here && node -e "const {Store}=require(\"@kurwa/core\"); const d=require(\"fs\").mkdtempSync(\"/tmp/s-\"); Store.open(d).close(); console.log(\"the store module runs\")")
  fi'
(cd "$OUT" && sha256sum dop-full-"$VERSION"-*.tar.gz)
