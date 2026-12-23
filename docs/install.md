# Install

How the parts fit together, with diagrams of both shapes: [architecture](architecture.md).

Three ways, from the quickest to the one for a team:

1. [Docker on a laptop](#1-docker-on-a-laptop): `docker compose up`, a dry-run with the example resources.
2. [From source](#2-from-source): Node on your machine; the way to use the macOS Keychain.
3. [Kubernetes](#3-kubernetes): core in a cluster, each ticket's commands in a pod of its own.

On your own laptop, with one `dop` binary and nothing to build, with the sign-ins you already have (Discover, solo
owner), step by step: [laptop.md](laptop.md).

Whatever the way, `dop admin doctor` says what is ready and what is missing, one line per check, with the
command that fixes it. Then go on with [the first ticket](first-ticket.md), [sign-in](sign-in.md) and
[Settings](settings.md).

Every install starts in **dry-run**: Claude triages and plans, reads what it may read, and writes nothing outside.

## 1. Docker on a laptop

You need Docker Desktop, OrbStack or Docker Engine with the compose plugin.

```sh
tar xzf dop-kit-<version>.tar.gz && cd dop-kit-<version>    # the kit: docs/release.md checks it
                                                             # the images are public: no docker login
```

**Without Claude** (a scripted model, to look around):

```sh
export DOP_MODEL=scripted:demo/scripted-model.json
docker compose up -d
docker compose run -T --rm core admin api user add <you> --roles platform-lead   # prints an otpauth:// link once
docker compose run -T --rm core admin doctor --model "$DOP_MODEL"
```

**With Claude** through your subscription:

```sh
claude setup-token                       # prints a long-lived token for this machine
export CLAUDE_CODE_OAUTH_TOKEN=<the token>
docker compose up -d
docker compose run -T --rm core admin doctor
```

Or with an Anthropic API key, Amazon Bedrock or Google Vertex AI: store the key in Sources → Systems → List (Claude),
or give a `ModelConfig` with `route: api | bedrock | vertex` (see [settings.md](settings.md)).

Open http://127.0.0.1:8770 and sign in (see [sign-in.md](sign-in.md)). The port is published on 127.0.0.1 only.

What `compose.yaml` sets up:
- `core` runs as a non-root user, with a read-only root filesystem and no capabilities.
- Volume `data`: `state.db`, `config.db` and the sign-in files.
- Volume `key`: the key of the stored connections. Never back it up together with `data`.
- `./examples/agents` is the resource folder, imported into `config.db` on the first start. Put your own folder in
  its place.

Verified on a fresh Debian host with Docker 26 and compose 2.26 from the kit alone: `up`, `doctor` ready with the
scripted model, a ticket to "waits for approval", backup and restore. Docker inside an LXC or Incus container: the
nested AppArmor profile stops core from starting any program (`spawn … EACCES`); give core
`security_opt: ["apparmor=unconfined"]` in a `compose.override.yaml` there, or use a VM.

### Workers: each ticket's commands in its own container

Without workers, the commands of read-only steps run in core with no credentials: good for a dry-run and nothing
else. For real work, add `compose.workers.yaml`:

```sh
DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
  docker compose -f compose.yaml -f compose.workers.yaml up -d      # Docker Desktop on macOS: DOCKER_GID=0
```

- `docker-proxy` is the only service with the Docker socket. It creates hardened workers of the toolbox image on the
  network `dop-workers` and refuses everything else. It has no network itself.
- `dop-workers` is an internal network: a worker reaches only core's egress proxy (`core:3128`), which lets it
  through to the hosts its tool servers name.
- The kit pins the toolbox image by digest (`DOP_TOOLBOX=…/dop-toolbox@sha256:…`).
- `doctor` must then show `ok` for `workers` and `egress`.

### Discover: start from your machine's own sign-ins

On your own machine, dop can find what you are already signed in to (`gh`, `gcloud`, `aws`, `kubectl`, `bkt`,
`jira-cli`, `glab`, SSH hosts, registries, Claude Code's MCP servers, permissions, CLAUDE.md and memory) and propose it:

```sh
dop discover --print     # what would be mounted, read-only (names only, no network)
dop local up --discover        # writes compose.discover.yaml, starts everything with the host helper
```

Only the known config files are mounted, read-only, into one extra container (the host helper, as your uid:gid); core
never mounts them and dop keeps no password, key or token: credentials are references (`type: host-config`) that your
CLI resolves at use time. Then open **Sources → Found on this machine**. Everything is a proposal until approved.
Details: [discover.md](discover.md).

### Credentials from the OS keyring (Linux)

Credentials can be stored in Sources → Systems → List (encrypted in `config.db`), or stay in the OS keyring and reach
core through the keyring bridge ([keyring/README.md](../keyring/README.md)):

```sh
DOP_UID=$(id -u) DOP_KEYRING_DIR=$XDG_RUNTIME_DIR/devops-operator DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
  docker compose -f compose.yaml -f compose.workers.yaml -f compose.keyring.yaml up -d
```

The bridge lets in only its own user, so core runs as your uid. A one-shot service (`own-volumes`) hands the volumes
to that uid first, and the docker-proxy runs as the same uid so core may use its socket.

On macOS, Docker Desktop cannot reach a host socket from a container: run core from source when tickets need the
Keychain, and keep the workers in Docker ([run-on-macos.md](run-on-macos.md), with `compose.host-core.yaml`).

### Without sign-in (one person, own machine)

```sh
docker compose -f compose.yaml -f compose.no-auth.yaml up -d
```

Everyone who reaches 127.0.0.1:8770 acts as `DOP_AS` (default `local`) with `DOP_ROLES`, and the audit says so.

### Solo owner mode (one person uses the install)

A W1 change, an operator connection turned on for the first time, or a four-eyes step waits for a second person.
When you are the only person, it would wait forever. Set the owner's user name in core's environment:

```sh
DOP_SOLO_OWNER=<you>        # compose: environment of core; Kubernetes: an env entry of the core Deployment
```

- It is read by `serve` at start only. Nothing in the dashboard, the API or a resource turns it on, so a proposal
  cannot either.
- It is on in a profile only while the people who sign in there with a one-time code (`api user ls`) are exactly
  `<you>`. A second user turns it off at once (and back on when removed); with no user, or with `serve --no-auth`,
  it is off. API tokens (`DOP_TOKEN`, `api token add`, poller, receiver, machine and source tokens) never count as a
  person and can never self-approve, whatever their name or roles.
- Only `<you>`, signed in with your code, can approve your own change, and only with the separate button
  "Approve my own change (solo owner)" and the resource or step name typed to confirm (API:
  `{ "solo": true, "confirm": "<name>" }` on the approve call). The usual Approve still refuses your own change.
- The Policy's approver roles still apply: give yourself the role (`api user add <you> --roles platform-lead`).
- There is no waiting delay. The audit records `config.approved` / `approval.approved` with `solo: true, self: true`;
  the history shows "self-approved (solo owner)", and the header shows a "Solo owner" badge while the mode is on.
- `doctor` says whether it is on, and warns when `DOP_SOLO_OWNER` is set but a second person turned it off.

### Pollers in containers of their own

```sh
docker compose -f compose.yaml -f compose.pollers.yaml up -d --build
```

Adds `dop-pollers-intakes` (Jira, Linear, Gitea), `dop-pollers-sources` (Alertmanagers core asks), `dop-pollers-checks` (the
looks of the waits) and `receiver` (the Alertmanager webhook on `127.0.0.1:8772`) from the same image, and sets `DOP_POLLERS=external` on core. Core makes one
token per container in the `pollers` volume at its first start; nothing to set up, and it works the same on macOS.
Settings → Pollers shows which container runs each poller and its last heartbeat. Stop one
(`docker compose stop dop-pollers-intakes`) and core reads that group itself after three missed heartbeats (45 s).
Without the second file core runs every poller itself, as before.
With workers (`compose.workers.yaml`) add `-f compose.pollers-proxy.yaml` to send the pollers' traffic through core's
egress proxy only (see "Poller egress" under Kubernetes).

### Check the compose files

```sh
docker compose -f compose.yaml -f compose.workers.yaml config -q
```

The combinations above are all valid compose; `compose.host-core.yaml` stands alone.

### Experimental: the embedded memory store (`DOP_STORE=embedded`, off by default)

With `DOP_STORE=embedded`, knowledge search and the drafts dop keeps for review (the model's answers) go through an
embedded store in the core process, in `<data>/<profile>/embedded/` next to `state.db`. SQLite stays the record: facts and
document chunks are written there as always, and the embedded index follows it, so turning the switch off goes back to
plain SQLite with nothing lost (the drafts made while it was on are made again when asked).

```sh
DOP_STORE=embedded
DOP_EMBEDDED_ADDON=/opt/embedded/core        # the store's Node package (its index.js and the .node addon)
DOP_EMBED_MODEL=/opt/embedded/potion-base-8M   # optional: a static embedding model (vocab.txt + model.safetensors)
```

With a model, search adds vector similarity to the text index, so a fact worded differently from the question is found
too, and duplicate checks see paraphrases; embedding is local (no API call, about 5 µs a text). Document chunks keep
their text and full-text index in SQLite; the store holds only their vectors. Only one process holds the store; a CLI
command run next to `serve` searches with SQLite alone.

### The double write (`DOP_STORE=embedded-dual`): moving state into the embedded store

The switch of the record itself goes part by part, each written to both stores for a release while SQLite still
answers every read:

```sh
DOP_STORE=embedded-dual
DOP_STORE_DUAL=knowledge,spend,audit        # the parts written double (this build: knowledge, spend, audit)
DOP_EMBEDDED_ADDON=/opt/embedded/core
DOP_EMBED_MODEL=/opt/embedded/potion-base-8M   # optional, as above
```

At its start `serve` copies each part into the store (facts and learned nodes and edges as records, their history as
hash-chained logs; model spend per task and per day and the quota buckets as counters, each change one atomic durable
add; the audit chain row for row, every hash and every link checked by the store as it takes the row), verifies counts, contents and sample searches, and records the result in audit (`store.migrate`);
a later start only verifies. SQLite triggers queue every change, whoever makes it, and `serve` applies them, so the two
stay in step. Reads are answered by SQLite and also asked of the store; **Settings → Health → Embedded store** shows
the side-by-side reads and their differences (they also raise the production bell), the calls per second with p50 and
p99, the memory added, and the date reads may move to the store (a week without a difference). A failure of the store
never fails dop: it is shown, and SQLite carries on alone.

```sh
dop admin migrate-store <data>/<profile>/state.db --dry-run   # what a copy would do; writes nothing
dop admin migrate-store <data>/<profile>/state.db             # copy (or verify) with serve stopped
```

Rollback: unset `DOP_STORE`. The next start removes the triggers and the record of the copy; SQLite was complete all
along. Turning it on again copies again.

## 2. From source

Node 22.13 or newer.

```sh
npm ci && npm run build
alias dop="node $PWD/packages/cli/dist/main.js"
dop admin validate examples/agents
dop admin api user add <you> --roles platform-lead --agents examples/agents --data ./data
dop admin doctor --agents examples/agents --data ./data
dop server serve --agents examples/agents --data ./data
```

Workers, the egress proxy and the keyring bridge are flags of `serve` and `doctor` (`dop server serve help`).
The macOS walk-through with all of them: [run-on-macos.md](run-on-macos.md).

## 3. Kubernetes

Core runs in the cluster as one replica; there is no Docker there, so each ticket's commands run in a pod of the
toolbox image in the namespace `hypersurgery-workers`. The manifests are in [`kubernetes/`](../kubernetes):

| File | What |
|---|---|
| `base/core.yaml` | namespace `hypersurgery` (Pod Security `restricted`), service account, volume claim, the Deployment (non-root, read-only root, no capabilities), Service, a NetworkPolicy for the dashboard |
| `base/workers.yaml` | namespace `hypersurgery-workers` (`restricted`), a Role there only (pods, exec, list NetworkPolicies), a ResourceQuota, NetworkPolicies (workers reach only core's egress proxy and DNS), the egress Service |
| `kustomization.yaml` | both (the overlays `pollers/` and `pollers-egress-proxy/` build on `base/` too) |

From the unpacked kit (the images in it are pinned by digest; check them first: [release.md](release.md)):

```sh
kubectl create namespace hypersurgery
kubectl create namespace hypersurgery-workers
kubectl -n hypersurgery create secret generic dop-store-key --from-literal=connections.key="$(openssl rand -base64 32)"
DOP_TOKEN=$(openssl rand -base64 48 | tr -d '\n'); echo "$DOP_TOKEN"      # keep it: it signs you in
kubectl -n hypersurgery create secret generic dop-sign-in --from-literal=DOP_TOKEN="$DOP_TOKEN" --from-literal=DOP_TOKEN_ROLES=platform-lead
kubectl apply -k kubernetes/
kubectl -n hypersurgery rollout status deploy/dop-core
```

Then the read rights, generated by core so they always match what it reads (nothing cluster-wide is written):

```sh
kubectl -n hypersurgery exec deploy/dop-core -- dop operators access cluster | kubectl apply -f -
                                                    # pods, logs, events, deployments…; never Secrets
kubectl -n hypersurgery exec deploy/dop-core -- dop operators access | kubectl apply -f -
                                                    # the objects of the operators it reads
kubectl -n hypersurgery exec deploy/dop-core -- dop operators access changes --namespaces shop,web | kubectl apply -f -
                                                    # only if you allow approved restarts, scales and roll backs there
```

Verified on a fresh single-node k3s (1.37) from the kit alone: core pulls its pinned image anonymously,
`doctor` is `ready` once a model is set, a ticket goes to "waits for approval" and, approved, to Done in dry-run.

And check from inside:

```sh
kubectl -n hypersurgery exec deploy/dop-core -- dop admin doctor
kubectl -n hypersurgery port-forward svc/dop-core 8770:8770     # then http://127.0.0.1:8770
```

- `doctor` checks that core may create, exec in and delete pods in the workers namespace, that a NetworkPolicy is in
  place there, and that the egress proxy is set.
- Pin `image` and `DOP_TOOLBOX` by digest, and verify their signatures first ([release.md](release.md)).
  `dop server toolbox pin` prints the line for the toolbox: it reads the digest of `DOP_TOOLBOX` (or `--image`)
  from Docker or the node's containerd (`crictl`, `ctr`: the image the worker pods run), else from the registry
  (`--from local|registry`), and prints `DOP_TOOLBOX=<image>@sha256:…`. Put that value into `DOP_TOOLBOX` in
  `base/core.yaml` (compose: `.env`, read by `compose.workers.yaml`) and restart core; `doctor` stops warning.
- The dashboard's NetworkPolicy lets in only namespaces labelled `devops-operator/dashboard=allowed` (label your
  ingress controller's namespace). Put TLS in front of it.
- Your resources: a ConfigMap mounted at `/op/agents` (commented out in `base/core.yaml`); without it the examples in the
  image are imported, in dry-run.
- Kubernetes has no per-pod process limit in the pod spec; the kubelet's `podPidsLimit` sets it.
- A step that needs this cluster itself (Terraform state in a Secret, `kubectl` in one namespace) gets a kubeconfig of a
  ServiceAccount made for it: a Credential `type: kubeconfig`, `cluster: in-cluster` ([settings.md](settings.md#kubeconfig-of-a-serviceaccount-in-cores-cluster)).
  Core mints its short token; let it do that for exactly that ServiceAccount:
  `dop kube token-manifest <namespace>/<name> | kubectl apply -f -`, then `doctor` shows `ok kubeconfig`.
  The worker reaches `https://kubernetes.default.svc` through the egress proxy, only while its step holds the
  credential: the workers' NetworkPolicy needs no new rule. Core must reach the API server (443, or 6443 behind the
  Service), as it already does; add that to core's egress if you restrict it. Example with Terraform state:
  [`kubernetes/terraform-state/`](../kubernetes/terraform-state/terraform-state.yaml).
- SQLite needs a volume with a real filesystem (not NFS) and one writer: keep `replicas: 1` and `Recreate`.

### Pollers in their own pods

[`kubernetes/pollers/`](../kubernetes/pollers) is the same install with the pollers in Deployments of their own:
`dop-pollers-intakes`, `dop-pollers-sources`, `dop-pollers-checks` (the looks of the waits: CI checks, ticket status, HTTP, DNS)
and `receiver` (the Alertmanager webhook, Service `dop-receiver`, 2 replicas), the same image as core, one
token Secret, service account and NetworkPolicy each. Core gets `DOP_POLLERS=external` and its internal API on port
8771, reachable only from those pods.

```sh
for g in intakes sources checks receiver; do
  kubectl -n hypersurgery create secret generic dop-poller-$g --from-literal=token="doppl_$(openssl rand -base64 36 | tr -d '/+=')"
done
kubectl apply -k kubernetes/pollers/
dop operators access --service-account dop-pollers-sources --namespace hypersurgery | kubectl apply -f -
```

- Point the ingress for `/api/sources/` at `dop-receiver`, not at the dashboard, and label its namespace
  `devops-operator/webhooks=allowed`.
- The waits stay core's: their state, deadlines, the probe quota and the wake-up of the task. `dop-pollers-checks` gets
  only the waits that are due, each handed to it for three heartbeats, with the sign-in of its own service (GitHub or
  Jira, from the one stored connection of that service; an http or dns wait gets none). Clock-only waits stay in core.
- If a pod stops, core runs its group itself after three missed heartbeats and says so on Health and in `doctor`.
- The receiver keeps nothing: run as many replicas as you like. Each limits what it forwards: per source 1 webhook a
  second with bursts of 60, for all sources 20 a second with bursts of 200, bodies up to 1 MiB; over that it answers
  429 with `Retry-After` (or 413). Change them with `receiver --rate`, `--burst`, `--rate-all`, `--burst-all`,
  `--max-body`. Core takes a webhook by the alerts' fingerprints: the same webhook through two replicas is one alert.

#### Poller egress: direct (default) or through core's proxy

NetworkPolicy knows no host names. Two modes:

- **direct** (`DOP_POLLER_EGRESS=direct`, the default, `kubernetes/pollers/`): each poller pod reaches its services
  itself; its policy allows HTTPS to addresses outside the private ranges (and the Kubernetes API and Alertmanager
  ports for `dop-pollers-sources`). Narrow those rules to the addresses of your trackers, API server and Alertmanagers
  where they are fixed.
- **proxy** (`DOP_POLLER_EGRESS=proxy`, [`kubernetes/pollers-egress-proxy/`](../kubernetes/pollers-egress-proxy)):
  the pods reach their services only through core's egress proxy, the one the workers use (`DOP_EGRESS`, port 3128).
  With every heartbeat core gives a pod a proxy sign-in whose allow-list is built by core from exactly what it
  assigned: the Jira site, Linear's API, the Gitea of the connection, the Alertmanagers, the Kubernetes API (operator
  sources; tunnelled, TLS end to end), the targets of the waits. The pods' policies then allow only core's internal
  port, the proxy port and DNS (no `0.0.0.0/0:443`); a refused host is audited (`egress.denied`, actor
  `egress-proxy`, `poller-<pod>`). Core needs its egress proxy (`DOP_EGRESS` and `DOP_EGRESS_URL`, as `base/core.yaml`
  sets them); `DOP_POLLER_EGRESS_URL` when the pods reach it at another address. A pod gone silent loses its sign-in.

```sh
kubectl apply -k kubernetes/pollers-egress-proxy/     # instead of kubernetes/pollers/
```

In compose, `compose.pollers-proxy.yaml` (with `compose.workers.yaml` and `compose.pollers.yaml`) puts the poller
containers on an internal network with core alone and sets the same mode.

### A second worker pool (another cluster)

Spare capacity elsewhere, core unmoved: a small cluster that only runs task pods. Give core a folder (a Secret) with
`server`, `ca.crt`, `token` (a service account of that cluster's workers namespace, Role as in `kubernetes/workers.yaml`
plus `get` on the ConfigMap `dop-capacity`) and, for Fleet, an optional read-only `reader-token`:

```sh
DOP_REMOTE_WORKERS=/op/remote-workers          # the folder
DOP_REMOTE_WORKERS_EGRESS_URL=http://<address>:3128   # core's egress proxy as those pods reach it
DOP_REMOTE_WORKERS_MAX=2                        # at most this many tasks there
DOP_REMOTE_WORKERS_NAME=pool-2                  # its name on screens
```

The pool's host keeps `dop-capacity` fresh (`accept: "true"|"false"`, `reason`, `updated`, at least every minute); a
stale flag sends work back to core's own pool. The pool's NetworkPolicy must allow its pods to reach only the egress
address. Fleet → Workers shows the pool; stopping the pool needs no change in core.

### Moving an older install into `hypersurgery`

Installs before this change used the namespaces `devops-operator`, `alert-operator-system`, `skt-operator-system`
and `skt-system`. To move one: copy the database aside (`VACUUM INTO`) and the volume; set the data volume's
reclaim policy to `Retain`; copy the secrets (`store-key` unchanged, or stored connections are lost); scale the old
deployments to 0; delete the old services (their NodePorts) and the old claim; clear the volume's `claimRef`;
apply the manifests with a claim that names the volume (`volumeName`); check `doctor`; then delete the old
namespaces. Operators move by deleting their old deployment and applying them with the new namespace: their
objects are cluster-wide or rebuilt by the operator.

## Upgrades and backups

See [upgrade.md](upgrade.md) and [backup.md](backup.md). In short:

- `dop admin backup --out <file>` copies `state.db`, `config.db` and the sign-in files of every profile while
  core runs; `dop admin restore <file>` puts them back while core is stopped.
- The store key (`key` volume, or the `store-key` Secret) goes into a different backup from the data.
- `dop admin audit verify data/<workspace>/state.db` checks the audit's hash chain at any time.
