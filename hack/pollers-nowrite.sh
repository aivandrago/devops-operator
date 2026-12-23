#!/usr/bin/env bash
# pollers-nowrite.sh: proves on the built binary that dop-pollers (SPEC §11.1.1, docs/pollers-go.md) links only the
# standard library and its own packages: no Kubernetes client, no os/exec, no process start. Then the parity tests.
#
# Usage: hack/pollers-nowrite.sh [out-dir]   exits non-zero on any finding. Needs Go.
set -euo pipefail
cd "$(dirname "$0")/../pollers"
out=${1:-bin}
mkdir -p "$out"
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }

CGO_ENABLED=0 go build -trimpath -o "$out/dop-pollers" ./cmd/dop-pollers
deps=$(go list -deps ./cmd/dop-pollers)
if hits=$(grep -E '^(k8s\.io/|sigs\.k8s\.io/|os/exec$|net/rpc|plugin$|golang\.org/x/sys)' <<<"$deps"); then bad "links: $(tr '\n' ' ' <<<"$hits")"; else ok "go list -deps: no Kubernetes client, os/exec, net/rpc or plugin ($(wc -l <<<"$deps") packages)"; fi
nonstd=$(go list -deps -f '{{if not .Standard}}{{.ImportPath}}{{end}}' ./cmd/dop-pollers | sort | tr '\n' ' ')
if [ "$nonstd" = "hypersurgery.dev/dop-pollers/cmd/dop-pollers hypersurgery.dev/dop-pollers/internal/poller " ]; then ok "only the standard library and its own packages"; else bad "packages outside the standard library: $nonstd"; fi
go tool nm "$out/dop-pollers" > "$out/nm"
if hits=$(grep -E 'k8s\.io/|os/exec\.|os\.StartProcess|syscall\.ForkExec|syscall\.Exec|syscall\.forkExec' "$out/nm" | head -5); then bad "binary has symbols: $hits"; else ok "go tool nm: no Kubernetes client, no process start"; fi
# the Kubernetes API is only ever asked with GET
if grep -nE '"(PATCH|PUT|DELETE|POST)"' internal/poller/kube.go; then bad "kube.go names a write method"; else ok "kube.go: GET only"; fi
if go test -count=1 ./... > "$out/test.log" 2>&1; then ok "go test: parity with the Node pollers and the rest pass"; else bad "go test"; cat "$out/test.log"; fi
"$out/dop-pollers" version
rm -f "$out/nm" "$out/test.log"
exit $fail
