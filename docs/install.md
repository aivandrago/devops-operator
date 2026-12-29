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

Or with an Anthropic API key, Amazon Bedrock or Google Vertex AI: store the key in Connections → All sign-ins (Claude),
or give a `ModelConfig` with `route: api | bedrock | vertex` (see [settings.md](settings.md)).

Open http://127.0.0.1:8770 and sign in (see [sign-in.md](sign-in.md)). The port is published on 127.0.0.1 only.

What `compose.yaml` sets up:
- `core` runs as a non-root user, with a read-only root filesystem and no capabilities.
- Volume `data`: `state.db`, `config.db` and the sign-in files.
- Volume `key`: the key of the stored connections. Never back it up together with `data`.
- The resource folder is the image's base one: a profile `main` with the strictest rules (dry-run, every write
  approved) and nothing else: no agent, tool server, playbook, intake, source or credential. Add them in Settings
  ("Add from template"), or mount your own folder at `/op/agents` (the commented line in `compose.yaml`); it is
  imported into `config.db` on the first start. `examples/agents` is a catalogue to copy from, never loaded by itself.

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
CLI resolves at use time. Then open **Connections → Found on this machine**. Everything is a proposal until approved.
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

Credentials can be stored in Connections → All sign-ins (encrypted in `config.db`), or stay in the OS keyring and reach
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
Connections → What dop reads → Pollers shows which container runs each poller and its last heartbeat. Stop one
(`docker compose stop dop-pollers-intakes`) and core reads that group itself after three missed heartbeats (45 s).
Without the second file core runs every poller itself, as before.
With workers (`compose.workers.yaml`) add `-f compose.pollers-proxy.yaml` to send the pollers' traffic through core's
egress proxy only (see "Poller egress" under Kubernetes).

### Check the compose files

```sh
docker compose -f compose.yaml -f compose.workers.yaml config -q
```

The combinations above are all valid compose; `compose.host-core.yaml` stands alone.

### Experimental: the embedded memory store (`DOP_STORE=kurwa`, off by default)

With `DOP_STORE=kurwa`, knowledge search and the drafts dop keeps for review (the model's answers) go through an
embedded store in the core process, in `<data>/<profile>/kurwa/` next to `state.db`. SQLite stays the record: facts and
document chunks are written there as always, and the embedded index follows it, so turning the switch off goes back to
plain SQLite with nothing lost (the drafts made while it was on are made again when asked).

```sh
DOP_STORE=kurwa
DOP_KURWA_ADDON=/opt/kurwa/core        # the store's Node package (its index.js and the .node addon)
DOP_EMBED_MODEL=/opt/kurwa/potion-base-8M   # optional: a static embedding model (vocab.txt + model.safetensors)
```

With a model, search adds vector similarity to the text index, so a fact worded differently from the question is found
too, and duplicate checks see paraphrases; embedding is local (no API call, about 5 µs a text). Document chunks keep
their text and full-text index in SQLite; the store holds only their vectors. Only one process holds the store; a CLI
command run next to `serve` searches with SQLite alone.

### The double write (`DOP_STORE=kurwa-dual`): moving state into the embedded store

The switch of the record itself goes part by part, each written to both stores for a release while SQLite still
answers every read:

```sh
DOP_STORE=kurwa-dual
DOP_STORE_DUAL=knowledge,spend,audit        # the parts written double (this build: knowledge, spend, audit)
DOP_KURWA_ADDON=/opt/kurwa/core
DOP_EMBED_MODEL=/opt/kurwa/potion-base-8M   # optional, as above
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

**The read switch** (`DOP_STORE_READ`, a list among the parts written double): once a part has had a week of
side-by-side reads without a difference (and, for knowledge, the search agreement holds), the store answers that
part's reads and SQLite is asked beside it now and then (at most once a kind of read every 2 s):

```sh
DOP_STORE_READ=knowledge,spend              # unset or empty: SQLite answers every read
DOP_STORE_READ_WAIT_HOURS=24                # optional: clean side-by-side hours before a part moves (0–168, default 168)
```

Before the week is over the part stays on SQLite and Health says until when. A difference sends that part's reads
back to SQLite (SQLite's answer is returned) until dop starts again, and moves the week; any error of the store
returns SQLite's answer. Writes still go to SQLite first, so SQLite stays complete. Knowledge searches keep SQLite's
ranking; quota checks stay on SQLite. **Settings → Health → Embedded store** shows "Reads from the store": the parts
the store answers, the reads it answered and those that went back to SQLite, and why a part is held. Rollback: unset
`DOP_STORE_READ` (nothing to copy back).

**Poller telemetry** (`pollers`, phase 3 step 1; off unless named): `DOP_STORE_DUAL=knowledge,spend,audit,pollers`
also writes the poller runs (the ring of 50 a component), hours and days to the store and compares the Health
telemetry reads. It needs a store module with schemas (KurwaDB ADR 0017 step 0); an older one leaves the part off and
Health names why. The first copy gives the store schemas, after which **an older store module cannot open it**: copy
`<data>/<workspace>/kurwa` aside before the first start with the part, so a rollback to an older image can put it back.
Rollback of the part alone: remove `pollers` from the list.

**Machine telemetry** (`fleet`, phase 3 step 1; off unless named): `…,fleet` also writes the last report of each
machine, its events and its quarter-hour gauge (one record per machine and day) to the store and compares the Fleet
reads (a source's machines, a machine's events and gauge). Same needs and the same format note as `pollers`; rollback:
remove `fleet` from the list.

**Worker sessions** (`sessions`, phase 3 step 1; off unless named): `…,sessions` also writes every session event to the
store, as a record (its text trimmed and the session swept as in SQLite) and as a row of the chain
`agent.session_events` (kind, step, size and the SHA-256 of the text, not the text), and compares the session reads
(events of a task or a step, the live view's heads, the newest event). Same needs and format note as `pollers`;
rollback: remove `sessions` from the list (the chain stays in the store directory, unused).

With a store module that has bodies on disk, schemas without the per-field index and chain checkpoints (newer than
the one `dedup` needs; a module with checkpoints but not `fieldIndex` keeps the layout of before), the part is laid
out leaner: the event bodies go to a memory-mapped file in the store directory (`coldBodies`) and the records keep no
per-field index (about 20 MB in memory for 30 000 events instead of 74 MB), and pages are read as JSON texts. A
copy made with an older module is made again at the first start. **Format:** bodies on disk make the store's
snapshot `KWS4`: a store module without them refuses the directory, so keep a copy of the store directory (and the
`VACUUM INTO` copy of `state.db`) before the first start with this layout; rollback is that copy, or removing
`sessions` from the list and putting the copy back.

Retention of the chain: every hour, once the chain holds more than twice `DOP_STORE_CHAIN_KEEP` rows (default
20 000), all but the newest `DOP_STORE_CHAIN_KEEP` are closed by a checkpoint signed with the chain key (HMAC-SHA-256
over the last hash, the count and the time); the closed rows move to an archive file next to the chain, and the rest
verifies from the checkpoint. The chain key: `DOP_STORE_CHAIN_KEYS_FILE` (lines `<key id> <base64 key>`, 32 bytes or
more; the first line signs, every line checks: to rotate, put the new key first and keep the old line while
checkpoints it signed are kept), else derived from the credential store key (`DOP_STORE_KEY_FILE`, HKDF, id
`store-…`). With neither, nothing is trimmed. Health → Embedded store → *Sessions chain* shows the rows held, the
checkpoints, the signing key and the last verify (with every key known).

**Effect ledger** (`dedup`, phase 3 step 2; off unless named): `…,dedup` also writes the `seen`, `once_post` and `deny`
tables to the store as key sets (`fx.seen`, `fx.once_post`, `fx.deny`: a 128-bit hash of each key with its time, expiry
and reason) and compares "seen?" and "denied?". Needs a store module with key sets; the same format note as `pollers`;
rollback: remove `dedup` from the list.

**Its metrics: Fleet → Operators → KurwaDB.** With the double write on, Fleet → Operators shows a KurwaDB card beside
dop core (Healthy; Degraded once a side-by-side read differed or the store failed; Off when it is not written). Its
Dashboard button opens `#op/kurwadb/<profile>` (a chip per profile you may open, 24 h or 7 days), its gear Settings →
Health → Embedded store. The page shows calls per second and p50/p99 per kind of call (get, put, list, search, chain),
**KurwaDB vs SQLite** (the two answers of each side-by-side read timed, and SQLite's write transactions against the
store applying one change: p50/p99 per kind from hourly histograms, "3.1× faster" or "1.4× slower"), memory (added at
open, the core process), sizes on disk per file and per part beside state.db, records per collection, chains with
their last verify, compaction (generation, last one) and the log's growth, side-by-side reads per part, reads served
and fallbacks with why, search agreement, the read switch per part, the store module's commit (`KURWADB_SHA` beside
the module) and its snapshot format (KWS2/3/4), errors. Core samples once a minute from counters it already keeps
(sizes and record counts at most every 5 minutes, one chain verify at most every 6 h) and keeps the samples in memory,
24 h by the minute and 7 days by ten minutes (about 0.3 MB): a restart starts the charts again. The store module
reports no compaction duration and no fsync count; the page says so. API: `GET /api/store/metrics?range=24h|7d`
(`&series=0` without the samples), any signed-in caller of the profile, as Health. In the record mode
(`DOP_STORE=kurwa` or `kurwa-embedded`) the card and the page show the record instead: Healthy, Degraded (no recent
backup, a replica away, reads only) or Down, the cluster whole (leader, voters, each replica's lag, placement, writer
lease, connection), the newest backup against its gate (the daily backup and when the next one is expected; late
after 26 h, a warning in the bell; bad after 50 h or none, and a writer does not start: `DOP_STORE_BACKUP_WARN_HOURS`,
`DOP_STORE_BACKUP_BAD_HOURS`, ADR §2.5), the writes and the tables; the minute samples and the
comparison with SQLite belong to the double write and are not kept there.

### The store cluster (`DOP_STORE=kurwa-cluster-dual`): the mirror on three replicas

The same double write as `kurwa-dual`, with a KurwaDB cluster (three `kurwa-server` replicas, the `kurwa-cluster`
chart of KurwaDB) as the mirror instead of the store directory on core's volume. SQLite stays the record; every
part, check, gate and fallback above works the same.

```
DOP_STORE=kurwa-cluster-dual
DOP_STORE_DUAL=knowledge,spend,audit,pollers,fleet,dedup
DOP_STORE_CLUSTER=kurwa-0.kurwa-peers:7700,kurwa-1.kurwa-peers:7700,kurwa-2.kurwa-peers:7700
DOP_KURWA_ADDON=/app/kurwa                     # the store module with its cluster client (cluster.js)
# optional
DOP_STORE_CLUSTER_PODS=hypersurgery/app.kubernetes.io/name=kurwa-cluster   # placement on the KurwaDB page
DOP_STORE_CLUSTER_NS=profile                   # profile (names prefixed hs., the default) | none
DOP_STORE_CLUSTER_TIMEOUT_MS=15000             # the longest one call holds core (200–60000)
DOP_STORE_CLUSTER_LEASE_MS=30000               # the writer lease, renewed every third of it
DOP_STORE_CLUSTER_STATUS_MS=5000               # how often core looks at every replica
DOP_STORE_CLUSTER_READ=linearizable            # | lease | stale:MS
# security (a store module whose cluster client has 'tls' and 'token' in clusterFeatures; refused with an older one)
DOP_STORE_CLUSTER_TLS_DIR=/kurwa-tls           # mutual TLS: a mounted client Secret (ca.crt, tls.crt, tls.key)
DOP_STORE_CLUSTER_CA_FILE / _CERT_FILE / _KEY_FILE   # or the three files (each one given replaces the directory's)
DOP_STORE_CLUSTER_SERVERNAME=kurwa             # the name to check in the replicas' certificate (default: the host dialled)
DOP_STORE_CLUSTER_TOKEN_FILE=/kurwa-token/token   # the client token (one of the cluster's clientTokens lines)
DOP_STORE_CLUSTER_CKPT_KEY_ID=k1               # sessions: the replicas' checkpoint key that signs the chain's checkpoints
```

- **Seeding.** At its first start in this mode core copies every listed part from SQLite into the cluster (one
  transaction per part) and verifies counts and contents, as `kurwa-dual` does; its copy records live in the cluster,
  so the next start only verifies. Several profiles share one cluster: each writes under its own prefix.
  `dop admin store cluster-seed <state.db>` does the same copy from the command line (core stopped: it takes the
  writer lease), `--verify` only compares (beside a running core, writes nothing), `--dry-run` counts.
  A cluster built from a copy of the embedded store (`kurwa-server cluster init --from <dir>` / the chart's
  `initFrom`; one profile, `DOP_STORE_CLUSTER_NS=none`) is checked with
  `dop admin store cluster-seed --from <that copy> <state.db>`: every collection, chain head, key set, counter and
  copy record the same, or the ones that differ named. `dop admin store cluster-status` lists the replicas.
- **One writer.** Core takes the profile's writer lease in the cluster (`<profile>.mirror.writer`) and every write is
  fenced by it: a second core, or a command, on the same profile does not write (Health says who holds it).
- **Failover.** A leader change, a timeout or a lost lease pauses the mirror instead of breaking it: SQLite answers
  every read (the reads the cluster served are counted as fallbacks, "cluster unavailable"), no side-by-side read is
  counted while paused, and every 30 s the mirror tries again; back, it checks the cluster's audit chain is still the
  file's, copies what was not copied and applies the outbox from its marks. A call never holds core longer than
  `DOP_STORE_CLUSTER_TIMEOUT_MS` (15 s; one attempt may use all of it, so a slow bulk read is waited for, not sent
  again); after a timeout calls fail at once until the next try, and a read asks again by itself every few seconds.
  A cluster away never ends core: the loop skips its turn, an open page's stream waits and goes on, a request answers
  500, and whatever slips out of a timer is logged (`store away: a background step skipped`).
- **What the page shows.** Health → *Store cluster* and the KurwaDB page: leader and term, voters, each replica's
  applied index and lag, last snapshot, the writer lease, pauses and time paused, "3 of 3 replicas ready, on N
  nodes" (core lists the pods with its own read rights; one node protects from a replica's crash, not from the
  node's loss). Disk sizes and compaction are the replicas' (their `/metrics` on 7702).
- **Mutual TLS and the client token.** The certificate files are given to the cluster client as paths and read
  again for every new connection, so a renewed Secret needs no restart. A token the cluster refuses
  (`KURWA_DENIED`) pauses the mirror like an unreachable cluster, with the reason in Health ("the store cluster
  refused this core's client token…"); the token file is read again at the next try (every 30 s), so correcting the
  Secret is enough. A store module whose cluster client has no TLS or no tokens is refused for them at open (dop runs
  on SQLite alone, Health says why): never plain text when TLS was asked for. Without TLS, a NetworkPolicy that
  admits only core to 7700 is the only boundary.
- **Key sets and checkpoints over the network** (a client with `setScan`, `setDrop`, `chainCheckpoint`): the dedup
  part's check compares every key of each set (its count and an order-free digest of the cluster's `setScan`, made
  beside the client so the entries never reach core's heap) and a copy drops the sets first. The `sessions` part
  runs over the cluster, laid out lean (bodies on disk, no per-field index), its chain closed past
  2 × `DOP_STORE_CHAIN_KEEP` rows by a checkpoint the replicas sign with their key of `DOP_STORE_CLUSTER_CKPT_KEY_ID`
  (the chart's `checkpointKeys.secret`; core holds no key, `DOP_STORE_CHAIN_KEYS_FILE` is not used in this mode).
  Until every voter applies command version 2 (`KURWA_VERSION`), a copy goes on without `setDrop` and no checkpoint
  is made, Health says why; a key id the replicas lack is named the same way. With an older client the dedup check
  samples up to 2000 keys a set and `sessions` keeps its whole chain.
- **Pollers.** Node pollers (`dop server poller`) with `DOP_POLLERS_CLUSTER=on` and the same `DOP_STORE_CLUSTER`
  take a lease per poller (`poller.<id>`), mark each period once (`fx.poller_period`) and push only while they hold
  the lease (a fenced mark): a pod that lost the lease after a long pause drops what it read instead of pushing it
  late. The cluster away: core's API decides alone, as without it, and the pod tries again after 30 s. Their egress
  policy must allow the cluster's 7700.
- **Rollback**: `DOP_STORE=kurwa-dual` (and the old `DOP_STORE_READ`) again. The embedded store directory is caught up
  from the outbox at the next start, or copied again; SQLite was complete all along.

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
