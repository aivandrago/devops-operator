# devops-operator

[![CI](https://github.com/aivandrago/devops-operator/actions/workflows/ci.yml/badge.svg)](https://github.com/aivandrago/devops-operator/actions/workflows/ci.yml)
[![CodeQL](https://github.com/aivandrago/devops-operator/actions/workflows/codeql.yml/badge.svg)](https://github.com/aivandrago/devops-operator/actions/workflows/codeql.yml)
[![gitleaks](https://github.com/aivandrago/devops-operator/actions/workflows/gitleaks.yml/badge.svg)](https://github.com/aivandrago/devops-operator/actions/workflows/gitleaks.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/aivandrago/devops-operator/badge)](https://scorecard.dev/viewer/?uri=github.com/aivandrago/devops-operator)

An AI DevOps engineer, **powered by Claude**, that runs on your own machine (`docker compose up`) and does
routine DevOps work end to end, so a human is no longer the "meat proxy" between Jira, Slack and the cloud consoles.

- **Picks up work by itself**: polls Jira for new tickets (an epic becomes a group of tasks in the UI),
  reads and answers comments, asks clarifying questions.
- **Follows the conversation**: watches Slack channels and threads where the current task is
  discussed and feeds them to the agent working on it.
- **One task, one agent**: every ticket gets its own Claude sub-agent in its own sandbox container. The sandbox
  has the CLI tools the task needs (aws, gcloud, gh, Bitbucket, kubectl, terraform, …) and short-lived
  credentials scoped to that task.
- **Behaves like a teammate**: it has its own Jira and Slack identity, posts plans before acting,
  opens PRs instead of pushing to main, logs work, writes a daily stand-up and hands over cleanly.
- **Safe by default**: read actions run automatically. Changes to non-production run under a policy.
  Production changes wait for a human approval in the UI or in Slack. A list of actions is never allowed.
  Every command is written to an audit log under the ticket key.

AI: Claude first (Claude Agent SDK). It has two access modes: **subscription** (your own Claude login, for personal use) and
**API** (an Anthropic API key, Amazon Bedrock or Google Vertex AI). Integrations are MCP servers, and the operator is
an MCP server itself, so you can drive it from Claude Code. Other model providers may come later behind an adapter.

Status: **1.0.0, stable. Free to use**: install it yourself, no account and no licence key needed. Specification: [docs/SPEC.md](docs/SPEC.md). Implementation plan: [docs/IMPL-v0.1.md](docs/IMPL-v0.1.md).
Live dashboard concept (made-up data): https://hypersurgery.dev/dop/dashboard/

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/img/architecture.svg">
  <img alt="DOP Operator: tickets, chat and alerts come in; Claude agents in dop core work each ticket; the policy engine sorts every step into R, W0, W1 or X and a person signs W1; allowed steps run in isolated workers and change your clouds, git hosts, servers and databases" src="docs/img/architecture.svg">
</picture>

- **One core you run yourself.** It serves the dashboard, the API and the MCP server, and it is the only writer of its
  state: tasks, approvals, the hash-chained audit and the knowledge, in dop's embedded store on its own volume.
- **Claude does the thinking.** A coordinator triages and routes, and every ticket gets its own task agent (Claude Agent
  SDK) that plans the work and asks for commands.
- **Code decides what runs.** The policy engine gives every command a tier: R runs, W0 runs as the Policy says, W1 waits
  for a person, X never runs. Nothing is posted outside before a person presses Send.
- **Each ticket's commands run in their own worker:** a short-lived container or pod with no root, credentials for one
  step only, and network access only through core's egress proxy to the hosts its tools name.
- **Secrets stay put.** They live in the OS keychain or the encrypted connection store, and the model never sees one.
  Cloud reads use dop's own OIDC identity, with no keys at all.
- **Plain code does the polling.** Pollers read trackers, alerts and the Ward, FinOps, SKT, Subnet and Alert operators for
  no tokens, and the DOP Cluster Agent reads your other clusters read-only.

More diagrams (a ticket's life, trust boundaries, laptop and Kubernetes): [docs/architecture.md](docs/architecture.md).

## Docs

- [Architecture](docs/architecture.md): the parts, a ticket's life, what holds secrets, laptop and Kubernetes.
- [Quick start](docs/quick-start.md): the `dop` binary and Claude, to a first ticket. [Requirements](docs/requirements.md), [what data goes where](docs/data-flow.md), [uninstall](docs/uninstall.md).
- [Install](docs/install.md): Docker on a laptop, from source, Kubernetes.
- [On your laptop](docs/laptop.md): one `dop` binary, nothing to build; with the access you already have (Discover, solo owner).
- [The first ticket](docs/first-ticket.md): by hand, from Jira, a red CI.
- [Settings](docs/settings.md): connections, what is read, resources, from dry-run to assisted.
- [Sign-in](docs/sign-in.md): people with a code, tokens, `DOP_TOKEN`, no sign-in.
- [In a terminal](docs/tui.md): `dop login` and `dop tui`, the terminal app of a remote dop.
- [dop link](docs/link.md): your own kube contexts, AWS profiles, gh and ssh Hosts stay on your laptop; your tasks' commands with them run there.
- [Tasks from Gitea](docs/gitea-tasks.md): label an issue `dop`; dop plans, works in a sandbox and opens a pull request.
- [MCP server](docs/mcp.md): dop as an MCP server, so Claude Code or any MCP client can read a profile's work and add to its intake.
- [Releases and signatures](docs/release.md), [upgrades](docs/upgrade.md), [backups](docs/backup.md), [licence](docs/licence.md), [changelog](CHANGELOG.md).

## From your laptop's terminal

`dop` is a single binary (macOS, Linux) that drives a remote dop: Inbox, decisions, approvals, tasks with live logs,
sources, fleet, proposals and audit, on keys 1–7. It signs in as you, and you confirm it once in the dashboard
([docs/tui.md](docs/tui.md)):

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
dop login https://dop.example.com
dop
```

One command, `dop`: the client commands at the top, `dop server …` for dop's own processes, `dop admin …` for an
install, `dop local up` on this machine; the old `devops-operator` name works for two more releases
([docs/cli.md](docs/cli.md)).

## Quick start

One `dop` binary (macOS, Linux) and Docker (OrbStack, Docker Desktop or Docker Engine with compose) or Podman. Nothing is
built: the binary pulls dop's released images, public on `registry.hypersurgery.dev` (anonymous pull, signed with
cosign: [docs/release.md](docs/release.md)). Claude runs through your subscription.

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
claude setup-token                                   # a long-lived token of your subscription
export CLAUDE_CODE_OAUTH_TOKEN=<the token>
dop local up --discover --solo-owner <you>
dop local admin api user add <you> --roles platform-lead   # an otpauth:// link for your authenticator app, shown once
dop local admin doctor                                      # is it ready? one line per check
dop local run task new TEST-1 "Check what is visible in the cluster"
```

Core as your own process instead of a container: the full dop (Node.js 22.13+), `curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh -s -- --full`, then `dop local up --native` ([docs/laptop.md](docs/laptop.md#native)).

Open http://127.0.0.1:8770 and sign in with your name and the 6-digit code. Everything starts in dry-run: Claude
triages and plans, and changes nothing. Step by step: [docs/quick-start.md](docs/quick-start.md) and
[docs/laptop.md](docs/laptop.md). A newer dop later: `dop local update` (a backup first, back by itself if it fails:
[docs/upgrade.md](docs/upgrade.md)).

### Podman

`dop local` runs on Podman too: `dop local up --engine podman` (or `DOP_CONTAINER_ENGINE=podman`), and the next
`dop local` commands keep it; without either, `up` uses Docker when its daemon answers, else Podman. Compose stays
Docker Compose v2, pointed at Podman's socket (`podman compose` with the docker-compose provider, or `docker-compose`
itself); the Python `podman-compose` is refused. On a Mac this is the way for a second macOS user, who cannot use the
OrbStack or Docker Desktop of the main user: Podman runs a machine per user, and installs without admin rights.
Linux: rootless, with `systemctl --user enable --now podman.socket`. Steps: [docs/laptop.md](docs/laptop.md#podman).

### Docker compose from the install kit

For a server: the kit, its checksum and the public key are on https://hypersurgery.dev/dop/install/
([docs/install.md](docs/install.md)).

```sh
tar xzf dop-kit-<version>.tar.gz && cd dop-kit-<version>
export CLAUDE_CODE_OAUTH_TOKEN=<the token>          # from `claude setup-token`
docker compose up -d
docker compose run -T --rm core admin api user add <you> --roles platform-lead
docker compose run -T --rm core admin doctor
```

Or sign in with a token from the environment: `DOP_TOKEN=$(openssl rand -base64 48) docker compose up -d`, with
`DOP_TOKEN_NAME` and `DOP_TOKEN_ROLES` (for example `platform-lead`) for who it is. Without it, and with nobody set up,
each start makes a long token and prints it: `docker compose logs core`.

Without any sign-in, for one person on their own machine:
`docker compose -f compose.yaml -f compose.no-auth.yaml up -d`.
- Everyone who reaches http://127.0.0.1:8770 on this machine acts as `DOP_AS` (default `local`) with `DOP_ROLES`
  (default `platform-lead`), and the audit says so.
- It answers only to a localhost address, and writes need the dashboard's own header, so a web page cannot drive it.
- Outside Docker: `serve --no-auth --as <you> --roles platform-lead`, on 127.0.0.1 only.

A fresh install starts empty: one profile, `main`, in dry-run, with no agent, tool server or playbook. Add what you
need in Settings ("Add from template"), or mount your own resource folder at `/op/agents` (the commented line in
`compose.yaml`). `examples/agents` is a catalogue of sample resources to copy from; dop never loads it by itself.

- **Several jobs or clients:** add a `Workspace` per job to the resource folder and start `serve --ws all`: the bar at the top
  switches between them, with its own colour, tickets, people and credentials. With workers, run one `serve` per job.
- **Credentials:** Connections → Every sign-in stores them encrypted per workspace: Claude, Jira, Linear, AWS, GitHub, Bitbucket,
  git over HTTPS, Gitea (Azure, Google Cloud and Jenkins are stored, not used yet). The key is in the separate `key` volume:
  do not back it up together with `data`.
- **Data:** the `data` volume holds the state, the config versions and the sign-in files. Remove it with `docker compose down -v`.
- **Port:** the port is published on 127.0.0.1 only.
- **Container:** core runs as a non-root user with a read-only root and no capabilities.

From source instead: Node ≥ 22.13, `npm ci && npm run build`, then
`node packages/cli/dist/main.js serve --agents images/core/agents --data ./data` (the base install;
`--agents examples/agents` for the sample resources).

### Several jobs

- **One install, several Workspaces:** the default. Each job keeps its own credentials, state, memory, policy and network.
- **One macOS user account per job:** this works too, and isolates more. Per account you need:
  - its own install and data;
  - its own keyring bridge (a LaunchAgent);
  - its own `--listen` port;
  - sign-in, not `--no-auth`, because 127.0.0.1 is shared by every account on the machine;
  - its own Docker engine (for example Colima), so one job cannot see the other's workers.

  See SPEC §9.1.1a.

### Real work: workers, egress, credentials

Without workers, the commands of a ticket's read-only steps run on the core host with no credentials. That is fine for
a dry-run and nothing else.

**Workers** (`compose.workers.yaml`):
```sh
DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
  docker compose -f compose.yaml -f compose.workers.yaml up -d   # Docker Desktop on macOS: DOCKER_GID=0
```
- Every ticket's commands run in its own container of the toolbox image. The container has no root, a read-only root
  filesystem and no capabilities.
- The worker is on an internal network. It reaches only core's egress proxy, which lets it through to the hosts its tool
  servers name and to nothing else.
- Core reaches Docker only through `docker-proxy`, the one service with the Docker socket. The proxy creates those
  workers and refuses everything else.
- The kit pins the toolbox by digest (`DOP_TOOLBOX=…/dop-toolbox@sha256:…`).
- With workers configured, `task new` from the CLI only queues the ticket, and `serve` runs it.

**Credentials**: add `-f compose.keyring.yaml` with `DOP_KEYRING_DIR` set to the folder of the host keyring bridge's
socket ([keyring/README.md](keyring/README.md)).
- On Linux, core runs as your uid (`DOP_UID=$(id -u)`), because the bridge lets in only its own user.
- On macOS, Docker Desktop cannot reach a host socket, so core runs from source when tickets need credentials.
  - It reads the Keychain through the bridge directly.
  - The workers stay in Docker, and `compose.host-core.yaml` gives them their way to core's egress proxy.
  - Step by step: [docs/run-on-macos.md](docs/run-on-macos.md).

**Workers on Kubernetes** (core runs in the cluster, where there is no Docker): `serve --workers kubernetes`, or
`DOP_WORKERS=kubernetes`, with [kubernetes/base/workers.yaml](kubernetes/base/workers.yaml) applied first (namespace, Role, NetworkPolicies,
the egress Service; it assumes core in namespace `devops-operator` with service account and label `app: devops-operator`,
as [kubernetes/base/core.yaml](kubernetes/base/core.yaml) sets it up: `kubectl apply -k kubernetes/`, see [docs/install.md](docs/install.md#3-kubernetes)).
- Every ticket's commands run in its own pod of the toolbox image, in the namespace `hypersurgery-workers`
  (`--worker-namespace`). The pod has the same hardening: no root, a read-only root filesystem, no capabilities, no
  privilege escalation, seccomp `RuntimeDefault`, no service account token, CPU and memory limits, and `/work` and
  `/tmp` in memory.
- Core runs commands through the exec API. Nothing secret is in the pod spec or the exec URL: a command's env (the
  grant) and the credential files reach the pod through the exec stream.
- A `NetworkPolicy` in the workers namespace lets the pods reach only core's egress proxy and DNS. Give core
  `DOP_EGRESS=0.0.0.0:3128` and `DOP_EGRESS_URL=http://<a Service for core's port 3128>:3128`.
- Core needs a `Role` in the workers namespace only: pods `create get list watch delete`, `pods/exec create get`,
  and `networkpolicies list` (doctor checks it is there). Nothing cluster-wide.
- The toolbox image must be on the nodes or pullable: `DOP_TOOLBOX`, and `DOP_WORKER_PULL` (`IfNotPresent`,
  `Never` or `Always`).
- Kubernetes has no per-pod process limit in the pod spec; the kubelet's `podPidsLimit` sets it.

`doctor` shows which of these are set up, and what is missing.

## License

Apache License 2.0, see [LICENSE](LICENSE).
- The toolbox image bundles third-party CLIs under their own licenses: terraform is under the Business Source License 1.1, the others under open-source licenses.
- See SPEC §4.
