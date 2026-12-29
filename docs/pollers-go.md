# Pollers in Go (`dop-pollers`)

The poller pods of SPEC §11.1.1 (`--group intakes|sources|checks`) can run a small static Go binary instead of the
Node.js core image. It speaks the same protocol to core (`POST /api/internal/pollers/beat` and `/push`, the same JSON,
once keys, retries and backoff), reads the same services with the same requests, and pushes byte-for-byte the same
results. Core does not change and cannot tell the two apart, except for the version a pod reports on the Pollers page
(`go-<version>`).

## Why

Each Node poller pod holds a whole Node.js runtime and the core bundle to run a loop that does a few HTTP calls a
minute: about 100 MB of memory per pod and a few seconds to start. The Go binary is a few MB, starts in milliseconds and
idles at a few MB of memory. The work it does is the same: no model calls (pollers stay at $0), no database, no
writes to any service.

Measured on live-shaped fixtures (a fake core and services; five Gitea intakes of 51 issues with comments; the four
operator sources, about 670 objects a round; every poller once a minute; 10 minutes; each pod limited to 0.5 CPU and
384 MiB, read-only root, user 1000; the same pushes from both: 55 for the intakes, 44 for the sources):

| | Node intakes | Go intakes | Node sources | Go sources |
|---|---|---|---|---|
| Memory (RSS of the pod's processes, after 10 min) | 97 MB | 13 MB | 98 MB | 16 MB |
| CPU in 10 minutes (after start) | 0.72 s | 0.34 s | 0.75 s | 0.54 s |
| CPU to start | 1.6 s | 0.08 s | 1.6 s | 0.11 s |
| Start to first heartbeat | 2.9 s | 0.4 s | 2.8 s | 0.4 s |
| Image | 1.26 GB (the core image) | 3.8 MB | 1.26 GB | 3.8 MB |

## Design

- **One binary, three roles.** `dop-pollers poller --group intakes|sources|checks|all` takes the flags of
  `dop server poller` (`--core`, `--token-file`, `--group`, `--only`, `--pod`, `--ws`; `DOP_CORE`,
  `DOP_POLLER_TOKEN_FILE`, `HOSTNAME`). The kit keeps the **three Deployments**: isolation is the reason they exist.
  Each role has its own poller token (core limits it to its group), its own service account (only `sources` mounts a
  Kubernetes token, for the operator lists) and its own NetworkPolicy (the hosts and ports of its services). One pod
  for all three groups would need the union of all three: every token, the Kubernetes token and every egress rule in
  one process. Three pods of a few MB each cost less than one Node pod did.
- **Kinds.** intakes: Gitea, Jira, Linear (tickets, and the comments core asks for with each heartbeat). sources:
  Alertmanager (pull) and the operators in the cluster (Alert, SKT, Subnet, FinOps, Ward Operator objects, all pages,
  optional kinds left out). checks: github-checks, jira-status, http, dns. **Run now** (SPEC §11.1.2): the ids in
  the assignment's `now` are run in that round whatever their interval, as the Node runner does (fixture `run-now`). Every message core may show (a refused
  token, a redirect, an answer that is not JSON, a missing operator) is the same text as the Node pollers'.
- **Same safety.** Read only: GET on the Kubernetes API, only reads on the trackers (a pod never comments or moves a
  ticket). Secrets come only in the assignment and stay in memory; every error and log line passes the same redactor
  (the assignment's values, then the secret patterns). `DOP_POLLER_EGRESS=proxy`: every call goes through core's
  egress proxy (CONNECT for https, an absolute URI with the proxy sign-in for http, the Kubernetes API tunnelled with
  TLS end to end), no redirect is ever followed, answers at most 32 MiB. Only the standard library is linked: no
  Kubernetes client, no `os/exec` (`hack/pollers-nowrite.sh` proves it on the built binary).
- **Image.** `images/pollers/Dockerfile`: `gcr.io/distroless/static:nonroot`, one file `/dop-pollers`, user 65532
  (the kit's `runAsUser: 1000` works as well), no shell, a read-only root file system, linux/amd64 and linux/arm64
  (cross-compiled in the builder, no emulation).

## Parity

`pollers/testdata/parity/*.json` are recorded fixtures: what core assigns (several rounds), what each service answers,
and `expected`, written by the Node runner: the pushes of each round (without the once key and the duration), the
calls made (method, URL, the scheme of the sign-in), the log lines and the errors.

- `packages/core/test/poller-parity.test.ts` runs the Node `PollerRunner` against each fixture and checks `expected`
  (`PARITY_REGEN=1` rewrites it; do that when the Node pollers change on purpose, then make the Go side follow).
- `pollers/internal/poller/parity_test.go` runs the Go runner against the same files and checks the same.

`pollers/testdata/parity/make.py` writes the fixtures (the services' answers are live-shaped: Gitea issues with their
labels and bodies, hundreds of operator objects with a continue token, Alertmanager alerts with generator URLs).

Known differences, none of which core sees in a push: a network error without an answer reads "fetch failed" on
both sides, but the cause in the log can differ; a JSON parse error of an odd answer follows V8's wording for the usual
cases (an HTML page, an empty body) only.

## Choosing per role (`DOP_POLLERS_IMPL=go|ts`)

The choice is per Deployment: its image. `kubernetes/pollers-go/` patches the image of each of the three Deployments of
`kubernetes/pollers/` (one patch file per role; leave a role's patch out to keep it on Node). The arguments stay the
same. The receiver stays on the core image.

Roll back a role: put the core image back on its Deployment (apply `kubernetes/pollers/`, or remove its patch). Core
takes the next heartbeat of the new pod as before; while no pod of a group beats, core runs that group itself (never a
silent gap). The Node pollers stay in the core image for one more release as the fallback.
