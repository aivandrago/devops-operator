#!/bin/bash
# The `dop` terminal client as single binaries (docs/tui.md): darwin-arm64, darwin-x64, linux-x64, linux-arm64.
#   hack/build-dop-binary.sh <out dir>
# Built with Bun's --compile in a container (no Bun on the host needed). The macOS binaries carry an ad-hoc code
# signature (needed on Apple Silicon); they are not notarized, so a copy downloaded with a browser needs
# `xattr -d com.apple.quarantine dop` once (the install script does it).
set -euo pipefail
OUT=${1:?usage: hack/build-dop-binary.sh <out dir>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUN=${BUN_IMAGE:-oven/bun:1.3}
VERSION=$(sed -n "s/^export const VERSION = '\(.*\)';$/\1/p" "$ROOT/packages/cli/src/tui/remote.ts")
mkdir -p "$OUT"
# Only the client's sources and core's dependency-free discover-paths and link-kit (with redact) go in: the binary
# cannot pull the rest of core.
docker run --rm --cpus 3 --cpu-shares 64 --memory 6g -v "$ROOT/packages/cli/src:/src:ro" \
  -v "$ROOT/packages/core/src/discover-paths.ts:/core/discover-paths.ts:ro" -v "$ROOT/packages/core/src/link-kit.ts:/core/link-kit.ts:ro" \
  -v "$ROOT/packages/core/src/redact.ts:/core/redact.ts:ro" -v "$(cd "$OUT" && pwd):/out" -w /tmp "$BUN" sh -ec '
  # bun keeps the cross-target runtimes next to the build: work on a writable copy
  cp -r /src /tmp/src
  mkdir -p /tmp/node_modules/@devops-operator/core && cp /core/discover-paths.ts /core/link-kit.ts /core/redact.ts /tmp/node_modules/@devops-operator/core/
  echo "{\"name\":\"@devops-operator/core\",\"type\":\"module\",\"exports\":{\"./discover-paths\":\"./discover-paths.ts\",\"./link-kit\":\"./link-kit.ts\"}}" > /tmp/node_modules/@devops-operator/core/package.json
  cd /tmp/src
  for t in darwin-arm64 darwin-x64 linux-x64 linux-arm64; do
    bun build ./dop.ts --compile --minify --target=bun-$t --outfile /out/dop-$t >/dev/null
  done
  chmod 755 /out/dop-*'
# the signature of a Mach-O: LC_CODE_SIGNATURE (0x1d) among its load commands
for f in "$OUT"/dop-darwin-*; do
  python3 - "$f" <<'PY'
import struct, sys
b = open(sys.argv[1], 'rb').read()
magic, cpu, sub, ftype, ncmds, size, flags, _ = struct.unpack_from('<IiiIIIII', b, 0)
assert magic == 0xfeedfacf, 'not a 64-bit Mach-O'
off, found = 32, False
for _ in range(ncmds):
    cmd, sz = struct.unpack_from('<II', b, off)
    found |= cmd == 0x1d
    off += sz
print(f'{sys.argv[1]}: Mach-O, code signature: {"yes" if found else "NO"}')
sys.exit(0 if found else 3)
PY
done
cp "$ROOT/hack/install-dop.sh" "$OUT/install.sh"
(cd "$OUT" && sha256sum dop-* install.sh > SHA256SUMS && echo "$VERSION" > VERSION)
cat "$OUT/SHA256SUMS"
echo "dop $VERSION in $OUT"
