# devops-operator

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

Status: **design, implementation of v0.1 started**. Specification: [docs/SPEC.md](docs/SPEC.md). Implementation plan: [docs/IMPL-v0.1.md](docs/IMPL-v0.1.md).
Live dashboard concept (made-up data): https://hypersurgery.dev/devops-operator/dashboard/

## Quick start (Docker)

Docker Desktop, OrbStack or Docker Engine with compose. The images are on ghcr.io for amd64 and arm64 (Apple
Silicon included), signed with cosign.

```sh
git clone https://github.com/aivandrago/devops-operator.git && cd devops-operator

# without Claude: a scripted model and the example resources, all in dry-run
export DOP_MODEL=scripted:demo/scripted-model.json
docker compose up -d
docker compose run -T --rm core api user add <you> --roles platform-lead   # an otpauth:// link for your authenticator app, shown once
docker compose run -T --rm core doctor --model "$DOP_MODEL"   # is it ready? one line per check
docker compose run -T --rm core task new PLAT-7 "Resize staging node group" --model "$DOP_MODEL"
```

Open http://127.0.0.1:8770 and sign in with your name and the 6-digit code. Approve the `apply` step in the Inbox,
and the task runs to Done. Day, Improve, Fleet and Settings show the rest.

Without any sign-in, for one person on their own machine:
`docker compose -f compose.yaml -f compose.no-auth.yaml up -d`.
- Everyone who reaches http://127.0.0.1:8770 on this machine acts as `DOP_AS` (default `local`) with `DOP_ROLES`
  (default `platform-lead`), and the audit says so.
- It answers only to a localhost address, and writes need the dashboard's own header, so a web page cannot drive it.
- Outside Docker: `serve --no-auth --as <you> --roles platform-lead`, on 127.0.0.1 only.

With Claude through your subscription: run `claude setup-token`, then `export CLAUDE_CODE_OAUTH_TOKEN=…` and
`docker compose up -d` without `DOP_MODEL`. The example resources stay in dry-run, so Claude triages and plans but
changes nothing. Put your own resource folder in place of `./examples/agents` in `compose.yaml`.

- **Data:** the `data` volume holds the state, the config versions and the sign-in files. Remove it with `docker compose down -v`.
- **Port:** the port is published on 127.0.0.1 only.
- **Container:** core runs as a non-root user with a read-only root and no capabilities.

From source instead: Node ≥ 22.13, `npm ci && npm run build`, then
`node packages/cli/dist/main.js serve --agents examples/agents --data ./data`.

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
- Pin the toolbox by digest with `DOP_TOOLBOX=ghcr.io/aivandrago/devops-operator-toolbox@sha256:…`.
- With workers configured, `task new` from the CLI only queues the ticket, and `serve` runs it.

**Credentials**: add `-f compose.keyring.yaml` with `DOP_KEYRING_DIR` set to the folder of the host keyring bridge's
socket ([keyring/README.md](keyring/README.md)).
- On Linux, core runs as your uid (`DOP_UID=$(id -u)`), because the bridge lets in only its own user.
- On macOS, Docker Desktop cannot reach a host socket, so core runs from source when tickets need credentials.
  - It reads the Keychain through the bridge directly.
  - The workers stay in Docker, and `compose.host-core.yaml` gives them their way to core's egress proxy.
  - Step by step: [docs/run-on-macos.md](docs/run-on-macos.md).

`doctor` shows which of these are set up, and what is missing.

## License

Apache License 2.0, see [LICENSE](LICENSE).
- The toolbox image bundles third-party CLIs under their own licenses: terraform is under the Business Source License 1.1, the others under open-source licenses.
- See SPEC §4.
