# Discover: start from what your machine is already signed in to

You already have `gh`, `gcloud`, `aws`, `kubectl`, maybe `bkt`, `jira-cli` or `glab`, and Claude Code with MCP
servers for Jira, Slack or Bitbucket. Discover finds all of that on your machine and offers it to dop as proposals, so
you do not set up every connection by hand.

**The one rule.** dop never stores your passwords, keys, tokens or second factors. Discover *connects*: what it proposes
refers to the sign-in your own CLI already has, and that CLI hands out a short-lived credential when a step needs it.
No secret value is copied into dop's state, shown on a page, written to a log or put into the knowledge store.

## 1. See what would be found ($0)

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
| Claude Code | `~/.claude.json`, each known project's `.mcp.json` (and the `.mcp.json` of the folder `dop discover` runs in) | MCP servers, global and per project; the names of claude.ai connectors it connected once |
| Claude Code | `claude mcp list`, run as you (§5a) | claude.ai connectors, plugin servers and servers of other scopes: name, transport, host |
| Claude Code | `~/.claude/settings.json`, `<project>/.claude/settings.json` | permissions allow / ask / deny |
| Claude Code | `~/.claude/CLAUDE.md`, `<project>/CLAUDE.md`, `~/.claude/projects/*/memory/*.md` | instructions and memory notes (§5) |

Never mounted: `~/.ssh` keys, `~/.claude/.credentials.json`, Claude transcripts (`*.jsonl`), browser profiles, the
Azure token cache, anything else of your home folder.

## 3. Connections → Add: "Suggested from this machine"

Open **Connections → Add → Suggested from this machine** (`#connections/add`). The findings are grouped (clouds,
Kubernetes, code hosting, trackers, SSH, registries, Claude Code), names only, each with what it would propose.

Warnings:

- **⚠ Admin-looking**: a role, profile, account or context whose *name* looks like admin (`AdministratorAccess`,
  `cluster-admin`, `admin@…`). dop only needs to read: it suggests a read-only one (another profile of the same account
  with `ReadOnlyAccess`, a `view` user, `roles/viewer`). If you propose it anyway, it is proposed with `mintTier: W1`:
  every use needs an approved step. Nothing asks the cloud: the warning is by name only.
- **⚠ Secret in a file**: a token in plain text, e.g. in the `env` of an MCP server in `~/.claude.json`. Default:
  **reference this file and key** (read at use time, never into dop's state). Or **move it to dop's secret store**: you
  paste it into Connections → Every sign-in, then remove it from the file. dop never reads the value into its state itself.
- **⚠ Keychain only**: `gh` (or Docker, jira-cli…) keeps the token in the system keychain, which a container cannot
  reach. Action: **sign in inside dop once** (a connection), or switch the CLI to its own file
  (`gh auth login --insecure-storage`).
- **OAuth**: an MCP server Claude Code signed in to with OAuth (Atlassian, Slack, Linear…): that sign-in stays in Claude
  Code; sign in again in dop.
- **claude.ai sign-in**: a claude.ai connector (§5a): its sign-in is held by claude.ai, so dop cannot reuse it; the
  action is dop's own connection of that system.

Tick what you want and **Propose**. Every ticked item becomes a **proposal** of the usual approval path (Inbox → Needs
you, Settings): nothing is in force until a person approves it, and discover never approves anything. Safe items are
ticked by default; admin-looking, keychain-only, Docker-run and federation items are not.

**Propose all (N)**, at the top of the list, proposes every finding that can be proposed in one go, so nothing has to
be ticked one by one. A confirm first says what goes: "N will be proposed: X safe, Y admin-looking (each use waits for
a person), Z skipped", and lists each skipped item with its one action. What each finding becomes:

- **safe**: as when ticked;
- **admin-looking**: proposed with `mintTier: W1`, every use needs an approved step;
- **secret in a file**: the default, **reference this file and key**;
- **skipped**, with why and what to do: keychain-only sign-ins (sign in inside dop once), OAuth MCP sign-ins that stay
  in Claude Code (sign in again in dop), MCP servers that run a Docker image and cloud accounts by federation (check
  them, then tick them), credentials by reference in a scan sent from another machine (they need dop there), and
  findings with nothing to propose whose warning names an action.

It is the same Propose: one request with all the picks, one proposal per resource (permission rules merged into one
Policy proposal), the scan marked as seen. What is in force already or has a proposal waiting is left out, so a second
click proposes nothing. Nothing is approved: the page then says "N proposals wait in Inbox → Needs you" with the
link. **Select all / none** ticks or clears the same set for the whole list, and each group has its own.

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

## 5a. claude.ai connectors

The MCP servers you connect in claude.ai (Settings → Connectors: Slack, Atlassian, Datadog, Google Drive…) are synced
into Claude Code for the account you are signed in with; `claude mcp list` shows them as `claude.ai Slack`,
`claude.ai Atlassian`… They are in no file of yours: their sign-in (OAuth) is held by claude.ai, not on this machine.
Discover therefore asks Claude Code itself:

- dop on your machine (`dop local up --native`, where core is the host helper) and `dop discover` run
  `claude mcp list` **as you**, with a time limit (45 s), at most once in 10 minutes, in an **empty temporary
  folder**: an untrusted folder, so Claude Code starts none of your stdio servers there and reads no project file. Claude
  Code checks each http server it lists (that is its own network traffic, not dop's). `DOP_CLAUDE_MCP_LIST=off` leaves
  it out.
- Kept: the name, the transport, the host of the address (the address itself only when it has no query string), never
  a stdio server's command line (its arguments can hold a value) and never the words after a failure.
- Never read for it: `~/.claude/.credentials.json`, the keychain, transcripts. Claude Code reads its own sign-in, as it
  does when you run it.
- In the host helper container (`up --discover`) there is no Claude Code: the connector names come from
  `~/.claude.json` (`claudeAiMcpEverConnected`, the connectors Claude Code connected once), without their hosts.

Each connector is a **claude.ai connector** item under *Claude Code: claude.ai connectors*: its name, what it is, and
that its sign-in stays in claude.ai (dop cannot reuse it). Nothing is proposed from it; its one action is dop's own
connection of that system, which opens the Connect form for a new sign-in:

| connector | in dop |
|---|---|
| Slack | **Connect Slack in dop**: dop's Slack connection (asks in its channels, replies a person sends) |
| Atlassian (Jira, Confluence) | **Connect Jira in dop**: dop's Jira connection with an Atlassian API token (tickets that match a query) |
| Linear, GitHub, GitLab, Bitbucket, Gitea | that system's connection |
| Datadog, Google Drive, Gmail… | "dop has no … connection yet (not supported yet)"; no action |
| DOP Operator | dop itself (its MCP server, reached from claude.ai): nothing to connect |

The site or workspace is not known from claude.ai, so the form asks for it. **Propose all** lists each connector with an
action as skipped, "its sign-in stays in claude.ai: sign in in dop", with that action; one without an action (not
supported yet) is not listed.

The same list also finds MCP servers no known file holds: a Claude Code **plugin's** servers (`plugin:<plugin>:<name>`,
shown as `<name> (plugin <plugin>)`) and servers of another scope. An http one is proposed like the others (§5, with the
OAuth warning where it signs in with OAuth); a stdio one is listed only (add it as a tool server if agents need it).
A server the files have already is not listed twice.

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
read-only, no network) and makes one POST to that dop as you. Connections → **Add** → **Suggested from this machine** there shows the
findings with the same Propose. Until a scan is sent, a dop on a server has nothing to suggest and Add starts with the
catalogue (no scan block on the page since 2026-12-30; the API, `POST /api/discover/upload`, stays).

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
