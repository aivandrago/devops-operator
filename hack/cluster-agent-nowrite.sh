#!/usr/bin/env bash
# cluster-agent-nowrite.sh: proves on the built binary that the DOP Cluster Agent has no write path to Kubernetes
# (SPEC §5.10.16). Run from anywhere; needs Go.
#
#   1. go list -deps: only the standard library and the agent's own two packages; no k8s.io, sigs.k8s.io, os/exec,
#      net/rpc, unsafe-using third-party code, golang.org/x/sys.
#   2. go tool nm on the binary: none of their symbols, no os.StartProcess / syscall.ForkExec / exec.Command;
#      and, as a control, the one GET function (agent.(*Kube).get) and the allow-list (agent.Check) are there.
#   3. go test: the syntax-tree checks (nowrite_test.go), the allow-list, the redaction.
#   4. the binary refuses secrets, exec, port-forward, proxy and watch paths, and lets a pod log through.
#
# Usage: hack/cluster-agent-nowrite.sh [out-dir]   exits non-zero on any finding.
set -euo pipefail
cd "$(dirname "$0")/../cluster-agent"
out=${1:-bin}
mkdir -p "$out"
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }

CGO_ENABLED=0 go build -trimpath -ldflags "-s=false" -o "$out/dop-cluster-agent" ./cmd/dop-cluster-agent

deps=$(go list -deps ./cmd/dop-cluster-agent)
forbidden='^(k8s\.io/|sigs\.k8s\.io/|os/exec$|net/rpc|plugin$|golang\.org/x/sys)'
if hits=$(grep -E "$forbidden" <<<"$deps"); then bad "links: $(tr '\n' ' ' <<<"$hits")"; else ok "go list -deps: no Kubernetes client, os/exec, net/rpc or plugin ($(wc -l <<<"$deps") packages)"; fi
nonstd=$(go list -deps -f '{{if not .Standard}}{{.ImportPath}}{{end}}' ./cmd/dop-cluster-agent | sort | tr '\n' ' ')
if [ "$nonstd" = "hypersurgery.dev/dop-cluster-agent/cmd/dop-cluster-agent hypersurgery.dev/dop-cluster-agent/internal/agent " ]; then
  ok "only the standard library and the agent's own packages: $nonstd"
else
  bad "packages outside the standard library: $nonstd"
fi

go tool nm "$out/dop-cluster-agent" > "$out/nm"
syms='k8s\.io/|sigs\.k8s\.io/|os/exec\.|os\.StartProcess|syscall\.ForkExec|syscall\.Exec|net/rpc\.|syscall\.forkExec'
if hits=$(grep -E "$syms" "$out/nm" | head -5); then bad "binary has symbols: $hits"; else ok "go tool nm: $(wc -l < "$out/nm") symbols, no Kubernetes client, no process start"; fi
grep -q 'internal/agent\.(\*Kube)\.get$' "$out/nm" && ok "control: the one GET function agent.(*Kube).get is in the binary" || bad "control: agent.(*Kube).get not found; the symbol check is blind"
grep -q 'internal/agent\.Check$' "$out/nm" && ok "control: agent.Check (the allow-list) is in the binary" || bad "agent.Check missing"

if go test -count=1 ./... > "$out/test.log" 2>&1; then ok "go test: $(grep -c '^ok' "$out/test.log") package(s) pass (syntax-tree checks, allow-list, redaction)"; else bad "go test"; cat "$out/test.log"; fi

for p in /api/v1/secrets /api/v1/namespaces/a/secrets/b /api/v1/namespaces/a/pods/b/exec /api/v1/namespaces/a/pods/b/portforward \
         /api/v1/namespaces/a/services/b/proxy '/api/v1/pods?watch=true' /apis/rbac.authorization.k8s.io/v1/clusterroles; do
  if "$out/dop-cluster-agent" check "$p" >/dev/null; then bad "binary lets $p through"; fi
done
"$out/dop-cluster-agent" check /api/v1/namespaces/a/pods/b/log >/dev/null && ok "binary: refuses secrets, exec, port-forward, proxy, watch, RBAC; allows a pod log" || bad "binary refuses a pod log"
"$out/dop-cluster-agent" version
rm -f "$out/nm" "$out/test.log"
exit $fail
