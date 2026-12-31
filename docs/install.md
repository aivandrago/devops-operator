# Install

How the parts fit together, with diagrams of both shapes: [architecture](architecture.md).

The quickest, on your own laptop: one `dop` binary and Claude, nothing to build, with the sign-ins you already have
(Discover, solo owner): [quick-start.md](quick-start.md), step by step in [laptop.md](laptop.md).

For a server or a team, three ways:

1. [Docker on a laptop](#1-docker-on-a-laptop): `docker compose up` from the install kit, a dry-run with the example
   resources.
2. [From source](#2-from-source): Node on your machine; the way to use the macOS Keychain.
3. [Kubernetes](#3-kubernetes): core in a cluster, each ticket's commands in a pod of its own.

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

Claude through your subscription:

```sh
claude setup-token                       # prints a long-lived token for this machine
export CLAUDE_CODE_OAUTH_TOKEN=<the token>
docker compose up -d
docker compose run -T --rm core admin api user add <you> --roles platform-lead   # prints an otpauth:// link once
docker compose run -T --rm core admin doctor
```

Or with an Anthropic API key, Amazon Bedrock or Google Vertex AI: store the key in Connections → Every sign-in (Claude),
or give a `ModelConfig` with `route: api | bedrock | vertex` (see [settings.md](settings.md)).

Open http://127.0.0.1:8770 and sign in (see [sign-in.md](sign-in.md)). The port is published on 127.0.0.1 only.

What `compose.yaml` sets up:
- `core` runs as a non-root user, with a read-only root filesystem and no capabilities.
- Volume `data`: the store of each profile (its whole state) and the profile registry.
- Volume `backups`: a copy of the stores every day, the newest seven ([backup.md](backup.md)).
- Volume `key`: the key of the stored connections. Never back it up together with `data`.
- The resource folder is the image's base one: a profile `main` with the strictest rules (dry-run, every write
  approved) and nothing else: no agent, tool server, playbook, intake, source or credential. Add them in Settings
  ("Add from template"), or mount your own folder at `/op/agents` (the commented line in `compose.yaml`); it is
  imported into the profile's store on the first start. `examples/agents` is a catalogue to copy from, never loaded by itself.

Verified on a fresh Debian host with Docker 26 and compose 2.26 from the kit alone: `up`, `doctor` ready, a ticket to
"waits for approval", backup and restore. Docker inside an LXC or Incus container: the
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
CLI resolves at use time. Then open **Connections → Add → Suggested from this machine**. Everything is a proposal until approved.
Details: [discover.md](discover.md).

### Credentials from your CLIs: gh, glab, git, ~/.netrc

At start dop also asks your CLIs who you are signed in as (`gh auth status`, `glab auth status`, `git credential fill`
for bitbucket.org and your checkouts' hosts, `~/.netrc`): metadata only, with time limits, never a prompt. One card in
**Inbox → Needs you** offers them: **Connect selected**, **Not now**, **Never for this one**. A connected credential
refers to the sign-in (`source: { cli: gh, host: github.com }`), is read-only in git until you allow write per
repository, and says "source gone" when you sign out. Details: [cli-credentials.md](cli-credentials.md).

**dop under a separate user or in podman.** When dop runs as another user than you (a service account, rootless Podman
under it), it cannot see your sign-ins and never reads your home folder, not even as root. Run `dop connect` in your
own terminal, as yourself: by reference through your own helper (`dop helper --install --socket <shared folder>/<you>.sock
--group <dop's group>`, then `dop local up --helper-socket <that socket>`), or `dop connect --copy` to store a copy.
Podman mounts, `:z` and keep-groups: [cli-credentials.md](cli-credentials.md#dop-under-a-separate-user-or-in-podman).

### Credentials from the OS keyring (Linux)

Credentials can be stored in Connections → Every sign-in (encrypted in the profile's store), or stay in the OS keyring and reach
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
- Only `<you>`, signed in to the dashboard with your code, can approve your own change, and only with the separate
  button **Approve my own change** (the card says it is your own change and that the audit records a
  self-approval). Nothing is typed (API: `{ "solo": true }` on the approve call; a `confirm` sent anyway must be the
  right name). The usual Approve still refuses your own change. From a terminal (`dop login`, the TUI) the name is
  still typed, with a fresh one-time code.
- A browser signed in with your code stays signed in 30 days after its last use (90 days at most,
  `DOP_CODE_SESSION_DAYS` changes the 30), also over a restart of core: you type the code about once a month per
  browser, not per approval (docs/sign-in.md).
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
Connections → How each is read (pollers) shows which container runs each poller and its last heartbeat. Stop one
(`docker compose stop dop-pollers-intakes`) and core reads that group itself after three missed heartbeats (45 s).
Without the second file core runs every poller itself, as before.
With workers (`compose.workers.yaml`) add `-f compose.pollers-proxy.yaml` to send the pollers' traffic through core's
egress proxy only (see "Poller egress" under Kubernetes).

### Check the compose files

```sh
docker compose -f compose.yaml -f compose.workers.yaml config -q
```

The combinations above are all valid compose; `compose.host-core.yaml` stands alone.

### The store

Everything a profile has (tasks, audit, knowledge, chats, resources and their versions, people, stored connections) is
in one store. `DOP_STORE` says where it is:

| `DOP_STORE` | The store |
|---|---|
| unset, or `kurwa-embedded` | embedded in core, in `<data>/<profile>/kurwa/` |
| `kurwa` | a cluster of three replicas (below) |

Any other value is refused at the start.

```sh
DOP_BACKUP_DIR=/op/backups              # core copies the embedded store there every day (docs/backup.md)
DOP_BACKUP_KEEP=7                       # how many copies it keeps
DOP_KURWA_ADDON=/opt/kurwa/core         # another store module than the one in the image and the full package
DOP_EMBED_MODEL=/opt/kurwa/potion-base-8M   # optional: a static embedding model (vocab.txt + model.safetensors)
DOP_MODEL_PROCESSES=4                   # at most this many Claude Code processes at once, all profiles together (0: no limit)
```

- **Without `DOP_BACKUP_DIR`** core starts, and Health and the bell say there is no backup. With `DOP_STORE=kurwa-embedded`
  written out it does not start without one, unless `DOP_STORE_RECORD_NO_BACKUP=accept`.
- With an embedding model, knowledge search adds vector similarity to the text index, so a fact worded differently from
  the question is found too; embedding is local (no API call).
- **An install from before the embedded store starts empty.** Its data was in SQLite (`state.db`, `config.db`); nothing
  is moved, core says so once, and the old files stay as they are.
- **Health** (Settings → Infrastructure → Health) and the store's page (Operators → its card) show whether it can be
  written, the newest backup and when the next one is expected (late after 26 h, a warning in the bell; bad after 50 h
  or none: `DOP_STORE_BACKUP_WARN_HOURS`, `DOP_STORE_BACKUP_BAD_HOURS`), the writes and the tables. API:
  `GET /api/store/metrics`, any signed-in caller of the profile.

### The store cluster (`DOP_STORE=kurwa`)

Three replicas; every write is committed by a majority of them before it is answered.

```sh
DOP_STORE=kurwa
DOP_STORE_CLUSTER=store-0.store-peers:7700,store-1.store-peers:7700,store-2.store-peers:7700
# optional
DOP_STORE_CLUSTER_PODS=<namespace>/<label selector>   # on how many nodes the replicas run, shown on the store's page
DOP_STORE_CLUSTER_NS=profile                   # profile (names prefixed with the profile, the default) | none
DOP_STORE_CLUSTER_TIMEOUT_MS=15000             # the longest one call holds core (200–60000)
DOP_STORE_CLUSTER_LEASE_MS=30000               # the writer lease, renewed every third of it
DOP_STORE_CLUSTER_STATUS_MS=5000               # how often core looks at every replica
DOP_STORE_CLUSTER_READ=linearizable            # | lease | stale:MS
# security
DOP_STORE_CLUSTER_TLS_DIR=/store-tls           # mutual TLS: a mounted client Secret (ca.crt, tls.crt, tls.key)
DOP_STORE_CLUSTER_CA_FILE / _CERT_FILE / _KEY_FILE   # or the three files (each one given replaces the directory's)
DOP_STORE_CLUSTER_SERVERNAME=store             # the name to check in the replicas' certificate (default: the host dialled)
DOP_STORE_CLUSTER_TOKEN_FILE=/store-token/token   # the client token
```

- **Backups are a condition.** Core starts only when the cluster reports a good backup younger than the bad threshold,
  or with `DOP_STORE_RECORD_NO_BACKUP=accept` (ADR 0001 §2.5).
- **One writer.** Core takes the profile's writer lease and every write is fenced by it: a second core, or a command, on
  the same profile reads only (Health says who holds it). Several profiles share one cluster, each under its own prefix.
- **The cluster away.** A call never holds core longer than `DOP_STORE_CLUSTER_TIMEOUT_MS`; after a timeout calls fail at
  once until a replica answers again. Writes fail and the UI says why; what core keeps in memory is still read. It never
  ends core: the loop skips its turn, an open page's stream waits and goes on, a request answers 500.
- **Mutual TLS and the client token.** The certificate files are read again for every new connection, so a renewed Secret
  needs no restart. A token the cluster refuses (`KURWA_DENIED`) is named, with the setting that holds it. A store module
  that cannot do TLS or tokens is refused when they are asked for: never plain text instead. Without TLS, a NetworkPolicy
  that admits only core to 7700 is the only boundary.
- `dop admin store cluster-status` lists the replicas: leader, voters, applied index and lag.
- **Pollers.** Node pollers (`dop server poller`) with `DOP_POLLERS_CLUSTER=on` and the same `DOP_STORE_CLUSTER` take a
  lease per poller, mark each period once and push only while they hold the lease. The cluster away: core's API decides
  alone, and the pod tries again after 30 s. Their egress policy must allow the cluster's 7700.

## 2. From source

Node 22.13 or newer.

```sh
npm ci && npm run build
alias dop="node $PWD/packages/cli/dist/main.js"
dop admin validate images/core/agents
dop admin api user add <you> --roles platform-lead --agents images/core/agents --data ./data
dop admin doctor --agents images/core/agents --data ./data
dop server serve --agents images/core/agents --data ./data
```

`images/core/agents` is the base install (one empty profile). `--agents examples/agents` loads the example resources
instead (two sample profiles with agents, tools and playbooks in dry-run), for a look around or a test.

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
- The embedded store needs a volume with a real filesystem (not NFS) and has one writer: keep `replicas: 1` and
  `Recreate`. Its daily copies go to the volume claim `dop-backups` (`DOP_BACKUP_DIR`).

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
- Each receiver replica sends a heartbeat every 15 s: Health (`GET /api/health`, `components`) lists them, live or
  silent. If core refuses the receiver's token, the receiver fails its readiness and ends (exit 1): check the Secret
  `dop-poller-receiver` against core's `DOP_POLLER_TOKENS_DIR`.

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

- `dop admin backup --out <file>` copies the store of every profile and the other files of the data folder while
  core runs; `dop admin restore <file>` puts them back while core is stopped.
- The store key (`key` volume, or the `store-key` Secret) goes into a different backup from the data.
- `dop admin audit verify data/<workspace>` checks the audit's hash chain at any time.
