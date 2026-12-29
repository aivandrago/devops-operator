# Discover: start from what your machine is already signed in to

You already have `gh`, `gcloud`, `aws`, `kubectl`, maybe `bkt`, `jira-cli` or `glab`, and Claude Code with MCP
servers for Jira, Slack or Bitbucket. Discover finds all of that on your machine and offers it to dop as proposals, so
you do not set up every connection by hand.

**The one rule.** dop never stores your passwords, keys, tokens or second factors. Discover *connects*: what it proposes
refers to the sign-in your own CLI already has, and that CLI hands out a short-lived credential when a step needs it.
No secret value is copied into dop's state, shown on a page, written to a log or put into the knowledge store.

## 1. See what would be found (no network, $0)

```sh
dop discover            # what this machine is signed in to: names only
dop discover --print    # the read-only mounts `up --discover` would make
dop discover --json     # the same, as JSON
```

`--paths aws,kube,claude` limits it to some tools; `--add-path <path>` adds a file or folder of yours (never a key
folder: `~/.ssh` other than `~/.ssh/config` is refused).

## 2. Start dop with discover

In the folder of dop's compose file:

```sh
dop local up --discover                         # or with more files:
dop local up --discover -f compose.yaml -f compose.workers.yaml
dop local up --discover --dry-run               # print compose.discover.yaml only
```

`up --discover` writes `compose.discover.yaml` beside the compose file and runs `docker compose … up -d`. It adds one
service, the **host helper**:

- It runs as **your own user** (`uid:gid`), so files of mode 600 stay readable. On macOS (Docker Desktop) the files
  under `/Users` are shared by default.
- It mounts **only the known config paths**, read-only, at the same path under `/host/root`; never your home folder.
- It talks to core over a unix socket in a memory volume that only core and the helper share. **Core never mounts your
  files.**
- Its image (`images/host-helper`) is the toolbox's CLIs (`aws`, `gcloud`, `gh`, `kubectl`) and Node; the root file
  system is read-only and `/tmp` is memory.

What is read, and only that:

| Tool | Path | What discover keeps |
|---|---|---|
| gh | `~/.config/gh/hosts.yml` | hosts, user, whether the token is in gh's file or in the keychain |
| gcloud | `~/.config/gcloud` | configurations, account, project, region; application default credentials present (type only) |
| aws | `~/.aws/config`, `~/.aws/credentials` | profiles, SSO sessions, role ARNs, regions; which profiles have static keys (never the keys) |
| kubectl | `~/.kube/config` | contexts, cluster hosts, the kind of each user (exec plugin, token, certificate) |
| bkt, jira-cli, glab, doctl | their config files | hosts, users, projects; whether a secret is in the file |
| az | `~/.azure/azureProfile.json` | subscriptions and users (never the token cache) |
| ssh | `~/.ssh/config` | host names, addresses, users, jumps; never a key |
| docker | `~/.docker/config.json` | registries and the name of the credential store |
| git | `~/.gitconfig` | your name and e-mail |
| Claude Code | `~/.claude.json`, each known project's `.mcp.json` | MCP servers, global and per project |
| Claude Code | `~/.claude/settings.json`, `<project>/.claude/settings.json` | permissions allow / ask / deny |
| Claude Code | `~/.claude/CLAUDE.md`, `<project>/CLAUDE.md`, `~/.claude/projects/*/memory/*.md` | instructions and memory notes (§5) |

Never mounted: `~/.ssh` keys, `~/.claude/.credentials.json`, Claude transcripts (`*.jsonl`), browser profiles, the
Azure token cache, anything else of your home folder.

## 3. Connections → Found on this machine: "Found on this machine"

Open **Connections → Found on this machine** (`#connections/found`). The findings are grouped (clouds,
Kubernetes, code hosting, trackers, SSH, registries, Claude Code), names only, each with what it would propose.

Warnings:

- **⚠ Admin-looking**: a role, profile, account or context whose *name* looks like admin (`AdministratorAccess`,
  `cluster-admin`, `admin@…`). dop only needs to read: it suggests a read-only one (another profile of the same account
  with `ReadOnlyAccess`, a `view` user, `roles/viewer`). If you propose it anyway, it is proposed with `mintTier: W1`:
  every use needs an approved step. Nothing asks the cloud: the warning is by name only.
- **⚠ Secret in a file**: a token in plain text, e.g. in the `env` of an MCP server in `~/.claude.json`. Default:
  **reference this file and key** (read at use time, never into dop's state). Or **move it to dop's secret store**: you
  paste it into Connections → All sign-ins, then remove it from the file. dop never reads the value into its state itself.
- **⚠ Keychain only**: `gh` (or Docker, jira-cli…) keeps the token in the system keychain, which a container cannot
  reach. Action: **sign in inside dop once** (a connection), or switch the CLI to its own file
  (`gh auth login --insecure-storage`).
- **OAuth**: an MCP server Claude Code signed in to with OAuth (Atlassian, Slack, Linear…): that sign-in stays in Claude
  Code; sign in again in dop.

Tick what you want and **Propose**. Every ticked item becomes a **proposal** of the usual approval path (Inbox → Needs
you, Settings): nothing is in force until a person approves it, and discover never approves anything. Safe items are
ticked by default; admin-looking, keychain-only, Docker-run and federation items are not.

**Scan again** compares with the scan you marked as seen (proposing marks it, or **Mark as seen**): each finding shows
**new** or **changed**, and what is gone is listed. What dop has from a gone item stays until you remove it.

## 4. Credentials by reference (`type: host-config`)

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: aws-prod-read, workspace: acme }
spec:
  type: host-config
  region: eu-central-1
  fromHostConfig: { tool: aws, profile: prod-read, readOnly: true }
```

At use time the host helper runs the CLI's own helper against your read-only config, and nothing else:

| tool | command | the step gets |
|---|---|---|
| aws | `aws configure export-credentials --profile <p> --format process` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` |
| gcloud | `gcloud auth print-access-token [<account>] --configuration <c>` (on a copy of the config folder in memory, removed after) | `CLOUDSDK_AUTH_ACCESS_TOKEN` |
| gh | `gh auth token --hostname <h> [--user <u>]` | `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN` + `GH_HOST`) |
| kubectl | `kubectl config view --minify --flatten --context <c>` | a kubeconfig of that context only |
| file | reads the named keys of `~/.claude.json` or a known project's `.mcp.json` (no other file) | the named env values |

The result is short-lived (the CLI's own expiry, at most an hour; 15 minutes when there is none), lives in memory for
that one step, is added to the redactor, and is never persisted. The usual tiers still decide what a tool may do with
it; an admin-looking profile is proposed with `mintTier: W1`. For an `mcp-http` server a `file` reference is sent as
its `Authorization` header (`AUTHORIZATION`, or its one value as a bearer token).

If your SSO session has expired, the step stops with the CLI's own words ("sign in again on your machine"): run
`aws sso login` (or `gcloud auth login`) on your machine, then retry.

## 5. MCP servers

- **http / sse** → a `ToolServer` of type `mcp-http`. Reads (`get*`, `list*`, `search*`, `read*`, `describe*`) at R,
  every other tool at W1. The old SSE transport is proposed at its Streamable HTTP address (`…/mcp`): check it.
- **stdio** (`npx`, `uvx`, `docker`) → `mcp-stdio`, run in the task's sandbox toolbox container, never in core, with an
  egress allow-list proposal for its hosts (from the package and the URLs in its env). A Docker-run server is proposed
  as its image. `npx`/`uvx` need a toolbox image that has Node or uv.
- **env with secrets** → a `host-config` Credential with `tool: file` (§4), or your own connection.

## 6. Permissions

Claude Code's `Bash(...)` rules become dop permission rules (SPEC §5.10.17), as one proposal on the profile's Policy:
`Bash(kubectl get:*)` → `kubectl get *`. An **allow** becomes allow with `run: once` (a person confirms once per task;
never runs by itself); **ask** and **deny** keep their meaning. Rules with shell operators, a bare `*`, and the other
tools (`Read`, `Edit`, `WebFetch`, `mcp__…`) have no dop equivalent and are only listed.

## 7. Instructions and memory → Knowledge

**Preview the import** turns your `CLAUDE.md` files (one candidate per `##` section) and Claude memory notes (one per
file; `MEMORY.md`, the index, is skipped) into candidate facts:

- each on the node of the knowledge tree its text names (a service first, then a team, a department, the company);
- a secret scan first: anything that looks like a token, a key, a password or second factor, or a private e-mail, is
  **dropped** and listed as "skipped: looks like a secret" (the file and the reason only, never the text);
- the frontmatter `type`: `project` → a fact, `reference` → a fact that links the document, `feedback` and `user` →
  **your preferences**, kept for you only, not workspace facts, unless you move one to a node.

Imported facts land in **Knowledge → To review** (not confirmed), source `laptop memory: <file>`; you confirm or edit
each. An edit is scanned again. Importing again skips what was imported already (by the content hash of each piece).

## 8. A dop on a server or in a cluster: `dop discover --send`

A dop that runs elsewhere (Kubernetes, a server, the hosted one) has no host helper and cannot read your machine. It
should not: your config files stay where they are. Instead the scan runs on your machine and only its names go there.

```sh
dop login https://dop.example.com                 # once: sign this terminal in as you
dop discover --send                               # to the last signed-in dop (or: --send <context|address>)
```

`--send` runs the same scan as `dop discover` (in dop's image with the client build, with only the known config files,
read-only, no network) and makes one POST to that dop as you. Connections → **Found on this machine** there shows the
findings with the same Propose; the page offers the command with a Copy button when no scan is there yet. Without the
`dop` CLI signed in: `dop discover --json > scan.json`, then drop the file on that page (the browser reads only the
file you drop).

What arrives is cleaned again on the server: the groups, kinds and warnings discover knows, bounded sizes, links inside
the dashboard only, the four kinds discover proposes. A finding with anything that looks like a secret value is
dropped whole and named ("dropped claude:mcp:…: a value looks like a secret"), never its value. The scan is yours: it
replaces your last one, others do not see it, it is kept 30 days or until **Forget this scan**. Proposals follow the
usual path: tiers, approvals, nothing in force before a person approves.

Two things need dop on your own machine: credentials by reference (`host-config`, §4) ask your CLI for a short-lived
credential at use time, so on a server they are shown but not ticked ("needs dop on that machine"; store a token in a
connection instead), and the memory import (§7) keeps the text of your notes on your machine.

## API

`GET /api/discover`, `POST /api/discover/seen`, `POST /api/discover/propose {picks: ["Kind/name", …]}`,
`GET /api/discover/memory`, `POST /api/discover/memory/import {items: [{hash, node?, text?}]}`,
`POST /api/discover/upload {scan}` (no host helper only; the JSON of `dop discover --json`, at most 4 MB),
`POST /api/discover/forget`. The view says `source: helper | upload`. The profile's people
and API tokens; MCP tokens and seats never. `DOP_HOST_HELPER`: `unix:///run/dop-host/helper.sock` (compose), or `local`
when core runs on the machine itself (`DOP_HOST_ROOT`, `DOP_HOST_HOME`).
