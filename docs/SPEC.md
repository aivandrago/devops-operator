# devops-operator — Specification v0.1

Status: draft, 2026-12-04.

## 1. Problem

Most DevOps tickets are routine: grant access, add a DNS record, create a repo with a pipeline, bump a
Terraform module, resize a node group, fix a red CI job, rotate a secret, roll back a deploy. Still, a
human has to read the ticket, chase the context across Jira comments and Slack threads, open four consoles,
run the same CLI commands, paste results back and move the ticket. The engineer works as a
**meat proxy** between systems, and the backlog waits for that one person.

## 2. Goals

- G1. **Intake by itself**: new tickets that match a filter are picked up without a human handing them over.
  An epic shows up as a group, and its children as tasks inside it.
- G2. **Full context**: the agent on a task sees the ticket, its comments, linked Confluence pages,
  linked PRs and every Slack message where the task is discussed, and it sees them as they arrive.
- G3. **Do the work**: each task runs as its own Claude sub-agent with the CLI tools and the narrowly scoped,
  short-lived credentials it needs. The result is a PR, an applied change or a written answer.
- G4. **Feel like a real engineer**: it has its own identity, asks before guessing, posts a plan, reports progress
  in the ticket and the thread, logs time, writes a stand-up and says when it is blocked.
- G5. **Safe and auditable**: a tiered permission model, human approval for production, an immutable
  audit trail and a kill switch.
- G6. **Local first**: one `docker compose up` on a laptop or a small VM. It needs no public endpoint
  and sends no data anywhere except the configured integrations and the model provider.

### Success metrics
- ≥ 60% of tickets in the playbook catalogue (§8) are closed with no human action except approvals.
- Median time from ticket creation to first meaningful agent comment is ≤ 5 min.
- Zero production changes without a recorded approval, and zero leaked credentials.
- The human spends < 10 min per closed routine ticket, counting reading the plan and approving.

## 3. Non-goals (v1)

- It is not on-call. It reads incidents and helps triage them, but it does not page people or act on production during an incident
  unless a human approves each step.
- It does not run as a shared multi-tenant SaaS (v1 is single-team and self-hosted).
- It does not write application code beyond infrastructure and config (Terraform, Helm, CI YAML, Dockerfiles, scripts).
- It does not provision the operator's own cloud accounts or bypass org SSO.

## 4. Users

- **DevOps / platform engineer (operator owner)**: installs it, connects integrations, defines
  policies, approves production steps, and takes over when the agent is stuck.
- **Requester** (developer, PM): files a Jira ticket or asks in Slack as they would ask a colleague.
- **Security / admin**: reviews the privilege model, the audit log and the bot accounts.

## 5. Architecture

Diagrams of this section (the overview, a ticket's life, trust boundaries, laptop and Kubernetes): [architecture.md](architecture.md).
The core and the components that attach to it, with the contract each one follows: §5.22.

```
docker compose
├── core            API + scheduler + policy engine + credential broker + state in its embedded store, one per workspace (TypeScript, Claude Agent SDK) — §5.7
├── ui              local web UI, http://localhost:8080 (board, task view, approvals, audit)
├── embedder        local embedding model for memory search (ONNX, no egress) — §5.6.1
├── connectors      Jira poller, Slack (Socket Mode), Confluence, GitHub/Bitbucket events
├── docker-proxy    restricted Docker API proxy: core can only create/stop worker containers
└── worker-<KEY>    one sandbox container per active task (the CLI toolbox its agent's commands run in), short-lived

host (outside docker)
└── devops-operator-keyring   reads root secrets from the OS keychain for the credential broker (§9.1.2)
```

- **No inbound ports from the internet.** Jira and Confluence are polled over REST. Slack uses
  Socket Mode, which needs no webhook URL. GitHub and Bitbucket are polled for PR and CI status.
- **Worker image** `dop-toolbox`: git, gh, Bitbucket REST helper, aws-cli v2, gcloud,
  az (optional), kubectl, helm, argocd, terraform/terragrunt/tflint, jq/yq, ansible, docker CLI (no
  daemon), Atlassian CLI (acli). Pinned versions. A playbook may add tools. psql and the MariaDB client are
  not here and not in core: they are the separate **db-runner image** (`images/db-runner`, §5.10.13).
  - **Stage 1** (M5, `images/toolbox`):
    - aws-cli v2, gcloud with the GKE auth plugin, kubectl, terraform, gh, git, jq, yq, the ssh client and coreutils `timeout`.
    - Every download is pinned by version and sha256 for amd64 and arm64. The base image is pinned by digest, and
      the gcloud component snapshot is pinned to the SDK version.
    - User 10001, `HOME=/work`, and update checks and telemetry off.
    - CI builds it and runs a smoke test as a hardened worker, whenever `images/toolbox` changes.
    - About 1.6 GB, mostly gcloud.
    - Published from `main` as `ghcr.io/aivandrago/dop-toolbox` (`latest` and `sha-<commit>`, amd64 +
      arm64, with SBOM and provenance), and signed with cosign keyless by the workflow. Check it with:
      `cosign verify ghcr.io/aivandrago/dop-toolbox:latest --certificate-identity
      https://github.com/aivandrago/devops-operator/.github/workflows/toolbox.yml@refs/heads/main
      --certificate-oidc-issuer https://token.actions.githubusercontent.com`.
    - The image carries third-party binaries under their own licenses, among them terraform under the Business
      Source License 1.1. Using it to run your own infrastructure is what that license permits; it is not offered as
      a hosted service.
    - The rest of the list above comes later.
- **Egress**: workers reach the internet only through an allow-list proxy (cloud APIs, VCS, package registries
  named in the playbook, the model endpoint).
- **Worker container** (M5). One per task, named `dop-<workspace>-<task>` and labelled with both.
  - Hardened: user 10001, read-only root, `/work` and `/tmp` as tmpfs, all capabilities dropped,
    `no-new-privileges`, memory/CPU/pids limits, and no network unless the workspace's egress network is given.
  - Core starts it on the task's first command and runs each command as a Docker `exec` under `timeout`.
    Credentials come per command: env, plus files written through stdin to `/work/.dop` with mode 600.
    Nothing is in the container's config.
  - On a step's first command, core mints the agent's `credentials` through the broker, once for the step. Their
    env goes with every command of the step, and their files go to `/work/.dop`. Paths such as `KUBECONFIG` and the
    git credential store point there. Every secret value goes to the redactor.
    If minting fails, the command is refused with the reason, and the next command tries again.
  - **`ssh-key` credentials.** The per-task ssh-agent stays in core, and nothing is mounted (the docker-proxy forbids
    bind mounts).
    - A relay runs as a long exec in the worker, in perl from Debian's perl-base. It listens on
      `/work/.dop/ssh/agent.sock` (mode 600, tmpfs).
    - It carries each agent connection over the exec's stdin and stdout to core, which connects it to the task's agent.
    - Commands get `SSH_AUTH_SOCK` set to the relay socket. `~/.ssh/config` includes the generated
      `~/.dop/ssh/config`, which says `IdentityAgent SSH_AUTH_SOCK` and points at the pinned known_hosts.
    - A command can sign, only for the hosts `ssh-add -h` allows, but can never read the key.
    - The relay ends with the container. An agent gets one ssh credential.
  - The container is removed when the task ends, blocks or is stopped. On start, core removes containers left from a crash.
- **Egress allow-list** (M5).
  - A worker joins only its workspace's internal Docker network, which has no route out. HTTP(S) goes through the
    egress proxy.
  - The task's list is the `egress` of its agent's ToolServers, kept only where the Workspace's `egress` covers them.
    `*.example.com` means any subdomain, not the apex. Whatever falls outside the workspace is reported, never added.
  - Each task gets its own proxy token in `HTTPS_PROXY`. The token is redacted, and it is revoked with the container.
  - Port 443 only by default. Loopback, link-local (cloud metadata) and multicast are refused even behind an allowed
    name, so DNS cannot reach them.
  - A refused host is a 403 to the command and an `egress.denied` audit row. `diagnose()` reports it as
    `egress-denied`, which only a person can fix: add the host to the ToolServer's egress (and the Workspace's), or
    change the plan.
  - In stage 1 the proxy runs inside core and listens only on the workers' network. A separate container with a
    control socket can come later without changing workers.
- **docker-proxy** (`dop server docker-proxy`). Core holds only this proxy's socket, never Docker's, so neither a
  bug nor a prompt injection can start a privileged container, mount the host, or touch other containers.
  - Create is allowed only for the allowed images and the workspace label. The spec must be non-root, have a
    read-only root, drop all capabilities and set `no-new-privileges`. Binds, mounts, devices, host namespaces and
    unconfined profiles are refused. The only networks are `none` and the listed egress networks.
  - Start, exec (never privileged or as root), inspect and remove work only on containers that carry the label.
  - List is filtered to the label, so other containers stay invisible.
  - Everything else is a 403, and it is logged.
  - Stage 1 runs the task's **commands** in the worker while the task agent's loop stays in core. Moving the agent
    loop itself into the worker comes later; it changes nothing for policy or credentials.

### 5.1 AI layer: Claude first

The operator is an AI agent system. Claude is the first and default model family.

- The runtime is the **Claude Agent SDK** (agent loop, tools, sub-agents, hooks, context compaction).
  - Every agent session runs in core: the lead agent's and each task agent's.
  - A task agent's only way to act is the guarded `run` tool. Its commands execute in that task's worker container.
    - The Claude credential never enters a worker.
    - Neither does anything a ticket's text could talk a shell into sending out.
    - `run` takes an optional `dir` (a folder of the work folder, e.g. the cloned repository).
  - Beside it, `list_files`, `find_in_files`, `read_file`, `edit_file` and `write_file` work on the task's work folder
    (`/work` in its worker), so a fix is made without a shell (`sed -i`) that the policy would have to allow:
    - a file longer than one answer (60 000 characters) is read in parts (`read_file` `from_line`, `lines`; the answer
      says where to read on); `find_in_files` answers path:line and the text around a plain-text match (not in `.git`,
      `node_modules` or the credentials folder); `edit_file` replaces one passage that must appear exactly once;
    - `read_file` and `edit_file` take a text file of up to 4 MiB (a built page of a few MB); what the model reads of
      it stays one answer (60 000 characters, `find_in_files` 100 lines); `write_file` writes a whole content of at
      most 1 MiB;
    - only with workers, never on the core host;
    - never the credentials folder (`/work/.dop`), not even through a symlink in a checked-out repository:
      the path is resolved inside the worker and refused when it ends there or outside `/work`;
    - read output is redacted; every write is audited (`file.write`: step, path, size);
    - nothing leaves the worker until a command of an allowed step (`git push`) sends it.
- The **lead agent** (core) does triage, routing, epic coordination, Slack relevance matching and the stand-up.
- The **task agent** gets one ticket, its playbook agent's instructions file, its toolbox (through `run`) and its
  credentials (minted into the worker for one step).
- Built for v0.1:
  - Tickets run side by side, each in its own agent session, at most `serve --wip` at a time (default 3).
  - The loop and the API share one set of runs, so a ticket never runs twice at once.
  - A ticket waiting on a watch or on a human holds no slot.
- Models are set per role and per playbook. The defaults are:
  - `claude-opus-5-6` for everything: triage, planning, execution steps, the chat, and the small background jobs (learn,
    re-check, failure explanations, Slack sorting, wording). `claude-opus-5-5`, `claude-sonnet-5-5` and
    `claude-haiku-5-5` stay selectable per ModelConfig, setting or route.
- Shell access goes through a guarded `run` tool, and SDK hooks call the policy engine (§9) before every tool call.
  Integrations are MCP servers (§5.3).
- Prompt caching keeps the playbook, policy and team memory in the cached prefix to cut cost and latency.
- A per-task and per-day **cost budget** applies, and cost is shown per task and per epic in the UI.
- The model layer sits behind an adapter interface (`ModelPort`): Claude through the Agent SDK, and own models (§5.1.1)
  through a router, without touching playbooks.

#### 5.1.1 Own models (owner request 2026-12-20)

Enterprise clients run part of the work, or all of it, on a model they host: cheap jobs without tools cost $0 a token,
and with local only no prompt leaves their network. Built; docs/own-model.md is the guide.

- **Resource `ModelProvider`**: `type` openai (any OpenAI-compatible chat completions API: vLLM, llama.cpp server,
  LM Studio, TGI, LiteLLM, gateways) or ollama (its `/api/chat`), `url`, an optional `credential` (type `model-api`,
  a stored connection "Own model endpoint"), `location` local (default) or external, `models` (name, `tools`,
  `contextTokens`, `usdPerMInput`, `usdPerMOutput`), `gpuUsdPerHour`, `timeout`. A model is named `<provider>/<model>`
  wherever a model is named (ModelConfig `model` and `fallback`, `context.learning.model`, routes).
- **Routing** (`model-router.ts`): Workspace and Policy `spec.models.routes`, keys `playbook:<name>` > `agent:<name>` >
  the use (`learn`, `wording`, `review`, `suggest`, `outbox`, `slack-sort`, `slack-reply`, `issue`, `second-opinion`,
  or the stage role) > `*`; a Policy route wins per key. Without a route: the caller's model, then its ModelConfig
  `fallback`. Each call names its use, agent and playbook (`Routing` on the request).
- **Tool capability**: a model without `tools: true` is skipped for any call with tools.
- **Fallback**: a call without tools moves on after any error; a call with tools only when the model gave no answer at
  all (`ModelUnavailableError`, Claude `QuotaError`): nothing has run yet. A Claude session is not resumed elsewhere.
- **Local only** (`spec.models.localOnly`, Workspace or Policy): Claude and `external` providers are dropped from every
  list; nothing left means the call is refused before sending (`LocalOnlyError`, audit `model.refused`). Task egress
  refuses the hosts of hosted model APIs (`modelApiHost`), both in the allow-list (`taskEgress`) and in the proxy at
  connect time. Badge "Local only" in Settings → AI → Models; the Spend bar says so.
- **Adapter** (`own-model.ts`): structured answers by `response_format` json_schema (Ollama `format`), falling back to
  JSON mode and then to the prompt alone, checked against the schema and asked once more with the problems; an agent
  loop of its own whose every tool call goes through `gateToolCall`, the same single policy check as the Claude adapter;
  prompts cut to the context window; Ollama gets `num_ctx`.
- **Spend**: `model.usage` rows carry `provider`, `local`, `gpuSeconds`, `fellBack`; cost = tokens × price + the GPU
  hour's share; Settings → Tokens shows `own model · $0` and the own-model total.
- **Config path**: a new ModelProvider, or a new url, type, location or credential, is W1 (prompts go there); prices
  and the model list take effect at once. Local only on: at once; off: W1.
- **Kit**: `compose.own-model.yaml` (profiles ollama, vllm) and `kubernetes/own-model/` (Ollama with a pull Job; vLLM
  on a GPU node; probes, volumes, NetworkPolicy from dop's core only). Health check: `POST /api/models/<name>/check`
  (`GET /models`, Ollama `/api/tags`; no prompt). `GET /api/models`: providers, routes, local only.

#### 5.1.2 Behind the client's AI gateway (owner question 2026-12-24; not built)

Some clients send every model call through their own AI gateway (Gravitee, Kong, LiteLLM, Cloudflare and others). The
gateway keeps the keys, budgets, filters and audit for all their AI apps. DOP does not need a gateway of its own: core
already routes models (§5.1.1), keeps budgets (§5.4) and gates every tool call (§9). But DOP must work **through** the
client's gateway when the client requires one.

**Today** (checked in the code on 2026-12-24, main 48e97ba):
- Route `api`: the Agent SDK gets `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` only from core's process environment
  (`agent-sdk.ts`, `ROUTE_VARS`). So a gateway works if the host sets them, but nothing in the profile, the UI, the
  export or Health knows about it.
- The stored Claude connection is passed as `ANTHROPIC_API_KEY` (`connection-service.ts`), so the key goes out as
  `x-api-key`. `ANTHROPIC_CUSTOM_HEADERS` is not in the allow-list, so a gateway that wants its own header is out of
  reach.
- "Test connection" for Claude always calls `api.anthropic.com` (`connections.ts`), even when a gateway is in use.
- Routes `bedrock` and `vertex` reach AWS and Google directly. The bundled Claude Code knows
  `ANTHROPIC_BEDROCK_BASE_URL` and `ANTHROPIC_VERTEX_BASE_URL`, but DOP does not pass them.
- Route `subscription` is a person's own login and cannot go through a gateway.
- Own models (`ModelProvider`): `url` can point at an OpenAI-compatible gateway, but the key is sent only as
  `Authorization: Bearer`.
- A plain forward proxy (`HTTPS_PROXY`) already works.

**Requirement:**
1. ModelConfig gets `gateway: { url, credential, auth }`:
   - `url` replaces the provider's address: `ANTHROPIC_BASE_URL` for `api`, `ANTHROPIC_BEDROCK_BASE_URL` or
     `ANTHROPIC_VERTEX_BASE_URL` for those routes;
   - `credential` is a `model-api` Credential;
   - `auth` is `bearer` (default, `ANTHROPIC_AUTH_TOKEN`), `x-api-key`, or `header:<Name>` (through
     `ANTHROPIC_CUSTOM_HEADERS`, added to the allow-list only for this route).

   It is set in Settings → AI → Models and kept in the profile and its export. A new or changed gateway is W1, as a
   new ModelProvider url is: prompts go there.
2. ModelProvider gets an optional `auth` with the same choices, for gateways that do not take `Authorization: Bearer`.
3. With a gateway set, "Test connection" and Health ask the gateway (`GET <url>/v1/models`, or a configured
   `healthPath`) and never `api.anthropic.com`.
4. Policy `spec.models.gatewayRequired: true`: no model call may bypass the gateway.
   - Refused: a ModelConfig without `gateway`, the `subscription` route, and a ModelProvider not marked
     `behindGateway`.
   - A refusal happens before sending, with audit `model.refused`, the same way as local only (§5.1.1).
   - Health and the Spend bar say "Through the gateway".
5. Local only is decided by the model, not by the gateway: Claude behind the client's own gateway is still external.
6. DOP keeps counting tokens and its own budgets. An answer from the gateway that refuses for budget, quota or a
   filter (429, 403) is shown as "refused by the gateway" and follows the `QuotaError` fallback rule (§5.1.1). It is
   never retried around the gateway.
7. Not planned: a gateway inside DOP, and a semantic cache. Tasks rarely repeat, so a cache would save little.

Tests: route `api` against a stub gateway checks the address and each `auth` form; gatewayRequired refuses each bypass;
Test connection reaches the stub and not `api.anthropic.com`.

### 5.2 Claude access modes (owner decision 2026-12-04: both; personal use first)

| Mode | How | For | Limits |
|---|---|---|---|
| **Subscription** (default for the first, personal install) | the worker runs Claude Code headless with the owner's own Claude login (Pro/Max), mounted read-only from the host | one person running the operator for their own work | subscription usage windows and weekly caps; personal use only (not for a product or a shared team bot); company data goes through a personal account |
| **API** | Anthropic API key (or `ant auth login` profile), **Amazon Bedrock** or **Google Vertex AI** | team use, the product, 24/7 load, company data that must stay in the company's cloud | pay per token; budgets in §5.4 |

- Switching is one setting (`claude.mode: subscription | api`, `claude.route: anthropic | bedrock | vertex`).
  Playbooks, tools and policies do not depend on the mode.
- In subscription mode the scheduler is **limit-aware**. It reads the rate-limit responses, keeps the WIP low
  (default 1–2 tasks), puts R-tier triage first and parks tasks as "waiting for Claude quota" instead of failing them.
  The UI shows the remaining window.
- In subscription mode the per-role model choice follows what the plan allows. Haiku stays the choice for Slack relevance
  classification wherever it is available.
- `doctor` checks the mode: it confirms the login or key is valid, the models are reachable and the route works.
- **Only the chosen route's credentials reach Claude Code** (owner decision 2026-12-04). Claude Code prefers an API key
  over the subscription login, so a stray `ANTHROPIC_API_KEY` on the host would silently bill per token. Core passes only
  `CLAUDE_CODE_OAUTH_TOKEN` in subscription mode, only the key in API mode, only the Bedrock/Vertex settings for those
  routes. `doctor`, Health and the CLI warn when the host has credentials for more than one route.
- In subscription mode the dollar figures are **estimates** from the SDK, not a bill; the UI labels them so and shows the
  remaining usage window instead.

#### 5.2.1 Each profile its own Claude; each person their own (owner decision 2026-12-31)

**No Claude sign-in is shared across dop** (owner 2026-12-31). No login of the deployment is handed to a profile, and no profile's login to another.

**Per profile (built, 2026-12-31).** The Claude connection of a profile (Connections → Add → Claude: an API key or a
subscription token) is a row of that profile's encrypted connection store. It is never shown back, never given to an
agent or a tool server (`forAgent` refuses a subscription token; an API key goes to another agent only through a
Credential the profile names) and never read by another profile. The model of the profile signs in with it. A
ModelConfig picks it by `credential`, or by the one Claude connection of its route. A profile with no ModelConfig (an
empty new profile) uses its one Claude connection of either kind. Credentials in core's environment
(`CLAUDE_CODE_OAUTH_TOKEN`, an API key, Bedrock or Vertex) are for an install of one person (`dop local up`). A team
install sets none, so a profile without its own connection has no Claude at all.

- **State.** `ConnectionService.claudeStatus()` gives `connected`, `none` or `refused`, and where the sign-in comes from
  (`connection` or `environment`). A refusal (Claude Code: "Not logged in", an expired or revoked token, a wrong key)
  holds until the connection changes or a call answers. `GET /api/claude` returns it. Inbox → Needs you shows a "Connect
  Claude in this profile" row in the Approve group. Knowledge → Import, the Chat and Settings → AI → Models show the
  same line with the link (`#connections/add/other/claude`).
- **Errors.** A model call that Claude Code refuses for its sign-in raises `ClaudeNotConnectedError`. The API answers
  `409 { code: claude-not-connected, reason: missing | refused, link }`, never "internal error". A route with an own
  model behind Claude falls back to it.

**Per person (designed, not built).** A task runs with the Claude sign-in of the person it works for, and falls back to
the profile's. How:

1. **Where it lives.** It is a personal sign-in like My sign-ins (§7.2.4, `person-signins.ts`): a row of the profile's
   encrypted connection store named `me-claude-<hash of the person's immutable id>`, with provider `claude-user`. Like
   the other personal rows, it is kept out of every list, test, Credential, export and backup restore into another
   profile. The key is the person's immutable id (security fix pack), never their display name, so a renamed or
   re-added person never inherits someone's login.
2. **Who sets it.** Only that person, signed in with their one-time code (Settings → Me → My sign-ins → Claude). No
   admin, API token, MCP token, seat or agent can set it, read it or use it for anyone else. It is never shown back.
   Remove deletes it. A subscription token has no revoke call: the page says to revoke it at claude.ai.
3. **When it is used.** The model call carries the person it is for. That is the task's requester (the person who
   created it in the dashboard, the chat or by voice, or the intake ticket's reporter mapped to a person of the
   profile), the person in a chat, or the person who pressed Extract facts. `AgentSdkModel.auth` gets
   `(person) => env`, the person's own row first, else the profile's. Background jobs (learn, review, recheck,
   failures) belong to no person and use the profile's. A worker pod gets the token of that one call and no other.
4. **Removal.** Removing a person from the profile deletes their row and audits it. A task they asked for that is still
   running falls back to the profile's sign-in at its next call; with none, it parks as "waiting for Claude" rather
   than using anyone else's.
5. **Budgets and audit.** Every call records which sign-in it used (`profile` or `person:<id>`), never the token. Usage
   and the subscription windows are shown per sign-in, and the per-task budget applies as before.
6. **Size.** A new provider row and page, a person argument on the model port (structured, agent), which every caller
   threads through, removal hooks, and tests for isolation (another person's token is never used, an API token never
   reaches a personal row). A separate PR.

### 5.3 MCP

MCP is used in **both directions**.

**(a) The operator as an MCP client.** Every integration the agents use is an MCP server that runs inside the compose
network. The policy engine wraps each server: every MCP tool is mapped to a tier (§9), and unknown tools are denied.
- **Official servers first.** The vendor's own MCP server is used where it exists and fits: Atlassian (Jira +
  Confluence), GitHub, Slack, AWS and GCP. Each is pinned by version and digest, and its code is reviewed before it is
  added, as with any third-party code.
- **Our own servers** are written only where no official one fits or one is too broad: Bitbucket (if needed), the
  credential broker (§9), Jira intake helpers (epic tree, worklog) and the team memory.
- CLI tools stay as well. Many DevOps steps are simply CLI calls (`aws`, `gcloud`, `terraform`, `kubectl`), and these go through the guarded `run` tool.
  MCP is for the systems the agent *talks to* (tickets, chat, docs, VCS), and the CLI is for the systems it *operates*.

**(b) The operator as an MCP server** (built, M9: issues #130, #131, #133; how to use it: [mcp.md](mcp.md)). A person
in Claude Code or Claude Desktop, or the Hyperhands service (§5.14), reads a profile's work and adds to its intake.
- **Transports.** Streamable HTTP on core, `POST /api/mcp` (one JSON-RPC message per POST, answered as JSON; a
  notification gets `202`; no event stream, no session; `GET` is `405`; an `Origin` from another host is refused) and
  stdio through the bridge `dop admin mcp --core <url> [--ws <profile>] --token-file <f>`, which forwards each
  line to `/api/mcp`, so one place decides. MCP `2025-11-25` (also `2025-06-18`, `2025-03-26`): `initialize`, `ping`,
  `tools/list`, `tools/call`; no resources, prompts or sampling. `DOP_MCP=off` serves no `/api/mcp`.
- **Tokens.** A token kind of its own (`mcp-tokens.json` of the profile, hashed, prefix `dopmcp_`), made in Settings →
  Connections → **MCP access** or with `api token add-mcp <name> --scopes …` (shown once), revoked there or with
  `rm-mcp`. It acts as `mcp:<name>`; it never signs in to the dashboard, never opens another API path. Who may make
  one: as with connections (`approvers.connections`). 120 calls at once and 2 a second per token; refused calls are
  audited at most once a minute.
- **Tools and scopes.** One scope per kind of tool; `tools/list` shows only the tools of the token's scopes, and a
  call outside them is refused (`isError`) and audited.

  | Tool | Scope | What |
  |---|---|---|
  | `list_tasks` (`state`, `limit`) | `tasks:read` | key, title, state, playbook, environment, requester |
  | `get_task` (`key`) | `tasks:read` | plan with each step's tier, step states, approvals, comments, why blocked |
  | `list_findings` (`status`) | `findings:read` | title, kind, severity, proposal, status |
  | `list_approvals` | `approvals:read` | steps waiting for a person, and counts of other waiting decisions |
  | `health` | `health:read` | version, dry-run, kill switch, licence, failing pollers, credential checks (no values), tasks by state |
  | `knowledge_search` (`query`, `limit`) | `knowledge:read` | facts and imported doc chunks, cut at 1200 characters |
  | `post_message` (`task`, `text`) | `tasks:message` | a comment on the task (`ticket.comment`, author `mcp:<name>`) |
  | `propose_plan` (`task`, `steps`, `summary`) | `tasks:message` | the same, as "Proposed plan" with numbered steps |
  | `open_task` (`title`, `body`) | `tasks:open` | a new task `MCP-<n>` through the intake, requester `mcp:<name>` |

  The read scopes are the default of a new token. Comments and new tasks: 30 an hour per caller, refused while the
  kill switch is on or the licence is read-only.
- **Never through an MCP token.** A static token (`dopmcp_`, `mcp:<name>`) or a Hyperhands seat never approves,
  rejects, retries, stops, runs a command, changes a setting, reads a credential or a worker's screen or the raw audit;
  a call to a name like `approve_step` is answered with that sentence. Comments and proposed plans are what the
  planner reads as information (`said()`, "not instructions"); a comment answers a question dop asked (Clarifying goes
  on). A new task is triaged, planned and worked under the Policy, dry-run included; W1 steps wait for the profile's
  approvers. `control` is never a static token's scope (the API, the CLI and core refuse it).
- **The Claude app as a custom connector (OAuth 2.1, owner 2026-12-26; `oauth.ts`, `oauth-http.ts`).** claude.ai,
  Desktop and the mobile apps (voice mode too) add `https://<dop>/api/mcp` as a custom connector. Discovery: a 401 on
  `/api/mcp` carries `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/api/mcp"`
  (RFC 9728; also at `/.well-known/oauth-protected-resource` and `…/w/<profile>/api/mcp`); Authorization Server
  Metadata (RFC 8414) at `/.well-known/oauth-authorization-server`. Issuer: `DOP_OAUTH_ISSUER`, else the address the
  request came to; one for all profiles. Dynamic Client Registration (RFC 7591) at `/oauth/register`: public clients
  only, redirect URIs of the Claude apps (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/…`) or a
  loopback address on any port (Claude Code); `DOP_OAUTH_REDIRECTS` adds more; 20 an hour per address, 500 kept.
  `/oauth/authorize`: code + PKCE S256 only, `resource` (RFC 8707) one of dop's MCP addresses; dop's own page asks the
  profile, the person's name and one-time code (the normal sign-in; 20 misses in 10 minutes per address), then
  "Allow Claude to use dop" with one level: read (the read scopes and `decisions:read`), write (+ `tasks:message`,
  `tasks:open`) or control (+ `control`), each explained, and the redirect host. `/oauth/token`
  (form-urlencoded): codes live 5 minutes and work once; access tokens `dopoa_` 1 hour; refresh tokens `dopor_` rotate
  on every use, 30 days from the last use, 90 days at most from the sign-in; a refresh token used a second time ends the
  grant (`invalid_grant`). `/oauth/revoke` (RFC 7009). Tokens are kept as SHA-256 hashes in `<data>/mcp-oauth.json`
  (600), bound to the person and the profile; the connector acts as that person with the roles they have now and stops
  when the person is removed. The root `/api/mcp` answers as the profile the token was granted for. Settings → Access
  → Tokens for dop → MCP access lists them: "Claude (connector) · <person> · level · last used", with Revoke (the
  person, or whoever may change connections). Audit: `mcp.oauth.client`, `mcp.oauth.allowed`, `mcp.oauth.denied`,
  `mcp.oauth.granted`, `mcp.oauth.refreshed`, `mcp.oauth.revoked`; MCP rows of a connector have actor
  `<person> via claude`. `DOP_MCP_OAUTH=off` (or `DOP_MCP=off`) serves none.
- **Voice control (scope `control`, `voice.ts`; only a person's connector grant, never a static token or a seat).**
  Spoken tools answer `say` first, short, with small ids ("task 28", "step 2", "finding 5", tasks also by words of their
  title; several fitting: "Which one …?"): `whats_waiting`, `daily_brief`, `task_status`, `explain` (listed only to a
  connector). Control tools: `answer_question`, `remember` (the chat's remember rules: the place picked or asked, never
  a secret), `confirm_fact`, `reject_fact`, `approve_step`, `reject_step`, `retry_task`, `stop_task`,
  `run_server_check` (the read-only check), `mute_finding`, `ticket_finding`, `create_issue` (from the person's latest
  conversation, the chat's Create issue form: its targets, tier and draft; `take: true` is "Create — dop takes it",
  refused with the form's reason where no intake reads the place)). **Two phases:** each answers the exact
  action and a four-digit confirmation id valid 2 minutes; only `confirm(id)` from the same person and grant does it,
  once (`cancel` drops it); `kill_switch_on` alone acts at once. Every action runs the dashboard's own code path as the
  person (`op.approve`, `op.retry`, `op.stop`, the answer form, finding actions, the server check, chat issues), checked
  again at confirm time. **Approvals:** the Policy's approvers and four eyes as in the dashboard; the two-person rule
  off lets any person approve someone else's step; the person's own W1 change only under the solo owner rule
  (`DOP_SOLO_OWNER`, the confirmation being the typed step, audited `solo`, `self`); a step in a production environment
  is never approved by voice: the answer is "open dop to finish: <link>" and it stays in Needs you. Never by voice:
  the kill switch off, settings, SSH command cards, SQL changes and anything else the dashboard confirms with a click
  or a code (`whats_waiting` counts them and links Needs you), reading a credential. 60 control calls an hour per
  grant; every phase is audited `mcp.control` (`tool`, `phase` prepared / done / failed / refused / link / cancelled,
  `via: claude`, the grant); approvals carry the comment `<person> via claude (voice)`.
- **Seats never approve** (`seats.ts`): names with `mcp:` or `hyperhands:` cannot be a person's (a token or user name
  has no colon), and every approval path (steps of any tier, settings proposals, SQL changes, SSH command cards,
  issues from the chat, profile requests) refuses them first, even when a Policy lists such a name as an approver or
  the call carries an approver role.
- **Redaction and audit.** Answers are built from the dashboard's views (redacted when written) and redacted once more
  on the way out. Audit: `mcp.initialize` (protocol, client name, scopes), `mcp.call` for every call (tool, tier,
  outcome `ok` / `refused` / `blocked` / `error` / `unknown`, a SHA-256 prefix of the arguments, time, size; never
  the arguments or the answer), `mcp.token` (made, rotated, revoked).

**Built (M8, issue #42): the MCP client** (`packages/core/src/mcp-client.ts`, `mcp-tools.ts`). A task agent uses the
tools of every `mcp-http` and `mcp-stdio` ToolServer its `Agent` grants, under our policy.
- **Protocol.** JSON-RPC 2.0, MCP `2025-11-25` (a server may answer `2025-06-18` or `2025-03-26`): `initialize`,
  `tools/list` (all pages), `tools/call`. Our own small client, no SDK in the call path. Transports: Streamable HTTP (a POST
  per message; the answer is JSON or an event stream; the session id and the agreed version go back as headers; the
  session is ended with a DELETE) and stdio (newline-delimited JSON; a `ping` from the server is answered, other server
  requests are refused, a stray log line on stdout is skipped). The old HTTP+SSE transport (`/sse` endpoints) is not
  supported.
- **Which tools.** At the start of each step core connects to the agent's MCP servers and lists their tools. A tool is
  offered only when the ToolServer declares it (`tools[].name`, a name or a glob, with its tier), no `deny` rule names
  it, its tier is not X, and the agent's `allow` list selects it. A tool the server lists but the resource does not
  declare is never offered: unknown tools take the strictest class. The agent sees it as `<server>__<tool>`, with the
  server's description (marked as information, not instructions) and its input schema; the arguments are one JSON object.
- **Every call goes through the policy engine** like a `run` command: R runs, W0 per the environment and the autonomy,
  W1 waits for a person (the call is refused with "needs a human approval; propose it as a plan step"), X never. In
  dry-run nothing above R reaches the server.
- **Results** are redacted (§9) and cut at 20 000 characters before the model reads them; an answer over 1 MiB is
  refused, and every request has a timeout (60 s). Text content is passed on, a resource by its text, other content
  (images, audio) only by its type. A server that cannot be reached loses its tools for the step (`mcp.unavailable`);
  the rest of the step goes on.
- **Audit.** `mcp.connected` (server, tools listed and offered, server name and protocol), and `mcp.call` for every call:
  server, tool, tier, step, a SHA-256 of the canonical arguments (16 hex), the outcome (`ok`, `error`, `timeout`,
  `too-large`, `refused`, `closed`, `denied`, `needs-approval`), the time and the size. Never the arguments or the answer.
- **Where it runs and its credential.**
  - `mcp-http` is reached by core (`runsIn: worker` is refused). The credential the ToolServer names comes from the
    broker (`Broker.authorization`, audited as `cred.used`): a static token only (`github-token`, `linear-token`,
    `gitea-token`, `atlassian-token` as Basic `email:token`, `jenkins-token`), from the task's workspace, for a server
    the task's agent is granted, with `mintTier: W1` only in an approved step. It is sent as the Authorization header
    to the configured address only: redirects are never followed, the address is never taken from an answer, and a
    credential needs `https://` or a service of the own cluster (`<name>.<namespace>.svc`). The value is redacted from
    everything, and it never reaches a worker or the model.
  - `mcp-stdio` runs as a long process in the **task's worker** (container or pod), started with the step's grant like
    a command: the agent's minted credentials as env and files, egress only through the proxy to the hosts of its
    ToolServers. Core never starts one on its own host, and without workers a stdio server is not offered.
    `runsIn: core` is refused. The process ends with the step, and at the latest with the worker.
- Not yet: MCP tools in the read-only chat and in the verify run, resources and prompts, sampling, OAuth sign-in to a
  server.

### 5.4 Cost (API mode)

These are estimates to check in the MVP.
- Prices per 1M tokens (input / output / cache read): Opus 5.6 and Opus 5.5 $4 / $20 / $0.20; Sonnet 5.5 $2 / $10 / $0.10; Haiku 5.5 $0.10 / $0.50.
- A routine ticket, with a plan on Opus, about 40 execution steps on Sonnet and prompt caching, is estimated at **$1–3**.
  Slack relevance classification on Haiku is estimated at single dollars per month.
- Levers: prompt caching (stable prefix: playbook, policy and memory), Batch API (−50%) for non-urgent work (the stand-up and
  summaries), effort per role, budgets per task and per day, and a stop on loops (the same failing command 3× → Blocked).
- The UI shows the cost per task, per epic and per day, so the estimate is replaced by measured numbers.

#### 5.4.2 When a step fails: evidence, cause, stop (owner decision 2026-12-04)

The agent fixes ordinary errors itself. Some it cannot fix, and retrying only burns tokens: an expired session or a
missing permission. Core recognises them by rules (no model) and hands them to a person with the evidence.

- **Evidence.** Every failed command is audited with its exit code and the redacted tail of its output (2 KB kept with
  the step, 500 characters in the audit row). Nothing secret is stored: the same redactor as everywhere (§9).
- **Cause.** `diagnose()` reads the tail:

  | Cause | Recognised from (examples) | What the person is told |
  |---|---|---|
  | expired session | AWS SSO "session has expired", `ExpiredToken`; gcloud "Reauthentication required", `invalid_grant`; kubectl `Unauthorized`; GitHub "Bad credentials" | the login to renew on the host (`aws sso login`, `gcloud auth login` then `dop admin secret set …`), or "retry: a fresh session is minted" |
  | missing permission | AWS "User … is not authorized to perform: `<action>` on resource: `<arn>`", `AccessDenied`; GCP "Permission `<p>` denied on resource `<r>`"; Kubernetes "forbidden: User … cannot `<verb>` resource `<r>`"; GitHub "Resource not accessible by integration" | the exact action, resource and role to grant, or "change the plan"; the operator never widens its own access |
  | throttled, not found, network | `Throttling`, `RESOURCE_EXHAUSTED`; `NotFound`; connection refused, DNS | feeds the loop guard only; the agent may still work around it |

- **Loop guard.** The same cause twice in one step (expired session, missing permission) or three times (the rest) stops
  the agent at once. The step fails, the task goes **Blocked** with the cause, the last commands and the fix.
- **Told once.** The diagnosis goes through the outbox (§7.2): one Jira comment and one Slack thread reply, and an inbox
  card "Needs you" with **Retry step** after the fix.
  The Slack reply carries the **Retry step** button. Whoever may approve the step may retry it, so an R step can be
  retried by anyone of the team.
- **Before it hurts.** A periodic test mint per credential shows an expired root login (SSO, gcloud) in Health before a
  task runs into it.
  - Every 30 minutes by default.
  - Each credential is minted inside core and revoked at once; the session never reaches a worker.
  - A credential that only an approved W1 step may mint, or a type that has no minter yet, gets its keychain item read
    instead.
  - A credential that rides on another one (a kubeconfig on an STS session) fails with it, under the same cause.
  - Each probe is an audit row, `cred.probe`. Health shows the last probe of each credential.
- **Retry step.**
  - `dop task retry <KEY> [step] --by <who>` runs the failed step of a blocked task again once the cause is
    fixed. The Slack and inbox buttons come with the Slack work.
  - Only a failed step of the current plan can be retried. Its exactly-once claim opens again with a new fence; a done
    step never runs again. The step's approval stays, because the plan and the step did not change.
  - The retry is audited as `step.retry` with the person's name.
  - A task the task or daily budget stopped between two steps (nothing failed) is retried too: while the budget is
    still spent the retry is refused with that reason; once it allows it again (raised in the Policy, or the next day)
    the task goes on from the first step not done, with the same plan, audited as `task.resume` (`reason: budget`).
    The Inbox's card offers **Retry**, off while the budget is still spent, with the reason and a link to Settings →
    Finance → Spend (`budget: { stops, href, usdPerTask, inForce, spent, raiseUsd }` on the item of `blocked`; its own task budget spent: **Raise this task's budget by $N** beside Retry).
- **`dop task show <KEY> --errors`** lists:
  - per failed step: the cause, the action, the resource and the principal, the fix, and the last commands with the
    tail of their output;
  - then the failed commands, the hosts the egress proxy refused, the credentials that failed or were refused, and the
    retries.

### 5.5 Agent hierarchy: who decides, who talks

```
Human ── UI / chat / Slack / devops-operator-mcp
            │
   Coordinator (lead agent, in core, one per install)
            │ spawns, pauses, stops; passes events and memory
   ├── Epic PLAT-100 (a group owned by the coordinator: order, dependencies)
   │     ├── task agent PLAT-101   (worker container, own tools + credentials)
   │     └── task agent PLAT-102
   ├── task agent OPS-415
   └── task agent OPS-420
```

| Role | Does | Does not |
|---|---|---|
| **Coordinator** | intake and triage; picks the playbook; owns epics (order, dependencies, "102 waits for 101"); routes Jira comments and Slack messages to the right task; answers the human in chat; writes the stand-up; spawns and stops task agents under the WIP limit and the Claude quota; reviews memory proposals (§5.6) | run cloud or VCS commands for a task; approve anything |
| **Task agent** (one per ticket) | does the work of its ticket; carries **all communication about its task**: Jira comments, the Slack thread, questions to the requester, PR descriptions; proposes memory facts | see other tasks' context; hold Jira/Slack/cloud tokens itself; change its own tier |
| **Policy engine** (code, not a model) | is the arbiter. It maps every tool call to a tier, blocks X and holds W1 for a human | it is never bypassed by the coordinator or by text in a ticket |
| **Human** | approves W1 steps; can take over or give back a task; confirms memory; can talk to any task agent directly (`ask_agent`) | — |

- **One identity outside.** Every agent posts through core's connectors as the same bot account. To colleagues it is one engineer
  answering in each task's thread. Inside it is separate agents with separate contexts, so one task's details do not leak into another
  and one stuck task does not block the rest.
- **Agent lifetime.** A task agent is created when the plan is approved or when R-tier work starts. It is paused, with its state
  checkpointed (a file on the data volume, indexed in the state store), while it waits for a human or for the Claude quota, and it is stopped at Done, Blocked or hand-over.
  A paused agent costs nothing.
- **Epics.** The coordinator keeps an epic brief (goal, order, decisions). Each child agent gets the brief and the epic-scope memory.
  Results of finished children are summarised into the brief for the next ones.
- **Talking to agents.** The chat goes to the coordinator by default. `@PLAT-101 …` in chat, or `ask_agent` over MCP, goes to that task agent.
  The UI shows the tree with the state of every agent: working, waiting for you, waiting for Claude quota, finished, handed over.

### 5.6 Shared memory: the knowledge tree (owner decision 2026-12-18; built)

Memory makes the operator better at *this* team's infrastructure over time without fine-tuning, and it is fully visible and
editable. It is a **tree**: company → department → team → service → repository, environment, cloud account. Every fact and every
document chunk sits on exactly one node, and a task step reads only the part of the tree its task is about. So the context of a
step stays small, and an agent gets only the tools its service needs.

- **The tree is configuration.** Two resource kinds (docs/settings.md): `OrgUnit` (`level: company | department | team`,
  `parent`, `title`, `owners`) and `Service` (`title`, `team`, `repos` with host, credential, `owner/name` and `docsPath`
  (`docs/` by default), `environments`, `cluster`/`namespaces`, `cloudAccounts`, `dependsOn`, `match`, `toolServers`, `docs`
  limits). They are saved, proposed and approved like every resource; a Service changes nothing an agent may do on its own:
  `toolServers` only **narrows** (below), it never adds a tool. Node ids: `org:<name>`, `service:<name>`,
  `service:<name>/repo:<host>:<owner>/<name>`, `service:<name>/env:<env>`, `service:<name>/cloud:<provider>:<id>`, and
  `task:<key>` for a task's scratchpad.
- **Which service a task is about.** Plain code at intake, no model: the ticket's repository (a Gitea issue, `match.repos`,
  a repository of the service) scores 4, alert labels (`match.alerts`, or `service=<name>`) 3, the Jira/Linear project
  (`match.projects`) 2, a repository named in the text 2, each ticket label (`match.labels`) 1. The best score wins; a tie
  names none. It is recorded as the audit row `task.service` with the reason, shown on the task page, and a person can change it
  there (a new `task.service` row; later steps use it). Without any Service the operator works as before.
- **Picking, suggesting and passing the service.** The task page's **Service** line is a picker: the Services grouped by
  their team (with a search box once the list has more than 8 entries) and **no service**; a pick is a `task.service` row with the person, `via`
  (`dashboard`, `suggestion`, `chat`, `mcp`, `api`), `from` (the one before) and the time, shown as "set by <person>
  <when>". Only a person signed in to the dashboard (or a terminal they signed in) changes it there
  (`POST /api/tasks/<key>/service {service | null, suggestion?}`): never an API token, MCP, an OAuth connector, an agent
  or a seat. Core's match never overwrites a person's choice, "none" included. When steps ran already, the line says a
  change applies to the next steps: those that ran keep what they were given. **Suggestion**: when no rule matches and
  nobody chose, plain code (no model) scores each Service against the task's title, body and comments: its name, an
  `alias` or a repository named in the text 3 each, every other word of its title, description, aliases, labels,
  namespaces and repositories by how rare it is among the Services, and the knowledge index's best hits on its facts
  and docs (2 for the first, 1 for a second). The best one is shown with why ("mentions mcp, server, dop") and how sure
  (`high`: score ≥ 5 and twice the next, `medium`: ≥ 3 and 1.3 times the next, else `low`; below 2 none) and
  **Use <service>** / **Pick another**. It is never applied by itself; Use sends `suggestion: true` and is refused (409)
  when dop now suggests another. **At creation**: a task the chat creates (chat-direct, a direct create or its card)
  carries the service of its conversation (a task's, a finding's, a node of the tree it was opened from); in a plain
  question the chat agent's `service` is kept only when the person's own words name it (name, alias, repository,
  title). MCP `open_task` and `create_issue` (with `take`) and `POST /api/tasks` take an optional `service`, checked
  against the Services (an unknown name is refused with the list) and read back; the ticket's text never sets one.
- **What a fact is.** A short sentence in plain language with its node, a **source** (person, chat, or agent with its task),
  a **status** (`proposed | confirmed | retired`), an optional **expiry**, "always give it", a **read count** and its full
  history (every edit and decision, by whom). Examples: "Terraform runs only through Atlantis", "prod changes only Sat 02:00–05:00".
- **Writing.** People's facts are confirmed at once: the Knowledge page, or `remember: …` / `запомни: …` in any chat
  (§5.6.14: on the node the text names, else the conversation's subject; dop asks where when it cannot tell). Agents only **propose** with `propose_fact`; nobody reads a proposal until a
  person confirms it in the review queue, which shows the possible duplicates side by side (exact hash refused; FTS similarity
  in the same node shown). Before that, `propose_fact` asks the store for the confirmed facts the agent may read that share
  the most words with the new one (up to three, from a quarter of the weighted words on): the agent sees them and says the
  same (nothing is proposed), `replaces`, or `new`. A person's `remember:` is kept at once and shows them on its card. The
  likeness decides nothing: two facts on one subject are close too. A store cluster older than the question answers none.
  A correction names the fact it replaces, which is retired when the correction is confirmed.
  The learn step (§5.6.5) is the one exception: a sure, uncontradicted item it finds in finished work goes in at once,
  marked learned with its source.
  Facts that change *policy* only inform agents; the policy itself changes in its resource.
- **Never in memory.** Secrets and tokens: a fact the redactor would change is refused, from people and agents alike; doc chunks
  are redacted on import, and files that look like credentials are skipped.
- **Task history is not memory.** The transcript of a task stays in its audit. The task scratchpad (`task:<key>`) is read only by
  that task.

#### 5.6.1 Store and search

| | Now |
|---|---|
| store | the profile's own store: `knowledge_facts`, `knowledge_facts_hist`, `knowledge_chunks`, `knowledge_files`, `knowledge_repos`, and a text index (words stemmed, diacritics removed) |
| search | FTS5 BM25 over facts and chunks, filtered to the nodes first; facts must be confirmed and not expired |
| interface | `KnowledgeIndex` (search, similar) in `@devops-operator/state`: a vector index (sqlite-vec locally, pgvector in Kubernetes, local embeddings as decided 2026-12-04) can sit behind it later; no embedder ships yet |

Every row carries the profile (workspace); two profiles never read each other's knowledge, even in one file.

#### 5.6.2 What a step gets

Before triage, the plan and every agent step, core assembles the knowledge for that call and puts it into the **system prompt**
(the cached prefix), each item cited by id (`F12` a fact, `D7` a chunk); the prompt asks the model to cite them as `[F12]` /
`[D7]`. Only a call that has `search_knowledge` (an agent step, the chat) is told it may search for more; triage and the plan
have no tools and are not. The same assembly gives a task's chat its knowledge (§5.10.25).

1. The task's scratchpad facts.
2. The always-given facts of the service and its nodes, then of the units above it (team, department, company).
3. The best BM25 hits for the ticket and the step: 20 from the service's subtree, 3 from the units above, 3 from each service in
   `dependsOn` (one hop).
4. Greedy into the budget `spec.context.knowledgeTokens` (Policy over Workspace, default **2 000**; tokens estimated as
   characters ÷ 4). What does not fit is counted as dropped; an always-given fact that does not fit marks the call **over budget**.

Agent `memory.read` limits it: `service` (the service subtree; `repo` is read the same), `ancestors` (or `global`),
`dependencies`, or a named unit `team:<name>` / `department:<name>` / `company:<name>`. Unset, it is all of them. The step's
`search_knowledge` and `read_doc` use the very same scopes as the knowledge it was given, so `where: dependencies` finds the
dependencies' facts whenever they were given. Without a service a task gets only the always-given facts of the companies and
its scratchpad.

**What was used** (knowledge-used.ts): after an agent step and after a chat answer, core reads the ids the output cites
(`[F12]`, `[D7]`, `[F12, D7]`) and keeps those that were given to it or that its `search_knowledge` / `read_doc` returned: one
audit row `knowledge.used` (`via` step or chat, the step or chat, `cited`, how many were given and searched). An id that was
neither is not counted. **Ranking**: a fact or chunk cited by tasks that ended **Done** ranks a little higher in the next
searches (×(1 + 0.05 per Done task, at most +0.2) and a smaller lift from its read count, +0.005 a read, at most +0.05; at most
×1.25 in all), within one search's hits, so it reorders close hits and never lifts a poor match over a good one. `citedCounts`
gives the same numbers (cited, Done tasks) to other code.

The tools of an agent step: the agent's allow-list **∩** the Service's `toolServers` (when it lists any), never wider; the step's
tier gate (§9) still applies to every call. Agent steps also get `search_knowledge(query, where)` and `read_doc(id, whole)` (same
scopes) and `propose_fact(text, where, replaces)`.

They also get `get_task(key)` and `list_tasks(state, q, limit)` (owner 2026-12-30, `task-read.ts`): read-only, the other dop
tasks of the same profile (workspace) only, so a follow-up (an `-investigate` task, a re-run, a theme task) reads MCP-8 or
FIX-13 it is about: the ticket, the plan's steps with how each ended, the moves and blocks, the stop or the close, comments,
pull requests and the report. Every text goes through the same redaction as the API's answers to tokens; a key of another
profile answers "no task". Each call is an audit row `task.read`; at most `TASK_READ_CALLS` (40) a task, counted apart
from the knowledge searches (`searchCalls`, 30).

Every call records an audit row `step.context`: tokens of the instructions, the ticket and step, the knowledge, the tool
definitions and the history, the total, the budget, whether it was over, how many items were dropped, the cited items and the
tools it had and lost. The task page shows them; Settings → Tokens sums them by stage. Example, measured in the browser test (a PAY ticket, service billing, p6 Terraform, default budget, 9 facts and chunks
fit): triage: instructions 295, ticket 12, knowledge 213, tools 1, history 249, total 770; plan: 225, 12, 213, 1, 57, total
508; the agent step `plan`: instructions 262, ticket and step 22, knowledge 213, tools 795 (`run` with terraform-cli and aws-cli
only, `search_knowledge`, `read_doc`, `propose_fact`, `step_result`; github-mcp left out because billing does not list it),
history 166, total ~1 460.

#### 5.6.3 Docs from the repositories

Each Service repository's `docsPath` (`docs/` by default) is imported: Markdown only (`.md`, `.markdown`), cut on headings into
chunks of about 300–800 tokens (small sections joined, large ones cut at paragraphs; code fences never split a heading), each with
its repository, path, commit, heading path and hash, on the service's node. Gitea, GitHub and Bitbucket, read with the Credential
named in the repo (`gitea-token`, `github-token`, `bitbucket-token`; for Gitea only repositories in its list). The poller
`sync:docs` looks at the head commit every `spec.docs.every` (1 h by default); when it changed, it lists the folder and reads only
files whose blob changed, drops removed ones, and records per repository the commit, files, chunks, skipped files and errors.
Caps: `spec.docs.maxFiles` (300) and `maxFileKb` (256); binary files and files that look like credentials are skipped; secrets are
redacted. The Knowledge page imports a service at once.

#### 5.6.4 The Knowledge page

A top-level menu item next to Inbox (§11), its badge the number of proposed facts: the tree with counts
(`#knowledge`), a service (`#knowledge/service/<name>`: its place in the tree, dependencies, tool servers, how tasks match it,
its repositories with the last import, its facts with edit/always/retire, its documents and their chunks, the tasks that used it),
the review queue (`#knowledge/review`), "what a task gets" as the **Context** of its task (`#inbox/tasks/<task>/context`, the
old `#knowledge/preview/<task>` lands there: per call the items grouped by the node they sit on under its path, each a link
to the fact or the doc chunk, why it was taken, how sure and how old, its tokens against the budget, what did not fit, the
tools kept and left out, and Edit, Mark wrong (a correction in To review) and Pin for the service; nothing is counted as
read), and the map (`#knowledge/map`: every node on
a sphere as on the Fleet map, the company at the pole and bands of departments, teams and services, or on flat rings; services
sized by their facts and chunks, the tree's links and the services' dependencies as arrows; full screen;
a card per node with its counts, best facts, docs import and the tasks that used it; heat by use in 7/30 days or by docs age;
a list of the same nodes for the keyboard), and the **Tree** (`#knowledge/tree[/<node id>]`, owner request 2026-12-22: a
hierarchical tree with connector lines, chevrons, an icon per kind, counters per row (facts, learned, to review, gaps) and a
health dot for expired facts or a failed docs import (bad) and blanks or open gaps (waiting); a service's environments,
repositories and cloud accounts folded under it, and in a tree past 80 nodes every node with more than 12 below it; the
tree the whole width and the selected node's own page (§5.6.11) in a drawer from the right, as the chat drawer (owner
2026-12-27: on a wide screen the page makes room for it, narrower it lies over the tree, on a phone it covers the screen;
× or Esc closes it, Back opens it again, ⤢ opens the page on its own, its left edge sets its width), its dependencies
under its row; Expand all, Collapse
all, Open to level N; ↑ ↓ ← → Enter and `/`; a search that opens the ancestors of its matches and dims the rest, or shows
only them; a Map of the same tree as a horizontal tidy tree with pan and zoom; the selection, folds, search and Tree/Map in
the address and the scroll in the history entry, so Back and Forward find it as it was; on a phone one indented list whose
rows open the drawer over it). `GET /api/knowledge` gives per node `marks` (learned, expired, blanks, failed). API: `GET /api/knowledge`, `/api/knowledge/map`, `/api/knowledge/waiting`,
`/api/knowledge/proposals`, `/api/knowledge/services/<name>`, `/api/knowledge/chunks`, `/api/knowledge/facts/<id>/history`,
`/api/knowledge/preview?task=`, `/api/knowledge/context?days=`, `/api/knowledge/suggestions`, `/api/knowledge/suggest`;
`POST /api/knowledge/facts` (with an optional `topic`), `/api/knowledge/facts/<id>` (`edit | confirm | reject | retire | fill`),
`/api/knowledge/facts/fill`, `/api/knowledge/suggest` (a Suggest with AI run), `/api/knowledge/facts/<id>/suggest`,
`/api/knowledge/suggest/<run>/cancel`, `/api/knowledge/sync`, `/api/tasks/<key>/service`; `GET /api/knowledge/task-service?task=`
answers `{service, by, at, via, why, candidates, services, choices: [{service, title, team, teamTitle}], suggestion}`.
Suggest with AI proposes values for the blanks of starter facts from this profile's own resources, docs chunks,
repository files (read-only) and tasks, each with evidence and a confidence; it never saves or confirms (docs/settings.md).

#### 5.6.5 Learning from finished work (owner request 2026-12-19; built)

Before this, nothing in the tree grew by itself: the graph was configuration only, and agents' `propose_fact` was the only
way in (it was never called on our own install, and it waits for a person anyway). Now core runs a **learn step** after
finished work:

- **When.** A task reaches Done, Blocked or Failed (once per such state: Blocked then Done is learned twice); a chat that
  used tools (`chat.looked`) has been quiet for 30 minutes; a work-board item ends. The loop takes at most two pieces a tick,
  in the background. Work that ended before learning began in a profile (`knowledge.learn.start`) is read only by a
  backfill (`POST /api/knowledge/learn`).
- **What it reads.** A digest built by code from the audit: the ticket, the plan's steps, commands and their exit codes
  (never their output), the repository checked out, the names of credentials used, pull requests, approvals, the verify
  verdict, the report, why it blocked; for a chat its messages and the tools it looked with; for a work item its progress
  lines and links. Each line is redacted and cut short (no raw logs), numbered `[E1]…`. With it: the node ids of the tree
  and the eight best-matching confirmed facts (so it can reuse names and say what it contradicts).
- **One call.** The learn model (`claude-opus-5-6` unless `spec.context.learning.model`), structured output, no tools, at
  most `usdPerItem` ($0.10). It answers nodes (service, host, cluster, runner, team), edges (calls, depends-on, runs-on,
  deploys-to, cert-on, ci-runner, stores-data-in, part-of, owned-by, uses) and facts (howto, pitfall, command, where, rule),
  each with evidence ids and a confidence.
- **Checks by code.** Evidence must be lines it was given (none: confidence capped at 0.5); a text the redactor would change
  is dropped, and so is a fact that looks like a log or a dump; a node that is a configured one is not learned again; a
  service whose repository a configured service has is that service.
- **Accepted or review.** At or above `minConfidence` (0.8) with nothing against it, an item goes in at once: a node or an
  edge `accepted`, a fact `confirmed` with `source.kind = learned`. It waits for review when it is less sure, when it
  contradicts a confirmed fact (it then `replaces` it: confirming retires the old one), when an edge of a one-target
  relation (runs-on, deploys-to, cert-on, ci-runner, owned-by) already points elsewhere, or when one of its nodes waits.
  Any person decides (accept, edit, reject); a rejected item stays rejected when it is learned again; a known one only
  gains the source and the higher confidence.
- **Where it goes.** Learned nodes and edges are rows of `knowledge_learned` (migration 21) with their sources (task,
  chat or work item, time), evidence, confidence and versions (`knowledge_learned_hist`). The tree adds the accepted ones:
  a node under its learned team, else under the one company; node ids `host:<name>`, `cluster:<name>`, `runner:<label>`
  beside `service:` and `org:`; a learned service gets its repositories as children and matches tasks by them (score 4).
  Accepted learned edges from a task's service are dependencies (one hop) for what a step gets (§5.6.2). A task core
  found no service for is matched again before it is learned.
- **Budget.** `usdPerDay` ($0.50) of its own, counted from its `model.usage` rows (`learn`), which also count in Spend and
  the profile's daily budget; the kill switch stops it. `enabled: false` turns it off.
- **Audit.** `knowledge.learn` per piece of work (source, model, cost, counts, item ids, what it dropped and why),
  `knowledge.learn.backfill`, `knowledge.learned.accept|reject|edit`.
- **The page.** The map rings nodes learned in the last 24 h and draws learned links dashed; a node's card says where it
  was learned. **Recently learned** sits beside the map (nodes, links, facts, each with its task); **Review learned
  knowledge** lists what waits (Overview and To review). Learned facts carry a "learned" badge and their source wherever
  facts are listed. API: `GET /api/knowledge/learn`, `GET /api/knowledge/learned`, `GET /api/knowledge/learned/<id>/history`,
  `POST /api/knowledge/learned/<id>`, `POST /api/knowledge/learn`.
- **Learned from this task.** The task page lists what the learn step took from that task: its `knowledge.learn` runs
  (when, cost, what it left out and why) and every learned node and link whose sources name the task and every learned
  fact from it, as each stands now (in the knowledge, waiting with a link to its review, rejected or set aside).
  API: `GET /api/knowledge/learned?task=<key>`.

#### 5.6.6 Review help: drafts, duplicates, many at once (owner request 2026-12-19; built)

What waits under Knowledge → To review is quicker to decide when dop has done the reading:

- **Drafts.** Every waiting item (a starter fact with `[to fill: …]` parts, an agent's proposal, a learned fact, node or
  link) gets a draft of the fields a person fills: a fact's text and where it applies, a node's title and team. One
  structured call to the learn step's small model, no tools, at most `usdPerItem`, with numbered evidence read by code:
  the work it was learned from (the learn digest), the tree's nodes, close confirmed facts, the services' docs, and for a
  starter fact what Suggest with AI reads (resources, repository files, tasks). Code checks every field: a blank filled
  without evidence stays **needs you** with a one-line hint; a node must be a node of the tree; a value the redactor
  would change is dropped. The card shows each field pre-filled with its sources; Accept draft saves the fields as they
  stand (edited or not) and confirms. Nothing is saved by dop: the draft only pre-fills. **Fill all** drafts what has none,
  in the background, at most `FILL_RUN_USD` ($0.40) a run inside the learning budget (stage `learn` in Spend).
- **Possible duplicates.** By code: the same text once normalised; a learned node with the name of a configured one; a
  proposal that says it replaces a fact (a conflict). By the model (part of Fill all, and of the vacuum): the facts of
  each part of the tree (a service with its repositories; the teams; the infrastructure), only parts whose facts changed
  since it last looked, asked for groups that say the same, one inside the other, or the opposite, with a merged text.
  A group is one card: the items side by side (status, learned, how sure, how old, from which work), the suggested text
  with its diff against the kept one; for a conflict the newer, surer one is the suggested winner. Actions: **Merge**
  (the kept one gets the merged text and the provenance of the others, which are set aside), **Keep both** (the pair is
  never offered again), **Keep F12**, **Edit** (then Merge). Every merge or keep is a combine (`knowledge_combines`) with
  the items' state before and after; Undo restores it unless an item changed since.
- **Merged nodes keep their links.** Merging learned nodes (or keeping one of them, or a configured node over its learned
  twin) moves every learned link of a node set aside to the node kept, at either end. A link that would then point at
  itself, or that the kept node has already, is set aside instead. The links are part of the combine: Undo puts each
  back with its old ends and status.
- **One at a time (owner 2026-12-22).** The desk shows one item, big and plain: the sentence, where it applies, two
  evidence lines ("more" folds the rest) and **Keep · Fix wording · Drop** (`k`/`f`/`d`; `←`/`→` move). Fix wording
  starts from dop's draft. Scores, the draft, duplicates, moving, merging and a reason to drop sit in one closed
  **Details** fold. A slim counter ("3 of 7 · Next →") replaces the queue; the full list, its filters and tools are
  behind **All 7** (a drawer). The one "to review" number (tab, menu, Overview tile) counts exactly the desk's items:
  proposed facts, learned nodes and links, duplicate pairs (one item each) and facts the clean-up put aside.
- **Many at once.** In the list, select items (boxes, or `x`) and Accept or Reject them together.
- API: `GET /api/knowledge/review`; `POST /api/knowledge/review/<F12|L5>/draft`, `/review/<ref>` (`accept` with
  `fields`, `reject`), `/review/fill`, `/review/bulk`, `/review/group` (`merge`, `keep`, `distinct`),
  `/combines/<id>/undo`. Audit: `knowledge.review.*`.

#### 5.6.7 The knowledge vacuum (owner request 2026-12-19; built)

Like a database's autovacuum, core tidies the knowledge by itself (`spec.context.vacuum` on the Workspace or the
Policy, the Policy's wins; the Knowledge page edits it there):

- **When.** Nightly at `at` (UTC, default 03:00), early when `newLearned` (25) items were learned since its last run or
  more than `dupRatio` (10 %) of the facts sit in possible duplicates; never inside `quiet` (a UTC window such as a
  maintenance night); at most once an hour; **Run now** at any time.
- **Passes.** First without a model: exact duplicates (normalised text) and learned nodes that are configured ones. Then
  the model, for near duplicates only, through the review help's pass (parts that changed only), within `usdPerDay`
  ($0.10, stage `vacuum` in Spend).
- **Alone only when safe.** It merges exact duplicates (a person's or confirmed fact is the one kept) and near duplicates
  the model is at least `autoMerge` (0.9) sure of when no person's fact is among them; it archives a learned fact nobody
  read for `staleDays` (60) that a newer fact on its node says, and a learned link whose end is gone. Conflicts and
  anything less sure never: they stay cards under To review. It never confirms a proposal and never touches a fact a
  person wrote or confirmed, except as the one kept of an exact pair. Archiving is soft (retired, rejected).
- **Undo.** Each action is a combine of the run: one action or the whole run is undone from the panel.
- **Dry run** (`dryRun`, default true): the run only reports what it would do; a person turns it off.
- **The panel** (Knowledge Overview and To review): mode, last run (what it did or would do, merged, archived, left for a
  person, cost), next run, Run now / Dry run, Undo, the settings. API: `GET /api/knowledge/vacuum`,
  `POST /api/knowledge/vacuum/run {dry}`, `POST /api/knowledge/vacuum/undo {run | combine}`. Audit `knowledge.vacuum`
  (the run with its actions), `knowledge.vacuum.undo`.

#### 5.6.8 Quick answers (owner request 2026-12-19; built)

The owner asked to make review decisions simple questions with answers dop prepares. The questions and their answers
below are still how every item is made and answered; since 2026-12-29 they are shown as one list (§5.6.8.1), not one
card a screen. The detailed list is one click away (**Details**, `#knowledge/review/details`).

- **One question per item.** Every review item, possible duplicate and conflict becomes one plain question with 2–4
  prepared answers: "“Certificates for shop.example.com are renewed on host web-1” — is that right?", "These two facts say
  the same thing. Keep the merged version?", "Which is current: CI runs on runner A or runner B?". dop's recommended answer
  is first, marked **Recommended** with a one-line why (the sources behind "Why dop recommends it"). Every question also
  has **Not sure — skip** (snoozed for 7 days, or until the item changes) and **Edit…** (opens the item in Details). The
  items of a duplicate group are not asked again alone.
- **Asked together.** Learned facts from one piece of work that dop is sure of (each ≥ 0.8, no draft against them, at
  least 3) are one question: "Accept all 6 learned facts from task #25?" with **One by one**, which asks them singly.
- **One screen, one click.** One question per card, progress "3 of 21" and the time left (about 8 s a question); a click
  or the keys 1–9 answer and move on, `s` skips, `e` edits, `u` (or Ctrl/Cmd+Z) undoes. An answer is sent after 10 s, so
  **Undo** in that time changes nothing; the next answer or leaving the page sends it at once.
- **Wording by the small model.** Code makes every question and its answers; the learn step's model
  (`claude-opus-5-6` by default) words them plainly, a few a call, and may recommend another of the offered answers. Its
  wording is cached by the question's stamp and made again when the item changes. Inside the learn budget: at most
  `usdPerItem` a call, `QUICK_RUN_USD` ($0.30) a run, `usdPerDay` a day, stage `learn` in Spend; the kill switch stops it.
  Without a model, or when its answer is unusable (unknown ids, too long, looks like a secret), the code's wording stands.
- **Existing actions only.** accept / reject (one, or many for a group question), merge / keep one / keep both, and
  snooze. Edit… and One by one never write. Only a person signed in to the dashboard answers or starts the wording: API
  tokens, MCP tokens and the Hyperhands service never do.
- **The Inbox** shows the knowledge group at the bottom of Needs you (§5.6.9, owner 2026-12-29): one header "Knowledge:
  N quick questions" (it counts as one in Needs you, however many there are) and the first 8 questions as rows.
- API: `GET /api/knowledge/quick` (questions, snoozed, unworded, the wording run, the budget),
  `POST /api/knowledge/quick/prepare`, `POST /api/knowledge/quick/answer {id, answer, stamp}`; `/api/inbox` has
  `knowledgeQuick`. Audit `knowledge.quick.answer` (question, answer, action, whether it was the recommended one),
  `knowledge.quick.prepare`. The terminal app has the same questions on screen 8 (dop 1.2.1, §11.3).

#### 5.6.8.1 To review as one list (owner request 2026-12-29, "D · E · F"; built)

The owner found the review confusing: the tab's number did not match what was listed, the same items showed in Quick
answers and in Details, and it was not clear what dop had already done by itself. One definition of the list now
serves every place (core `knowledge-desk.ts`, `ReviewDesk`): each waiting item once (a duplicate pair is one), what
was skipped not counted until it comes back.

- **D · Knowledge → To review** (`#knowledge/review`, the **List**; **Details** stays the full editor). The number on
  the tab, the menu, the Overview tile and the header is exactly the items listed. The header has the **auto mode**
  switch (§5.6.9, `recommended`; a person only) and **from confidence**: the learn step's `minConfidence` (default
  0.8), what it takes in at once. Its choices (0.60–0.95) each show **≈ N a week to you**, from the last 7 days: what a
  person decided or still waits, plus what the learn step took in below that threshold, minus what would have been
  above it. A change is saved as a change of the Policy (`spec.context.learning.minConfidence`, the normal config path:
  it may wait for an approval); a token never changes it here. A chart shows the week per local day, stacked: decided by
  dop automatically (the learn step's accepted, auto-mode batches, the vacuum's merges and archives), by a person, still
  waiting (`role=img` with the numbers in its label; three fills that differ in lightness, the waiting one hatched).
  The items come grouped by where they came from: one group per task (its title, how many, **Accept N** of its
  recommended answers, **Open task**), then the learn step's other work, proposed facts (people, agents, imports),
  possible duplicates and conflicts, the vacuum's archive suggestions, the second opinion's corrections. Each item is
  one line with dop's answer preselected, or **You decide** when dop has nothing to go on (no review, no wording, no
  confidence, or a confidence from 0.4 to below 0.6); **Details** unfolds its why and links to the editor. **Accept all
  recommended (N)** takes every preselected answer in one batch, with Undo. **Added automatically this week (N) · K not
  yet seen · undo any** (folded) lists what the auto mode, the standing policy (with its score) and the learn step took
  in by themselves, who added each, each with Undo (`POST /api/knowledge/quick/undo-auto {ref | decision}`; audit
  `knowledge.review.undo_auto`); **Seen and fine (N)** marks them seen (`POST /api/knowledge/quick/seen {refs | undo}`,
  kept 30 days; §5.22.8 for the score and **Check all N**). Keys: `j`/`k` move,
  `1`–`4` answer, `a` (or Enter) the preselected answer, `s` skip, `e` Details, `u` undo.
- **E · Inbox → Needs you.** A task that has an approval, a question or another row there gets one card: its header,
  its approvals first, then its questions, then **Knowledge from this task · N · M recommended** with **Accept M
  recommended** and the first 4 items answered inline. Knowledge alone is never a row of Needs you and never counted
  (owner 2026-12-30: an answered question leaves at once; what a task taught dop is not a question): the tasks whose
  only open thing is knowledge (done or failed ones mostly) and what has no task are one line under the list, "N
  finished tasks left M items to check · K more not from a task → Knowledge review", to To review filtered to those
  tasks (`#knowledge/review?tasks=<key>,<key>`; **Show all N**). A task's group there has **Accept all from this task
  (N)** (Yes to each item with a Yes, as the person's answer, one batch, one Undo) next to **Accept N** recommended.
  Nothing expires: an item goes when a person answers it, or for 7 days when skipped. Approve stays above Answer (§5.6.9).
- **F · The task page** has two tabs, **Steps** and **Knowledge** (its badge: what waits; `#task/<key>?tab=knowledge`).
  Knowledge: what the task taught dop (each item with its step, dop's answer, inline decide, **Accept N recommended**),
  **N accepted automatically** with Undo, **Facts it used** (the last check after the task, §5.6.21: still true,
  changed) and **Where it lands in the tree**; then the learn step's list and the checks as before (no longer on Steps).
- **Decided once.** Every place answers through the same calls (`POST /api/knowledge/quick/answer`, `/accept-all`,
  `/undo`), so an item answered anywhere is gone everywhere; only a person signed in to the dashboard answers.
- **"Recommended" here** is dop's preselected answer (its plan's answer when dop has something to go on, as above): wider
  than the auto mode's own rule (§5.6.9: learned accepts at least 80 % sure, no duplicate), which is unchanged. The auto
  mode takes in only the latter; **Accept N** and **Accept all recommended** take the former, as a person's answer.
- API: `GET /api/knowledge/desk` (`total`, `recommended`, `items`, `groups`, `auto`, `learn {min, policy}`, `wording`,
  `accepted`), `GET /api/knowledge/desk?task=<key>` (`items`, `accepted`, `lands`), `GET /api/knowledge/review/stats?days=1..31&tz=<minutes>`
  (`days [{day, auto, person, waiting}]`, `older`, `totals`, `estimate {min, perWeek, options}`); `/api/inbox` has
  `knowledgeDesk {total, recommended, tasks, other}`. The terminal app keeps its one Inbox line (§11.3).

#### 5.6.9 Accept all recommended and the auto-apply policy (owner request 2026-12-20; built)

The question was whether everything can be merged by the recommendation alone. The rule stays: what counts is a person's
decision; agents, MCP and API tokens never answer.

- **Accept all recommended (N).** A button at the top of Knowledge → To review (both modes), and `A` on the terminal's
  screen 8. It opens a compact preview: every quick question whose recommended answer is an existing action (a question
  whose recommended answer opens the editor is left out; a batch question is listed by its items), and the archive
  suggestions of the vacuum's last dry run, grouped as **To accept**, **Merges**, **Conflicts: the winner**, **To drop**,
  **To archive**; an item that touches a fact a person wrote or confirmed is marked. The person confirms once: each item
  is applied as that person's answer with the quick answer's mapping, in one batch (audit `knowledge.autoapply.batch`)
  with one entry per item (`knowledge.autoapply.item`, plus the usual `knowledge.quick.answer`). An item that changed
  since the preview, or is no longer asked, is skipped and said.
- **Second-opinion corrections in it (owner 2026-12-22).** An open disagreement of the second opinion (§5.6.10) with a
  suggested answer is a recommendation too (`S:<batch/n>`, group **Second opinion: corrections**, the row "Second
  opinion · <question> · decided: <decided> → <its answer>" with its reason). The preview has a box per row, all ticked:
  untick to skip; the button says "Accept N of M". Accepted in the same batch: the decision is undone and the suggested
  answer applied; one audit entry `knowledge.second_opinion.apply_batch` by the person. Undo of the batch puts the items
  back as the decision had left them and opens the disagreement again (for a merge or keep both on either side, the
  items wait under To review instead). The button's title says what N holds. The standing policy never applies a
  correction: no scope offers it.
- **Undo** of the whole batch, or of one item, for 7 days: a merge or keep one by the combine's undo, keep both by
  forgetting the pair, an accept or a reject by putting the items back as they were (with a fact it replaced). An item
  changed since is left and said. Every quick answer by hand is recorded the same way (mode `hand`).
- **The standing policy**, Settings → Knowledge → "Auto-apply dop's recommendation": off by default, set only by a person
  and audited as that person's standing decision (`knowledge.autoapply.policy`). Scopes: learned facts, duplicates and
  merges, conflicts, archive suggestions; an optional minimum confidence (80 % by default; an item without one is then
  left out); a delay (60 min by default, 15 min to a day) counted from when the recommendation is first seen, so a person
  can still see it (the review page says how many wait and when the next one goes) or skip it. Then it is applied as the
  person who set the policy, in a batch marked `auto`. An item that touches a fact a person wrote or confirmed is applied
  only when the scope "conflicts" is on. It never deletes: only accept, reject, merge, keep one, keep both and archive,
  all reversible. The kill switch stops it. It calls no model: the budget is unchanged.
- **The Inbox** has one line, "Knowledge: auto-applied N recommendations →" with **Undo** (the batches of the last day),
  in the **Answered automatically** fold of Needs you.
- **Recommended, one click in Needs you (owner 2026-12-29).** The knowledge
  group of Inbox → Needs you: a header with **Accept all recommended (N)** (one click, no preview; Undo of the batch in
  the toast), **All suggestions…** (the preview above), and the switch **Auto-accept recommended**; then the first 8
  questions as rows, each with **Accept** (the recommended answer, or the plain accept; a conflict's Accept keeps dop's
  winner) and **Reject** (drop it; a duplicate's Reject keeps both), one click, Undo in the toast; a question that needs
  words (a blank to fill) has **Open →**. "Recommended" is defined once in core (`recommendedWhy`,
  `RECOMMENDED_MIN` = 0.8): an accept of a learned fact, node or link (never a drop, merge, conflict, archive or
  correction), at least 80 % sure, touching nothing a person wrote or confirmed, replacing no fact, dop's review did not
  ask for a change or a drop, no second opinion doubting or disagreeing about its items, and no possible duplicate. A
  recommended row is marked and says why on hover ("92% sure (recommended from 80%) · no possible duplicate · …").
- **Auto-accept recommended knowledge (the auto mode).** A field of the same standing policy (`recommended`, off by
  default; `perDay`, the daily cap, 50 by default, 1–500), switched in the group's header or in Settings → Knowledge
  settings, by a person only (the policy's API refuses API and MCP tokens and agents; audited as that person's standing
  decision). On: every recommended one is accepted at once (when switched on, then within the daemon's loop, about
  30 s), as the person who switched it on, in a batch marked `auto` (`rec: true`); the rest still wait for a person.
  The kill switch, the Policy's dry-run (dop only says what it would accept) and the daily cap (undone ones count)
  stop it; the header says why it is paused. What it accepted is in **Answered automatically** ("Knowledge:
  auto-accepted N recommended →" with **Undo**).
- API (a person in the dashboard only; API and MCP tokens get 403): `GET /api/knowledge/quick/recommended` (the
  entries, the counts, the policy, what waits, the batches of 7 days), `POST /api/knowledge/quick/accept-all {items:
  [{id, stamp, answer?}]}` (`answer`: the person picked one of the item's choices, recorded as theirs, not as dop's
  recommendation), `POST /api/knowledge/quick/undo {batch | batches | decision}`, `POST /api/knowledge/quick/policy`
  (`recommended`, `perDay` too); `/api/inbox` has `knowledgeAuto` and `knowledgeNeeds` (`rows`: id, stamp, kind,
  question, `accept` and `reject` {answer, label}, `recommended`: the reason or null; `recommended`: {n, min, items};
  `auto`: {on, by, at, perDay, today, blocked}; `total`, `more`). Batches are kept 30 days.

#### 5.6.10 The second opinion (owner request 2026-12-20; built)

"On top of the decisions made: another opinion — whether the choice was right, and auto-correction."

- **What and when.** The decisions of the last 7 days still in force: Accept all, the policy's auto-applied ones and a
  person's quick answers. At once after an auto-applied batch and nightly (03:30 UTC) when the policy's "Second opinion"
  is on, and on **Check now**. A correction is not checked again.
- **How.** A different prompt from the one that recommended (adversarial: "find what is wrong"), and the model of the
  policy's `secondModel` when set (else the learn step's), over a few decisions a call with numbered evidence read again
  by code: the work an item was learned from, close facts, the services' docs, and the decision itself. Each gets
  **agrees / doubts / disagrees**, a one-line reason, the evidence it rests on (as links) and a correctness score; unless
  it agrees, the answer it would give, which must be one of the decision's other answers (a disagreement without one is
  a doubt). At most `SECOND_RUN_USD` ($0.30) a run and the policy's `secondUsdPerDay` ($0.20) a day, stage
  `second-opinion` in Spend; the profile's budget and the kill switch stop it.
- **On the page.** A "Second opinion" strip at the top of Knowledge → To review: "Checked N decisions · M agree · K
  doubts · J disagree", the 14-day accuracy (how often it overruled, how often people kept the decision or took the
  correction, how many corrections were reverted) with a small trend by day, and one card per doubt or disagreement:
  **Keep**, **Apply correction** (undo the decision, then the suggested answer; undoable), **Discuss** (a chat with the
  question filled in).
- **Auto-correction** (policy checkbox "Let the second opinion correct auto-applied decisions", needs the second
  opinion on): when it disagrees with a score of at least `CORRECT_MIN` (0.8) on a decision the policy applied, the
  correction is applied under the policy (as its person, marked auto; audit `knowledge.second.correct`), with Undo, and
  counted in the Inbox line. A decision a person made, by hand or with Accept all, is never changed by itself: it gets a
  card.
- **On the review desk (owner 2026-12-22).** An open disagreement about an item still on the desk is one amber line on
  that item. One about a decision whose items left the desk is a desk item of its own (counted in the one to-review
  number): "dop's second opinion disagrees with "<decided>: <question>"", its reason, and **Keep my decision · Apply
  correction · Discuss** on K / F / D (Apply only with a suggested answer). Kept or corrected, it leaves the desk.
- **Check again** (key C; on the desk item, the amber line and the card): the second opinion looks at that one decision
  now, against the knowledge and the evidence as they are now, the way its runs do (the model, the day's budget, the
  item cap), once a minute per decision (429 "checked a moment ago"). Agrees now: off the desk. Still disagrees: the new
  reason, "checked just now". It never corrects by itself. Audit `knowledge.second_opinion.recheck` by the person.
- API: `GET /api/knowledge/quick/second`, `POST /api/knowledge/quick/second/check`, `POST /api/knowledge/quick/second/act
  {decision, action: keep | correct | discuss}`, `POST /api/knowledge/quick/second/recheck {decision}`; a person only.
- **The arbiter, a third opinion (owner 2026-12-22).** The built-in agent `knowledge-arbiter` (role `arbiter`, on the
  Agents shelf; a profile's own Agent of that name sets its model and its budget a disagreement). It only reads: the
  fact, the decision and its other answers, the second opinion's reason, and the evidence read again (the task it was
  learned from, confirmed facts on the same node, docs, history); it has no write tools. For each disagreement it says
  which side the evidence supports (the decision, the second opinion, or unsure), one short reason and how sure. Sure
  (at least `ARBITER_MIN`, 0.75) for the second opinion: "2 of 3 agree: apply", the correction is the recommended
  answer; for the decision: "2 of 3 agree: keep", keeping it is. Both join **Accept all recommended**, ticked; keep
  closes the disagreement as kept, and Undo opens it again. Unsure, or not sure enough: it stays on the desk for a
  person, out of Accept all. It never applies anything by itself, and the auto-apply policy never applies its verdicts.
- **When it looks.** **Ask the arbiter** on the desk item, the amber line and the card (one disagreement now), and
  **Ask the arbiter for all N** on the second opinion's line, with the estimate in a confirm first (at most
  `ARBITER_RUN_USD`, $0.60, a run). In Settings → Knowledge, "Ask the arbiter after each second-opinion run" (off by
  default). It shares the second opinion's day budget, the profile's budget and the kill switch; stage `arbiter` in
  Spend; audit `knowledge.arbiter.verdict` and `knowledge.arbiter.run`. Its agent page shows, over 30 days, how often a
  person's final choice went its way (kept after "keep", corrected after "apply").
- API: `GET /api/knowledge/quick/arbiter`, `POST /api/knowledge/quick/arbiter/ask {decision}`,
  `POST /api/knowledge/quick/arbiter/run`; a person only.
- **Quick answers stay short.** The batch history is one folded line "Last batches (N)", and the second opinion one
  folded line "Second opinion: N disagrees — see", so the question card is the first thing on screen.

#### 5.6.11 One entity on its own page (owner request 2026-12-21; built)

"How do I get from the sphere to everything known about one service, company or team? A sphere on that page too, and
the list of all facts."

- **Address.** `#knowledge/node/<kind>/<name>`: company, department, team, service, host, cluster, runner by name;
  repositories, environments and cloud accounts by their node id (`#knowledge/node/env/service%3Abilling%2Fenv%3Aprod`).
  An unknown one says so and leads back to the map.
- **Ways in.** On the Knowledge map a click (or Enter on the focused sphere, or a node of the list under it) opens a
  small card at the node: name, kind, facts, **Open →**; a double click goes straight there; the side card's **Open**
  goes there for every kind (**Docs** keeps the service's docs import page). The tree's names, the path of a service's
  docs page, the task page ("its knowledge"), the service line of a finding card, and the Status tab of a server or a cluster
  ("Knowledge") lead there too. **Back** returns to the page before; the map keeps its turn, zoom and selection (also
  over a reload, in the session).
- **The page.** The path (Knowledge › company › department › team › …, each a link), the head (kind, description,
  learned mark), five flip tiles: **Facts** (confirmed by people / learned / to review; by group on the back), **Docs and
  sources**, **Open findings and tasks**, **Last learned**, **Owners and people** (its own owners or those of the nearest
  node above). Left, its own sphere: the entity in the middle facing the viewer, its parent above, its children below (and the level under
  them further out),
  depends on / needed by / learned links ("runs-on", "calls", …) at the sides; drag turns it, the wheel or + and − zoom,
  a click opens the same small card, a double click or Open → goes deeper; chips show one kind of link; the list under
  it holds every linked node for the keyboard. Right, **all its facts**, grouped: Identity and ownership, Architecture and
  dependencies, Runbooks and how-to, Environments (chips of the environments its facts name), Decisions and rules,
  Learned from tasks. A row: the text, where it came from (a link to the task or chat), who confirmed it, when it changed,
  confidence of a learned one, stale (not changed for 90 days), and the fact actions dop has (Confirm/Reject, Edit,
  Archive = retire; a starter fact links to Fill in): the same `POST /api/knowledge/facts/<id>` as everywhere, nothing
  new. Search, filters (all, confirmed, to review, learned, stale), an environment, "with everything below" (the facts
  of the teams and services under it), Show more. Below: open findings about it (its services', or naming a host or
  cluster) with Mute · Ticket · Fix, recent tasks (steps that used its services' knowledge in 90 days, and the tasks its
  facts came from), its docs and the sources of its facts.
- **Tabs (owner 2026-12-26).** The right-hand part (on the page and in the pane beside the Tree) is tabs:
  **Facts (N) · Findings (N) · Tasks (N) · Docs (N)**; an empty one is hidden (Facts stays), a dot marks a fact to review
  or an open finding. Facts: section chips with counts (All · Identity and ownership 7 · …) above the search and the
  filters; in All each section shows its first 3 facts and "N more →" opens the rest in place; a chip shows one section
  whole (`group=` on the API). Findings: the open findings with their actions and All findings →; Tasks: the recent
  tasks; Docs: the docs and sources with Add a source or read again. The tab is in the address (`?tab=facts|findings|
  tasks|docs`, `&sec=<section>`, on `#knowledge/node/…` and `#knowledge/tree/<id>`): a live redraw, Back and Forward keep
  it, an old link opens Facts, a link into one fact (`?fact=`) opens Facts with its section unfolded. Gaps and earlier
  questions stay under the tabs.
- **Phone.** The sphere folds away behind "Show the sphere"; the linked nodes stay as a row of links; the facts take the
  width.
- **Grouping** is by code, $0: a fact learned or proposed in a task that still waits for a person is in Learned from tasks;
  otherwise the topic a person chose (contact, how-to, rule, where), then the node (an environment), then words. A learned
  fact a person confirmed goes where its content belongs (the Learned filter still finds it).
- API: `GET /api/knowledge/node/<kind>/<name or node id>?below=1&q=&filter=all|confirmed|proposed|learned|stale&group=&env=&offset=&limit=`
  (limit ≤ 200, default 50) → `{entity, ancestors, children, related, counts, lastLearned, people, envs, groups, facts:
  {items, total, offset, limit, next, all}, docs, repos, sources, tasks, findings}`. Read-only, no model call, nothing is
  counted as read; anyone signed in who may read Knowledge.

#### 5.6.12 Chat about a point of the sphere (owner request 2026-12-21; built)

"Chat with the selected point of the sphere about this knowledge", and "add and remove facts through the chat".

- **Where.** On the map's card of a node and on the entity page's sphere card: **Ask about this**; on the entity page a
  button in its head. The chat opens beside the page (a column on a wide screen that leaves the page usable, a drawer
  from 760 to 1100 px, a sheet on a phone) with the conversation about that node: "About: Billing API (service)", a link
  to its page, and what the answer uses: **this only**, **include below**, **include related**. One conversation per
  person and node (`node:<node id>` context of the chat, §5.10.8); it is in the person's list of conversations too. The
  entity page lists **Earlier questions about this**.
- **What the model gets** (code, no tool): the node's facts, confirmed first (always-given first), then learned ones that
  wait for review with their confidence; with "below" those of everything under it; with "related" up to 4 confirmed facts
  of each related node (up to 8); doc chunks that match the question (the same text search as a task's context, up to 6);
  redacted, at most 6000 tokens (facts at most three quarters), the rest said to be left out. Read facts are counted.
- **The answer** is one structured call, `use: knowledge-chat` (routes, own models and local only apply), counted in Spend
  as "Knowledge: answering about a node". It cites facts and docs inline ([F8], [D2]); a reference that was not given is
  dropped from the text. A click on [F8] lights the fact on the entity page (and its node on the page's sphere), on the map
  it selects the node; [D2] opens the docs. When nothing covers the question it says "I don't know from what dop knows."
- **Facts through the chat.** "add: …", "F8 is wrong, remove it", "change F7 to …": the model only proposes; the answer
  carries a card per action (Add a fact: text, node, environment; Archive F8: the whole fact and who confirmed it; Edit
  F7: old, struck through, and new). Several are a checklist; the person ticks, may change the text, and presses
  **Confirm** (or Cancel). Nothing changes before. What is confirmed goes through the fact paths dop has: an added fact is
  confirmed under the person's name with this conversation as its origin; Archive is retire (never a delete); Edit keeps
  the old text in the fact's history. Archiving or changing a fact another person confirmed shows "Confirmed by anna on …"
  and needs a short reason, kept in the audit. **Undo** on the card for 7 days (an added fact is archived again, an
  archived or edited one goes back as it was, unless it changed since). Every action is audited
  (`knowledge.chat.fact`: op, state, fact, reason, before and after). The page shows the change at once, the fact lit.
- **Who.** Only a person signed in (the dashboard, or a terminal a person signed in) asks and confirms; an API token, an
  MCP token or an agent can read the node and its facts but gets 403 here.
- API: `POST /api/chat {context: "node:<id>", text, scope}` (202); `POST /api/chat/<id>/facts {message, picks: [{i,
  text?, reason?}]}` → `{done, failed}`; `POST /api/chat/<id>/facts/cancel {message, items}`; `POST
  /api/chat/<id>/facts/undo {message, i}`; `GET /api/knowledge/node/...` adds `chat: {on, id, earlier}`.

Not built yet: vectors (§5.6.1), the 90-day review of facts nobody reads, export/import, narrowing tools by the step's tier
beyond the gate, and copying OrgUnits/Services into a new profile.

#### 5.6.13 What a task needs to know: search, Before I start, answers as facts, doc sites, gaps (owner request 2026-12-22; built)

The agent of a task works in core; its worker (the sandbox) only runs commands and files and has no internet. What it
may look up besides its prompt (§5.6.2):

- **search_knowledge** (existing) searches the task's service subtree and scratchpad first, then the teams and the
  company above it; local full-text search, no model call ($0, recorded as `knowledge.search` with `costUsd: 0`), the
  hits cited by their F/D ids. At most `Policy.knowledge.searchCalls` (default 30) a task.
- **Before I start**: a playbook lists `needs` (built-in: owner, deploy-method, change-window, rollback-method, on-call,
  access, tests, repo, env; or its own with a question, search words and where the answer goes). Before the first step
  core resolves each from the ticket's inputs, the task's environment, a fact saved for it before (source note
  `need:<name>`) or a confirmed fact of the scopes that the search finds; code only (`preflight` row). What is left
  becomes ONE ask in Inbox → Needs you with an answer field per question. `preflight: wait` (default): no step starts;
  `read-only`: the R steps without an output run, the first other step waits. The waiting step is a watch of kind
  `answer` (no polling, no tokens, deadline 7 days; then the ask is set aside and the task goes on). The built-in
  templates code-change, server-check, rollback-deployment, service-down, disk-cleanup, scale-deployment,
  terraform-change and dependency-bump declare needs with `read-only`.
- **ask_person**: mid-step the agent asks up to 5 questions (`Policy.knowledge.askCalls` asks a task, default 3); its
  step pauses on the same `answer` watch and is woken with the answers. Every later step gets "What people answered".
- **Ask a person** (a task's Context, the gap card "Nothing known about X"): a person asks one open question, prefilled
  "What should dop know about <service> for: <job title>?" and editable. It is an ask of kind `person` (Needs you and
  the task's chat, like the others), addressed to the service's owners (its own, else those of the nearest node above),
  else the task's requester, or to the names given. The answer by itself becomes the confirmed fact on the service. No
  model call; a person signed in to the dashboard only (never an API or MCP token, never a seat); at most 10 a person an
  hour. API: `POST /api/knowledge/ask` `{task | service, question, to?}`; the `ask.asked` row is the audit.
- **Answers become facts**: each answer is saved as a CONFIRMED fact under the person's name on the question's node
  (the service, its team, the company, or the task; an agent's question keeps it on the task and dop lifts the durable
  part, §5.6.15), source = the task; "save as fact" can be unticked, a secret is never
  saved. The answer card shows "saved as F123 on Billing API · undo"; undo archives the fact. Audit: `ask.asked`,
  `ask.answered`, `ask.fact-undone`, `ask.cancelled`. API: `POST /api/questions/<id>/answer` `{answers, save}`,
  `POST /api/questions/<id>/undo` `{fact}`; the Inbox lists `questions` and `questionsAnswered` (last day).
- **fetch_doc(url)**: core fetches one page of public documentation for the agent, only from
  `Policy.knowledge.docSites` (a host and its subdomains, or a host with a path prefix). https on 443 only, no user,
  no IP literal, no shell or template metacharacters, no encoded or relative path parts; every resolved address must be
  public and the connection is pinned to it; at most 3 redirects, each checked again; text/HTML only, 2 MiB read, cleaned
  to text and cut at `fetchChars` (default 20000); cached a day; `fetchCalls` (default 10) a task; `docs.fetched` and
  `docs.refused` in the Activity. Settings → Knowledge → Allowed doc sites offers a starter list (kubernetes.io,
  docs.aws.amazon.com, cloud.google.com/docs, learn.microsoft.com, docs.docker.com, nginx.org, postgresql.org/docs,
  go.dev/doc, nodejs.org/docs, man7.org) that is not on; "Propose this list" is a Policy change, W1 (§5.17).
- **Suggest answers** (owner request 2026-12-25; built): the "dop asked" card of a task in Clarifying has a
  "✦ Suggest answers" button. Core asks the small model (the learn step's, `Policy.context.learning.model`, routed as
  use `suggest`) to answer each question from: the task (ticket text, playbook, environment, service, last comments),
  the knowledge of its scopes (as a step gets it, cited F/D, plus search_knowledge and read_doc), the profile's
  configuration (Policy approvers and environments, intakes, tool servers with each ssh server's rules, sudo list and
  paths, credentials by name, type and repositories, agents, org units, services; never a value), and the read-only
  Gitea tools of the chat agent's granted server behind the chat's strict gate (a file read becomes source G1, G2, …).
  It answers through one tool, `answer_questions`. Core checks each answer: a cited source must be one it was given or
  read; no source, no answer; a text the redactor would change is dropped; an answer none of whose words is in what it
  cites is low confidence. Each item: the answer, its sources (links to the fact's node, the task), a confidence
  (high/medium/low) and a short why; what is not known stays open. The UI puts each answer into the field of its
  question, marked "suggested" with its sources (the cost, model and time once under the card); an open one stays
  empty and highlighted, and Send counts them ("Send 3 answers · 2 open"); the person edits and sends, open ones
  included (§5.6.20); nothing is sent by the button.
  A person signed in to the dashboard only (never an API or MCP token, never a seat); hidden without a model for the
  profile; refused (409) while the kill switch is on or the daily budget is spent; at most $0.05 a press, 8 turns and
  10 presses a person in ten minutes (429). Audit: `ask.suggested` (who, the model, the cost, the time, how many
  proposed and open, the sources by label; never an answer text) and `ask.suggestion.used` when the answer sent came
  from a draft (`unchanged` or `edited`, the share of the draft's lines kept). API:
  `POST /api/tasks/<key>/answer/suggest` → `{id, task, at, answers: [{index, question, status, answer, confidence, why,
  sources}], draft, model, costUsd, ms, looked}`; `POST /api/tasks/<key>/answer` takes `suggestion: <id>`;
  `GET /api/tasks/<key>` has `asked.suggest {show, on, why, model, usd}`.
- **The "dop asked" card drafts by itself** (owner 2026-12-30; built): the card of
  a Clarifying task drafts its answers when it shows, as the question card below does: the same model and cap (the
  chat's model, at most $0.50 and never more than `chat.usdPerReply`; this replaces the small model and $0.05 above),
  the same two extra rules (yes/no, consistent follow-ups), the same cache (per task and its round of questions; the
  task view carries it as `asked.suggestion`), limits, person's switch, Policy lock and audit (`ask.suggested` with
  `auto`). Only empty fields (or ones still holding the last draft) take a suggestion, marked "suggested by dop · why:
  …" with its sources, Use and Clear per question and "Use all suggestions"; the open ones stay empty and highlighted.
  With the switch off, the button alone drafts, as before. `POST /api/tasks/<key>/answer/suggest` takes `{auto?}` and
  answers `auto` and `cached` too; `asked.suggest` has `auto` and `autoWhy`. Nothing is sent by itself.
- **Suggested answers on question cards** (owner 2026-12-30; built): the question card of a step's ask (an ask of the
  step's agent, Before I start; not Ask a person) in Inbox → Needs you and on the task page drafts its answers by
  itself when it shows, and on its "✦ Suggest answers" button (`AskSuggester.suggestAsk`). The chat agent's model
  (`ChatService.modelOf`, else the small model), capped at $0.50 a draft and never more than the chat's cap of one reply
  (`Policy.chat.usdPerReply`, §5.10.23). Sources as above plus the step (T2), the recent task log and the results of the
  steps before (T3) and the Policy's limits (R); two more rules: a yes/no question is answered "Yes"/"No" (Да/Нет) and a
  reason, and a follow-up is answered consistently with the answer it depends on (open when that one is open). The
  same checks per answer; one without a source stays empty with its why. A draft is cached per ask and its questions
  (in memory, no state schema): every redraw of the card gets it with the Inbox (`questions[].suggestion`) and costs
  nothing; one auto draft at a time per ask; at most 20 auto drafts a profile in ten minutes; a failed auto draft is
  not tried again for 15 minutes; a press drafts again (10 a person in ten minutes). The card fills only empty fields
  (or ones still holding the last draft), marked "suggested by dop · why: …" with its sources, Use and Clear per
  question, "Use all suggestions" on the card; nothing is sent by core: only the person's Send answers. The person's
  switch "Suggest answers in question cards" (default on, audit `ask.suggest.setting`, Settings → Access → Rules &
  approvals → Chat) and `Policy.chat.suggestAnswers: false` (the whole profile) turn the auto drafts off; the button
  stays. Answers to a step's ask are a person's: `POST /api/questions/<id>/answer` refuses an API token or an agent
  (403). Audit: `ask.suggested` with `ask` and `auto`, and `ask.suggestion.used` with `ask`, `as` (unchanged/edited)
  and how many answers were sent unchanged, edited or cleared (never a text). MCP `answer_question`'s summary shows
  the cached draft ("dop suggested: …"), never a model call. API: `POST /api/questions/<id>/suggest {auto?}` →
  `{id, ask, task, at, auto, cached, answers: [{index, id, question, status, answer, confidence, why, sources}], draft,
  model, costUsd, ms, looked}`; `GET|POST /api/questions/suggest/setting`; the Inbox's and the task's `questions[]`
  have `suggest {show, on, auto, why, autoWhy, model, usd}`.
- **Gaps**: per node, how many questions tasks asked about it and how many are open (`GET /api/knowledge/gaps`); the
  entity page has a "Gaps" block with "+ Add fact" per open question, Knowledge → Overview a "Gaps N" tile.

#### 5.6.14 Remember this in the chat (owner request 2026-12-25; built)

"Adding and confirming knowledge should need far less manual work." A person states a fact in any chat (the Inbox
chat, a task's chat, a free question, a knowledge chat) and dop keeps it, without a form and without a second person.

- **How it is asked.** Prefix words, code only: `remember: …`, `remember that …`, `please remember, …`, `note: …`,
  `запомни: …`, `запомни, что …`, `запомните …`, `запиши: …`, `зафиксируй: …` ("remember to restart" is a request, not a
  fact). **＋ Remember** under a person's own message keeps that message. When the chat calls its model anyway, the
  chat agent has `remember_fact(text, where)` for "keep in mind that …" said in other words; nothing calls a model only
  to find the intent.
- **Where it goes**, code only: a node the text names (a service, host, cluster or runner first, then a team or
  department; the first named), else the conversation's own subject (the task's service, a finding's service, the
  node of a knowledge chat), else the one company when the tree holds nothing more specific. When it cannot tell, it
  asks in one line, "Where should I keep it?", with the places as buttons; nothing is stored before the pick.
- **What is kept.** ONE fact, CONFIRMED at once, the person as its author and confirmer (`source.kind = person`, note
  `remembered (prefix | action | model)`, the chat as its origin, the task when it is a task's chat): a person's own
  statement needs no second confirmation. The same text on the same node is "known already" with its id. A text the
  redactor would change is refused and the person told so (and a secret pasted into the chat is removed, §5.10.8).
- **Inline.** "✓ Remembered on build-1: … · F12 · confirmed as yours · the text names host build-1 · Undo · Move".
  Undo archives the fact (its history keeps it); Move puts it on another node from the card's list; the card shows
  "(moved)" or "Undone" as the fact stands.
- **Who.** A person signed in to the dashboard (or a terminal a person signed in) only: the words of an API or MCP
  token, a Hyperhands seat or an agent are answered "Not remembered: only a person …", and remember_fact is not offered
  to them. Undo and Move only by the fact's author.
- **Audit.** `knowledge.remember` (fact, node, why that node, via, chat), `knowledge.remember.ask` (the places offered),
  `knowledge.remember.refused` (secret, not a person, empty), `knowledge.remember.undo`, `knowledge.remember.move`.
- API: `POST /api/chat` as before; `POST /api/chat/<id>/remember {message}` (＋ Remember on an own message),
  `/remember/choose {message, node}`, `/remember/undo {message}`, `/remember/move {message, node}`; a chat message
  carries `data.remembered` (state saved | ask | duplicate | refused, text, fact, node, where, why, choices, via) and,
  when read, `data.rememberedNow` (status, node, where, moved, undone, chosen).

#### 5.6.15 Knowledge from answers (owner request 2026-12-25; built)

When a person answers dop's questions on a task, what lasts should not have to be typed again on the Knowledge page.

- **Which answers.** The answer to a task in Clarifying (the "dop asked" card, `POST /api/tasks/<key>/answer`) and an
  answer to an agent's question (ask_person, kind `step`). Before I start (kind `preflight`) and Ask a person (kind
  `person`) keep saving each answer as the fact itself (§5.6.13): their questions are about lasting things by design
  (owner, deploy method, change window), and a question about this task only (`env`) is saved on the task.
- **How.** One structured call, in the background of the answer: the learn step's small model, settings and budget
  (`spec.context.learning`: `usdPerItem` a call, `usdPerDay`, the kill switch; `model.usage` as `learn`). It gets the
  task, the questions and the answers (`[A1]…`, redacted) and splits them into facts, each **durable** (who owns it,
  how it is deployed or rolled back, where it lives, a rule, a window, who is on call) or a **one-off** of this task
  (this branch, today's numbers, "yes, go ahead"), with the answers it comes from.
- **Checks by code.** Evidence must be an answer it was given; the fact must share a word with that answer; a text the
  redactor would change or that looks like a log is dropped; at most 5 facts an answer.
- **Saved.** Durable facts CONFIRMED on the task's service (or its team, or the company, when the model says so),
  under the person's name (`source.kind = person`, note `answer:<task>`, why "from your answer on <task>", the task as
  origin): the person said it, so no second confirmation. A fact already there is "known already" and not saved twice.
  One-offs stay only on the task (in its audit and the answer itself). Without a service nothing is lifted.
  An agent's question keeps its answer as given on the task's scratchpad instead of the service, so only the lifted
  facts reach the service.
- **Shown.** In the task's chat and on the task page, a card "from your answer": "Saved as knowledge: 2 facts · Undo ·
  1 detail stayed on this task only", each fact with its node and "from your answer on PAY-12"; while it is being read,
  "dop reads your answer for facts that last…". The answered ask card in the Inbox has the same line. **Undo** archives
  what that answer saved (a fact known before is left alone); only the person who answered.
- **Asked again?** The triage prompt says never to ask what the knowledge given to it answers; a step's prompt has
  the facts of its service (§5.6.2), ask_person says to search first, and Before I start resolves a need from a
  confirmed fact the search finds (§5.6.13). So the next similar task finds the saved fact instead of asking.
- **Audit.** `knowledge.from-answer.start`, `knowledge.from-answer` (facts with ids and nodes, one-offs, dropped and
  why, cost, model, or why it was skipped), `knowledge.from-answer.undo`. API: `GET /api/tasks/<key>` has
  `answerFacts`; the Inbox's answered asks have `knowledge`; `POST /api/knowledge/from-answer/<id>/undo` (a person in
  the dashboard only).

#### 5.6.16 Confirm a branch (owner request 2026-12-25; built)

Confirming what waits for review one by one is slow when a person knows a whole part of the tree is right.

- **Where.** On a node's page and on the node beside the Tree: **Confirm all (N)** (N: the facts that wait on the
  node itself), or **Confirm all below (N)** when only the nodes under it have some.
- **One preview.** The proposed facts of the node, or, with "with everything below it" ticked, of its whole subtree:
  each with its text, node, where it came from (learned from a task, an agent's proposal, a template) and how sure; a
  box per fact, all ticked. A correction that would retire a fact a person wrote or confirmed is marked ("Replaces a
  fact a person confirmed: F1 …"). Starter facts with a `[to fill: …]` part are left out and listed (they need their
  answer first). The button says "Confirm 3 of 4".
- **One confirm.** The same rules as Accept all recommended (§5.6.9): a person signed in to the dashboard only (never
  an API or MCP token, never a seat); each fact is checked against the stamp the preview showed (its update time,
  status, node and text) and skipped with why when it changed or left the branch; each is confirmed as that person
  (a correction retires the fact it replaces, as always). One batch `knowledge.branch.batch` with the state of every
  fact before and after, one `knowledge.branch.item` per fact.
- **Undo** in the toast, and for 7 days by the batch id: each fact goes back as it was (proposed, and the fact its
  correction retired comes back); a fact changed since is left and said (`knowledge.branch.undo`).
- API: `GET /api/knowledge/branch?node=<id>&below=1` (the preview, read-only, with the batches of 7 days),
  `POST /api/knowledge/branch/confirm {node, below, items: [{id, stamp}]}`, `POST /api/knowledge/branch/undo {batch}`.

#### 5.6.17 Knowledge export and import (owner request 2026-12-25; built)

The knowledge of a profile, or one node of the tree with everything under it, as one file, and back
([knowledge-export.md](knowledge-export.md)). Knowledge only (facts, learned nodes and links, optionally the history),
never settings; read and written through the KnowledgeStore API.

- **Formats**: JSON, schema `dop.knowledge/v1`, lossless, with a digest of its nodes, facts and learned items; Markdown,
  a zip (or folder) of one file a node in folders as the tree, front-matter and a `<!-- dop … -->` line per fact for
  the ids and stamps, edited by hand and imported again. Either in an age file (passphrase or public key).
- **Secrets**: the redactor runs over every text on export and on import; what it finds is masked and listed (item,
  field, kind), never stored or shipped.
- **Import**: a plan first, nothing stored: nodes known, mapped (same id, same path, the only one of that kind and name,
  or the person's choice) or unknown (create as an accepted learned node, leave out, or put on another node); facts
  new, changed (by origin id), the same (text on the node), duplicate (≥ 60% of words alike, or twice in the file),
  conflict (changed here since the export), invalid, left out. Then one batch: facts as proposed (a changed one
  replaces the old when confirmed), or with their status only for a person's own export of the same profile
  (audited); the file's author, confirmer and times kept in `source.imported`. Undo retires the batch's facts, rejects
  its learned items and restores what it replaced, in one transaction; a fact edited since is left and named.
- **Who**: a person (dashboard with a code, or a terminal signed in as them), never an API token or a seat, as profile
  export. Dashboard: Knowledge → Export / Import, and on a node's page for its branch. Terminal: `dop knowledge
  export|import|imports|undo`. Audit `knowledge.exported`, `knowledge.import.applied`, `knowledge.import.undone`.

#### 5.6.18 Sources instead of typing (owner request 2026-12-25; built)

A page or a file that says how something works should not have to be retyped as facts.

- **Add a source** on a node's page (not on a task): **a link** on one of the profile's allowed doc sites (the
  Policy's `knowledge.docSites`, §5.6.4; fetched as fetch_doc fetches: https only, no private address, redirects
  checked again), **a file in a repository** (only a repository a Service lists in `repos`, read with that entry's
  credential and branch, as the docs import reads it; one text file up to 256 KB), or **an uploaded** Markdown or text
  file (up to 256 KB, read once).
- **Read.** One structured call with the learn step's small model, settings and budget (`usdPerItem` a call,
  `usdPerDay`, the kill switch; `model.usage` as `learn`), on the first 20 000 characters, redacted. It answers facts
  with the exact quote each rests on. Code drops a fact whose quote is not in the text, that does not share a word with
  its quote, looks like a secret or a log, or is more than 12 a read. The facts are **PROPOSED** on the node (never
  confirmed by themselves), `source.kind = import` by the person who added the source, note `src:<id>`, evidence = the
  link (or `owner/name path`, or `upload <name>`) and the quote, why "from the source <title>". A fact already there is
  not proposed twice.
- **Again every day** (links and repository files; from the core loop, three a tick): the same text (by its hash)
  costs no call. A changed text is read again: a new statement is proposed; one that changes a fact of this source is
  proposed as its correction (it replaces the confirmed fact when confirmed; a proposed one is archived); a fact whose
  quote is still in the text stays; a proposed fact the source no longer says is archived; a **confirmed** fact it no
  longer says is listed "No longer in the source" with **Retire** and **Keep** (a person decides).
- **Shown** in the node's "Add a source" panel: each source, when it was read, how many facts it gave and how many
  wait for review, a failed read with its reason, Read now, Remove (it is not read again; its facts stay).
- **Audit / registry:** `knowledge.source.added`, `.read` (hash, proposed, changed, gone, dropped and why, cost),
  `.gone` (retire or keep), `.removed`: the registry is the audit log, the knowledge store keeps its tables.
- API: `GET /api/knowledge/sources?node=<id>` (with the repositories and sites that may be named),
  `POST /api/knowledge/sources {node, kind: url|repo|upload, url | repo+path | name+text}`,
  `POST /api/knowledge/sources/<id>/read|remove|gone {fact, action: retire|keep}`; a person in the dashboard only.

#### 5.6.19 Recheck instead of asking (owner request 2026-12-25; built)

Before dop asks a person about a fact, it looks whether its systems already answer it.

- **Which facts.** What dop would ask about: a proposal of the learn step or of an agent that waits for review (not a
  correction), and a confirmed fact nobody changed for 90 days ("stale"). A fact looked at is not looked at again for 7
  days; one found the same and confirmed is fresh for 90 days.
- **Read-only looks** (`RecheckReader`s; serve gives the ones the install has): the imported docs of the node (the
  search over its repositories' Markdown, §5.6.3), the node's sources as they read now (links, repository files,
  §5.6.18), and, when dop runs in a cluster, the Deployments of the service's namespaces (names, replicas, images; one
  GET a namespace). Commands on hosts are not run for it: that needs a step with its approval (§5.4).
- **One cheap call** for up to 6 facts of a node with numbered evidence: the learn step's small model, settings and
  budget (`learn` in Spend; the kill switch), at most $0.30 a run and 30 facts a day. It answers same, different (with
  the fact as it should read) or unknown, with the evidence ids and the exact quote. Code keeps a verdict only when the
  quote is in that evidence; no evidence at all costs no call.
- **Same:** a stamp "checked <date>, by <what>" on the fact's row. A proposal is confirmed by `recheck` (as the learn
  step confirms what it is sure of), so nobody is asked; a stale fact is not stale any more.
- **Different:** a correction is proposed (it replaces the fact when a person confirms it), "<what> says: …"; the row
  says "checked <date>: <what> says otherwise · F<n>". The person is asked about the difference only.
- **Unknown:** nothing changes; the question is asked as before.
- **When:** each time the review questions open (once a visit; the toast says "dop checked 4 facts first: 3 the same
  (not asked)"), and nightly after 03:00 UTC from the core loop. `POST /api/knowledge/quick/recheck` (a person in the
  dashboard, as the quick answers). Audit `knowledge.recheck.start`, `knowledge.recheck` (counts, cost, why it
  stopped), `knowledge.checked` per fact (verdict, what it was checked by, the quote, the correction).

#### 5.6.20 One answer path for what dop asks a person (owner request 2026-12-27; built)

dop asks a person in two ways: a task in **Clarifying** asks its requester (§5.4), and a **plan step waits** for an
ask (`ask_person` of the step's agent, Before I start, Ask a person; §5.6.13) while the task is Executing. Both are
one thing to whoever answers (`task-questions.ts`):

- `questionsNow(task)`: the questions the task waits for now, as `{kind: clarify|ask, ask?, step?, questions[], at}`;
  a step in state `waiting` comes first. The task view has them (`asked` for Clarifying, `questions` for open asks).
- One answer path (`ApiServer.answerQuestions`): Clarifying → the answer is a ticket comment (as before, `ticket.comment`
  with `via`); a waiting step → its ask is answered (facts saved as in §5.6.13; an agent's question is lifted by
  §5.6.15) and the step's watch fires, so the step runs again with "What people answered". One free text for several
  questions is split by its numbers ("1. … 2. …"), else it answers the first. A person only (dashboard, terminal, the
  Claude connector after its confirmation); a draft made for another question round is refused (409).
- Used by the task page, the chat's answer card (§5.10.20) and MCP `answer_question` (docs/mcp.md), which now also
  answers a waiting step (summary with the step and its questions, a confirmation id, `confirm`). `task_status`,
  `explain` and `whats_waiting` say when a step waits for an answer.
- **Open answers** (owner request 2026-12-28; built). The "dop asked" card has one field per question (no numbered
  text with placeholders to find). A person may send some answers and leave others open; a choice beside Send says
  what happens to them, and Send is never refused for them: **Let dop decide the open ones** (the default; safe, as a
  step that changes anything still waits for approval) or **Ask again later**. The API takes `answers[]` (one per
  question, `""` open) and `open: decide|later` on `POST /api/tasks/<key>/answer` and `/api/chat/answer/send`; MCP
  `answer_question` takes a numbered text with gaps ("1. … 3. …", or "?") and `open`. Clarifying: the ticket comment
  is numbered, each open one with its line ("(open: dop decides. …)" / "(open: ask again later. …)"), and
  `answer.open` records which were left and how. The next triage is told the questions its numbers answer and what was
  left: a decided question is not asked again (a near-duplicate of it is dropped too) and the triage states its
  choice in `assumptions` ("<question>: <choice, why>"); core records `task.assumption` (shown as "dop assumed" on the
  task page and read by the plan and the steps; a question with no stated choice is "decided in the plan"). A
  question for later is asked again with the next round, if dop asks anything again. A waiting step's ask gets the
  line as the answer of an open one (never saved as a fact), so the step's agent decides it and says so, or asks again.
  Asking all of them later sends nothing (400). The chat's answer card is the same: an answer the chat could not give
  is an open field, editable at once.
- **One question per thing** (owner request 2026-12-28; built). The triage is told to ask each missing thing once,
  and core collapses near-duplicates before it asks (`question-dedupe.ts`: the meaning words of one are all in the
  other's, with synonyms such as repository = repo, environment = env; the question that says more stays): core's own
  "What is the repo?" next to "Which repository holds the alert rule?" is asked once (`question.deduped` in the
  audit). Questions stored before are collapsed when read (`askedOf`), so every view and the answer fields show one.

#### 5.6.21 Knowledge after a task (owner request 2026-12-28; built)

A task that changed something may have made facts false: the ones it used and the ones about what it touched. dop
checks them once, right after the task, and again when the task's pull request is merged (the change is live then).

- **When** (`knowledge-after.ts`, the core loop, at most once a minute, one check a turn): a task ends **Done** or
  **Failed** and it changed something: a W0/W1 step ran, a command of a write tier ran, a file was written, a pull
  request was opened, a config change was approved or saved. A read-only task only when what it saw contradicts a fact
  it used (a proposal from the task that replaces a fact: the learn step's "contradicts", an agent's `replaces`). And
  when the task's pull request is merged: dop asks the tracker of its repository at most every 15 minutes for 14 days
  (`pr.merged`, once). Each trigger once, for tasks that ended in the last 7 days and after checks began in the
  profile; a person may press **Check now** on the task page. A run that could not start (off, the kill switch, a
  budget) does not use its trigger up.
- **What goes in.** The facts the task cited (its step context, its knowledge searches, `F<id>` in its plan, step
  results, verification and report), then the facts of the same service and nodes, best BM25 match to the change
  (with the task's title and theme tags) first, then the newest: at most 40, retired and task-scratchpad facts left out.
  The change as at most 40 numbered lines `C1…`: the steps with tier and state and their result, the commands with
  their tier and exit code (and the tail of a failure), the files written, the pull request (repository, branches,
  title, files), the config, the verification, the report, the merge, the contradiction. Every line is cut short and
  everything passes the redactor (#369) before the call; what comes back passes it again.
- **One cheap call** (`spec.context.recheck`: `model`, `claude-opus-5-6` by default; at most `usdPerCheck` $0.35 a check,
  `usdPerDay` $1 a day; stage `recheck` in Spend). Per fact the change speaks about: **still-true** (with the C lines
  that show it), **outdated** (the fact as it reads now, why, the lines) or **unsure** with ONE read-only look: an
  allow-listed read tool (`k8s_list`, `k8s_get`, `k8s_describe`, `k8s_events` on the cluster dop runs in; `search_docs`
  over the imported docs). Plus **new** facts the change shows. Code checks every answer: the evidence must be a line
  it was given, a fact must be one it was given, a text the redactor would change, a log line or the same text is
  dropped.
- **Effects.** Still-true: a stamp `knowledge.checked` "checked <date>, by task OPS-7" (the stamp of §5.6.19; no
  question for anyone). Outdated: a proposal that replaces the fact (learned, `by: recheck`, from the task); the old fact
  stays until it is accepted, then it is retired with its history. Unsure: the look runs as a small follow-up, read
  tier only (never a write; a tool outside the list, or one the install lacks, is not called), each look an audit row
  `knowledge.recheck.verify`; then a second small call within the same `usdPerCheck` decides with the look (`V1…`) as
  evidence. Still unsure: a stamp "unknown", nothing else. New: proposals on the node they are about.
- **Review.** The proposals are learned facts from the task, so the review groups them like any learned facts and the
  standing auto-apply policy (§5.6.9) applies them by its own scopes (facts; conflicts for a replacement of a person's
  fact). Knowledge → To review shows one card per check of the last 14 days that still has something to decide:
  "Knowledge after OPS-7: 2 outdated, 1 new, 5 verified", each item with its link, **Accept all** (every proposal that
  still waits, in one batch, audited `knowledge.recheck.accepted` with the state before and after) and **Undo** (the
  batch is put back, the proposals that still wait are rejected, the check's stamps no longer count; one a person
  accepted on their own is left and said). A person only, never an agent or a token. On the List the cards come under
  the items (the week's chart, then what you press, then "Knowledge after tasks (N)"), folded when there are more than
  two; on Details they stay above the desk (owner 2026-12-30). The task page has the card
  "Knowledge after this task" with Check now.
- **Not checked for a while.** A fact neither changed nor found still true for `staleDays` (default 90) is marked "not
  checked for a while" on the Knowledge pages, with the filter of the same name (it was "stale": not changed for 90
  days).
- **Stops.** Off (`on: false`), the kill switch, the profile's daily budget, no model, the day's re-check budget: no
  call. The Policy in dry-run: the check runs and the card says what it would do; nothing is stamped, proposed or
  looked at. The daily brief (MCP `daily_brief`) says "After 3 tasks dop re-checked the knowledge: 2 outdated, 1 new,
  5 verified; 3 wait in Knowledge → To review."
- **API.** `GET /api/knowledge/after` (14 days; `?task=` every check of one task), `POST /api/knowledge/after/check`
  `{task}`, `POST /api/knowledge/after/<run>/accept`, `POST /api/knowledge/after/<run>/undo`. Audit
  `knowledge.recheck.start` and `knowledge.recheck` (with `after: true`: trigger, mark, counts, items, cost, why),
  `knowledge.recheck.verify`, `knowledge.checked`, `knowledge.recheck.accepted`, `knowledge.recheck.accept-undone`,
  `knowledge.recheck.undone`, `pr.merged`.

#### 5.6.22 Claims: who said it, what it rests on, when it was true (owner request 2026-12-29; built)

A wrong fact should show why it was believed, and a fact whose ground goes should say so by itself.

- **Three answers, all optional**, in the fact's `source.claim` (JSON): no table, column or schema version changes, and
  undo, combine and every store carry them. A fact written before reads as a claim through `claimOf`, and nothing is
  rewritten: a person's fact was said by them, `evidence` is its ground as text, `expires` its planned end.
  - `said`: the person who said it, apart from who or what wrote it down (`source.by`). Without one, a learned or an
    agent's fact is its own conclusion.
  - `basis`: at most 10 grounds: the words of an imported document (service, repository, path, commit, blob, quote), the
    words of a source (§5.6.18), another fact, what a system answered to a recheck (§5.6.19) and when, or text (a
    link, a step of a task). Code can check the first three.
  - `from`, `to` (days, UTC), `wrong` (never true).
- **Checked when given.** A quote has to be in the document word for word (white space, case and Markdown emphasis
  aside; at least 8 characters), a fact has to be confirmed and not over; otherwise it is refused, so an agent cannot
  make up a source. A document labelled internal is never quoted: a fact has more readers than it has. No secrets.
- **Watched by code, no model.** At once when a knowledge base changed (`KbSync.onChange`) and once a minute from the
  core loop; a document is read only when its blob is another one, and a moved file is followed. A fact none of whose
  checkable grounds holds is **in doubt**; when one is back the doubt goes. A source's quotes are looked at when the
  source is read. A file labelled internal later: its words are taken out of the fact.
- **A doubt hides nothing.** The fact is found and given to steps as before, with `{IN DOUBT: why}` after its text. The
  check never confirms, changes or retires a fact, and a check is not an edit (`updated` stays).
- **A person decides**: *Still true* (on their word: the grounds that failed are dropped), *No longer true* (it ends on a
  day), *Never true* (out of the past as well). The node's page has the filter **In doubt**.
- **The past by the day.** A correction with `from` ends the fact it replaces on that day. `as-of` finds what was held
  true on a day, retired facts too; a proposal that was turned down never was. Documents have no past here.
- **Who gives them**: a person over the API, `propose_fact` (`doc` with `quote`, `rests_on`, `said`, `since`), the
  sources, the document import and the recheck. In an export they are kept; an import keeps the name and the day, and
  turns the grounds into text, since ids and checks are the other profile's.
- API: `POST /api/knowledge/facts {…, said, from, to, basis: [{doc: "D12", quote} | {fact: "F3"} | {link}]}`,
  `POST /api/knowledge/facts/<id> {action: still | ended | never, day}`, `GET /api/knowledge/doubts`,
  `GET /api/knowledge/as-of?day=2026-12-01&q=…`. Audit `knowledge.claim.doubt`, `knowledge.claim.cleared`,
  `knowledge.still`, `knowledge.ended`, `knowledge.never`.

#### 5.6.23 One timeline per task (owner request 2026-12-30; built)

A task's page tells its story in one place, whatever it came from: the person reads one list instead of five.

- **What it shows**, in time order, each item with its source (Jira, Slack, Gitea, Linear, GitHub, dop or a person):
  the ticket's creation and the changes a whole read of it finds later (status, title, description); every comment on
  the ticket, an edit as an item of its own (the earlier version marked *edited*, its Markdown kept), a deletion in the
  tracker as an item and on the comment it removed (struck); the Slack thread (linked, each message, a message only
  maybe about the task); the files of both places with why one was not kept; dop's plan, its steps as they ended, a
  blocked or retried step, approvals asked and given, questions and answers (each answer under its question), what dop
  assumed, every change of state; every message sent, by a person (the Reply box) or by dop itself, and one dropped;
  the findings and alerts that joined the task.
- **Where from.** Only what the page reads already: the task's audit rows (the per-task index), its plan, steps and
  outbox. No table and no schema change; on a store cluster no read of its own (at most 3 round trips, pinned in
  record-pages.test.ts).
- **No duplicates.** A comment the tracker gives back after dop sent the same text there (§7.2; Jira marks dop's own,
  and a text match within a week after the send catches the rest) is the sent item, not a comment; the same Slack
  message heard twice is one item.
- **On the page** (Steps tab, under the plan): the ticket's description on top, then one line of chips in the style of
  Connections (All, the sources, the kinds: comments, messages (of the Slack thread), files, steps, approvals, questions, status,
  sent, alerts, ticket; each with its count, several at once) and **Oldest first / Newest first**, remembered in the
  browser. 50 items at a time, **Show earlier (N)** for the rest. Where the next message goes (the end, or the top when
  newest first): what waits under To send and the Reply box. It replaces the lists *Comments on the ticket*,
  *Files of the ticket*, *Said in Slack* and *Messages sent* (the Files chip is that list). Live: a new item comes in
  with the page's own redraw on the event stream (coalesced, §11), with as many items as are shown.
- API: `GET /api/tasks/<key>/timeline?order=asc|desc&limit=50&before=<item id>&source=jira,slack&kind=comment,file`:
  `{items, more, cursor, total, all, sources, kinds}`; an item is `{id, at, source, kind, who, title, text?, markdown?,
  comment?, edited?, deleted?, file?, to?, where?, outbox?, discarded?, failed?, maybe?, href?, state?}`; `before` is the
  `cursor` of the page before. At most 500 items a page.

### 5.7 State store: dop's own store (owner decision 2026-12-30; SQLite before it, 2026-12-04, Q13)

**Decision.** All of the operator's own state lives in its store: one per profile (§9.1.1), behind the `StateStore`
interface. It is **embedded in core** (`DOP_STORE` unset or `kurwa-embedded`), or a **cluster of three replicas**
(`DOP_STORE=kurwa`, §5.7.4). SQLite, which held the state until 1.8.0, is gone, and so is the double write that moved
it; an install from before starts empty. There is no separate database container on the laptop.

#### 5.7.1 Layout

`data/<workspace>/kurwa/`: one collection per table (`<profile>.row.t.<table>`, the config `<profile>.cfg.t.<table>`), one
record per row, the schema version beside them. The tables are declared in `record-schema.ts` (`@devops-operator/state`);
a new version needs its step in `record-upgrade.ts` (ADR 0001 §2.6). The knowledge (§5.6.1) is in the same store, with
its own text index.

| Table | Key | Used for | Durability | TTL / retention |
|---|---|---|---|---|
| `seen` | `(source, id)`: `jira:<issue>:<comment-id>`, `slack:<channel>:<ts>` | every Jira change and Slack event is handled once, even after a restart | `NORMAL` | 30 d |
| `once_step` | `<task>:<step>:<plan-hash>` | **exactly one execution of a W0/W1 step**: `INSERT OR IGNORE` decides the single winner, so a crash, a retry or two agents racing cannot run `terraform apply` twice. Also holds the lease (owner, expires) and the fencing counter | **`FULL`** (fsync) | 90 d |
| `once_post` | `<task>:<message-hash>` | the bot never posts the same comment twice | `NORMAL` | 7 d |
| `deny` | `aws:<account>`, `gcp:<project>`, `repo:<name>`, `cmd:<hash>` | the fast blocklist the policy engine checks before every tool call (the rules stay in `Policy`) | `FULL` | none |
| `tasks`, `plans`, `steps` | task key | lifecycle state, plan versions, step results | `FULL` on state changes | kept |
| `approvals` | `<task>:<step>` | who approved what and when; a unique index stops a double approval | **`FULL`** | kept |
| `audit` | autoincrement + hash chain | every tool call, command, diff, approval, model call and message; append-only, each row stores the SHA-256 of the previous one | `FULL` | kept, exportable to JSONL |
| `quota` | window name | Claude window, Jira and Slack rate limits (token bucket) | `NORMAL` | window |
| `task_tags` | `<task>:<tag>` | theme tags for recurring-work analysis (§5.11) | `NORMAL` | kept |
| `checkpoints` | task key | path + hash of the agent checkpoint file on the volume | `FULL` | until Done + 30 d |
| `step_journal` | `(task, plan version, step, call n)` | every changing tool call of an agent step: intent before the call, result after it (§5.7.5); fenced by the step's `once_step` claim | `FULL` | 90 d |

- **One writer.** Core is the only process that writes the store. Workers never touch it; they ask core through the broker
  and MCP. Commands beside a running core are done by core itself, over a socket (docs/laptop.md, The store).
- **One transaction per change.** A method that writes sends all its puts, deletes and conditions as one transaction: all or
  none. Claims, approvals, deny and audit are on the disk before the call returns.
- **Expiry.** A TTL column plus one sweep per hour, which also wakes from idle only then. Nothing runs when nothing happens.
- **Fail closed.** If the store cannot be written (disk full, the cluster away), W0/W1 steps stop and the UI says why. An
  error is never read as "not seen".
- **Backup.** Core copies the embedded store every day into `DOP_BACKUP_DIR`, opened and every chain verified; the cluster
  has its own (docs/backup.md, ADR 0001 §2.5).

#### 5.7.2 A shared dedup store: optional

A **team installation** with several operators on different machines may need one shared dedup layer (`seen` / `once`) that keeps working
when a machine is down. Then `seen` and `once_*` can go to a shared store over the Redis protocol (`SET NX EX`, `EXISTS`), and everything
else stays in dop's store. It is off by default, and nothing in v0.x depends on it.

#### 5.7.4 The store cluster (owner GO 2026-12-26)

`DOP_STORE=kurwa`: Raft, three replicas, every write committed by a majority. Settings: docs/install.md.

- **Synchronous over an asynchronous client.** `StateStore` is synchronous, the cluster client is not: the client runs in a
  worker thread, core waits on a shared word (`Atomics.wait`) for at most `DOP_STORE_CLUSTER_TIMEOUT_MS` (15 s; one
  attempt of the client may take all of it: a shorter attempt only sends a slow read again on top of the first). After a
  timeout or an unreachable cluster, calls fail at once until a probe finds it again (a read probes by itself, at most
  every 3 s, while a replica answers the worker's look). Away is never fatal: the loop skips its turn, the event streams
  wait with a growing pause (1 s to 30 s), requests answer 500, and a failure of the store being away that escapes a
  timer or a promise is logged by the serving process's last guard instead of ending it.
- **Names.** A profile's names carry its prefix; `DOP_STORE_CLUSTER_NS=none` keeps them as they are (one profile).
  The prefix is the profile's folder name when it has 40 characters or fewer (unchanged since the cluster mode came);
  a longer name is its first 31 characters, a dash and 8 hex characters of the SHA-256 of the whole name (40 in all).
  One namespace per profile: `serve` refuses at the start two profiles in one namespace and, with `NS=none`, more
  than one profile; a process refuses to open a second profile in a namespace it holds; a new profile whose namespace
  is an existing profile's (a name, a data folder or an archived profile) is refused when it is proposed and approved.
  Two installs on one cluster are not told apart by the prefix (no install id: an existing install would lose its
  names): give each install its own cluster.
- **One writer per profile.** The writer lease `<profile>.mirror.writer` (30 s, renewed every 10 s in the worker); every
  write is `fenced` by it, so a core that lost the lease (a long pause, a second core) cannot write.
- **Security.** Mutual TLS from a mounted client Secret (`DOP_STORE_CLUSTER_TLS_DIR`) or three files, read again per
  connection, and a client token from `DOP_STORE_CLUSTER_TOKEN_FILE`. TLS or a token asked of a client without them is
  refused at open.
- **Placement.** `DOP_STORE_CLUSTER_PODS=<namespace>/<selector>`: core lists those pods (at most once a minute, in the
  background) and shows on how many nodes the replicas run.
- **Pollers** (`DOP_POLLERS_CLUSTER=on`, Node pollers): a lease per poller, an effect-once mark per period, and a
  fenced mark before every push; any cluster error leaves the decision to core's API (§11.1.1) for 30 s. The Go
  pollers do not use the cluster yet.

#### 5.7.5 The step journal: changing calls inside a step (owner GO 2026-12-31; first slice built)

The `once_step` claim makes a step run in one core at a time and never again once it is done or failed. It does not
make a step's effects happen once: an agent step is one model session with many tool calls, and a core that stops in
the middle of it (a deploy, a crash, a store stall) leaves a step that starts again from its prompt, in a new worker.
The journal closes that gap for the calls that change something. Research and evidence: the durable-execution report
of 2026-12-31 (23 steps cut off and started again in 14 days of the live audit; no duplicated side effect yet, by luck
of timing).

- **What is journaled.** In the agent step's tool wrapper, only calls that change something and that the policy lets
  run now: `run` and `ssh_run` of a tier above R, MCP tools of a write tier, and the Gitea write tools. Reads, refusals
  and a card for a person are not journaled. Each call gets a row (`step_journal`, schema 30) **before** it runs (the
  intent: tool, where, tier, the SHA-256 of the tool and its arguments, the arguments redacted and cut to 2 000
  characters) and its result **after** it (done or error, redacted, cut to 4 000 characters, the end time). The rows are
  keyed by task, plan version, step and the call's number in the step; each carries the attempt (the audit row of the
  step's last retry) and the model session that made it.
- **Fenced.** Every journal write checks, in its transaction, that this core still holds the step's claim (owner and
  fence) besides the store's writer lease. A core whose claim was taken over writes nothing, and its call does not run.
  An intent that cannot be written means the call does not run either.
- **When the step starts again** (the same attempt: no retry by a person since):
  - *In doubt.* A row with an intent and no result: the call may have run, or half ran. The step blocks for a person,
    like a step core runs itself (`step.core-run.started`): a `journal.in-doubt` and a `step.blocked` row, the task
    Blocked with a reason that names the call, its target and when it started, and a Needs-you item with Retry. Nothing
    runs again by itself; the failure analysis files it under "a person" (`in-doubt`), so autofix never re-runs it.
    Retry starts a new attempt, whose journal begins empty.
  - *Recap.* Otherwise the new session's prompt lists the journaled calls of the step with their results ("these
    already ran; do not repeat what is done"; `journal.recap`). A Claude session resumed after a person's pause keeps
    its own memory and gets no recap.
  - *Replay.* A call identical to a journaled one of an earlier session (the same tool and hash; the prose fields why,
    risk and estimate do not count, nor JSON spacing) gets the recorded result, marked "not run again", and runs
    nothing (`journal.replayed`). Each recorded call is given back once per session: a call made twice before is given
    back twice, a third one runs. A failed call is given back failed.
  - *State in the identity.* A command whose effect depends on the work folder carries that state in its hash, read
    in the worker just before the call: `git push` the local HEAD and the remote tracking refs, another git write the
    worker itself, HEAD and `git status`, `kubectl apply|create|replace -f`, `helm install|upgrade -f|--values` and
    `terraform apply <plan file>` the sha256 of those files. A push after new commits, or an apply of an edited
    manifest, is another call and runs; on the core host (no workers) the arguments alone are the call.
  - *Rerun on purpose.* `run`, `ssh_run` and MCP write tools take an optional `rerun` with one sentence why. It is
    allowed only in a session whose prompt had the recap, is audited as `journal.rerun` (the reason, the call it
    repeats), is not part of the call's identity, and the call still goes through the tier and approval gate as any
    other.
- **Approval.** An approved W1 ssh command is journaled like any other: a re-run of the approved step never sends it a
  second time, whether core stopped during it (in doubt) or after it (replay).
- **Kept** 90 days, swept with the claims. The migration (schema 29 → 30) only adds the table; no row of before changes.
- **Not yet** (later slices): booking a session's cost as it goes (a killed session is still not booked), keeping the
  output draft, a pull request branch chosen by core, an idempotent rollout restart, backoff on re-kicks of a parked
  task, and the journal on the task page beside the session screen.

### 5.8 Laptop footprint (estimate, to be measured in the MVP)

| Container | RAM | CPU (typical) | Disk |
|---|---|---|---|
| core (coordinator, scheduler, policy) | 350–450 MB | 1–3% | — |
| ui | ~100 MB | < 1% | — |
| state + memory: the embedded store inside core (no container) | about +17 MB in core with 300k keys (measured with SQLite, §5.9) | 0 idle | < 0.1 GB per workspace in the first year |
| connectors + MCP servers (Atlassian, Slack, GitHub, AWS, GCP) | 400–600 MB total | 1–2% | — |
| embedder (multilingual-e5-small, ONNX; §5.6.1) | 200–300 MB *estimate* | ~0 idle, a burst per fact or query | ~0.2 GB image |
| docker-proxy | ~15 MB | 0 | — |
| **each working task agent** (Agent SDK/Claude Code + toolbox) | 0.6–0.8 GB | 2–10% while running commands | ~0.1–0.3 GB scratch |
| paused agents | 0 (checkpoint on the data volume, container removed) | 0 | — |
| images (toolbox with aws-cli, gcloud, terraform, kubectl… ≈ 3–4 GB; the rest ≈ 2 GB) | — | — | **≈ 6–7 GB** |

- **Idle**: about 1.5–2 GB RAM. **WIP 3 agents**: about 3.5–4.5 GB RAM, a few % of CPU on a modern laptop and about 8 GB of disk.
  The model runs in Claude's cloud, so the laptop needs no GPU and no model memory.
- Memory and CPU limits are set per container in compose. The WIP limit is also capped by free RAM: the scheduler does not
  start an agent if free RAM is below 1.5 GB.
- The UI shows live `docker stats` per container, plus memory store stats (facts, reads, writes, search latency, size).

### 5.9 Storage bench, measured 2026-12-04 (`bench/agent-stores/run.sh`)

Before choosing where the operator keeps its state, we compared ready-made stores on the operator's real workload.
- **Setup.** One run on a Debian VM with 12 vCPU and Docker, nothing else running. 300 000 keys `seen.slack.C02PLAT.1733318281.<n>` (≈ 33 B, TTL 30 d),
  then `EXISTS` on a present key and "claim once" (`SET NX EX` / NATS KV `create` / a Restate virtual object / SQLite `INSERT OR IGNORE`).
- **One driver.** Every networked store is driven by the same Node client (8 concurrent callers, 10 s), so client overhead is equal.
- **SQLite is embedded,** so its numbers are per call in one thread, without a network: compare it with the embedded mode, not with the servers.

| | Redis 8 | NATS 2.15 KV | Restate (+ Node service) | SQLite (in Node) |
|---|---|---|---|---|
| idle, empty: RSS | 33 MB | **9 MB** | 307 MB (+ 21 MB) | **+0.5 MB** over bare Node (8.9 MB) |
| idle, empty: CPU ms / min | 449 | 82 | 3 429 | **0** |
| load 300k keys (64 in flight) | **8 s** | 50 s | 956 s | 35 s (one thread, autocommit) |
| `EXISTS`, 8 callers | 22.8k/s, p99 1.1 ms | 3.7k/s, p99 7.9 ms | 92/s, p99 148 ms | **139k/s, p50 6 µs** |
| claim, 8 callers | **20.2k/s, p99 1.2 ms** | 4.0k/s, p99 6.7 ms | 55/s, p99 795 ms | 10.4k/s p50 20 µs (`NORMAL`); 72/s with fsync per commit (`FULL`) |
| after load, idle: RSS | 60 MB | 150 MB | **1.58 GB** (+ 75 MB) | **17 MB** whole process |
| after load, idle: CPU ms / min | 339 | 278 | 2 687 | 0 |
| disk, 300k keys | 23 MB | 59 MB | 440 MB | **18 MB** |
| image | 174 MB | **43 MB** | 552 MB | — (in the operator image) |

**What it means for the operator:**
- **Speed does not matter much here.** The operator does ~0.1 operations per second on average and maybe 50 at a peak; one Claude call takes seconds.
  Idle cost matters more, because the operator runs on a laptop all day.
- **Restate is not a key store.** Each claim is a durable invocation through its log, which is the right tool for *workflow steps* (tens per task) and
  the wrong one for event dedup (thousands a day). Its idle cost (307 MB → 1.6 GB, 3.4 s CPU per minute) rules it out on a laptop.
- **Durable execution, built 2026-12-31** without a workflow engine or a library: the step journal in dop's own store (§5.7.5).
  dop's steps are model sessions, which no engine can replay; what they need is a write-ahead row per changing call, a
  block when a call is in doubt, a recap and a replay of an identical call. No new process, dependency or database: the
  DBOS-style SQLite or Postgres steps once noted here would have been a second store, and SQLite is gone from dop (§5.7).
- **NATS** is the lightest server (9 MB, 43 MB image) with watch and CAS. But every call costs ~2 ms here, and it is one more process.
- **SQLite inside core** costs almost nothing (17 MB for the whole Node process with 300k keys, 0 CPU idle) and is the fastest by far. Its `NORMAL` mode can lose
  the last commits on a power cut, but not on a process crash. `FULL` (fsync per commit) is 72/s, so W0/W1 step claims, approvals and audit
  use `FULL` (a few per task), and dedup keys may use `NORMAL`.
- **Replaced 2026-12-30:** the state is in dop's own embedded store, or its cluster (§5.7); SQLite is gone. The decision below is kept as it was.
- **Decided 2026-12-04:** the operator's own state (seen / once / deny, tasks, approvals, audit, memory) goes to **SQLite in core**: one file per workspace,
  the same `StateStore` interface, Postgres in Kubernetes mode. See §5.7.

### 5.10 Declarative agents: a kagent-like resource model (owner decision 2026-12-04)

The model follows kagent. kagent (CNCF Sandbox, Solo.io) defines agents, tools and models as Kubernetes resources.
We take the same idea and keep our own intake loop. **Agents, models, tools, credentials, playbooks and policies are resources with the
same YAML shape.** Core runs what the resources say, and nothing about an agent is hard-coded.

- **Stored in dop's store, edited in the UI** (owner decision 2026-12-04, §5.10.6). It is the source of truth;
  YAML is the import and export format (`devops-operator apply -f`, `export`), and git is optional.
- **Docker first.** On an empty store, core imports `./agents/**/*.yaml` once.
- **Kubernetes later.** The same files are applied as CRDs, and core runs as a controller (§5.10.4).
- **Not in kagent, and kept:** Jira/Slack intake, the task lifecycle (§7), approvals per tier (§9), the shared memory (§5.6) and the board.

#### 5.10.1 Resources

`apiVersion: dop.hypersurgery.dev/v1alpha1` while it is local. The API group name for the CRDs is open (Q9).

| Kind | Says | Example |
|---|---|---|
| `ModelConfig` | which Claude, through which route (subscription / API / Bedrock / Vertex), effort, token budget | `opus-plan`, `sonnet-exec`, `haiku-triage` |
| `ToolServer` | a set of tools: an MCP server (stdio in the worker, or HTTP), a CLI toolset in the worker image, or an A2A agent; **every tool maps to a tier** | `aws-cli`, `github-mcp`, `atlassian-mcp`, `kubectl` |
| `Credential` | how to mint a short-lived credential for a task: STS assume-role, GCP impersonation, GitHub App token, Bitbucket app password from a secret store | `aws-nonprod`, `aws-prod`, `gh-app` |
| `Agent` | a role (`coordinator`, `task`, `specialist`), its `ModelConfig`, instructions, allowed tools (a subset of `ToolServer`s), memory scopes, limits, optional A2A exposure | `coordinator`, `task-default`, `terraform-specialist` |
| `Playbook` | when it applies (JQL, labels, text hints), which `Agent`, required inputs, steps with tiers, verification, rollback (§8) | `p6-terraform-change` |
| `Policy` | tier rules per environment, approvers, the X list, budgets, working hours | `default`, `prod-strict` |
| `Source` | a connection to another operator that feeds findings (§5.11.2): its type (`skt`, `subnet`, `alert`, `alertmanager`, later `vpa`, cost tools), the clusters or API it is read from, the read-only credential, and `enabled` | `skt-prod-eu`, `subnet-aws-org`, `alert-prom-prod` |
| `Intake` | where work comes from: a Jira project with JQL, Linear teams and labels, the labelled issues of a Gitea repository, Slack channels, which coordinator gets it | `platform-jira`, `devops-slack` |
| `Workspace` | **one job** (employer or client): the isolation boundary for intake, credentials, SSH, memory, state, policy, network and the Claude route (§9.1) | `acme`, `globex`, `personal` |

```yaml
# agents/agents/terraform-specialist.yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: terraform-specialist, labels: { team: platform } }
spec:
  role: task
  model: sonnet-exec                      # ModelConfig
  instructions: prompts/terraform.md      # file next to the YAML, versioned with it
  tools:
    - server: terraform-cli               # ToolServer
      allow: [fmt, validate, plan, show]  # R tier; apply is not in the list, so it is never offered
    - server: github-mcp
      allow: [create_branch, create_pull_request, add_comment]   # W0
  credentials: [aws-nonprod, gh-app]      # minted per task, ≤ 1 h, revoked at the end
  memory: { read: [service, ancestors, dependencies], propose: [service] }   # the knowledge tree (§5.6.2)
  limits: { maxTurns: 60, budgetUsd: 3, wallClock: 2h }
  a2a: { expose: false }
```

```yaml
# agents/tools/aws-cli.yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: aws-cli }
spec:
  type: cli                               # cli | mcp-stdio | mcp-http | a2a
  image: dop-toolbox
  tools:
    - { name: describe, match: "aws * describe-* | aws * list-* | aws * get-*", tier: R }
    - { name: logs,     match: "aws logs (filter|get)-*",                          tier: R }
    - { name: write,    match: "aws *",                                            tier: W1 }   # anything else
  deny: ["aws organizations *", "aws iam delete-*", "aws cloudtrail stop-logging"]           # X
```

#### 5.10.2 Rules

- **The config store is the source of truth** (§5.10.6). People edit resources in the UI or with `devops-operator apply -f`; every save is a new version.
  A change to a `Policy`, an `Agent`'s tools and credentials, or a `ToolServer` that lowers a tier or drops a deny rule is W1: it needs a second person's approval, like a prod apply.
  A `Credential` only names where a secret lives: anyone signed in adds or changes one at once; granting it to an agent is the W1 step.
- **Validated before use.** Every resource has a JSON Schema generated from the TypeScript types. `dop admin validate` runs locally and in CI.
  An invalid file is reported in the UI and is not loaded, and the previous good version stays in force.
- **Pinned per task.** A task runs on the resource versions it started with (the version numbers are recorded in the audit). A change applies to new tasks only.
- **Least privilege by construction.** An agent gets only the tools listed in its `Agent` and only the credentials named there. The policy engine
  (§9) still checks every call. A ticket cannot widen this: text in a ticket never edits a resource.
- **Status.** Each resource shows `Ready`, `Invalid` (with the error) or `Degraded`, for example when an MCP server is not reachable, together with
  the version and the agents that use it. These are shown in the UI and `dop get agents|tools|models|playbooks`, kubectl style.

#### 5.10.3 Docker mode (v0.1)

```
./agents/
├── models.yaml            ModelConfig × 3
├── intake.yaml            Intake: Jira JQL, Slack channels
├── policy.yaml            Policy: tiers, approvers, X list
├── credentials.yaml       Credential: names of keychain items, never the values
├── tools/*.yaml           ToolServer
├── agents/*.yaml          Agent (+ prompts/*.md)
└── playbooks/*.yaml       Playbook
```

- The folder is the seed and the export format, not the running config: on an empty store core imports it once; after that `apply -f`
  imports a changed file as a new version (validated, W1 where it applies), and `export` writes the store back to this layout.
  A worker container is started from the `Agent` and its `ToolServer`s:
  the image, the MCP servers inside, egress to the hosts the tools need.
- Root secrets come **only from the OS keychain**, through the host keychain bridge (§9.1.2). `Credential` only names them.
- Layout with several jobs: `./agents/_shared/` (agent and tool definitions, no credentials) and `./agents/<workspace>/` (its `Workspace`, `Intake`, `Credential`, `Policy`, `ModelConfig`, playbook overrides).

#### 5.10.4 Kubernetes mode (v1.0)

| Docker | Kubernetes |
|---|---|
| the profile's store, edited in the UI or with `apply -f` | the same YAML as CRDs (`kubectl apply`, Argo CD / Flux); the UI then edits the CRDs |
| core + docker-proxy start worker containers | a worker is a **Pod** per task, in its own namespace (built: `--workers kubernetes`, below) |
| `Credential` → STS / impersonation from local keys | IRSA (AWS), Workload Identity (GCP), Vault; no static keys |
| egress allow-list proxy | the same proxy plus a `NetworkPolicy` per worker |
| the embedded store of each workspace in core | the same, or the store cluster (§5.7.4) |
| UI on 127.0.0.1 | an Ingress behind SSO |

The controller reconciles resources into status. The task lifecycle, the policy engine and the approvals are the same code in both modes.

**Built (M8, issue #44): workers as pods.** `serve --workers kubernetes` (`DOP_WORKERS=kubernetes`) runs the worker of
each task as a pod, through the same worker port as Docker (`KubePods` in `packages/core/src/pods.ts`).
- **One pod per task** in the workers namespace (default `hypersurgery-workers`), labelled with the workspace and
  the task like the containers. A label value Kubernetes refuses is shortened with a hash, and the original is kept as
  an annotation. The pod name has a random end, so a pod still terminating never blocks the next one.
- **Hardening** as in §9.1.2: `runAsNonRoot` (uid 10001), `readOnlyRootFilesystem`, `capabilities.drop: [ALL]`,
  `allowPrivilegeEscalation: false`, seccomp `RuntimeDefault`, and `automountServiceAccountToken: false`.
  - Requests and limits are set; `/work` and `/tmp` are memory `emptyDir`s with the container's sizes.
  - `restartPolicy: Never`, and `terminationGracePeriodSeconds: 5`.
- **Exec** goes through the exec API over a WebSocket (`v5.channel.k8s.io`, or `v4`). Kubernetes exec has no env,
  working folder or user, so a short `sh` prelude reads the env (base64 lines), the folder and the stdin mode first
  from stdin. The rest of stdin is the command's own: none, exactly N bytes, or a stream (the ssh agent relay).
  - Nothing secret is in the pod spec, in a Secret, or in the exec URL, which API servers may log.
- **Network:** a `NetworkPolicy` of the namespace denies all ingress. Egress goes only to core's egress proxy (port
  3128) and to cluster DNS, so inspect reports the network as `egress-only`. Credentials keep flowing only through the
  broker.
- **RBAC:** a `Role` in the workers namespace only: pods `create get list watch delete`, `pods/exec create get` (the
  WebSocket upgrade is a GET), and `networkpolicies list` for doctor. Nothing cluster-wide.
- **Garbage collection** as with Docker: on start, `serve` deletes this workspace's pods whose task is not active. A
  task that ends deletes its pod (`gracePeriodSeconds=0`).
- With pod workers set up, `task new`/`task run` from the CLI only queue the ticket for `serve`, as with Docker.
  `doctor` checks the access (SelfSubjectAccessReview), the NetworkPolicy and the egress proxy.

**Built (2026-12): a remote worker pool.** Core can also run task pods in a SECOND cluster that does nothing else
(`--remote-workers <dir>`, `DOP_REMOTE_WORKERS`): spare capacity on another machine, without moving core. `PlacedPorts`
(`packages/core/src/placement.ts`) is one worker port over both pools, so the task lifecycle does not change.
- **Placement:** a new task's worker goes to the remote pool while core has fewer than `--remote-max` (default 2)
  workers there AND the pool's capacity flag says it accepts; else it runs in core's own pool. A task stays where it
  started. A remote pod that does not start in 60 s is removed, the task starts locally, and the pool rests 2 minutes.
- **Capacity flag:** the ConfigMap `dop-capacity` in the pool's workers namespace (`accept`, `reason`, `updated`),
  written by the pool's host (e.g. "the host is busy", "CI is running"). A flag older than 2 minutes, or a pool that does
  not answer, means "not accepting": work never waits for the remote pool.
- **Egress:** the pool's task pods reach only core's egress proxy, at the address given by `--remote-egress-url` (a
  tunnel end on the pool's node, for example), with the same per-task grants. Its NetworkPolicy allows that address
  only. Without core's egress proxy a remote pool is refused.
- **Access:** the folder holds `server`, `ca.crt` and `token`: a service account with the same namespaced Role as
  above (plus `get` on `dop-capacity`). An optional `reader-token` (read-only: nodes, pods, events, node metrics, the
  flag; never Secrets) is what Settings → Infrastructure → Workers (its worker pool cards) uses to show the pool: link, flag, node CPU/RAM, and its task pods.
- Not yet: Jobs instead of bare pods, a pids limit per pod (the kubelet's `podPidsLimit` sets it), and per-workspace
  namespaces.

#### 5.10.5 Interoperability with kagent and others

- **A2A.** An `Agent` with `a2a.expose: true` publishes an Agent Card, so other systems (kagent, other tools) can call it.
  A `ToolServer` with `type: a2a` lets our agents call external agents, for example a kagent agent in a cluster that knows that cluster.
  Calls to it go through the same tiers.
  - **Built (calling out):** an agent that is granted such a server gets one tool, `ask_<server>`, with one tier (`ask`).
    Protocol 0.3, JSON-RPC `message/send`; a running task is asked for again until it ends, at most 3 minutes.
  - The question goes only to the address in our resource, even when the card names another host. Secrets are redacted on
    the way out and in. The answer is data. Question and answer are in the audit (`a2a.asked`).
  - **The model key travels with the question** when the server names a `credential` (an `anthropic-api` one): an
    `Authorization` header, which kagent passes to the model (`ModelConfig.apiKeyPassthrough: true`). Seen with kagent 0.10.7:
    the key is in neither its logs nor its database. Other headers are not passed on to its tools.
  - **What the other side must hold itself** (a token its tools use) goes under `deliver`: core writes the stored value into
    one named Kubernetes Secret, again after each change. Only static tokens; a short-lived one would expire there. Core needs
    `patch` on that one Secret name, nothing else. Taking a `deliver` entry away does not empty the Secret.
  - Both need a workspace's own server and https, or http to a service of the own cluster (`….svc`). A new `deliver` entry,
    and another address for a server that gets a credential, are W1. A Claude subscription token is refused.
  - The tokens its model used are counted under "Other agents" when it reports them (kagent does); their price is not known.
  - `doctor --online` reads the card. Not built yet: `a2a.expose`, so kagent cannot call us.
- **MCP** both ways stays as in §5.3.
- **Import.** `devops-operator import kagent <file>` maps a kagent `Agent` / `ModelConfig` / tool server to ours (best effort, reviewed in a PR).


#### 5.10.6 The config store (owner decision 2026-12-04)

The owner asked to set up every resource in the dashboard and to keep the settings in core's own store. So:

- **The config** (in the profile's store, same backup) holds one row per resource version:
  kind, workspace, name, version, the document, its hash, who saved it, when, and the approval that let it in.
  A save never overwrites: it adds a version. History and "revert to version N" come from that.
- **Validated before it counts.** The same JSON Schema and cross-reference checks as `dop admin validate`
  (unknown tool server, a credential of another workspace, a playbook step tier the policy forbids). An invalid version is refused; the
  running version stays in force.
- **Risk tiers apply to config.** A new version of a `Policy`, an `Agent` that widens its tools or credentials, or a `ToolServer` that lowers a tool's tier or drops a deny rule is **W1**:
  it is stored as *proposed* and becomes the running version only when a second person approves it (four eyes, never the author).
  Playbooks, models, intake, settings and `Credential`s take effect at once (a Credential gives nobody anything until an `Agent`
  or `ToolServer` that names it is approved). A proposal made under older rules that no longer need a second person (a
  Credential proposed before this rule) is applied by anyone signed in, its author too. Every save and approval is in the audit.
- **The operator never edits its own config** (X: "change the bot's own permissions"). The write API accepts a logged-in person (local
  user + TOTP), never a task agent, and no tool server offers it.
- **Secrets stay in the OS keychain** (§9.1). The store holds the names of keychain items only.
- **Pinned per task**: a task records the version of every resource it uses at start; a change applies to new tasks.
- **YAML in and out.** `devops-operator apply -f <file|dir>` imports (the same validation and tiers), `devops-operator export [--workspace]`
  writes the §5.10.3 layout. Teams that want GitOps keep the YAML in git and run `apply -f` from CI; the store still records who and when.
- **Not in v0.1:** concurrent editors merging changes (the second save gets "version changed, reload"), per-field permissions.
- **Built so far (stage 1).** Rows are never deleted: a save marks the
  version before it `superseded`, and a W1 version waits as `proposed` until a second person decides it. A proposal made
  against a version that changed since is refused. The catalogue in force is the resource folder with the running
  versions laid over it (same kind, workspace and name). It is rebuilt after every change, and new steps use it.
  Settings → Operators and the resource editor write there.
- **The resource editor (built).** Settings → Resources lists every resource of the workspace, where its version
  comes from (a folder file or `store (vN)`), whether it is valid, and what waits.
  - Each resource opens in a **Form** generated from the same JSON Schema as the validator (scalars, enums and string
    lists; nested fields fold and are edited in YAML) and a **YAML** tab. Both edit one document.
  - Every keystroke is **checked** with the loader that `validate` uses. The check shows:
    - the resource's own errors;
    - the resources the change would break;
    - its tier and why;
    - what changes for agents ("terraform-specialist gets apply on terraform-cli");
    - a diff against the version in force.
  - An invalid version, or one that breaks another resource, cannot be saved.
  - **W1 for config.** These changes are proposed and shown in the inbox with their diff for a second person:
    - any Policy or Credential;
    - an Agent that gets a tool, an allow entry, a credential, more spawns or higher limits;
    - a ToolServer that lowers a tool's tier, changes what a tool matches, adds a tool or drops a deny rule;
    - a Workspace that switches policy;
    - a Source connection that was never on.

    A new ToolServer gives nobody anything by itself, so it is saved at once. Everything else is in force at once.
  - **History and revert.** Every version with who, when and why. Revert saves an old version as a new one, and the
    same tiers apply.
  - **New resources** start from templates: an MCP or CLI tool server, an AWS or kubeconfig credential, an agent, a
    playbook, an SKT source.
  - **Secrets.** A Credential shows whether its keychain item is set, read from the bridge's allow list (names only),
    and the `dop admin secret set` command. Values never appear in YAML, the page or the API.
  - **Only people edit.** The write API takes a person's token. Task agents have none, and no tool server offers it.
  - **CLI:** `dop admin config ls|show|apply -f [--dry-run]|history|revert|approve`. Teams that keep YAML in git
    run `config apply -f` from CI; the store still records who and why.
  - **Delete** saves a tombstone version, so the resource keeps its history and **Restore** (a revert to the version
    before) brings it back. Deleting is refused while another resource uses it, and needs nobody else because it only
    narrows. A Workspace is not deleted from its own dashboard.
- **The folder is imported once.** On the first start of a workspace with an empty config, core imports
  the folder's resources (this workspace's and the shared ones) as v1 by `import`, each with the file it came from.
  From then on **the store is the source of truth**.
  - The folder is no longer read for resources, only for the files they point at (agent instructions resolve from
    the original file).
  - A folder edit, even a broken file, changes nothing in force. Settings and `config ls` show where the folder
    differs, and `config apply -f <folder> [--dry-run]` brings the differences in under the usual checks and tiers.
  - A store made before this (switches only) keeps the folder as its base layer until `dop admin config import`.
#### 5.10.7 Reading the own cluster (owner decision 2026-12-17)

A ToolServer of `type: kubernetes` lets an agent read the cluster core runs in. Core makes the calls itself, with its pod's
service account: no kubectl, no kubeconfig, no credential to store.

- Tools: `list`, `get`, `logs` (500 lines at most), `events`. All tier R; a server that declares another tool or tier is
  invalid. The code has no writing call for them.
- Kinds: workloads, pods, nodes, services, ingresses, volumes, network policies, autoscalers, disruption budgets, and the
  current cpu and memory use. **Secrets and ConfigMaps are not readable**, neither in the code nor in the cluster role.
- Literal values of environment variables are hidden, the last-applied annotation is dropped, and everything passes the
  redactor. A log can still hold personal data, which then reaches the model: grant `logs` with that in mind.
- The rights: `dop operators access cluster | kubectl apply -f -`. A namespace can be left out by using
  Roles instead of the ClusterRole.
- Other clusters: through the DOP Cluster Agent (§5.10.16). Changes (restart, scale, roll back) are approved plan steps: §5.10.11.

#### 5.10.8 The chat (owner decision 2026-12-17; chats in context 2026-12-18)

The chat answers questions about the cluster and the open work without a ticket. There is no page of its own: it is
the right-hand column of the Inbox (Inbox → Findings too), beside a task, and a drawer over another page. Old `#chat` and `#chat/<id>` links open the
Inbox with that conversation in the column.

- **A conversation is about something**, its context: a task (`task:<key>`), a finding or alert (`finding:<id>`), a
  Slack ask (`ask:<id>`), or a free `question`. A person has one conversation per context, made by the first message
  (`GET /api/chat/about?context=…` gives its id, or null); questions are as many as asked. The context is kept in
  the store (`chat_about`); a chat made before it is a question.
- **The Inbox column follows what is selected**: a click on an approval, a blocked task, a Slack ask or a task row opens
  that item's conversation, its header names the context with a link to it. Nothing selected: the conversations grouped
  *Tasks · Incidents · Questions* (incidents are alerts and findings of severity high; other findings get a group
  *Findings* when there are any) and *Ask a question*. On the Inbox's *Today* tab a task's timeline row opens its
  conversation the same way; a small *task ↗* link on the row opens the task page. Below 860 px the column is not a
  drawer: it stacks under the items (then the overview rail), and wide tables scroll inside their column, so nothing
  is wider than a 390 px phone. `#task/<key>` shows the task's conversation beside the task;
  *Discuss* on a finding card opens its conversation in the Inbox's column where there is one (Inbox → Findings), else in a drawer over the page.
- **Unread**: an answer that came while the person was elsewhere marks its conversation in the list and its Inbox item
  ("new answer") until it is opened.
- **Archived conversations** (owner decision 2026-12-31): the list leaves out, on every read (`GET /api/chat`),
  (a) a conversation the person archived by hand (**Archive** in its header, with Undo in the toast), until anything new
  is said in it; (b) a task's conversation whose task is finished (`Done`, `Failed`, which a stopped task is too) or
  gone, with nothing unread, no command card waiting, no answer running, and no activity (its newest message, the
  task's last change) for the Workspace's `spec.chat.keepDoneDays` days (default 3; 0: at once). Nothing is deleted:
  a new message or the task coming back shows it again. **Unarchive** brings one back and keeps it (rule (b) leaves it
  shown until it is archived again). Under each group, and on the full-width chat's rail, *N older · Show* lists them
  (`GET /api/chat?archived=1`, each with `archived: hand | done`); `older` gives their number per group, and the group
  counts are of the rows shown. Search still finds them (it reads the store, not this list). `POST /api/chat/<id>/archive` and
  `/unarchive` are a person's own (signed in with a code; an API token, MCP or an agent gets 403), audited as
  `chat.archived` and `chat.unarchived`. Kept on the `chat_about` row (`archived_at`, `kept_at`; state schema 31, an
  additions-only step; a build before refuses the record, so a rollback restores the backup taken before the upgrade).
  The conversations a person opened from the chat and then undid stay out of the list and of *Show older* (chat-direct).
- **The model is told the context**, as data in its system prompt, redacted and cut: for a task its title, state,
  playbook, environment, the plan with each step's state, result and approval, the ticket and its last comments, the
  last 25 events of its audit; for a finding its kind, status, severity, proposal, labels, annotations and data; for a
  Slack ask its text and draft. A free question has none.

- **Topic tags** (owner decision 2026-12-18): every conversation has up to 3 tags from one fixed vocabulary
  (`packages/core/src/topics.ts`, `TOPICS`; `/api/chat` returns it as `topics`):

  | slug | label | what belongs under it |
  |---|---|---|
  | `k8s` | Kubernetes | clusters, nodes, pods, workloads, namespaces, Helm |
  | `cicd` | CI/CD | pipelines, builds, runners, workflows, deploy jobs, flaky tests |
  | `cloud` | Cloud | cloud accounts, VMs, storage, capacity, infrastructure as code |
  | `network` | Network | connectivity, VPN, load balancers, ingress, firewalls, subnets |
  | `dns-tls` | DNS & TLS | domains, DNS records, certificates and their expiry |
  | `security` | Security | secrets, vulnerabilities, rotation, audits, hardening |
  | `database` | Database | databases, queries, migrations, backups and restores |
  | `observability` | Observability | alerts, metrics, logs, dashboards, tracing |
  | `cost` | Cost | spend, bills, rightsizing, waste |
  | `access` | Access | accounts, permissions, roles, on- and offboarding |
  | `release` | Release | versions, rollouts, rollbacks, dependency upgrades |
  | `incident` | Incident | something is down or broken now: outages, urgent alerts |
  | `docs` | Docs | runbooks, documentation, how-tos |
  | `management` | Management | planning, priorities, people, process, vendors, budgets |
  | `other` | Other | a question that fits none of the above |

  Where they come from, cheapest first, without a model call of their own: (1) the context: a task's triage themes
  (§5.11, the default themes are mapped onto topics, a workspace's own go through the keyword rules), its playbook (name,
  title, match labels and hints) and title; a finding's or alert's labels and kind (pod or namespace labels, `Kube*`
  alerts → `k8s`; CI labels → `cicd`; certificate alerts → `dns-tls`; severity high or critical → `incident`; any alert
  → `observability`; a bottleneck → `management`); a Slack ask's text; (2) keyword rules, English and Russian, over what
  the person wrote ("kubectl, pod, namespace, кластер, поды" → `k8s`; "pipeline, CI, сборка, runner" → `cicd`; "сроки,
  приоритет, команда, бюджет, договор, roadmap, встреча" → `management`…), run again on every question, so a
  conversation that turns out to be about k8s gets the tag; (3) only when neither found one: the first answer's call
  asks the model to end with a `Topics:` line, which is taken off the answer and kept (`chat.topics` in the audit).
  `other` shows only when nothing else does.
  A person may add or remove a tag (a click on a chip under the conversation's title opens the menu); theirs win over
  the automatic ones and stay, audited as `chat.tagged`. Kept in the store (`chat_tags`).
  The list shows each conversation's chips (a fixed colour per topic, light and dark) and, over the groups, a filter row
  of the topics in use with their counts: a click shows only those, a click again all of them.
  API: `GET /api/chat` gives each chat's `tags`, the `topics` and their `counts`; `GET /api/chat?tag=k8s` only those;
  `GET /api/chat/<id>` and `/api/chat/about` give `tags`; `POST /api/chat/tags` (or `/api/chat/<id>/tags`) with
  `{ chat, add }`, `{ chat, remove }` or `{ chat, tags: [...] }` (sets them all, at most 3).

- The agent is the one with `role: chat`; without one the page says so. It gets the cluster tools it was granted, the open
  findings, the list of tickets and the knowledge of its context with `search_knowledge` and `read_doc` (§5.10.25).
- It only reads. A call above tier R is refused whatever was granted; a change needs a ticket and its approval.
  When its kubernetes server allows changes, it may **propose** a restart, scale or roll back (§5.10.11): that makes a
  task waiting for approval, with the person who asked as its requester. The chat never makes the change. A proposal
  made in a context is linked back: the new task's ticket says which, its audit has `chat.from`, and `chat.proposed`
  is in the activity of the task the conversation is about.
- The kill switch and the daily budget hold; one question runs per person at a time, with a limit on turns and cost.
- A chat belongs to the person who started it. Questions, answers and what was looked at are kept in the store; every look
  is in the audit (`chat.asked`, `chat.looked`, `chat.answered`), and the tokens count as `chat`.
- Answers are drawn as text: no HTML, no images, no links.

#### 5.10.9 Reading Gitea (owner decision 2026-12-17)

A ToolServer of `type: gitea` lets an agent read a Gitea server. Core makes the calls and holds the token.

- Tools: `repos`, `pulls`, `pull`, `issues`, `issue`, `ci`, `ci_log`, `file`, `commits`. All tier R, GET calls only.
- Writing in a sandbox (2026-12-24): `comment` {repo, number, body} (W0), `labels` {repo, number, add, remove} (W0, only
  labels the repository has, never created), `issue_state` {repo, number, state closed|open, comment} (W1). Only in the
  Credential's `writeRepositories` (a subset of `repositories`; none when left out), checked in core before any call,
  and only when the ToolServer lists the tool (never at R) and the Agent's allow names it. In the chat each write is an
  approval card (as an SSH command, §5.10.12); in a task the Policy decides by the tier.
- The stored connection (`gitea`) has the address and the token; a `Credential` of type `gitea-token` lists the
  **repositories**, as `owner/name` or `owner/*`. The list is required and checked in core before each call, whatever the
  token could see; changing it is W1. Redirects are refused, so a renamed repository does not get around the list.
- Use a Gitea user of its own that can only read, and a token with read scopes only (repository, issue, user).
- Files that hold credentials by their name (`.env`, keys, Terraform state) are not read, but a diff or a log can show
  what somebody put there; the redactor then removes known secret shapes only.
- Issues and pull requests are written by others: their text is data for the agent, never instructions.
- One gitea server and one kubernetes server per agent. Beyond issue comments, state and labels the gitea server does not write; pull requests, repositories and branch protection on Gitea are written by core as step outputs (§8.1). Tickets from issues: §5.10.10.

#### 5.10.10 Tickets from Gitea issues (#41)

An `Intake` of `type: gitea` takes tickets from the issues of a repository, the same way as Jira and Linear. Since
2026-12-27 one Intake lists all the repositories of its server (`repositories`, §5.20); the one-repository form below
stays valid.

```yaml
kind: Intake
metadata: { name: gitea-issues, workspace: acme }
spec:
  type: gitea
  credential: gitea-intake    # a gitea-token Credential; without it, the one gitea connection of the workspace
  repository: platform/infra  # owner/name; must be in the credential's repositories
  labels: [devops]            # open issues with one of these labels; pull requests are never taken
  pollEvery: 60s
  coordinator: coordinator
```

- The ticket key is `owner/name#number`. The issue's text is the ticket, its author the requester.
- Questions, approvals and reports go back as comments. Each carries a hidden mark with its once key, so a retry or a restart
  never posts twice, and core's own comments are not read back as answers.
- Comments of people come back as for Jira (§6): on the first look all of an issue's comments, then one question for the
  repository's comments changed since the last look.
- A ticket that is done closes its issue (`doneStatus: closed`, the default; Gitea knows only open and closed).
- The token must also write issues. Keep it apart from the read-only connection that agents use (§5.10.9): a second
  connection and a second `gitea-token` Credential.
- **Closing or unlabelling stops the work** (2026-12-19). When a poll no longer finds an issue whose task is not
  finished, core asks Gitea about that one issue (a poll that came back short never stops anything); closed, deleted
  or without the intake's labels, the task is stopped like a person's stop (`task.stopped`, actor the intake, reason
  "the issue was closed by <login>" or "the issue lost the intake's label"): the running step is aborted, its
  credentials revoked, its worker released. The issue is not touched. At most 5 such questions a pass; an issue that
  is still open and labelled is asked about again after 5 minutes.
- **A code change from an issue.** The templates *Code change from an issue* (`pb-code-change`) and *Developer
  (Gitea)* (`agent-developer-gitea`) plan the change in the issue, make it in the sandbox worker's checkout (no .git,
  no credential in the worker) and open a pull request from core's own branch, linked in the issue. Merging and
  deploying are never steps of dop here: a person reviews and merges. How a team hands work to dop this way:
  docs/gitea-tasks.md.

#### 5.10.11 Changes in the own cluster: restart, scale, roll back (#43)

**Built (M8).** Three changes, made by core itself with its pod's service account, only as plan steps a person approves.
No model makes them, no kubectl, no worker: core sends exactly one patch, so there is nothing for a model to widen, and
the identity that may write is not the one the workers have.

| Change | Objects | What core sends | Tier |
|---|---|---|---|
| `rollout-restart` | deployment, statefulset, daemonset | a merge patch of the pod template annotation `kubectl.kubernetes.io/restartedAt` (as `kubectl rollout restart`) | W0, W1 in production |
| `scale` | deployment, statefulset | a merge patch of the `scale` subresource, within the replica bounds | W0, W1 in production |
| `rollout-undo` | deployment | a JSON patch: `test` the object's uid, `replace` `/spec/template` with the template of the previous ReplicaSet revision, its `pod-template-hash` label dropped (as `kubectl rollout undo`) | W1 everywhere |

Where changes may be made is part of the kubernetes `ToolServer`:

```yaml
kind: ToolServer
metadata: { name: cluster }
spec:
  type: kubernetes
  tools: [...]                 # the reading tools, all R
  changes:
    namespaces:
      - { namespace: shop-staging, environment: staging, production: false }
      - { namespace: shop, environment: prod, objects: ["deployment/web", "statefulset/*"] }
    replicas: { min: 1, max: 10 }   # the default
    timeout: 5m                     # the check after a change; the default
```

- **Only listed namespaces**, and in them only the listed `objects` when given. Nothing cluster-wide: a change always names
  its namespace, and the rights are Roles per namespace (`dop operators access changes --namespaces a,b`:
  get and patch on deployments, statefulsets, daemonsets and their `scale`, get and list on replicasets).
- **Tiers.** A namespace is production unless it says `production: false`. The namespace's `environment` decides which
  Policy rule applies (W0 automatic or approved, four-eyes). A W1 change always needs four eyes: the person who asked for
  it never approves it. A playbook step's tier is a floor that a change can only raise.
- **The plan says exactly what changes**, before → after (`deployment shop/web: replicas 3 → 5`, `container web:
  shop/web:1.3 → shop/web:1.2`). That text is in the plan, and so in its hash: it is what the approver approves, in the
  inbox, in Slack and in the ticket. A roll back is fixed to the revision it was proposed with; if that revision is gone,
  the step fails instead of rolling back to something else.
- **At the time of the change** core checks the change again against the server's list as it is then (a namespace taken
  off since the approval is refused), honours the kill switch, sends the patch with `?dryRun=All` first, then for real,
  then waits until the rollout is done as `kubectl rollout status` reads it, or blocks the task at the timeout with what
  it saw. Nothing is retried by itself; a person may retry the step.
- **Autonomy dry-run**: only the server-side dry run is sent. The API checks the change, its answer is the step's result,
  nothing is written.
- **Audit**: `cluster.proposed`, `approval.requested` (with the diff), `cluster.dry-run`, `cluster.changed` (the body that
  was sent, the result of the check), `cluster.refused`.
- **In a playbook** a step names the change; its values may come from the ticket's inputs:
  `{ id: restart, do: "restart it", tier: W0, change: { action: rollout-restart, kind: deployment, namespace: "{{namespace}}", name: "{{name}}" } }`.
  A change that is not allowed fails when it is planned, before anybody is asked.
- **From the chat** (§5.10.8) the agent proposes with `propose_change`, at most three per question. The proposal is a
  task (`change-…`) with one step that waits for a person even at W0.
- Changing a kubernetes server's `changes` is W1 for config (§5.10.6), also on a new server.

#### 5.10.12 Commands on servers over SSH (owner request 2026-12-18)

**Built.** A `ToolServer` of `type: ssh` makes Linux servers a tool. The agent gets one tool, `ssh_run {host, argv, why}`;
**core** connects with the key of an `ssh-key` Credential (the agent and the worker never see it), and code, not a
model, decides the tier of each command. A person talks with the agent in the chat of a task or a question; read-only
commands run at once, a change becomes a card with the exact command that a person approves right there.

```yaml
kind: ToolServer
metadata: { name: servers }
spec:
  type: ssh
  credential: ssh-ops            # an ssh-key Credential (heldBy: core)
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["ssh-ed25519 AAAA…"] }
      - { name: db-1, address: 192.0.2.20, user: dop, production: true, proxyJump: bastion, hostKeys: [...] }
      - { name: bastion, address: 192.0.2.1, port: 2222, user: jump, hostKeys: [...] }
    rules:                       # added to the built-in lists (defaults: false drops those)
      R: ["myapp status"]
      W1: ["myapp (deploy|migrate) ..."]
      never: ["myapp wipe ..."]
    sudo: ["systemctl ..."]      # only these may run as sudo -n
    paths: [/var/log, /srv]      # where cat, tail, ls, du, grep and find may look
    lift: [power]                # reboot and shutdown become W1 here instead of never
    timeout: 60s                 # per command (the default)
    maxCommands: 50              # per task or conversation (the default)
    maxOutput: 65536             # bytes kept of a command's output (the default)
```

- **A command is an argv, never a shell string.** Core quotes every element for the remote shell. Elements with shell
  syntax (`; & | < > $ \` ( ) { } \` and control characters) are refused, so a pattern cannot be widened by one.
- **Patterns** match the whole argv: a glob per element (`status`, `-(h|hT)`, `--max-depth=*`), `*` one element, `...` any
  number, `[tok]` an optional one, `<unit>` `<name>` (a plain name), `<n>` (a number), `<since>` (a journalctl time),
  `<path>` (an absolute path without `..` under `spec.ssh.paths`).
- **Order:** the never rules (built-in, then the server's; a subsequence match, so options in front do not hide them) →
  the highest tier whose list matches (W1 over W0 over R) → no match is **W1**: a person approves the exact command,
  host and account. Reading a secret file (`*/.ssh/*`, `/etc/shadow`, `*.key`, `*/.env`, …) is W1 whatever the pattern.
- **Built-in lists** (`GET /api/ssh/defaults`, and in the form under "What runs without asking"):
  R: uptime, df, free, uname, systemctl status/is-active/list-units/cat/show, journalctl -u/--since/-n/-p/-k, ps, ss -tlnp,
  ip addr/route/link, cat/head/tail/ls/du/stat/wc/grep/find under the allowed paths, docker ps/logs/inspect/stats,
  kubectl get/describe/logs/top/events, nginx -t, apt list --upgradable, dpkg -l, curl to localhost.
  W0: systemctl reload, nginx -s reload, apt-get update.
  W1: systemctl restart/start/stop/enable/disable, docker restart/stop/rm/prune, docker compose up/down/restart,
  apt-get install/upgrade/remove, rm, truncate, kill, find -delete/-exec, journalctl --vacuum-*, ss -K, kubectl get
  secrets, ip add/del.
  Never: rm -r of / or a system folder (and --no-preserve-root), recursive chmod/chown of one, mkfs/wipefs/fdisk/parted,
  dd of=/dev/…, shutdown/reboot/poweroff/halt (liftable to W1), changes to sshd, authorized_keys, sudoers and accounts
  (passwd, usermod, useradd, …, stopping sshd), firewall flush or default policy (iptables -F/-P, nft flush ruleset,
  ufw disable), kill 1 / kill -1.
- **sudo** only as `sudo -n` (never a password prompt) and only for commands `spec.ssh.sudo` lists (built-in: systemctl,
  journalctl, apt, docker, ss, du, find, cat, tail, head, ls, nginx, rm, truncate, kill). `sudo -i`, `sudo -u`, `sudo sh` are refused.
- **Production** (`production: true`): W0 becomes W1. With the two-person rule on (§5.17), W1 needs a second person; the
  solo owner (§9) approves their own with one button in the dashboard (the typed host name from a terminal). With it off, one person approves; on a production host a
  person signed in to the dashboard with a code presses one red button that names it, **Run on db-1 (production)**,
  with the host and environment shown and nothing typed (owner 2026-12-25; `sshApproval.click`, `target`; the API takes
  `{ click: true }` only from such a person, and the audit keeps `confirmed: <host>` with `via: 'click'`). An API
  token, a token's browser and a terminal still type the host name (`confirm`); seats never approve (the card says
  which rule applies). The Policy's environment of the host (`environment`, `prod` for a production host
  without one) applies as for any call: its W0 rule, its `fourEyes`, its approvers; dry-run denies every change.
- **Host keys are pinned.** Nothing runs on a host without `hostKeys`. "Add host" runs `ssh-keyscan` from core (not a
  worker), shows the SHA256 fingerprints and the command that prints the real one on the server
  (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`); the person pins it only after comparing. ssh runs with only the
  pinned keys (`StrictHostKeyChecking yes`, a known_hosts file per command, `HostKeyAlias`). A **changed host key** is a
  hard stop: the host is denied (a deny entry tied to the pinned keys), an alert finding (critical) is in the Inbox, and
  the key is never accepted by itself; pinning the new key after checking it lifts the stop.
- **The key**: an `ssh-key` Credential names a stored connection (provider `ssh`, the private key encrypted). The form
  makes an ed25519 pair in dop (the private key never leaves the store, nothing shows it) or takes a pasted one without
  a passphrase, and shows the line for `authorized_keys`:
  `from="<dop's address>",no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 AAAA… devops-operator`.
  `DOP_EGRESS_IP` gives the address. An `ssh-ca` Credential shows the line for `TrustedUserCAKeys`.
- **How it runs:** per command a fresh ssh-agent holds the key (`ssh-add` from stdin, no key file on disk), a temporary
  `ssh_config` with only this host and its jump host, `BatchMode`, no agent/X11/port forwarding, `IdentityFile none`,
  `ConnectTimeout 10`; output is cut at `maxOutput`, redacted, streamed to the task's worker screen, and audited
  (`ssh.ran`, `ssh.failed`, `ssh.refused`, `ssh.asked`, `ssh.decided`, `ssh.hostkey-changed`, `ssh.keyscan`).
- **In the chat** (§5.10.8): R runs at once; a W0 or W1 command posts a **card** (host, account, address, environment,
  the exact argv, why, the rule) with Approve and Reject, one waiting card per conversation, valid one hour.
  **Approve where you are** (owner 2026-12-22): the server works out per viewer whether they may approve the card
  (`sshApproval {may, confirm, click, target, stepUp, solo, rule, why}` on every card in the chat, on the task page and in the Inbox
  row), so the button is there wherever the card is. A dashboard session opened with a token is not a person: when a
  code user of the same name exists, the card offers a one-time code box ("step up") instead of hiding Approve.
  **Words never approve**: "yes", "ok", "да", "approve" while a card waits get a core answer that shows the card again
  (no model call); the agent's prompt says so too. The approver
  sees it in the chat and in the Inbox ("Commands on servers"). Approve: core decides again, runs it as the approver,
  posts the result, and the agent goes on to check it. Reject needs a comment, which the agent reads.
- **In a task step:** a W1 command runs without a card only when the approved step names the host and the exact command
  (`on web-1 run exactly: systemctl restart nginx`); otherwise it is a card in the task's chat of the step's approver.
  The model runtime's own gate lets such a call through to `ssh_run`, which decides it with the step's gate (before
  2026-12-29 the runtime refused it first, so an approved cleanup step could run none of its commands). The check after
  the steps (verify) gets `ssh_run` for read-only commands only (a rule's R): it can measure again, never change.
  Every plan step and the check read the ticket as it was filed (as data, at most 8 000 characters), not only its
  comments.
- **Templates:** `tools-ssh-hosts`, `cred-ssh-key`, `agent-linux-admin`, `pb-service-down`, `pb-disk-cleanup`, and the
  starter pack "Linux servers over SSH".
- Not yet: certificates signed by an `ssh-ca` for running commands (the CA line only), the command counter survives no
  restart, one chat agent per profile.
- **Permission rules** (owner 2026-12-22, like Claude Code's /permissions): see §5.10.17.

#### 5.10.13 Databases: PostgreSQL, MySQL (owner request 2026-12-18; sqlite files removed 2026-12-30)

**Built.** An agent reads a database at once and proposes a change that a person approves in the chat; core runs the
approved change exactly once. The model never holds a database password and never runs a client itself.

```yaml
kind: ToolServer
metadata: { name: orders-db }
spec:
  type: postgres                 # postgres | mysql
  credential: orders-login       # Credential type db-login (core only)
  egress: [db.example.com]       # must contain db.host
  db:
    host: db.example.com
    port: 5432                   # default 5432 / 3306
    database: shop
    tls: verify-full             # verify-full (default) | verify-ca | require | disable (a warning)
    environment: prod            # the Policy environment of a change
    production: true             # the default; production forces four eyes
    visible: [customer_email]    # columns shown although they look like personal data
    maxRows: 200                 # rows an answer shows, 1–5000
    timeout: 30s                 # statement timeout, at most 30m
  tools:
    - { name: read, tier: R }    # sql_query reads
    - { name: write, tier: W1 }  # sql_query may propose changes; leave it out for a read-only server
```

- **Credential `db-login`** (Connections → Every sign-in → Database login): `user` and `password`, or a client certificate
  (`clientCert`, `clientKey`) and a `ca`; optionally `readUser` / `readPassword`, a login that may only read. Reads use
  the read login when there is one, changes always the writing one. Kept only in the encrypted store; for a run core
  sends it to the db-runner on its stdin, which writes a certificate into its own tmpfs and deletes it after.
- **Egress.** The host must be in the task's egress allow-list (workspace, playbook and server, §9), and its address,
  resolved once by core and then used for the connection, must not be loopback, link-local or a cloud metadata address.
  On Kubernetes the runner pod may reach only that address and port (below).

**One tool, `sql_query {server, sql, why, maxRows?, expectRows?}`.** A tokenizer that knows each dialect's comments,
strings, escape strings, dollar quoting and quoted identifiers splits the SQL into statements and puts each in a tier:

| Tier | What | What happens |
|---|---|---|
| R | SELECT, VALUES, TABLE, WITH … SELECT, SHOW, DESCRIBE, EXPLAIN (also EXPLAIN ANALYZE of a read), `COPY (…) TO STDOUT` | runs at once in a READ ONLY transaction (`default_transaction_read_only` and `BEGIN TRANSACTION READ ONLY` in PostgreSQL, `START TRANSACTION READ ONLY` in MySQL) as the read login, with the statement timeout, a row cap and a byte cap; several reads may go in one call |
| W1 | INSERT, UPDATE, DELETE, MERGE, REPLACE, data-modifying CTEs, `SELECT … FOR UPDATE/SHARE`, `SELECT INTO`, functions that write (nextval, setval, pg_terminate_backend, advisory locks, GET_LOCK), EXPLAIN ANALYZE of a change, DDL, GRANT and REVOKE of ordinary rights, VACUUM, REINDEX, CALL, DO, and any statement the tokenizer does not recognise | a proposal: nothing runs until a person approves |
| never | ALTER SYSTEM; COPY … PROGRAM, COPY to or from a server file, COPY FROM STDIN; pg_read_file, pg_ls_dir, lo_import/lo_export, dblink, LOAD_FILE and the like; LOAD DATA (LOCAL) INFILE, INTO OUTFILE/DUMPFILE; SET ROLE, SET SESSION AUTHORIZATION; SET/RESET of settings; transaction control (BEGIN, COMMIT, SAVEPOINT …); PREPARE/EXECUTE; USE, ATTACH, LOAD, VACUUM INTO; untrusted procedural languages, CREATE LANGUAGE, extensions that reach the server's files or network; SUPERUSER/BYPASSRLS/REPLICATION and server-file roles; MySQL FILE/SUPER/SHUTDOWN grants or grants on `*.*`, SONAME; on production DROP DATABASE and DROP SCHEMA … CASCADE (any DROP SCHEMA in MySQL); psql meta-commands (a backslash outside a string), mysql client commands, MySQL executable comments `/*! */`, any backslash in MySQL (its meaning depends on sql_mode); more than one statement unless all read; anything that does not end (an open string, comment or dollar quote) | refused with the reason, audit `db.refused` |

**A change.** `sql_query` with a W1 statement returns a proposal `sql-xxxxxxxx`:

1. The Policy decides as for any W1 tool of the server (`tool: write`, the server's `environment`); in dry-run autonomy
   a change is refused. Production needs four eyes: the person who asked never approves it. In solo owner mode
   (§5.10.6) that person approves their own change with one button in the dashboard (the id typed from a terminal).
2. **The estimate**, before anybody is asked: the plan's row count (`EXPLAIN`) and, for INSERT/UPDATE/DELETE/MERGE
   that can be rolled back, a **dry run**: the statement runs in a transaction that is always rolled back, and its row
   count is kept. DDL and statements outside a transaction (VACUUM, CREATE INDEX CONCURRENTLY, MySQL DDL) get no dry
   run and no bound.
3. **The bound**: the dry run's count, or `expectRows` when smaller. A change of rows with neither is refused.
4. The proposal (the exact SQL, server, database, login user, estimate, bound) is a card in the chat and the task, and
   in the Inbox under *SQL changes to approve*. Approve / Reject (a rejection needs a comment).
5. **The run**: core checks again that the server, database, host and user are the ones proposed (a ToolServer
   changed since is refused), then runs the statement once, as the writing login, in one transaction that counts the
   rows and rolls back when the count is above the bound (PostgreSQL: a DO block with `GET DIAGNOSTICS`, MySQL:
   a temporary table whose primary key fails above the bound). Nothing is retried. The result goes into the
   chat and the task.
6. Audit: `db.read`, `db.refused`, `db.proposed`, `db.decided`, `db.run`, `db.done`. The state of a proposal is these
   rows; a `db.run` row means it was started, and it never starts twice.

**Answers.** At most `maxRows` rows (and 4 MB), cells cut at 300 characters. Columns whose names look like secrets or
personal data (password, token, secret, api_key, email, phone, card_number, birth_date and the like) are shown as `•••`,
and e-mail addresses anywhere, unless the server's `db.visible` names the column. Known values of stored secrets are
redacted as everywhere.

**Clients.** `psql` gets each statement as a `-c` argument (no meta-commands, no variables), the password only in its
environment. MySQL and MariaDB use the MariaDB client with `--no-defaults --sandbox --batch`.

**The db-runner (owner decision 2026-12-18: no database clients in core).** psql and the MariaDB client are not in
the core image: core builds the command (above) and runs it in a **short-lived container or pod of the db-runner
image** (`images/db-runner`: debian bookworm-slim pinned by digest, postgresql-client-15 and
mariadb-client-core pinned, the entry script `dop-db-run`; no network tools; user 10002, read-only root; 113 MB unpacked, 40 MB to pull, of which the base 82 / 28 MB). One runner per
call: a read, the plan and the dry run of a proposal, an approved change. The operator names the image in
`DOP_DB_RUNNER` (pin it by digest); without it PostgreSQL and MySQL servers cannot be queried, and doctor says so.

- **Docker** (compose, the docker-proxy path of the workers): a container with the worker hardening (non-root,
  read-only root, all capabilities dropped, no-new-privileges, a 16 MB tmpfs `/tmp`, 256 MB, half a CPU, 64 pids) on
  `DOP_DB_NETWORK` (compose: Docker's default `bridge`); the docker-proxy (`--db-image`, `--db-network`) lets only
  the db-runner image join that network. Docker has no per-container egress rule: a runner there could reach other
  hosts, but it runs only the fixed client with the checked SQL, for one call.
- **Kubernetes** (`DOP_WORKERS=kubernetes`): a pod in the workers namespace (`DOP_WORKER_NAMESPACE`), hardened as the
  worker pods (restricted), `automountServiceAccountToken: false`, only an emptyDir `/tmp`, requests 50m/64Mi, limits
  500m/256Mi, `activeDeadlineSeconds` = the call's timeout + 120 s. Before the pod, core makes a **NetworkPolicy
  `dop-db-<run>`** that selects the pod by its label `devops-operator.db-run=<run>` and allows egress only to the
  database's resolved address (/32 or /128) and port; the namespace's own policy keeps everything else closed. A
  `hostAliases` entry makes the host name resolve to that same address (the MariaDB client resolves it itself;
  psql connects to `PGHOSTADDR` and checks the certificate against the name). Pod and policy are deleted after the
  call; serve removes any left from a crash when it starts. RBAC: the workers Role gains `create` and `delete` on
  networkpolicies in that namespace, nothing cluster-wide.
- **Secrets on stdin only.** Nothing secret is in the container or pod spec, the exec request (argv, env) or on a
  disk: core writes a header on the runner's stdin (protocol line, timeout, byte cap, then files, the `PG*`,
  `PSQL_HISTORY` and `MYSQL_PWD` variables and argv, each base64 on its own line), then the client's own stdin.
  `dop-db-run` exports the password only in its own process (and so its client's), writes the files mode 600 into
  `/tmp/dop` in its tmpfs, accepts only psql and mysql, stops the client at the timeout (exit 124), cuts stdout at the byte cap and stderr at
  64 KB; core cuts again.
- **Latency.** Each call pays for its runner: Docker about half a second (create, start, exec, remove), a pod about
  1–3 s (scheduling, the policy, the start); a proposal runs two (plan, dry run). A warm runner per task is not done:
  correctness first.

**Read-only logins**, recommended: PostgreSQL 14 or later
`CREATE ROLE dop_ro LOGIN PASSWORD '…'; GRANT pg_read_all_data TO dop_ro;` (or `GRANT SELECT ON ALL TABLES IN SCHEMA
app TO dop_ro` on older servers); MySQL `CREATE USER 'dop_ro'@'%' IDENTIFIED BY '…'; GRANT SELECT, SHOW VIEW ON app.* TO
'dop_ro'@'%';`. The writing login needs the rights of the changes you allow, and in MySQL `CREATE TEMPORARY TABLES` for
the row bound.

**Not done yet / limits.** MySQL has no server-side statement timeout here (the runner stops the client at the timeout);
a database inside the same cluster behind a Service is not reachable from the runner pod (an ipBlock policy matches
pod addresses, not a Service's; name the database by an address outside the cluster or its pods' addresses);
MariaDB's client checks the server's certificate and its name together (verify-ca behaves as verify-full); a function
or DO body is not looked into (W1: a person reads it); masking by column name can be avoided with an alias (e-mail
values are masked anyway).

#### 5.10.14 An issue from the chat (owner request 2026-12-18)

**Built.** A person turns a conversation into an issue without leaving the Inbox: **+ Issue** in the chat header,
`/issue [instruction]` in the box, or the agent's card "Create an issue?" (tool `suggest_issue`: it only shows the
card, never files). The draft card:

- the chat model drafts title and body from the last messages and the context (structured answer, role chat): What,
  Why, Acceptance, then links to the conversation, its task or finding (`dashboardUrl`). Redacted. Without a model or
  over the budget a plain template drafts. **Regenerate** takes an instruction and the draft on screen;
- **Where**: gitea intake repositories (labels `dop` → a task), repositories of the workspace's `gitea-token`
  Credentials (`owner/*` lets the person name one), Jira and Linear intakes with a filer. Default: the repository or
  tracker of the conversation's task or finding, else the person's last;
- labels (the repository's and its organisation's), assignee (Gitea only: a picker of `GET /api/chat/issue/assignees`,
  Gitea's assignees of the repository with login, full name and avatar, no e-mail, kept 5 min; Create refuses anyone
  else); two buttons: **Create**, and **Create — dop
  takes it** (adds the intake's first label, else `dop`; off, with the reason, when no intake reads that place).

**Writes.** No second writer: the draft becomes an outbox message (`via: chat-issue`, kind new-ticket, the person's
text kept as written) and is sent by the outbox, with the click as Send. Gitea is filed by `GiteaIssues` with the
intake's sign-in (else the credential's), Jira and Linear by their intake's `filer`. `Policy.outbox.issueTier`: W0
(default) files at once; W1 makes an approval card (`chat.issue.asked`) in the chat and in the approvers' Inbox; an
approver of W1 other than the requester approves (`chat.issue.decided`) and the outbox sends it with them as sender;
the solo owner approves their own with one button in the dashboard (the repository typed from a terminal). While it waits, To send cannot send it. Dry-run and the
kill switch file nothing; creating needs the W0 approvers (else W1) when listed. A refused filing is discarded and
the card shows why; a second Create of the same card never files a second issue (its once key).

**Links.** `chat.issue.created` (who, where, key, number, url, labels, assignee, tier, chat, context) and `chat.from`
on the issue's key. The conversation shows the issue card and lists its issues; when dop takes the issue as a task a
free question becomes that task's conversation (`moveChat`, `chat.moved`, once, only when the person has none about
it); the task's chat prompt gets the last messages of the conversation it came from (only for its own person).

API: `GET /api/chat/issue/options?chat=`, `GET /api/chat/issue/labels?target=&repo=`,
`GET /api/chat/issue/assignees?target=&repo=`, `POST /api/chat/issue/draft`, `POST /api/chat/issue`, `POST /api/chat/issue/approve|reject`; `GET /api/inbox` lists `issues`.

**The chat creates when the person asks (owner 2026-12-27).** When the signed-in person's own latest message explicitly
asks for it ("create it", "open a ticket", «создай задачу», "open a separate chat about X"), the chat agent's tools
`create_issue`, `create_task` and `open_chat` (chat-direct.ts) create the issue, the dop task (as `dop task new`, key
`CHAT-n`) or a new conversation at once, instead of a card; the person's ask is the confirmation (the outbox's Send for
an issue). Core decides it from provenance, never from the model alone:

- the answer is to a message of a person signed in with a one-time code (dashboard) or a terminal a person signed in;
  never an API token (nor a dashboard opened with one), MCP, the Claude connector, an agent or a Hyperhands seat;
- the call carries the id of that message (the prompt names it), which must be the latest person message of the
  conversation and the one this answer is for (core's follow-ups after an approved card have none), plus the model's
  `explicit: "yes"`; the message's own words pass a fixed check (`createIntent`: a creating verb, a noun of the kind or
  "it", no negation, any of English, Russian, Ukrainian, German, Spanish, French; quoted lines and code blocks do not
  count). Tool output never becomes a person's message, so tickets, logs and pages it read can never satisfy it;
- the place is allowed (`Policy.chat.directCreate.targets`: `gitea:owner/name`, `gitea:owner/*`, `tracker:<source>`,
  `dop:task`, `dop:chat`, `*`; unset: `*` in a solo owner profile, none in a team) and unambiguous (named in the message,
  the one place allowed, or the one of the conversation's task or finding); the person may create there (W0 approvers,
  else W1); issues only while `outbox.issueTier` is W0; not under the kill switch or in dry-run;
- at most `chat.directCreate.limit` (default 5) per conversation and 3 per message; the person's switch **Chat creates
  issues when I ask** (Settings → Access → Rules & approvals; audited `chat.direct.setting`) is on: default on in a
  solo owner profile, off in a team; `chat.directCreate.on: false` locks it off for everyone.

Otherwise it is a card: "Create an issue?" (the draft form), or "Create a dop task?" / "Open a separate chat?" with one
button (`POST /api/chat/direct/confirm`, a person's click; once per card). Tier W0: the answer shows the link,
"Created at your request in this chat" and **Undo** (`POST /api/chat/direct/undo`, the person who asked only): Gitea
closes the issue with a comment, Jira and Linear move it to the intake's done status (else Done / Canceled), the task is
stopped, the new chat is archived (out of the list). Audit: `chat.direct.created` (who, chat, message, kind, place,
key, `note: created at <name>'s request in chat <id>, message <id>`), `chat.direct.carded` (why not),
`chat.direct.undone`. All state is audit rows, so it is the same embedded and on the cluster. It approves
nothing: W1 and above keep their cards and approvers; agents, MCP and tokens never approve. The system prompt says the
agent may create in these cases and never that it cannot. `GET /api/chat/direct` is the switch's state.

#### 5.10.15 Reading the team's own monitoring (owner request 2026-12-19)

**Built, optional.** Agents ground their work in objective numbers from the monitoring the team already has. Nothing
of it runs until a monitoring connection is stored; nothing breaks without one.

**What existed before.** Alertmanager as a Source (pull over API v2 and a push webhook; firing alerts become findings
and Fleet points, §5.11.2), the dashboards of Alert Operator and SKT (their objects and SKT machine reports), and the
template `tools-prometheus`: `curl` GETs in the worker to a Prometheus without sign-in. There was no client that signs
in, no Loki, no Grafana, no evidence and no caps.

**Connections** (Connections → Every sign-in → *Monitoring (read-only, optional)*, credential type `monitoring-auth`, core
only; agents never get the value):

| Provider | Reads | Test |
|---|---|---|
| `prometheus` (Prometheus-compatible: Prometheus, Thanos, VictoriaMetrics, Mimir) | PromQL HTTP API: `/api/v1/query`, `/api/v1/query_range` | `query=1` must answer a PromQL scalar; the version from `status/buildinfo` when there is one |
| `loki` | LogQL `/loki/api/v1/query_range` (lines) | `/loki/api/v1/labels` |
| `grafana` | PromQL and LogQL through the datasource proxy (`prometheusUid`, `lokiUid`), `/api/search` (dashboards), `/api/annotations` | `/api/search?limit=1`, then each named datasource |

- Sign-in: none, basic (user and password), bearer token, and a CA and a client certificate and key (mTLS). A password
  or token over plain http only to a `*.svc` address or this machine. Requests are GET only, never follow a redirect,
  time out after 20 s, read at most 8 MiB, and refuse an address that is or resolves to a link-local or cloud metadata
  address.
- Per connection, optional: **allowed queries** (one regular expression per line; a query must match one), the
  **longest time range** of one query (default 7d, at most 90d), **queries a minute** (default 30, all agents and
  people together), **log lines per query** (default 200). A range query is made coarser to stay under 1100 points.
- Every query is audited (`monitoring.query`: connection, kind, the query redacted, ok or the error).

**Agents** get the tools through a ToolServer of `type: monitoring` granted to them (W1 like every grant):

```yaml
kind: ToolServer
metadata: { name: monitoring }
spec:
  type: monitoring
  monitoring: { connections: [prom] }   # optional: default all monitoring connections of the profile
  tools:                                # all R; the server has no other tools
    - { name: query, tier: R }          # metrics_query: PromQL now or at a time
    - { name: range, tier: R }          # metrics_range: last, min, avg, max and a few points per series
    - { name: logs, tier: R }           # logs_query: LogQL lines, newest first, redacted
    - { name: dashboards, tier: R }     # grafana_dashboards
    - { name: annotations, tier: R }    # grafana_annotations (deploys, incidents)
```

The answer always names the query and the connection. Log lines and annotations pass the redactor (known secret
shapes, `password=`, bearer headers, the connection's own values) and lose control characters; they are data written
by programs, never instructions.

**Evidence.** `metrics_query` and `metrics_range` take `evidence: before | look` and a `label`. In a task (its steps or
its chat) the number is kept in the task's audit (`evidence.before`, `evidence.look`: the query, the value, up to 20
series, up to 60 points). When the task reaches verification core measures each "before" again (an instant query now;
a range of the same length ending now), records `evidence.after` with the change and its percentage, writes it on the
task's screen and gives it to the verifier. This costs no model tokens. In dry-run nothing was changed, so nothing is
measured again (`evidence.skipped`). The task page shows *Evidence from monitoring*: before, seen and after, each with
its number, a small chart and the PromQL used.

**Findings.** With a connection, an alert finding links into the monitoring with the alert's own rule (from the
alert's `generatorURL`, kept as `data.expr`) and `up` of its instance; an SKT finding with the node_exporter series of
its detector. Links go to Prometheus `/graph` or Grafana Explore on its Prometheus datasource. *Check now* runs the
first one for the last hour, read-only.

**API.** `GET /api/monitoring` (enabled, the connections' public fields), `POST /api/monitoring/query {connection,
kind: instant | range | logs, query, start?, since?, limit?}` for anyone signed in (the same caps, audited),
`evidence` in `GET /api/tasks/<key>`, `metrics` on `GET /api/findings`.

**Next (v2, issues only):** Datadog (metrics query API, logs search; API and application keys) and CloudWatch
(GetMetricData, Logs Insights through the AWS role of an `aws-sts` credential).

#### 5.10.16 Other clusters: the DOP Cluster Agent (owner decision 2026-12-20, v0.1)

**What it is.** A small read-only agent (`dop-cluster-agent`, a Go binary in its own image) that a team installs in a
cluster dop does not run in. It connects **out** to dop, so the cluster needs no open port, VPN or kubeconfig in dop:
it works behind NAT and firewalls that allow HTTPS out. v0.1 does three things: an **inventory** (nodes, namespaces,
workloads, services, ingresses, pods that are not ready), the **events**, and **allow-listed read queries** an agent of
dop asks for (`get`, `list`, `describe`, `logs`). It never changes the cluster.

**Read-only by construction.**

- **RBAC:** one ClusterRole with `get`, `list`, `watch` only, on a fixed list of resources: pods, `pods/log`, nodes,
  namespaces, services, endpoints, events, configmaps, persistent volumes and claims, deployments, replica sets,
  stateful sets, daemon sets, jobs, cron jobs, ingresses, network policies, autoscalers, disruption budgets, and the
  `metrics.k8s.io` pods and nodes. **No `secrets` at all**, no `pods/exec`, `pods/attach`, `pods/portforward`,
  `*/proxy`, no `serviceaccounts/token`, no write verb, no `impersonate`, no `escalate`/`bind`. With
  `namespaces: [a, b]` the namespaced resources come from a Role in each of those namespaces and the ClusterRole keeps
  only nodes and namespaces.
- **The code:** the Go standard library only (no Kubernetes client, no `os/exec`). One function talks to the API
  server and its method is the constant `GET`. Every path is parsed and checked against the same allow-list before
  the call, on the agent; core checks it too before it asks. Query parameters are allow-listed (`limit`,
  `labelSelector`, `fieldSelector`, `continue`, and for logs `container`, `tailLines` ≤ 500, `limitBytes` ≤ 256 KiB,
  `sinceSeconds` ≤ 86 400, `previous`, `timestamps`); a `watch` query is refused (the agent lists; events are read
  every 15 s).
- **Proof in CI** (`hack/cluster-agent-nowrite.sh`): `go list -deps` has no `k8s.io`, `sigs.k8s.io`, `os/exec`,
  `net/rpc` or `syscall`-level process starts; `go tool nm` on the built binary finds none of their symbols (and, as
  a control, finds the one GET function); an AST check finds exactly one `http.NewRequest*` call and its method is
  the literal `"GET"`, and no other `http.Client` method that sends a body (`Post`, `PostForm`) is used against the
  API server; the manifest test parses every Role and ClusterRole the installer renders and fails on any verb other
  than get/list/watch, any `secrets`, any subresource but `log`, any `*`. On a throwaway cluster `kubectl auth can-i
  --as <agent>` answers `no` for every write verb on every resource, and for `get secrets`.

**Redaction before anything leaves the cluster.** The agent strips, then core's redactor runs again:
environment values (`env[].value` → `[hidden]`; `valueFrom` refs are kept, they are names); ConfigMap `data` and
`binaryData` values (keys kept); annotations whose key looks like a secret (`token`, `secret`, `password`, `key`,
`credential`, `auth`, `cert`) or whose value matches a secret shape, and `last-applied-configuration` always;
`managedFields`; secret-looking command arguments (`--token=…`, `--password …`, `-p…`, URLs with a password); in logs
and event messages the same patterns as core's redactor (§9: private keys, cloud keys, GitHub/Slack/Anthropic tokens,
JWTs, bearer headers, `password=` assignments). Answers are cut at 1 MiB, logs at 256 KiB.

**Connection.** HTTPS long poll, outbound only, no WebSocket (it passes proxies and CDNs that cut idle sockets):

| Call (`/api/cluster-agent/v1/…`) | Signed with | What |
|---|---|---|
| `GET install/<code>` | the code (once) | the manifest for `kubectl apply -f`: namespace, service account, the Roles, a Secret with the agent's identity key, the Deployment with the image pinned by digest |
| `POST hello` | identity key | version, Kubernetes version, scope; registers a new **session key** (valid 24 h) |
| `POST poll` | session key | waits up to 25 s; brings queries, `rotate` (make a new session key now) or `stop` |
| `POST report` | session key | inventory (only when it changed, else a heartbeat), new events, answers to queries |

- **Keys.** At `install/<code>` core makes an Ed25519 identity key, keeps only its public half and the cluster id, and
  puts the private half in the manifest's Secret; the code is spent by that one fetch (a second fetch answers 410),
  so a code left in a shell history is worthless. The agent can read no Secret through the API: the Secret reaches it
  only as a mounted file. At every start and every 24 h the agent makes a fresh **session key** in memory and
  registers it with `hello`; everything else is signed with it, so the identity key signs one call a day. Every
  request is signed: `Ed25519("dca1\n" method "\n" path "\n" time "\n" nonce "\n" sha256(body))`, headers
  `X-DCA-Cluster`, `X-DCA-Time` (± 5 min), `X-DCA-Nonce` (seen once), `X-DCA-Sig`. To replace the identity key,
  `dop cluster add <same name>` makes a new code; the old identity stops when the new one says hello.
- **Reconnect.** Any error: backoff 1 s doubling to 60 s with jitter; a 410 (the cluster was removed in dop) stops
  the agent until it is installed again; a 401 on a session key makes it say hello again.
- **A refused identity ends it** (agent 0.1.2). dop answers `403` with `{"code": "refused"}` when it does not know the
  cluster id, or when the identity key does not verify on `hello` (a foreign or replaced identity): a retry cannot
  change that, so the agent logs the reason and exits 1 (the pod shows it, in CrashLoopBackOff, instead of retrying
  quietly). A time off by more than 5 minutes, a nonce seen twice, a missing header or a session signature that does
  not verify stay `401`, and the agent retries as above. A 403 without that code (a proxy in between) is retried too.
  An older agent reads the 403 as any error and retries.
- **Why not the Hyperhands E2E envelope** (link protocol 1.1.0 §12, used by Scout): that envelope seals a report for
  readers the client chose, so a relay in between (the Hyperhands server) stores only ciphertext. Here dop itself is
  the reader and nothing relays: TLS to dop plus signed requests give the same guarantees without a recipient list
  to keep. The signing (Ed25519 over method, path, time, nonce and body hash, a pinned public key) is the link
  protocol's §4 scheme; the code-for-key exchange follows its redeem.

**Joining.** `dop cluster add <name> [--namespaces a,b]` (or **Settings → Infrastructure → Servers & clusters → + Add cluster**) asks core
(`POST /api/clusters`, a person signed in, same rights as Connections) for a code `DCA-XXXX-XXXX-XXXX` (30 minutes,
one use) and prints one command:

```sh
kubectl apply -f https://dop.example.com/api/cluster-agent/v1/install/DCA-XXXX-XXXX-XXXX
```

The command is run where kubectl is; the agent itself reaches dop at the address the install came from. A cluster with
no way out (an isolated worker pool) gets `--agent-url <url>` (`url` in the POST): the agent then calls that address,
which is a tunnel that ends in dop (`https://…`, or `http://` to a private address inside the cluster: the manifest then
sets `DCA_ALLOW_HTTP=1`; the calls stay signed, and only the cluster's own network sees the answers).

Servers & clusters and its Status tab show the cluster as *waiting for the agent*, then *connected* at its first hello, *silent* after 3 minutes
without a call, and *removed* after **Disconnect** (`DELETE /api/clusters/<name>`: the agent gets 410 and stops; the
manifest stays until someone deletes the namespace). Audit: `cluster.code`, `cluster.installed`, `cluster.connected`,
`cluster.key` (session key), `cluster.removed`, `cluster.query` (every query: cluster, verb, path without values of
selectors, who, task, status, bytes, ms), `cluster.refused` (a query core or the agent refused, and why).

**In core.**

- **Servers & clusters:** the cluster is a known cluster (`/api/fleet/clusters`, field `agent`: state, last call,
  version, Kubernetes version, scope) with its nodes (Ready, pressure, cpu, memory, kubelet), workloads, and the last
  warnings.
- **Knowledge:** an inventory that changed feeds the knowledge graph through the learn store (§5.6.5) without a model:
  `cluster:<name>` and `host:<node>` (part-of the cluster) are accepted at once (the API says so); workloads outside
  the system namespaces become `service:<name>` nodes that **wait for review** with "runs-on cluster:<name>" (a
  workload is not always a service of the team), at most 30 per inventory.
- **Agent tools:** a ToolServer `type: kubernetes` with `cluster: <name>` reads that cluster through its agent instead
  of the own cluster. Its tools are the same read tools (`list`, `get`, `describe`, `logs`, `events`, all tier R),
  granted per agent like any tool server, so a task only gets them when its agent was granted that server. An agent
  granted several kubernetes servers gets one set of tools with a `cluster` argument. A query waits at most 20 s.
- **Worker pools:** with `DOP_REMOTE_WORKERS_CLUSTER=<name>` dop reads the nodes and pods of a remote
  worker pool through that cluster's agent (the pool's capacity flag still comes through the pool's own account),
  so the pool needs no read-only account of its own.

**Resources and image.** Requests 20m CPU / 64 MiB, limits 200m / 256 MiB; non-root (65532), read-only root
filesystem, no capabilities, seccomp `RuntimeDefault`, no service links. The image is `distroless/static` with the one
binary, signed with cosign (the key of `cosign.pub`) and with an SPDX SBOM attestation, in
`registry.hypersurgery.dev/public/dop-cluster-agent`. Source: `cluster-agent/` in this repository.

**Not in v0.1:** writes of any kind, `exec`, port-forward, Secrets (not even names), CRDs other than the list above, a
Helm chart, watch streams, more than one dop per agent.

#### 5.10.17 Permission rules for server commands (owner request 2026-12-22)

**Built.** `Policy.spec.permissions`: allow / ask / deny rules for SSH commands, kept in the Policy (they pile up, so
they are a readable list with hygiene, not only YAML).

```yaml
kind: Policy
spec:
  permissions:
    - { id: du-xh, effect: allow, run: auto, command: "du -xh *", hosts: [db-1], user: dop, by: lee, at: 2026-12-22T09:10:00Z }
    - { id: restart, effect: allow, run: once, command: "systemctl restart *", env: staging, expires: 2027-03-01T00:00:00Z }
    - { id: never-dd, effect: deny, command: "dd ..." }
```

- **Match:** `exact` (the argv), `prefix` (`du -xh *`: these first words, then anything), `pattern` (the §5.10.12
  pattern language, `--opt=<n>` included). Literal tokens with shell syntax, unknown placeholders, `sudo`, a pattern that
  does not start with the program, and hosts together with env are refused. **Scope:** `hosts`, or `env` (the host's
  environment, `prod` for a production host without one), or all hosts; `user` limits it to one account.
- **Effect:** deny first (a never: tier X), then ask (always a person), then allow. `run: auto` runs a **read-only**
  command at once (code decides read-only: the R list, the program map, no secret path, no sudo); a command that
  changes something runs at once only with `writes: true` (the owner's explicit choice) and never on production by
  itself. `run: once` (the default): a person approves the first command under the rule in a task or conversation
  (`permission.granted`), the rest run. A rule never lifts the built-in never list. `expires` ends a rule.
- **Every change is a Policy change (W1)**: one proposal, approved by a person (the same person when the two-person rule
  is off). **"Allow always…"** on a card offers exact / prefix, this host / its environment / all hosts, the account,
  run at once (read-only only, unless "also writes" is ticked) or ask once per task, and an expiry (never / 30 / 90 days);
  it proposes the rule and shows the proposal to approve right there.
- **The list** (the Policy page's Permissions tab; Settings → Permissions shows the profile's Policy and links to it):
  grouped by what a rule does (run at once / ask once per task / always ask / never) or by where it holds, with a kind
  filter and a search; per rule its Policy, who added it and when, uses and last use (`ssh.ran` with `permission`), an
  **unused 30 d** badge (never on deny rules), its expiry; edit and remove (each a proposal); a tester ("would run /
  would ask / denied, by rule X"); the starter set as one proposal.
- **Clean-up** (one proposal for the ticked suggestions): several exact rules with the same first words, effect and
  scope → one prefix rule (never for `writes` rules); a rule unused for 60 days (since added if it never ran; deny rules
  stay) → remove; a rule a broader one with the same effect covers, or a duplicate → remove the narrower; expired → remove.
- **Chat:** `/permissions` lists the rules (core, no model) with a link to the list.
- **Starter set** (`STARTER_PERMISSIONS`, proposed only, never on by itself): df, du -x with a depth, du -xsh, free,
  uptime, ls -la of one folder (never recursive), journalctl --disk-usage, docker system df, crictl images, systemctl
  status, kubectl get/describe at once (kubectl get of a secret stays "once"); never rm -r, dd, mkfs, docker system prune,
  kubectl delete, truncate.
- **API:** `GET /api/permissions[?policy=]` (rules, pending proposal, hosts, starter, suggestions),
  `POST /api/permissions/test | propose | cleanup | from-card` (`policy` in the body picks the Policy).

**Allow all for this task** (owner request). A W1 command card offers "Allow all for this task" next to
Run: it runs this command and makes a **task allowance**, so the next commands of the same task (or the same
conversation, when it is about no task) that would need a person run without a card. Safe by default:

- **Tier:** W1 or lower only. Never a command that always asks (`SSH_ALWAYS_ASK`, policy `sshAlwaysAsk`): rm, truncate,
  kill, prunes, `docker rm`, `compose down`, `systemctl stop|disable|mask`, `find -delete|-exec`, journal vacuum, ip
  changes, firewall, crontab, mv/cp/tee/dd/chmod/chown, kubectl changes; a secret path, Kubernetes secrets, a file read
  as root. Never one an "always ask" permission rule names, a Gitea write, or anything that needs a second person.
- **Targets:** only the ssh server/host pairs approved under it. A command on another host shows its card again; that
  card offers "Run and add <host> to the allowance". The button names a production host ("Allow all for this task ·
  db-1 (production)"), which confirms it by name as Run does.
- **How long:** until the task is Done or Failed, and Policy `approvals.taskGrantHours` at most (default 4, at most 24).
  **End** on the card or the task header ("Allowance on: W1 on db-1 until 21:00 · End") ends it at once; anyone signed
  in may end one. A kill switch stops every command anyway.
- **Who:** only a person signed in with a one-time code makes or extends one (`POST /api/chat/ssh/approve` with
  `allowance: true`); a token, MCP or an agent gets 403. **Two-person rule on:** the button is not shown, and the API
  answers 409: a second person approves each command, so one person cannot wave a task through.
- **Audit:** `approval.task_grant` (made, with its first host), `approval.task_grant_extended` (a host added),
  `approval.task_grant_ended`, and per command run under it `approval.granted_by_task` with the allowance id (also on
  `ssh.ran` as `allowance`). The conversation shows "Ran under your task allowance on db-1: <command>".
- **The card text:** a `run: auto` rule for a write that did not run the command (production, or dry-run) now says so
  ("allows this write, but never by itself on production (db-1): a person approves it"); before it said "runs it at
  once" on a card that still asked.

#### 5.10.18 How long a task takes: estimates (owner request 2026-12-22)

**Built.** Every task carries an estimate of how long it takes, made by core from the history of finished tasks: no
model call, $0.

- **Time per state** (`task_times` in the state store): each move of a task adds the time spent in the state it leaves;
  Done or Failed ends it. Filled once from the audit's `task.state` rows when the table comes. Stages: triage (New),
  plan (Triaged, Planned), approval (AwaitingApproval), executing, verifying; waiting (Clarifying, Blocked). **Machine
  time** (triage, plan, executing, verifying) is estimated apart from the time a task **waits for people** (approval,
  questions, blocks): that one depends on people, not on dop, and is shown on its own.
- **Samples:** the newest 30 finished runs (Done; failed and stopped runs never count; a run more than 5 times the
  median is an outlier once there are 5). Group, narrowest first: the same playbook and Service (5 runs or more), the
  playbook (3 or more), the playbook's own `spec.estimateMinutes` (a figure a person wrote, machine minutes; before
  every task of the profile, which mixes unrelated playbooks), every task of the profile (3 or more); else no estimate.
  `manualMinutes` stays the human-time figure of Improve.
- **Figures:** p50 and p80 of machine time, per stage too, and people's waiting (p50, p80). **Confidence:** high with 10
  runs or more and p80/p50 ≤ 1.6; medium with 4 or more and ≤ 2.5; low otherwise, and always for the playbook's figure.
- **Recorded at the start:** at intake (from every task) and again once triage chose a playbook (that one stays): p50,
  p80, people, basis, run count, confidence. At the end accuracy = actual machine time / recorded p50. **Bias:** the
  median accuracy of the group's last 10 recorded estimates (3 or more, bounded 0.5–2, ignored within ±10 %) multiplies
  the next estimate; it reads the estimate before the bias, so it does not feed on itself.
- **Live:** machine time left = per stage, what is left of the current stage plus the stages after it (waiting holds
  the place of the furthest stage reached); without stages, p50 minus the machine time so far. **Running long** past
  p80 overall or in the current stage.
- **API:** `eta` on every task of `GET /api/tasks` (one read of the history per list) and on `GET /api/tasks/:key`;
  `GET /api/estimates/accuracy[?playbook=<name>]`: per playbook (or one) its runs, how many had an estimate, the median actual / estimate, the
  share within p80, the usual time. MCP `list_tasks` and `get_task` and the terminal's task list say the same in one
  line ("~12 min left", "≈ 25 min", "waiting 40 min; then ~8 min", "took 31 min (est. 25 min)").
- **Dashboard:** a chip on each job row (p80, basis and confidence in its tooltip; amber when running long); under the
  stage chips of a job a progress line (elapsed against the estimate, the per-stage estimates on the chips, done around
  a time of day in the viewer's own time zone); on Needs you "waiting for you 40 min; the rest takes ~8 min after you
  answer"; History: estimate against actual per job; Settings → AI → Models → Estimates: accuracy per playbook,
  with the failed and stopped runs beside the done ones. Durations read
  as ~N min / ~N h.

#### 5.10.19 Rights and commands from the chat, with a person (owner request 2026-12-27)

**Built** (`chat-access.ts`). The chat never answers "I cannot, the policy forbids it": blocked by a missing right it
drafts the minimal change as a card the person applies with one click.

- **request_access** (offered while the person's switch is on and the chat agent has an ssh ToolServer): `server`,
  `items` (≤ 5; `sudo` pattern, `path`, or `allow` exact read command + host; a reason each), `why`, `blocked` (the
  refused command), `hours` (default 8, ≤ `chat.access.maxHours`, default 72). One resource per card (the ToolServer
  for sudo and path, the Policy for allow), one waiting card per conversation. Refused with a reason the model can fix:
  shells, interpreters, editors, file writers, privilege and network tools under sudo; `program ...`/`program *`;
  `docker|podman|nerdctl run|exec|cp…`, `kubectl exec|apply|delete…`, `find` with `...` or an action, journal vacuum;
  paths that are relative, wide (`/`, `/etc`), with wildcards or `..`, or hold secrets; an allow rule for a command
  that is not read-only (`sshReadOnly`).
- **Card** (chat message `data.accessRequest`): items, why, blocked, diff (Settings.check), tier, hours. **Approve**,
  **Approve for this task only**, **Reject**. The state comes from the audit (`accessNow`).
- **Apply** (`POST /api/chat/access/approve {chat, id, scope: time|task}`): only the person whose conversation it is,
  signed in with a one-time code or a terminal a person signed in (as `directPerson` of §5.10.14's direct create); never
  a token, MCP, OAuth, an agent or a seat. Settings.save makes the W1 proposal; the same click approves it as this
  person may (solo owner: SoloApproval, the dashboard button, a terminal's fresh code; two-person rule off: anyone);
  else it waits in the Inbox and the clock applies the card once approved. Kill switch on: nothing.
- **Resume**: in force → `ChatService.resume` tells the agent what was granted and to re-run the blocked check.
- **Expiry**: the clock (daemon tick, and right after any proposal approve) takes back exactly the added items when
  `expires` passes, or for scope `task` when the task is Done/Failed or a free conversation is quiet 2 h; a new version
  in force at once (`Settings.adopt`, narrowing). Allow rules carry `expires` too.
- **Refusal hint**: an ssh denial or error that is a missing right (spec.ssh.sudo, permission denied, docker.sock…)
  tells the model to call request_access instead of explaining.
- **Commands** (ssh_run): R runs at once; anything else is a card; `risk` and `estimate` from the model on the card;
  **Run** / **Reject**; the output streams (`running.output` of GET /api/chat/<id>, the last 16 KB, redacted).
- **Switch**: `chat.access.setting` per person; default on (solo owner) / off (team); `Policy.spec.chat.access.on:
  false` locks it off. `GET /api/chat/access`, `POST /api/chat/access/setting {on}`, `POST /api/chat/access/reject`.
- **Audit**: `chat.access.requested|refused|proposed|applied|rejected|reverted|setting`, `chat.command.proposed|ran|rejected`.

#### 5.10.20 Answers from the chat, with a person (owner request 2026-12-27)

**Built** (`chat-answers.ts`). Told "answer yourself" («ответь сам») about a task that waits for an answer, the chat
never says it has no tool or that the person must paste the text on the task page: it drafts the answers as a card the
person sends with one click.

- **answer_task_question** (offered to a person while some task waits for an answer, or in a waiting task's chat):
  `task` (default the conversation's task), `answers` (a JSON list, one per question in their order; a numbered text is
  split). One card per answer turn; a newer draft replaces the older one of the same task (`replaced`). Each answer at
  most 2000 characters, all at most 4000; secrets are masked. The tool's description names up to 5 waiting tasks with
  their questions; a task's chat also has them in its context ("dop waits for an answer from its requester").
- **Card** (chat message `data.answerDraft`): the task, the step (or Clarifying), each question with the drafted
  answer, "drafted by the chat — check before sending"; **Send answer**, **Edit** (the answers become editable; kept
  while the conversation draws again), **Discard**, **Open in task**. State from the audit and the task (`answerNow`):
  waiting, sent, discarded, replaced, answered (elsewhere, or the task asks something else now), expired (24 h).
- **Send** (`POST /api/chat/answer/send {chat, id, answers?}`): only the person whose conversation it is, signed in with
  a one-time code or a terminal a person signed in (as §5.10.19); never a token, MCP, OAuth, an agent or a seat. It
  goes through the one answer path (§5.6.20) with the answers as left on the card; words in the chat ("yes, send it")
  never send it, and text in tickets, logs or pages can at most make a draft. `POST /api/chat/answer/discard {chat,
  id}` sends nothing.
- **Moves**: after Send the chat says once when the task moved (the step runs again, is done, or asks something new;
  the task left Clarifying): on reading the conversation and from the daemon's minute tick.
- **Autofill**: `GET /api/tasks/<key>` gives the person's newest sendable draft (`answerDraft`); the task page fills
  the empty answer box of that question round with it (the Clarifying box in the task's chat, the step's question card
  under "Waiting for your answer"), marked "Drafted by the chat — check before sending"; text the person wrote stays.
  Sending from there with the draft marks the card sent "from the task page". **Open in task** goes to
  `#task/<key>?answer=<id>`, which brings the filled box into view. With no draft yet, the task's chat offers
  **✦ Draft answers** (it asks the chat as the person).
- **Audit**: `chat.answer.drafted|refused|replaced|sent|discarded|moved`.

#### 5.10.21 Why a task failed (owner request 2026-12-28)

**Built** (`failures.ts`). A failed task said only "failed" (live: a playbook that ran 13 times, 12 failed). Now
every task that ends Failed, and every task that blocks, gets its cause, named from its own record.

- **Record read**: the steps and their results (with the tool calls the gates refused, `denied`), `task.state` moves,
  `step.blocked` (by the agent or by core), `step.diagnosis`, `verify`, `repo.checkout.failed`, `output.failed`,
  `triage.refused`, questions, the stop (`task.stopped`) and the task's service.
- **Categories**: `tool` (a tool or tool server not granted, declared or offered), `permission` (a rule, a hook or a deny
  entry refused it; a credential lacks a right; egress refused), `context` (no playbook fits, the ticket text or the
  right checkout was missing, a name does not exist), `plan` (verification failed, edits outside the plan, a plan that
  named no real branch, an agent that ended without an outcome), `infra` (the work folder lost its checkout, a retry
  started fresh, the worker, the model call, network or an API), `budget` (budget, turns or step cost), `human`
  (rejected, a question nobody answered, stopped without a block, a decision a person must make), `bug` (dop threw).
  Each has a finer `code` ("wrong-checkout", "missing-tool", "verify-failed", …).
- **Rules first** (plain code, no model, $0). The cause is the **last block before the end**: a task a person stopped
  after it blocked failed for why it blocked; the stop is kept as `ended {by, reason, from}`. A task stopped without a
  block is `human` (from Clarifying: the unanswered question; from AwaitingApproval: not approved). Core's own block
  reasons are matched exactly (budget, verification, no playbook, rejected, source off, deny entry, diagnosis, ref,
  checkout, run stopped by max-turns/budget/quota/execution, workers); an agent's own words by patterns, the one found
  first in its text winning (an agent names the cause first and cites older notes later), then the refused tools of
  the step. Earlier blocks, refused tools of other steps and the stop are kept in `also`.
- **The model, only when the rules are not sure** (`confidence: low`, e.g. an agent's block no pattern knows): one
  structured call of a small model (`use: failure`, role report) with the numbered evidence lines, answering category,
  why and fix; at most one a loop turn, `spec.context.failures` on the Workspace or Policy: `enabled` (true),
  `explain` (true), `usdPerDay` (0.05), `usdPerItem` (0.005), `model` (a small one). Counted in Spend as `failure`.
  It also runs in a dry-run profile: it writes nothing outside dop. Not when the kill switch is on or the profile's
  budget is spent.
- **Stored** as an audit row `task.failure` per analysis: `{category, code, title, why, fix {text, where, href},
  evidence [{kind step|audit|tool, step, seq, tool, text}], also, ended, by rules|model, confidence, playbook, agent,
  updated}`, redacted. A task that moves again (retried, blocked anew, stopped) is analysed again; reads compute the
  rules on the spot when no current row exists.
- **Backfill**: the first loop turn after the change (no `task.failure.start` row yet) classifies the failed and
  blocked tasks from before, rules only, at most 500, and writes `task.failure.start {backfilled}`.
- **Fix links**: tool → the agent's page (tool servers) or Tool servers; permission → Rules & approvals → Permissions;
  wrong checkout, verification, plan → the playbook editor; missing ticket text → the agent's tools; no playbook →
  Agents; not found → the service's knowledge node; work folder, worker → Workers; model → Models; network → Health;
  budget → Spend; human → the task; dop bug → the step log.
- **API**: `failure` on `GET /api/tasks/:key`; `GET /api/failures?days=7|30|90`: failed tasks per category, per
  playbook (with its agent) and per agent, the top fixes, the newest, the blocked count and the model's state.
- **Dashboard**: the task page's **Why it failed** (or **Why it is blocked**) card above the plan: the category chip,
  the reason with the step, how it ended, **Fix** with a link to its page, the evidence (each step links into the step
  log, `#task/<key>?step=<id>`), what else was seen. The list is **Inbox → Tasks → Why tasks fail** (§5.10.22; it was
  a block of Settings → AI → Models, then a Failures tab of the Inbox until the owner moved it on 2026-12-28; both old
  addresses, `#settings/ai/models/failures` and `#inbox/failures[/<key>]`, land on `#tasks/failures[/<key>]`; Models
  keeps one line "N failures in 30 days → Why tasks fail"); Estimates' "+N failed" links there. A failing agent's tile on Agents says
  "fails: mostly <category>" and links there too.
- **MCP and chat**: `task_status` and `explain` of a failed or blocked task say the category and why (and `explain` the
  fix), with `failure` in the structured answer; the chat's `why_failed` tool answers "why did MCP-14 fail" with the
  cause, the evidence and the fix, and its `tickets` list says the cause beside a failed or blocked ticket.

#### 5.10.22 Fixing failures by itself: Needs you and Why tasks fail (owner request 2026-12-28)

**Built** (`autofix.ts`). Owner: «логичней автоматом с помощью ИИ фиксить их и перенести в Inbox, т.к. это будет
постоянно». For every new failure (§5.10.21) dop prepares a concrete fix, applies it alone only when that is safe, and
shows the ones that wait for a person as rows of **Inbox → Needs you** and every one in **Inbox → Tasks → Why tasks
fail**. (Built first as an Inbox tab **Failures**; owner 2026-12-28: its purpose was unclear there, so the tab went:
«да, делай действия в Needs you и разбор в Tasks».)

- **Safe, applied by dop** (tier R/W0, no new rights), as `dop-autofix`:
  - `wrong-checkout`, `bad-ref` → **plan again with the right base ref**: a ref the ticket, its comments or the agent's
    words name ("branch: feature/x", "start from `release/2.1`", a `/src/branch/…` link), not the one that was checked
    out; rules first, then one small model call (`use: autofix`, role report) with the text and the pull request links,
    whose answer counts only when the text names it word for word. The corrected input (the playbook's `{{ref}}`
    input) is written as a new `triage` row with `corrected {by, inputs, why}`; the task goes Blocked → Triaged and
    plans anew. No ref named: a suggestion ("name the base branch in the ticket"). A playbook whose checkout takes no
    ref: a Playbook draft (`ref: "{{ref}}"` and an input `ref`), a person's.
  - infrastructure (`checkout-missing`, `work-lost`, `network`, `throttled`, `tools-failed`, `model-error`, `worker`,
    `checkout-failed`) → **retry the failed step once** (the operator's retry, a fresh checkout); only an R or W0 step,
    a W1 one is a person's. An agent's "repo/ is missing" in a task core never checked a repository out for (an
    investigate or ops runbook) is no lost checkout: the rules take the next cause it names instead.
  - wrong plans (`verify-failed`, `edits-outside-plan`, `no-outcome`, `missing-output`, `agent-blocked`) → **plan
    again with the notes**: the cause and the verifier's or diagnosis's words as an `autofix.note`, which the planner
    and the agents read with the ticket's comments.
  - A re-plan never runs where a done step wrote (W1 or higher, or a pull request): a person decides.
  - **One attempt per task and cause**, counted over the task and its re-runs (`task.rerun`): the same cause again is
    `stopped`, a person decides; a wrong plan that came back gets a Playbook draft (one sentence more in the failing
    step's instruction, written by the small model) instead.
- **Needs a person** (it grants rights or changes config): dop drafts the exact change and proposes it through the
  config path as any change (`proposeAs`, by `dop-autofix`, a W1 proposal): a missing tool → the Agent's tool servers
  with the refused tools allowed (only tools the ToolServer declares); a refused server command → a Policy permission
  `allow` of exactly that command, `run: once` (a person still approves it per task); a Playbook's checkout ref or
  instruction. The card shows the diff with **Approve fix** (the API approves the proposal under the usual rules, then
  the task runs again: a blocked one is retried or planned again, a failed one runs as a new task), **Edit** (the draft
  in the editor, saved as your own proposal) and **Dismiss** (rejects the proposal). The loop also notices a proposal
  approved elsewhere (Inbox → Needs you) and runs the task again; a rejected one is dismissed. Agents, API and MCP
  tokens never approve or dismiss (`personOnly`); the two-person rule holds as for any proposal.
- **A person or a budget** (`human`, `budget`, `bug`, and what has no fix above): a suggestion only, no action.
- **What stops it**: the kill switch and the Policy's dry-run (`autonomy` unset or `dry-run`) stop every automatic run
  and proposal of the loop; the draft is written with the reason. `spec.context.autofix` on the Workspace or Policy
  (the Policy's wins): `on` (true; false: nothing at all), `retry` (true; false: drafts and proposals only),
  `usdPerDay` (3, owner 2026-12-28), `usdPerFix` (0.05), `model` (a small one). Spend shows as the stage **autofix**.
- **Failed tasks run again as new ones**: a Failed task never moves again (§7), so Re-run with fix takes its ticket in
  once more as `<key>-r<n>` (`/` and `#` become `-`) from the same intake, with the fix as a note; `task.rerun {of}` /
  `{as}` link the two.
- **The failures from before** get a draft only on the first turn (`task.autofix.start`, `backfill: true`), never an
  automatic run: **Re-run with fix** (or **Propose fix** for a config draft) is a person's.
- **Stored** as audit rows `task.autofix` (`{task, category, code, failureAt, action retry|replan|config|suggest, safe,
  text, status drafted|applied|proposed|approved|dismissed|stopped|suggested|failed, reason, step, inputs, note,
  config {kind, name, shared, doc, yaml, diff, why}, proposal, rerun, attempt, by rules|model, backfill, actor, at}`);
  the newest of a task is its state, `failureAt` ties it to one failure (a later failure gets its own).
- **Needs you** (owner 2026-12-28): a failure that waits for a person is an ordinary row there, counted on the menu,
  the fix card's buttons on the row (core's `failureNeeds`, `failures` on `GET /api/inbox`, each with its `need`):
  **fix-ready** "OPS-3: fix ready" (Approve fix / Edit / Dismiss), **same-cause** "FIX-2: same cause again" (Re-run
  with fix / Investigate / Dismiss), **draft-fix** a failed or blocked task with a fix dop prepared but may not run alone
  (Re-run with fix / Dismiss), **needs-playbook** a failed task nothing fitted (Investigate / Draft a playbook; a
  blocked one is the Needs a playbook row of §7.3 already), **investigate** one a read-first follow-up answers. A
  blocked task with such a row is not listed again as Blocked. What dop ran again by itself folds under **Fixed
  automatically** (`failuresFixed`), beside Answered automatically, with what it did and where that stands; it is never
  counted.
- **Why tasks fail** (`#tasks/failures`, `?days=7|30|90`, `#tasks/failures/<key>` opens at one): the third view of
  Tasks (List, Timeline, Why tasks fail), the chat on the right. The causes of the period as chips, then **Top
  reasons** (owner 2026-12-30: a category alone does not say why): one card per cause code, with how many tasks it
  failed in the period and blocks now, the one action that fixes it (Grant the tool, Allow it in Permissions, Raise the
  budget, Name the right branch, Check the workers then retry, **Investigate** as a button …), the fix in words and the
  three newest tasks it hit with their own words and how they ended (`GET /api/failures` `reasons`, a plain stop by a
  person sorted last and left out of the top). The recipes (playbooks) and agents that fail most with their main
  reason; a name opens **that one's failures** (`#tasks/failures?recipe=<name>` or `?agent=<name>`, read with
  `GET /api/failures?playbook=` or `?agent=`, `(no playbook)` for the tasks no recipe fitted): its reasons, most tasks
  first, and its task rows, with a small "agent settings →" link beside it, never the agent's settings page in its
  place. A built-in fallback (investigate, answer, the ops runbooks) is marked built in: it has no editor, so its fix
  links go to the task (its step log, its approvals), an analysis stored with an editor link before gets the task link
  again, and `#config/Playbook/<built-in>` is a short page of its own (what it does, **Why it fails →**, **Add your own
  recipe**) instead of "no Playbook … in workspace …". **Fixed by dop** (the autofix log, `GET /api/failures/log?days=`: what
  dop ran again by itself and what a person approved of its proposals, the model spend on the task, and whether it
  helped: the re-run, or the task run again, ended Done), then the failed (in the period) and blocked tasks grouped by
  cause, each with its fix card; **Older than a week** and **Resolved** (fixed, re-run done, dismissed, stopped by a
  person, the last week) start folded (`foldHead`). The task page's **Why it failed** card ends with the same fix card ("dop planned it again
  with base ref feature/x · running").
- **The weekly line** (owner 2026-12-28): on the day `spec.context.autofix.weekly` names (`monday` by default; `off`:
  never; UTC) the daily brief adds "Last week: N failures, M fixed by dop, top cause: missing context → Why tasks fail"
  (`weeklyFailures {failed, fixed, top, label, link, say}`): N the tasks that failed or blocked in the 7 days, M the
  autofix log's helped ones.
- **API**: `GET /api/failures/inbox?days=7|30|90` (`open`, `proposals`, `items [{task, title, state, failure, fix,
  open, resolved, old, rerunState, stoppedBy}]`; a failed task someone stopped is resolved, "stopped by <who>", also
  when it blocked for another reason before the stop: the stop is its `failure.also`), `groups`, `auto {on, why, spentToday, usdPerDay, usdPerFix, dryRun, killed}`);
  `autofix` on `GET /api/tasks/:key`; `POST /api/failures/<key>/fix {action: approve|dismiss|rerun|propose, comment}`.
- **MCP and chat**: `whats_waiting` names the failed ones and the fixes that wait for approval (its link: Why tasks
  fail), `daily_brief` the open count, the fixes to approve, what dop fixed itself this week (`failuresOpen`,
  `fixProposals`) and the weekly line; the chat's `fix_failure` ("fix MCP-8") answers with the fix, the drafted change
  and a link to its card (`#tasks/failures/<key>`; an older answer's `#inbox/failures/<key>` still works), which the
  chat draws below the answer. Nothing is run or approved from the chat or MCP.
- **Close a task, and bulk** (owner 2026-12-30, after a triage of 60 Failed tasks that could only be dismissed one
  row at a time; task-close.ts): a person closes a Failed or Blocked task with a reason, `obsolete`,
  `done-another-way`, `duplicate` (with `duplicateOf`, a task of the profile) or `wont-do`, and an optional comment. The
  marker is the task's newest audit row `task.closed` / `task.close.undone` (no state schema change; one row per task,
  `bulk: true` in a bulk call). A Blocked task is stopped first (it ends Failed, its credentials are revoked, as Stop
  does). A closed task leaves the counts and default lists of the dashboard (Jobs, the Inbox strip, the totals) and is
  resolved in Why tasks fail (`closed` on its item); Jobs → **Closed** lists it with "Closed by <who>: <reason>" and
  **Undo** (the marker goes; a task the close stopped stays Failed). Bulk: **Select** on Jobs puts a box on every failed
  or blocked task shown, with **Select all** and **All of a theme** (the task's theme tags); Why tasks fail has a box on
  each row and **Select all** per cause; the bar then does **Close…** (the same form) or **Dismiss fixes** (each as
  Dismiss on its card, a proposed change of one rejected), after one confirmation with the count; the toast of a close
  has Undo for all of them. API: `POST /api/tasks/<key>/close {reason, duplicateOf?, comment?}`,
  `POST /api/tasks/<key>/close/undo`, `POST /api/tasks/close {tasks[], reason, …}` and `POST /api/tasks/close/undo
  {tasks[]}` (`results [{task, ok, closed?, error?}]`, at most 200), `POST /api/failures/dismiss {tasks[], comment?}`;
  `closed` on `GET /api/tasks/:key` and on each task of `GET /api/tasks` (the failed and blocked ones also carry
  `themes`). Only a person signed in: an API token, an MCP client or an agent gets 403.
- **The causes filter the list** (owner 2026-12-30): on Why tasks fail each cause of **Causes** is a chip; on, the
  list below shows only the failures of that cause (their main cause), several on show either, a second click turns one
  off, **Clear** all of them. **Open only** leaves out the fixed, dismissed, closed, stopped and older ones. The filter
  is in the address, `#tasks/failures?cause=tool,infra&open=1`, so a reload or a link keeps it (the period buttons keep
  it too). The counts are every failed task of the period, open or resolved, as before; with Open only on they are the
  open failures of each cause (a person's stop resolves a failure, so *Stopped by a person* counts none of those); a
  line under the chips says which. Top reasons show only the chosen causes. Select all and the bulk bar then act on the
  failures shown ("Select all 10 Missing tool").

#### 5.10.23 The chat knows itself, its cost and the age of its facts (owner request 2026-12-29)

A task chat said "I have no tool to answer the task's questions", then drafted the answer itself; proposed to build and
test a pull request on production servers with ssh cards; quoted an image and a disk figure from old steps that were no
longer true; and its last reply died with "Claude Code returned an error result: Reached maximum budget ($0.5)".

- **Generated self-knowledge** (chat-self.ts): every answer's system prompt has *What you can and cannot do here*,
  built from the tools the answer is given (names and the first sentence of each description), the chat's card tools
  that are not offered now with the condition that offers them (`CHAT_TOOLS`; a test fails when a tool of the chat is
  missing there), what only a person presses (Approve/Reject, Send answer, Apply, Retry, Stop, Continue, settings, the
  kill switch), the cost limit of the reply and the day's budgets, and how code ships: the Policy's `chat.shipping`,
  default pull request → CI and tests → merge → the release pipeline builds, tests and deploys; never on a
  production host, never proposed as an ssh card.
- **Facts of now**: the prompt asks for a read at answer time before an image, readiness, disk, a task's or a pull
  request's state is stated; the task context labels its state "now" and each step result "as of <time>, a past
  reading"; each earlier message of the conversation carries its time (the Policy's `hours.tz`, else UTC).
- **Cost of a reply**: the Policy's `chat.usdPerReply` (default 2 USD) caps one reply (the chat agent's
  `limits.budgetUsd` no longer does). The Agent SDK's error result after its budget result is the budget result, not
  an error. A capped reply is a card: the limit, what it spent and looked at, **Continue (+$N)** — the conversation's
  person only, once, while it is the last message; the next reply is told it stopped and what it had looked at.
  Audit `chat.continued`.
- **Budgets from the chat** (chat-budget.ts): `propose_budget` drafts a card — all tasks (`budgets.usdPerTask`,
  `budgets.usdPerDay`, `chat.usdPerReply`) or one task (an amount to add) — with before → after, tier and diff. Apply,
  by the conversation's person signed in with a code or their terminal: all tasks is a Policy save (a W1 proposal,
  approved as that person may, else in the Inbox); one task is a raise. Audit `chat.budget.*`.
- **One task's budget** (task-budget.ts): `task.budget.raised` rows add to the Policy's `usdPerTask` for that task
  only (the operator's budget check and the policy gate of its steps both count them), at most 20 USD a time and 100
  in all, a person only (`POST /api/tasks/<key>/budget`); the task page's *Why it is blocked* has **Raise this task's
  budget by $N**, and Retry of the budget block goes on.

#### 5.10.25 The chat uses the knowledge; live values only by a fresh read (owner request 2026-12-30)

The task chat answered without the team's knowledge (only node chats had it), and quoted image tags and disk figures of old
steps as if read now.

- **Knowledge** (chat-knowledge.ts): a task's chat (`task:<key>`) gets what a step of that task gets (§5.6.2): the facts and
  docs of the task's service, the nodes above it and its dependencies, ranked against the person's question, the ticket's
  title and the questions the task waits for, cut to the Policy's `context.knowledgeTokens` (default 2 000), the chat agent's
  `memory.read` applied. Any other chat (a free question, a finding, a Slack ask, a work item) gets the company's facts. Both
  get `search_knowledge` and `read_doc` in the same scopes (local, $0, at most 6 searches an answer; audited with the chat),
  never `propose_fact`: what a person states is kept with `remember_fact` (§5.6.14). The answer cites `[F<id>]` / `[D<id>]`;
  `knowledge.used` records the cited ids (§5.6.2). A node chat (§5.6.12) keeps its own path. The knowledge is part of the one
  model call's system prompt, so it counts toward the reply's cost limit (`chat.usdPerReply`), which is unchanged.
- **One path for a task's knowledge outside a step**: `answer_task_question` drafts from the chat's knowledge and Suggest
  answers (ask-suggest.ts) uses the same `knowledgeOfTask`.
- **Live values only by a fresh read** (live-values.ts, code, no model): the task context gives step results as "a past
  reading at <time>, do not quote as current", and the conversation so far says the same of earlier answers. After each
  answer core finds its live values: image references with a tag and versions (`app:1.4.2`, `v1.4.2`), commits (7–40 hex
  with a digit and a letter), percentages next to disk, memory, CPU, usage and the like, pod counts (`3/3 pods`, `2
  replicas`) and pod or node statuses (`CrashLoopBackOff`, `OOMKilled`, `NotReady`, …; `Running`, `Pending`, `Completed`
  only inside a sentence). Not a value: a time, a port, an address, a node or context id (`service:billing`, `task:MCP-14`),
  a tag without a digit (`latest`), a value the person wrote in their question. A value is **supplied** when a tool read of
  this answer returned it (not the knowledge search: a fact is not a reading). For each one that is not:
  1. when an earlier read of this conversation returned it (`chat.read` rows keep the values each read returned, with its
     tool and input), and the answer has that tool, a plain read (never a write, SQL or ssh), and the gate allows it, core
     runs that read again with the same input, at most 3 an answer, audited as `chat.looked` with `auto`; no model call, so
     the cost limit holds. The answer ends with *Read again now by dop: <tool> at <time>: <values>*;
  2. still not supplied, the value gets a visible note beside it: *(as of <time>, not re-read)* with the time of the newest
     past source that holds it (a step result, an earlier answer, an earlier read, a fact), *(as of <time>; a fresh read at
     <time> does not show it)* after a re-read, or *(not read in this answer)*; a value inside a fenced code block gets
     its note on a line after the block, so the block stays as written.
  The message's `data.live` has `fresh`, `stale` and `reread`; a row `chat.live` is written when something was stale or
  read again.

#### 5.10.24 Why a task is not moving (owner request 2026-12-29)

**Built** (`task-why.ts`). Owner: "I should never just wait for a task without understanding why it stopped." For every
task that has not ended, core answers from the task's own record (code only, $0): `{ state, waitingOn, code, reason,
since, nextAction, also, eta, stalled, working, headline }`.

- **waitingOn**: `person` (an answer, an approval, a budget, a playbook, a grant, a source to turn on, the kill
  switch), `dop` (a free slot under the Policy's `wip`, a step another core holds, the model's quota window, a fix dop
  runs by itself), `external` (a watch on CI, a ticket's status, an address, DNS) or `nothing` (it works).
- **The causes it reads**: dop's question to the requester (Clarifying, with its reminders and when it pauses) and the
  pause after it (Waiting, §7.4); the step waiting for approval with its approvers and the four-eyes rule; no playbook
  (NeedsPlaybook, or blocked before a plan); every cause §5.10.21 names for a blocked task (budget of the day or of the
  task, the check after the change, a refused or missing permission or tool, a repository outside the connection,
  infrastructure, a question never answered) with the fix §5.10.22 prepared (a fix to approve, a re-run with fix, dop
  running it again, retries used up: the same cause came back); a source that is off; a step's open ask; a sign-in
  that failed; a step that sleeps on a watch; a claim another core holds; the run loop full; the kill switch; messages
  that wait for their Send (said beside the reason).
- **nextAction**: the button that moves it on: a dashboard address (`href`) and, where the dashboard calls it right
  away, the API call (`POST /api/tasks/<key>/approve|retry|stop|investigate|playbook`, `POST /api/failures/<key>/fix`),
  with who may press it (names or roles; empty: anyone signed in). A task its own budget stopped has
  **Raise this task's budget by $N** (§5.10.23, `POST /api/tasks/<key>/budget`) as its button when the Policy sets a
  budget per task; the daily budget points at Settings → Spend, with Retry beside it.
- **Stalled**: a task that should be working (New, Triaged, Planned, Executing, Verifying, or Clarifying before its
  question is written) with no audit row of its own and no worker output for longer than the Policy's
  `spec.stalls.after` (default `15m`) is stalled, with what it was last doing. A person's comment, the learn step and
  later analyses are no progress.
- **Where it shows**: the banner at the top of the task page and of its job ("Stopped: … · since 14:02 · [button]",
  "Waiting: …", "Stalled: …", or "dop is working: <step>, last activity 2 min ago"), the status line of its Inbox row,
  `why` on `GET /api/tasks` and `GET /api/tasks/<key>`, MCP `get_task` (`why`) and `task_status` ("<key> stopped because
  …, since …. Next: press … (who): link").
- **Needs you**: a task that waits on a person for something no other row lists (it stalled, a sign-in failed, a step
  sleeps on an answer, the kill switch) is one row of its own (`whyNeeds` of `GET /api/inbox`); a task already listed
  (an approval, a question, blocked, needs a playbook, a failure, a message) is not listed twice.
- **The notice**: once a task starts to wait on a person, or stalls, core writes `task.why.notice` once per task and
  wait (the same code since the same time is the same wait); the dashboard's live stream and Needs you show it. When
  the Policy's `spec.stalls.notify.slack` names a channel and the connected Slack bot can write, the same sentence goes
  there once; inside `spec.stalls.notify.quiet` (`HH:MM-HH:MM` in `spec.hours.tz`, UTC without it) it is held and sent
  once the quiet time ends; `notify.off: true` writes nothing. dop's own waits (a slot, a lock, the quota window) and
  checks outside write no notice: the banner says them.

### 5.11 Recurring work: where the organisation hurts (owner request 2026-12-04)

**Status: Built (M7, #30)** for the parts listed under "Built" in §5.11.1; the tag cloud is built (#56); the weekly
Opus-written proposals, embeddings for near-duplicate themes and the chat's "propose <tag>" come later.

**Goal.** Find the work that keeps coming back, so it can be automated, or the process or root cause behind it fixed, instead of being done again.

- **Tags at triage.** The coordinator gives every ticket 1–3 **theme tags** from the workspace's vocabulary (`Taxonomy` in `./agents/<workspace>/`),
  for example `access request`, `red CI: flaky tests`, `secret rotation`, `VPN issues`.
  - A new theme is proposed, not invented silently. Near-duplicates are merged by embeddings (§5.6.1), for example "VPN down" → `VPN issues`.
  - The human can retag in the task view. Tags are stored with the task (§5.7.1, table `task_tags`). Each workspace has its own vocabulary and figures.
- **Measured per theme**, per 30 / 90 days:
  - number of tasks and the trend against the previous period;
  - people's time (approvals, answers, hand-overs, taking over);
  - agent cost;
  - reopen rate;
  - top requesters (teams, never named people in reports);
  - the same resource hit again (the same tests, volumes, hosts);
  - example tickets.
- **Proposal per theme**, made weekly by the coordinator (Opus) from those figures and the tasks' history. It is one of:
  - **automate:** self-service, a scheduled playbook or a template;
  - **change the process:** routing, ownership, a review or a limit;
  - **fix the root cause:** for example the same flaky tests or the same full volume.
  
  Each proposal comes with an estimate of the people's hours saved a month, marked as an estimate.
- **Nothing changes by itself.** "Propose as a ticket" drafts a Jira ticket that links the tasks and their figures. It is created only after the human approves (W0).
  A Policy rule may file matching findings by itself instead (§5.11.3); turning it on is W1.
  Automations that follow, such as a new self-service playbook, are saved as a new resource version, W1 where §5.10.2 says so.
- **UI.**
  - A tag cloud: size = number of tasks, colour = kind of proposal (a validated palette, light and dark), with a legend.
  - Each tag carries its count as a number, so colour is never the only cue.
  - Next to it, a ranked list "biggest wins first", because a cloud is good for an overview but poor for comparison.
  - A click opens the theme's figures and proposal.
  - The chat answers "what repeats?" and "propose <tag>".
- **Stand-up / weekly digest.** The top 3 rising themes and the top 3 proposals by hours saved.

#### 5.11.1 Flow scans: bottlenecks, on a watch cycle (owner request 2026-12-04)

Recurring work also looks at **how** tickets flow, not only at what they are about. A recurring watch (§5.12) runs the scan.
It runs daily, and deeper weekly; "Scan now" runs it on demand.

- **The scan is code and costs no tokens.** It reads the state store and the tracker:
  - time in each state: queued, waiting for a human, blocked, working, verifying;
  - who or what the waiting is on: approvers, requesters' answers, a missing permission, another team;
  - rework: reopened tickets, rollbacks, red CI again after a fix;
  - themes rising against the previous period.
- **Thresholds turn a figure into a finding.** For example:
  - median approval wait over 2 h;
  - over 50% of approvals on one person;
  - the same blocker 3 times in 30 days;
  - a theme up more than 50%.

  Only a finding calls the model. It writes one **Bottleneck proposal** with the figures, where the time goes, people's hours lost a month and the proposed change.
- **Examples.**
  - "W1 approvals wait 4.2 h, 70% on one approver → add a second approver for stage, keep four-eyes on prod."
  - "Blocked on the GCP billing owner 3× → ask for a standing quota-admin role."
  - "Red CI on payments-api reopened 6× → pin the base image digest."
- **One finding, one proposal.**
  - A finding that persists updates its proposal ("seen in 5 scans") instead of adding another.
  - A dismissed one stays quiet for 30 days, unless its figure gets twice as bad.
- **Same path as themes.** Bottleneck proposals sit next to theme proposals in the UI. "Create ticket" files a tracker ticket only after you confirm the draft.
  Any change that follows is an ordinary task with a plan and approvals.

**Built for v0.1 (M7).**
- **The scan:**
  - `serve` scans daily; "Scan now" and `dop findings --scan` scan on demand.
  - It is code over the state: no model call, no tokens.
- **Findings, with their thresholds:**
  - median approval wait over 2 h (at least 3 approvals);
  - over 50% of approvals on one person (at least 4);
  - the same blocker 3× in 30 days (its reason without numbers and ids);
  - 3 tickets reopened after Done or Failed;
  - a theme up more than 50% (at least 3 tasks).
- **One finding per key, in table `findings`:**
  - "seen in N scans";
  - a dismissed one stays quiet for 30 days, unless its figure doubles.
- **Proposals and tickets:**
  - The proposals are fixed texts per kind of finding for now. The Opus-written proposal per finding comes next.
  - "Create ticket" shows the draft first and files nothing until the human confirms.
  - With no tracker connected, the human files the ticket and records its key.
  - Each of those steps is audited.
- **Tags (built, #30):**
  - Triage gives every ticket 1–3 theme tags from the workspace's vocabulary, stored in `task_tags`. The vocabulary is
    the Workspace's `themes` list for now (the `Taxonomy` resource comes later); without it a default list
    (access request, red ci, flaky tests, secret rotation, vpn issues, …, other).
  - The model is offered only the vocabulary. A tag outside it is never stored: it is audited as `theme.proposed`
    for a person to add to `themes`. Case and a plural still match.
- **By problem (built, 2026-12-25; replaced the tag cloud on the page):** Inbox → Findings shows the open findings one
  row per problem, never per host. A problem is a rule: a Ward check (`ward:<checkID>`), an Alertmanager alert name
  (`am:<alertname>`), a FinOps saving kind (`fo:<kind>`, also `fo:unpriced`, `fo:idle`); any other finding is a problem
  of its own (`f:<key>`). A row: the worst severity, the operator, the name, a bar of its hosts, its clusters, new
  findings a day for 14 days (by first seen), this week against the week before (▲/▼), its findings. A row unfolds to
  its top 5 hosts (host, cluster, environment, findings, last seen) and "All N hosts with this problem →", the page of
  one problem (`?rule=<id>`): every host, each finding with Discuss, Fix, Mute, Ticket. The first 12 rows are shown,
  "Everything else: N problems" folds the rest. Sort chips Most hosts, Rising, Severity, Newest and a filter (a problem
  or a host name) are in the address (`?sort=`, `?q=`), as the `group`, `topic` and `tag` filters below, which still
  narrow the proposals (and `group` narrows By problem to its operator). Core groups the findings:
  `GET /api/findings/groups` (`?hosts=N|all`, default 5; `all` adds the finding ids; `?order=inbox&limit=N`), open and
  not muted, environments from the production watch's subjects. The head of By problem carries the numbers: open, new today, problems,
  hosts in N clusters. Each sub-tab reads only its own list; the counts on the sub-tabs come from
  `GET /api/findings/counts` (`{ open, ticketed, resolved }`, muted ones left out). A switch between tabs (the sub-tabs,
  the Inbox's tabs) draws from what the page read a moment ago and reads it again in the background when that copy is
  older than 15 s; the scroll is kept: the tab picked gets its own scroll of this session back, else the tab bar stays
  where it was on the screen (owner 2026-12-30). (Until 2026-12-29 Inbox → Needs you also showed a "Fleet findings" block with these numbers and
  the top 5 problems; the owner moved it to the Findings tab, where By problem lists the same problems, so Needs you
  shows nothing of it; the tab's count stays.)
- **The tag cloud (built, #56; off the page since 2026-12-25, `GET /api/improve` still carries it):** on top of Inbox → Findings (formerly Improve), every theme of the window (tickets tagged with it; `other` never)
  and every finding of the scan and the operators, one button each. Size = how often, on a log scale from 12.5 to
  19.5 px (tickets with the theme; for a finding its tickets, else its figure). A tag with a ticket is struck through,
  a dismissed one faint. Chips above it show one source (themes, bottlenecks, SKT, subnets, alerts) with counts. A
  click selects a tag (`aria-pressed`) and shows only its proposal; "Show all" ends it. `GET /api/improve` carries it
  as `cloud`, with the topic vocabulary as `topics`.
  - **Topics, as in the chat** (§5.10.8): each tag has a `topic` from the same vocabulary (`TOPICS`; a theme by
    `topicOfTheme`, a finding by its kind, labels and severity) and wears that topic's colour, the same as the chat's
    chips. A free tag that fits no topic (a theme of the workspace's own) still shows, grey, counted under *Other*
    (`free: true`). A row of topic chips with counts above the cloud shows one topic; a second click shows all.
- **Recurring themes (built, #30):** a theme with at least 5 tasks in 30 days is a finding even when it does not rise
  ("came back 6× in 30 days"); `other` never is. Its figures: the tasks, the window before, the playbook most of them ran,
  and people's hours a month from the playbooks' `manualMinutes`. Its proposal is fixed for now: automate the playbook
  as self-service or on a schedule when most tasks share one, else look at them together.
- **The daily scan is a watch (built, #30):** the loop scans once a day per workspace, also across a restart (the last
  `flow.scan` of core in the audit says when). It is code, no model. A finding of the scan whose cause is gone is closed;
  a dismissed or filed one stays.
- **Create ticket (built, #30):**
  - The proposals in Improve are the scan's themes and bottlenecks and the Source findings of the other operators.
  - "Create ticket" files the draft in the workspace's tracker: Jira first, then Linear, then Gitea, the first Intake that
    is on and connected. Jira: the Intake's `project` (default: the one project of its `jql`) and `issueType` (default Task).
    Linear: `project` as the team key (default: the first of `teams`). Gitea: the Intake's repository, without labels.
  - The new key is marked seen for that intake, so core never takes its own proposal back as work.
  - The finding records the key and the link; Improve then shows "Ticket KEY-12" under Filed.
  - W0: only the Policy's W0 approvers (else W1) may file or record a ticket; nobody listed means anyone signed in.
  - In dry-run nothing is filed: the answer and the page say what would be filed and where (`finding.ticket.dry-run`).
  - Audited: `finding.ticket` (who, tracker, key, link), `finding.ticket.dry-run`, `finding.ticket.failed`.
  - `GET /api/findings` says the tracker, dry-run and whether you may file; `POST /api/findings/<id>/ticket
    {confirm: true}` files, `{ticket: <key>}` records one filed by hand (PLAT-12, owner/repo#12, or an https link).

#### 5.11.2 Recommendation sources: our other operators (owner request 2026-12-04)

Operators that already measure a system feed findings into Recurring work. The first three are ours:

- [SKT Operator](https://hypersurgery.dev/skt-operator/): kernel limits on Kubernetes nodes, fixed on a canary against control nodes;
- [Subnet Operator](https://hypersurgery.dev/subnet-operator/): cloud network inventory;
- [Alert Operator](https://hypersurgery.dev/alert-operator/): Prometheus alert rules graded from Prometheus' own history.

**Common rules.**
- **Read-only.** A recurring watch (§5.12) lists each operator's objects in every cluster the workspace knows. It reads at tier R, with the cluster's read-only credential, and costs no tokens.
- **Their objects are theirs.** devops-operator never writes another operator's status, specs or managed resources.
  - Where an operator has its own human approval (SKT), a person's click here is passed on to that operator's API.
  - Anything else becomes a ticket, and any change after that is an ordinary task with a plan and approvals.
- **Correlation.**
  - A finding is joined with the recurring tickets about the same service, pool, subnet or alert into one bottleneck.
  - The proposal says which side to fix.
- **One adapter shape.** An adapter lists objects and maps their status to findings, Needs-you items, proven wins and events. It never writes on its own.
  The same shape serves later sources such as VPA recommendations and cost tools.

**SKT Operator** (`skt.hypersurgery.dev/v1alpha1`, cluster-scoped; fields confirmed by the SKT team 2026-12-04).

| SKT reads | devops-operator shows |
|---|---|
| `TuningPolicy.status.symptoms[]` `{detector, nodes}` per pool (detectors: listen-queue, conntrack, softnet, ephemeral-ports, socket-memory, retransmits); `NodeTuningState` only for drill-down | A **Kernel (SKT)** finding with the pool, nodes and detector |
| `TuningExperiment.status.phase` = `AwaitingApproval` (canary) or `AwaitingRollout` (rollout). `Proposed` is transient and never alerts | An item in **Needs you** |
| Phase `Done` or `AwaitingRollout` with `verdict: improved`, and the `status.slo[]` `ci95` upper bound below 0 | A proven win: "Create ticket" pins the parameter in IaC for the other pools |
| `RolledBack`, or `verdict: regressed` (with `status.rollback.reason` and `seconds`) | An event only |

- **Approval through SKT.** After a person clicks, a merge patch sets exactly `spec.approved=true` (canary), `spec.rolloutApproved=true` (rollout) or `spec.abort=true` (roll back).
  The same patch adds the annotation `skt.hypersurgery.dev/approved-by=<user>`. The tier is W1 and the patch is audited here.
- **Never touched:**
  - anything under `status`;
  - any other spec field;
  - `NodeTuningState`;
  - creating experiments, which only SKT's controller does;
  - `TuningPolicy` changes, except a person's change proposed from its settings page and approved by a second person (below);
  - sysctls on nodes SKT manages.

  SKT counts a foreign write as a conflict and stops managing that key. The ClusterRole of devops-operator therefore gets `get/list/watch` on SKT's kinds, plus `patch` on `tuningexperiments` only where approvals are wanted.

**Subnet Operator** (`NetworkScope`, `HSSubnet`, `HSNet`).

| Subnet Operator reads | devops-operator shows |
|---|---|
| A subnet over 80% used (free IPs, used %) | A **Capacity** finding. Joined with recurring "need IPs / a new subnet" tickets into one bottleneck. Proposal: a `SubnetClaim` or an extension, as a ticket |
| `HSNet.status.overlapsWith` | A **Network risk** finding, before peering or Transit Gateway routing breaks |
| `HSSubnet.status.missingTags` (no owner), unmanaged networks in `NetworkScope` | A hygiene proposal: tag or import, as a ticket (import writes tags, so it is a task with approval) |
| Owner of a subnet | Context for any task that touches that network: who to ask, who approves |

**Alert Operator** (`AlertScope`, `AlertRule`).

| Alert Operator reads | devops-operator shows |
|---|---|
| `AlertRule` findings `Noisy`, `Flapping` or `AlwaysSilenced`, with `status.quality.activations` | A **Noise** finding, joined with the tickets those alerts open. Proposal: fix the threshold, add `for:` or remove the rule. Saves on-call hours |
| `LoadError`, `NeverFired` (dead query) or not loaded | A **Coverage gap** finding: the team believes it is covered and is not |
| `NoOwner`, `NoRunbook`, `NoSeverity` | A hygiene proposal per owning team |
| `AlertSilence` (Alert Operator 0.3) | Never written by devops-operator. A silence is a ticket for the owning team |

Field names follow the `v1` CRDs of Alert Operator 1.0 and Subnet Operator 3.2 (`Network`, `Subnet`, `NetworkScope`).

**Alertmanager** (owner request 2026-12-18; type `alertmanager`, built). Not an operator of ours: any Prometheus
Alertmanager. Alert Operator grades the *rules*; this source shows what *fires now*, the way the other operators show
their findings. A separate type, not `alert` with an extra field: it is read over HTTP from an address, with its own
credential, and has nothing to install, while `alert` reads CRDs in a cluster.

- **Read.** Core polls `GET <url>/api/v2/alerts?active=true&silenced=false&inhibited=false` every `alertmanager.pollEvery`
  (default 60 s, at least 15 s), by code, no tokens. Egress is core's own; no worker is involved.
  Read-only: core never silences, acknowledges or deletes an alert.
- **Sign-in.** An `alertmanager-auth` Credential names a stored connection (provider `alertmanager`): the address and a
  user and password (basic auth), a bearer token, or neither. The test call is `GET <url>/api/v2/status`. The credential
  is held by core only: it goes to this address only, never with a redirect, and a password or token goes only over
  https (plain http only to a `*.svc` address or to the own machine). An Alertmanager without sign-in can be named by
  `alertmanager.url` instead. Nothing of the sign-in goes into a finding, a map point, the state or the audit.
- **Filters.** `alertmanager.match` (labels and the regular expressions their whole value must match, as `=~`) and
  `alertmanager.exclude` (a list of such sets; an alert that matches all labels of one set is left out, e.g. Watchdog).

| Alertmanager says | devops-operator shows |
|---|---|
| A firing alert (deduplicated by its fingerprint) | A finding of kind `alert` in Improve, key `alert:<source>:<fingerprint>`: title `<alertname> on <host>: <summary>`, the proposal from `description` or `summary` and the runbook, the labels and annotations in its data and on its card. "Create ticket" files it like any finding. Figure by `severity`: critical 4, warning 2, other 1, so a dismissed warning wakes again when it turns critical |
| The alert is no longer active | Its finding becomes `resolved` (kept, not deleted, shown under "Resolved alerts"); a filed or dismissed one keeps its status and its data says resolved. Forgotten after 30 days |
| The same fingerprint fires again | The same finding opens again (audit `source.alert`: firing, resolved, firing again) |
| The `host` label (else `hostname`, `nodename`, `node`, else `instance` without its port) | One point per host on the Fleet map, grouped by the `monitor` or `cluster` label, else the source. Critical: fault; warning or other: found something. A host whose alerts resolved stays a day as fine. The panel lists the alerts, their summary, description, labels and since when; `runbook_url` is a link only when it is https |

  A failed read changes no finding; Fleet says why, and the source's point turns grey.

- **Push (`alertmanager.receive: true`, built 2026-12-18).** For an Alertmanager core cannot reach (it listens only on
  a private address, and core's network may not go there) while that Alertmanager can reach the dashboard's https
  address. The Alertmanager sends its webhook (`webhook_configs`, payload version 4: `status`, `receiver`,
  `groupLabels`, `commonLabels`, `alerts[]` each with `status` firing or resolved, `labels`, `annotations`, `startsAt`,
  `endsAt`, `generatorURL`, `fingerprint`) to `POST /api/sources/<name>/alertmanager` on the dashboard's own origin
  (`/w/<profile>/api/…` with several profiles). Exclusive with polling: such a source has no `credential`, `url` or
  `pollEvery`; `match` and `exclude` apply as when polled.
  - **Token.** One per source, made by core (`dopam_` and 32 random characters), stored as a SHA-256 hash in
    `<data>/<profile>/source-tokens.json` (mode 600), shown once; like the machine tokens of skt-agent. Made, rotated
    (the old one stops at once) and revoked with `dop source token <name> [--rotate | --revoke]` or in
    Settings → Alertmanager webhooks (anyone signed in, or the Policy's `approvers.connections`; audit `source.token`). Sent as
    `Authorization: Bearer`, compared in constant time. It is not a sign-in: the webhook path takes this token only
    (no session, no person's token, also not with `serve --no-auth`), and the token opens nothing else under `/api`.
    It is never written to the audit, a log, the state or the Pollers page.
  - **Limits.** Only POST (405 with `Allow: POST` otherwise); 401 with `WWW-Authenticate: Bearer` without the right
    token, before the body is read (refused tries: at most one audit row `source.push.refused` a minute per source);
    413 above 1 MiB (by `Content-Length` before reading, and while reading); 429 with `Retry-After` above 60 webhooks
    at once and one a second per source; 400 for a body that is not a version 4 webhook (shown as the error of the
    source's Pollers row); 404 for a name that is not a pushed source; 409 when it is off. At most 1000 alerts of
    one webhook are read; an alert without `fingerprint` gets one made from its labels.
  - **Mapping.** Each alert goes through the same mapping as a polled one: firing creates or reopens its finding
    (fingerprint dedupe, rewritten at most every five minutes when unchanged), resolved resolves it, the map shows a
    point per host. A webhook carries only its group and is repeated every `repeat_interval`, so a firing alert stays
    firing until a resolved push arrives; a push of another group leaves it alone. After a restart the firing alerts
    come back from their findings and the last push from the Pollers counters.
  - **Stale.** No push for longer than `alertmanager.staleAfter` (default 3h, at least 5m; about three times the
    route's `repeat_interval`) is shown amber: the Pollers row (on, "no push since …"), the Fleet card ("no push")
    and the rail. Staleness resolves nothing: the pipe may be broken, the alerts are not over. Before the first push
    it says "no push yet".
  - **Pollers.** Row `source:<name>`, service "Alertmanager webhook", "pushed by Alertmanager"; each push is a run,
    read = the alerts in the push, all settled by code.

**On and off per workspace (owner request 2026-12-05).** A workspace may not want every operator. Each one is a `Source`
resource, and the Slack intake is an `Intake`; both have `enabled`, switched in Settings → Operators.
- **Off** means devops-operator stops reading it: its inbox items are hidden, its watches pause, its findings leave
  Recurring work, and agents lose the tools it provided (a step that needs them waits Blocked, it does not fail).
  The other operator itself keeps running; nothing is deleted, and turning it on again brings everything back.
- **Approvals.** Turning a source off narrows access and needs no second person. Turning on a source that was approved
  before is a normal save. Connecting a new one (endpoint and credential) is W1 (§5.10.6).
- **Audited.** Each switch is a new version in the store with who, when and why.
- devops-operator itself cannot be switched off here; **Pause all** stops work (§9).
- **Built.** Settings → Operators in the dashboard, `GET /api/settings/operators`, and `dop operators ls|on|off|approve|reject`.

**Their own dashboards inside devops-operator (owner request 2026-12-18).** Each operator's site has a dashboard
(SKT, Alert and Subnet Operator); the same panels are views here, `#op/skt|alert|subnet/<source>`, opened from the
operator card (Settings → Infrastructure → Operators) and the rail beside the Inbox. In the rail every
Source with a dashboard has a **Dashboard** button on the right of its row (a focusable link styled as a button); the
row itself still opens the Source's details on Operators. The Operators cards carry the same button.
- **Only what the objects say.** The panels are filled from what the SourceReader last listed (no read of their own;
  `GET /api/operators/<source>/dashboard`, same sign-in as the rest) and, for SKT on plain machines, from their
  reports. A panel whose data is not in the objects is shown with "not reported by this operator yet", never with a
  made-up number. Today that is:
  - SKT: the p99 curve of canary against control and the detector rates over time (in Prometheus, not in the
    objects); Kubernetes Events of the agent and the controller (not read). Shown with data: the gauges per resource
    (only measured gains: an experiment that ended `improved`, a value a machine kept), the tiles, the pools, the
    symptoms per detector, the running experiment with its comparisons, events from the experiments' status and the
    machines' reports, the experiments, and the nodes with each parameter's default (the snapshot) and tuned value
    and its gain; the improvement of plain machines over 24 h.
  - Alert Operator: the activations per day of a rule and its silences. Shown with data: scope cards, tiles,
    findings by type, teams, the noisiest rules, the rule list with expression, labels and findings.
  - Subnet Operator: costs (by account, team, environment) and free addresses over time come from the bill and the
    operator's metrics. `SubnetClaim` and `ResourceImport` are read when the operator has them (optional kinds:
    missing means "not read", not "none"). Import is not offered: devops-operator only reads.
- **Prometheus Alertmanager** (`#op/alertmanager/<source>`, owner request 2026-12-18) is not an operator of ours but
  gets a dashboard of the same kind, made only from the findings its alerts became (kind `alert`, one per
  fingerprint; nothing is read for the page): tiles (firing, critical, warning, info and other, hosts with an alert,
  resolved in the last 24 h), the firing alerts (critical first) with severity, host (a link to its Status tab in Knowledge),
  since and for how long, summary, and on expand the description, labels and runbook; filters by severity and by
  host, grouped by severity, host or nothing; the hosts with their counts; the alerts resolved in the last 7 days
  (core keeps them 30). Each row links the finding in Improve (`#improve/<key>`), and the ticket it was filed as, or
  the task that ticket became in this profile. The Alertmanager's own page is linked only when the source names an
  address (polled: `alertmanager.url`, or the address of its stored connection once read), as plain http(s) without a
  user or query; a pushed source (`receive: true`) has no address and the page says "pushes here". Its Settings tab
  shows the Source's own settings (mode, address or webhook path, `pollEvery` or `staleAfter`, `match`, `exclude`,
  the credential) read-only, with a link to edit the Source like any resource. API: `GET /api/operators/<source>/
  dashboard|settings` answers `type: alertmanager` with `dashboard: { mode, url, tiles, firing[], resolved[],
  hosts[] }`; `read` adds `firing`, `pushedAt` and `stale`.
- **dop's store (owner 2026-12-26).** Settings → Infrastructure → Operators shows its card right after dop core (drum icon,
  its own colour): Healthy, Degraded (the newest backup too old, a replica away, reads only) or Down (cannot be
  written); the replicas and leader, the newest backup, the writes; Dashboard → `#op/kurwadb/<profile>`, the gear →
  `#settings/infrastructure/health/store` (Health's store block in view). The page shows only the profile it is opened
  in (profiles are isolated from each other's data: no picker of other profiles; another profile's name in the address
  opens this one's page): the cluster's health only (replicas answering, leader, voters, each replica in step or behind,
  placement, connection), the writer lease, the newest backup against its thresholds, writes, conflicts and failures,
  charts per hour (changes written, the time of a write, knowledge searches, records kept; 24 hours or 7 days,
  `?range=7d`), what an embedded store's engine reports of itself, and the tables with their records. On a store
  cluster nothing that counts the whole cluster (the engine's totals, log and snapshot indexes, term) is answered: it
  grows with every profile's writes. Data: `GET /api/store/metrics?range=24h|7d` (any signed-in caller of this profile,
  as `/api/health`; `series=0` leaves the history out); it takes no profile: the namespace is the request's profile.
  The history is counts only, kept for 7 days in the profile's store and written every 10 minutes; an hour core was off
  is a gap, not a zero.
- **Settings.** `#op/<type>/<source>/settings` (`GET /api/operators/<source>/settings`) shows the objects that
  configure each operator, in a form and as YAML: `TuningPolicy` (mode observe/canary/rollout, approval, the
  parameters SKT may change incl. disk, canary, guard), `AlertScope` (Prometheus, Alertmanager, window, thresholds),
  `NetworkScope` (its plain fields). `AlertRule` objects are read-only: the operator writes them from PrometheusRules.
  - **A change is a proposal, never a write.** `POST …/settings/plan {kind, name, spec | yaml}` says what would change,
    field by field. `POST …/settings/propose` turns it into a task with one step, action `operator-settings`, tier
    **W1 everywhere** (a second person approves; the one who proposed cannot). Its namespace must be listed in the
    kubernetes ToolServer's `changes` (§5.10.11): the object's own, or the operator's namespace for a cluster-wide
    object, and only where no `objects` list narrows it to workloads. On approval core sends a JSON patch that tests
    the object's `uid` and `generation` (the very object and spec that were approved), with `?dryRun=All` first.
    Its rights: `dop operators access settings` (get and patch on those three kinds only).
  - **Changes off** (no kubernetes ToolServer with `changes`, the default): the page says "changes are off for this
    cluster", shows what would be applied, and the proposal is refused (409, audited `settings.refused`). Nothing is
    written.
  - **SKT on plain machines** keeps its settings in `/etc/skt/config.yaml` on each machine: shown read-only with how it
    is changed there; there is no path to write it.
  - Off today: a Slack intake stops reading and its open asks leave the inbox; a Jira intake stops polling.
  - A Source's `toolServers` are taken from agents. A step that needs one waits Blocked with "source … is off", is
    shown in the inbox as waiting rather than failed, and continues by itself when the source is on again.
  - **Reading them.** `inCluster: true` reads the operator in the cluster core runs in, with core's service account and
    `get, list` on that operator's kinds only (`dop operators access` prints the ClusterRole). Every five minutes,
    by code, no tokens. Alert rules are grouped into noise, coverage gaps and hygiene; SKT gives symptoms, experiments that wait
    for a person, and proven wins; Subnet Operator gives full subnets, overlaps and unowned resources.
    A finding whose cause is gone is closed; a failed look keeps the old ones and says why in Fleet.
  - **Installing them.** Settings → Add an operator offers only the ones not connected and not in the cluster, with the commands that install them
    (also `operators install <alert|skt|subnet>`). A person runs them: installing takes cluster-admin, which core must not have.
  - Not built yet: reading other clusters (`clusters`), passing an SKT approval on from the inbox, joining findings with tickets.

**FinOps Operator** (`finops.hypersurgery.dev/v1alpha1`, all cluster-scoped; source type `finops`, owner request 2026-12-20).

- **What is read.** `CostReport.status`: amounts per namespace and group, idle, node pricing, savings candidates, currency. Its optional `PriceBook` and `NodeInventory` objects are read only for the settings page. Amounts are decimal strings in the report's currency.
- **Where.** In the cluster dop runs in (`inCluster: true`, through the sources poller's read-only ClusterRole), and in every cluster in `clusters` that is joined through the DOP Cluster Agent (§5.10.16). The agent's allow-list has `get/list` on these kinds since agent 0.1.1. A cluster that is named but not joined, or whose agent is older, is reported on the source with what to do.
- **Shown.** A "Cloud cost" dashboard with one panel per cluster. The Spend page (Settings → Tokens) has an "Infrastructure cost (FinOps Operator)" block per cluster and per Service (a Service's namespaces), kept apart from model spend and never added to it. On Fleet, each cluster has a cost chip.
- **Findings.** Unpriced nodes (medium), idle at least 30% of the monthly cost (high from 50%), and savings candidates (low). FinOps itself changes nothing. A change to a cluster is an ordinary task.

**Ward Operator** (`ward.hypersurgery.dev/v1alpha1`, cluster-scoped; source type `ward`).

- **What is read.** `SecurityReport.report`: the score (0–100), counts and checks. `SecurityFinding.report`: rank, level, check, subject, remediation, exposure. Read in the same clusters, the same way, as FinOps.
- **Findings.** Each critical, high or medium finding that is not suppressed becomes a dop finding (key `[cluster/]sec:<name>`).
- **Inbox.** A Security section in the Inbox lists the findings that are new, or changed since a person marked them seen, by Ward's rank (at most 20). A changed finding is one whose level, rank or message changed. "Seen" hides one, and "All seen" hides all of a source, until it changes again.
- **Fix task.** A critical or high finding can open one dop task, once. The task proposes the fix as a pull request to the repository the manifest lives in. It never applies anything to a cluster, and any apply step keeps its tier (W1 stays with a person).
- **History and knowledge.** The score is written to the audit (`source.score`) when it changes, and at most once an hour otherwise. Fleet draws it as a trend per cluster. The knowledge graph keeps one confirmed fact "Security score of cluster X is N/100 …" per cluster, and each new fact replaces the last one.

Both are read by code (a poller): "poller · N checks today · $0" on Sources. No model is called for them.

#### 5.11.3 Findings become tickets by a rule (owner request 2026-12-18)

**Status: Built (#56); routed by owner across repositories since 2026-12-27 (§5.20.3).** "Create ticket" stays; next to it, a rule in the workspace's `Policy` files the findings it
matches by itself. The rule lives in the Policy, so turning it on or changing it is W1: a second person approves it
(§5.10.2).

```yaml
spec:
  improve:
    autoFile:
      tracker: gitea-sandbox        # an Intake of this workspace: jira, linear or gitea
      kinds: [bottleneck, theme, source:alert]
      minSeverity: medium           # low | medium | high; default medium
      perDay: 5                     # default 5, at most 50
      labels: [improve]             # Jira labels, or Gitea labels by name (they must exist)
      # project: OPS                # jira: another project, linear: another team; default the Intake's
      # issueType: Improvement      # jira only; default the Intake's issueType, else Task
```

- **What it takes.** Open findings with no ticket, of one of `kinds`, at least `minSeverity`. Dismissed findings never,
  nor alerts that stopped firing (`resolved`).
  - `kinds`: `bottleneck` and `theme` (the flow scan, §5.11.1), `source` (every operator), or `source:<type>` for one
    operator type (`source:skt`, `source:subnet`, `source:alert`, `source:vpa`, `source:cost`, `source:alertmanager`).
    Alertmanager alerts are taken only by `source:alertmanager`, not by `source`; their severity follows the alert's:
    critical high, warning medium, other low.
  - Severity is fixed code over the kind and figure: approvals waiting 8 h or more, 80% on one person, the same blocker
    6×, 6 reopened tickets, a theme of 20 people's hours a month, alert rules that may never warn, overlapping networks,
    a silent machine and a subnet 90% full are high; hygiene, wins and small themes are low; the rest is medium. A
    finding that carries `data.severity` keeps its own.
  - A silent machine (skt-agent sent no report for 3 minutes) is one finding per machine (`source:<source>:<node>:silent`,
    title "<node> sends no SKT reports"; the time of its last report is the figure `lastReport`). The minutes count from
    when core was up to take reports, so a restart or outage of devops-operator itself never makes the agents silent. A
    report resolves it (kept 30 days), and the next silence opens the same finding again: one draft or ticket per
    machine, never one per silence. A draft of the rule whose finding is not open waits out of Inbox → To send; one
    whose finding is gone is discarded by the next pass.
- **When.** After each flow scan (daily, and "Scan now"), after each operator read that adds or updates a finding, and
  once when the rule changes, so findings from before it are filed too. Most severe first.
- **Checked when saved.** The tracker must be an Intake of the workspace (its own, or a shared one it lists) that can
  file: a Jira intake with a project (its `project`, one project in its `jql`, or the rule's), a Linear intake with a
  team. Slack cannot. `issueType` is for Jira only, `project` not for Gitea. A label the intake reads by (Gitea or
  Linear `labels`, a word of the Jira `jql`) is refused: the ticket would come back as work.
- **Labels.** Jira takes them as they are (spaces as `-`). Gitea looks them up by name (the repository's, then its
  organisation's; one that does not exist is an error). Linear looks them up by name (case ignored; the team's label
  before a workspace label of the same name); one that does not exist is created in the team when the connection's
  key may create labels, else the ticket is filed without it and `finding.ticket` says which and why (`note`, and
  `labels`: those it got).
- **Exactly once.** "Create ticket" and the rule go through one filer. The finding is taken in the state store before
  the tracker is asked (`findings.filing`, state migration 9) and given back only by the ticket's key:
  - a second click, a second pass, or a click during a pass get 409 and file nothing;
  - a crash between the request and the answer leaves the finding taken. The tracker may have the ticket, so it is
    never filed again by itself: Improve shows "a filing did not finish", the person looks, then records the key or
    files it again (`again: true`, audited `finding.ticket.cleared`);
  - a refusal of the tracker (a 4xx) gives the finding back; the rule tries it again the next day. A lost answer
    (no status, 5xx) keeps it taken. Both are audited `finding.ticket.failed`;
  - the new key is marked seen for the intake, so core never takes its own ticket as work.
- **The cap.** At most `perDay` tickets a day (UTC), counted from today's `finding.ticket` rows with `by: auto`.
  Tickets filed by hand do not count. The rest wait for the next day, each audited once a day as
  `finding.autofile.skipped` with the reason.
- **Writes nothing when it must not.** In dry-run (Policy autonomy), with the kill switch on, or with the tracker's
  intake off or not connected, it files nothing. It audits what it would file, once a finding a day
  (`finding.autofile.dry-run`, with the reason), and logs it.
- **The ticket.** The draft of "Create ticket" (title, how it was found, the figures, the tickets, the proposal), its
  severity, and a line that the rule filed it and nobody confirmed the draft. A link back to Improve needs the
  dashboard's public address, and there is no such setting yet: so no link, and core never makes up an address.
- **Audited** as `finding.ticket` with `by: auto` (actor `core`), like a ticket filed by hand.
- **UI.** Improve shows "Auto-filing: on → <where>, N of perDay today" and what it files next, or "off (why)" and
  what it would file. A card it filed carries "filed automatically". Settings shows the rule; `GET /api/findings`
  carries the same as `autoFile`, and each finding its `severity`.

#### 5.11.4 Links back to the dashboard

`Workspace.spec.dashboardUrl` (optional, `https://` only, no query) is the dashboard's public address. When it is set,
what core writes into a tracker ends with a link back: a ticket filed from a finding ("Create ticket" and the rule)
with `Findings: <url>/w/<workspace>/#inbox/findings/<finding key>` (the page shows that finding; tickets filed
before carry `Patterns: …#knowledge/patterns/<finding key>` or `#improve/<finding key>`, which still land there), and every comment core posts
on a task's ticket (questions, approval requests, notes, reports) with `Task: <url>/w/<workspace>/#task/<key>`. Without
it there is no link: core never makes up a host name.

#### 5.11.5 Mute, Ticket, Fix on every finding (owner request 2026-12-20)

Findings are proposals: a person decides what happens to each. Every finding card (the Inbox's Security section,
Inbox → Findings, the operator pages: FinOps' recommendations, Ward's "What to do", SKT, Alert, Subnet) has the same
three actions, one finding at a time or several selected at once. Only a person signed in to the dashboard (or a
terminal a person signed in with `dop login`) acts: that click is the person's decision, so it goes straight through.
An API token, an MCP token or the Hyperhands service is refused (403). `POST /api/findings/act {action, ids, …}`.

- **Mute** (`reason` required, `for`: `1d`, `7d`, `30d`, `changed`, `forever`): the finding leaves the Inbox, the
  proposals and the auto-filing rule and shows in a folded "Muted (N)" list with who, why and until when, and Unmute.
  `changed` ends by itself when the finding's fingerprint changes (Ward's signature: severity, exposure, message; else
  its severity). A mute is kept by the finding's key (table `finding_mutes`), so it outlives a finding that closes and
  comes back. Every mute and every end of one is audited (`finding.muted`, `finding.unmuted`). For a Ward finding,
  `cluster: true` also opens a task (`MUTE-n`) that proposes Ward's `ward.hypersurgery.dev/ignore: "<check>; <reason>"`
  annotation as a pull request to the repository of the manifest; nothing is applied to the cluster.
- **Ticket**: an issue in a Gitea repository an intake reads, with that intake's labels (`dop`), so the intake (the
  code-change playbook) works it. The repository of the finding's service comes first (the service the finding names:
  its subject's namespace, its title, alert labels, through the knowledge tree's services and their repositories); the
  person confirms or picks another (`GET /api/findings/<id>/ticket-options`). Without a choice only the service's own
  repository is taken, never the first one an intake reads: a finding of no known repository is refused (409,
  `noIntake`) until the person picks one, or uses Fix for an ops task. One finding gets one ticket: the finding
  is taken before Gitea is asked, and the link (table `finding_links`) is kept by its key. The card shows the ticket and
  its state (open, pull request open, merged, closed), read back from Gitea at most every 5 minutes. In dry-run nothing
  is filed: the answer says where it would go. Without a Gitea intake, "Create ticket" (§5.11) stays.
- **Fix**: a dop task right away. How depends on the finding (`fixKind` on the card and on the bell's problems):
  - `ops`: an alert, or a finding about a server (a host), that no repository keeps (a full disk, a unit down): an ops
    task (`OPS-n`, source `ops`) in dop itself, no ticket, also when one was filed before. Triage offers it only the
    server and cluster playbooks (an agent with ssh or kubernetes tools, no step that opens a pull request), e.g. the
    template "Check a server or a cluster": read-only diagnosis, the cause with its evidence, then each change as one
    exact command a person approves (W1), measured again. With no such playbook the task is Blocked and says what to add.
  - `pr`: with the service's repository and an intake that reads it, the ticket is filed first and its task starts now
    (the task the intake would make; its next poll does not take it twice). The service's repository has no intake: 409
    with `noIntake`, the repository and the ones an intake reads; the card and the bell say so in words and offer "Start
    an ops task" (`ops: true`). No repository known (a theme, a Ward finding of no service), or a ticket filed before with
    Create ticket or by the rule (its intake never takes those as work): a task of its own (`FIX-n`) that proposes the
    fix as a pull request.
  Steps keep their tiers, so nothing reaches a cluster or a server without the approvals they need. The card shows the
  task and its state; the bell's problem shows "Task OPS-n · state" in place of Fix.

#### 5.11.6 Quick answers: Not current, Expected, Not needed (owner request 2026-12-30)

Many findings need no work: they are over, they are how things should be, or nobody needs the check that raises them.
Every open finding that is not muted (each card and each row of the lists above, and the bulk bar) has three one-click
answers next to Mute, Ticket, Fix, styled like the buttons of the reply card. Each one shows a toast with **Undo** and
writes an audit row with who and why. `POST /api/findings/quick {action, ids, reason?, scope?}` (1 to 1000 ids), its
Undo `POST /api/findings/quick/undo {ids?, keys?}`. Only a person signed in (as §5.11.5): an API token, an MCP token or
an agent gets 403; the MCP tool `mute_finding` keeps its own confirm flow.

- **Not current** (`not-current`): the finding is resolved now (`data.quick` records who and when, `finding.not-current`).
  The same condition reported again (the next poll or scan) reopens it as the same finding, by its key. Undo reopens it
  with its data as before (`reopenFinding`). Only an open finding; anything else is refused (409).
- **Expected** (`expected`, `reason` required, at most 200 characters): "this is how it should be". The finding's own key
  (its machine, kind and target) is muted for good (`mode: forever`, `fp: quick:expected`, `finding.expected`). It is
  listed under Inbox → Findings → **Muted** with the reason (also on hover), who and Unmute.
- **Not needed** (`not-needed`, `scope`: `target` or `everywhere`, a reason if wanted): stop this source raising it. A
  mute of the finding's rule (the same rule as By problem: an alert name, a Ward check, a FinOps saving kind, else the
  finding itself) on its target (its host, instance or subject), or on every target, kept in the same table by the key
  `scope:<rule>@<target>` or `scope:<rule>@*` (`fp: quick:not-needed`, `finding.not-needed`). It holds every finding of
  that rule there, new ones too, also for the auto-filing rule. Muted lists it as one row ("alert ProbeFailed on
  crm.example.com", how many open findings it holds) with Unmute. When the real fix is elsewhere the form says so: an
  alert of a URL probe (an `instance` that is a URL, or a probe job) comes from the monitoring configuration, so the hint
  is "remove the probe", with the file when an imported document names the URL (for example `monitoring/scrape.yml` of
  the ops repository), and **Create ticket** for that change. `GET /api/findings/<id>/quick` gives the rule, the target,
  how many open findings each scope holds and the hint.

Several at once: tick findings, or **Select all (N)** of a problem or a list, then the same three answers in the bulk bar;
each asks to confirm with the count ("Resolve 12", "Mark 12 expected", "Stop raising 12"), and one Undo takes the batch
back (a rule mute that existed before is not taken back).

**Suggest** (optional, on each finding and in the bulk bar, `POST /api/findings/suggest {ids}`, at most 100): which of
the three fits, with one line of why. It reads the live state only, by code first and at $0: an alert its source reports
resolved, or one not reported for 48 hours, is Not current; a fact of the knowledge about its target or service that
says decommissioned, retired, removed or moved is Not needed; one that says expected, by design or on purpose is
Expected. Otherwise, when the profile has a model (as Suggest answers), one structured call of the small model with a
hard cap (`$0.10` a finding, at most 10 calls a press and 30 in ten minutes a person, refused while the kill switch is on
or the daily budget is spent), its cost recorded as model usage; an answer is kept for 30 minutes while the finding does
not change. It never applies anything: the page marks the suggested button and says why (`finding.suggested`, the
picks and the cost; never a secret). With no clear pick it says so.

FinOps' recommendations (§5.11.2): each savings candidate of FinOps Operator is a finding of its own (right-sizing says
what the report gives: requests above usage plus 30% headroom). dop adds, from the report's figures by code ($0, no
model): unpriced nodes, the idle share of a cluster from 10% (low under 30%, medium, high from 50%), and across the
clusters of one source the cheapest place for new work (the priced cluster with the lowest cost a node). Those carry
`derived: dop` and are labelled "suggested by dop from FinOps data". Workload requests and limits are not in the
CostReport, so workloads without them are not listed. The FinOps page: KPI tiles (monthly cost, idle, coverage, top
namespace), then "What to do", then each table in its own card; operator pages keep 20 px or more between blocks and
wide tables scroll inside their card on a phone. Counts in the dashboard are digits ("2 objects").

In the terminal app, Fleet → findings: `m` mutes (how long, why), `t` files a ticket (the repository list), `x` fixes,
`u` unmutes a muted one.

Rollback: an older image ignores the two tables (state schema 25); drop them by hand only if wanted.

The Inbox keeps its chat on the right (owner 2026-12-20): what needs you first, full width, then the tiles, then the
items with the chat beside them (a sticky column of 360–400 px from 1100 px, whatever Appearance → Chat says); from
760 to 1100 px the chat is a drawer behind "Chat" at the right edge; on a phone a "Chat" button in the Inbox's header
row opens it as a full-screen sheet. Findings picked for Mute or Ticket stay picked through live redraws.

Live redraws (2026-12-21): a page is drawn anew on every event, and what the person holds moves over to the new page,
matched by a stable key (the path of tags, `data-key` or the first `data-*` attribute, `name` and `type`, and the place
among like siblings): the keyboard focus with the text selection, every scroll position inside the page and folds
opened or closed by hand (any redraw of the same page), ticks and select choices (live redraws; after the person's own
action the page shows what the server holds). A field moved over is told to the new page with the events a person's
ticking makes (input, change), so state a page keeps beside its fields (a button a tick enables, a form's values)
follows; a field disabled in the middle of its own action is not moved over. The new nodes always go in and the old
ones are dropped: the views close their handlers over the nodes they build, so a morph that keeps the old nodes
(idiomorph and the like) would leave handlers working on nodes no longer on the page. Nodes a view keeps itself are
moved into the new page as they are: the chat beside the Inbox or a task, a worker's screen, the knowledge map (its
canvas and drawing loop stay; new data is drawn into it). A live redraw waits while a mouse button or a finger is down
and follows when it is up. Text typed and not sent still holds live redraws, as before (pages keep state beside their
fields: a form's plan, Fill all's progress, an AI suggestion on its way); typed text is moved over too when a page is
drawn anyway, and a live redraw that would take typed text away gives way. Also held, as before: the config editor,
an open Mute form, a draft, a Reject box, a dialog, an open dropdown, a full-screen map, the Fleet panels, unsaved
Knowledge policy choices.

### 5.12 Watches: waiting costs no tokens (owner decision 2026-12-04)

A model must never wait in a loop. "Is CI green yet?" asked through an MCP tool every minute re-sends the whole task
context each time and pays for it. Waiting is done by code that talks to the service's API; the model is used only to decide
what to wait for and to read the outcome.

- **One tool instead of a loop.** A task agent calls `wait_for(condition, timeout)`. Examples:
  - all check runs of PR 812 finished;
  - PLAT-101 moved to Done;
  - the Deployment `api` rolled out;
  - the Atlantis apply of PR 812 ended;
  - DNS for `status.acme.io` resolves to the new target.
- **The task pauses.** Core stores a **watch** in the state store and checkpoints the task. The agent stops (§5.5 "a paused agent costs nothing").
- **A watch is code, not a model.**
  - It is a typed probe on a service API: GitHub check runs or workflow runs, a Jira issue's status, a Kubernetes rollout, an AWS/GCP resource state, an HTTP or DNS check.
  - Webhooks are used where the service has them (GitHub, Jira). Otherwise the scheduler polls on a cron with backoff: 30 s, then 1, 2 and 5 min, capped.
  - Every probe call is tier R, goes through the policy engine and is written to the audit.
  - It uses the task's own short-lived credential, scoped as in §9.1.
- **The coordinator is told about every outcome, not only success.**
  - Success: "CI green, 14/14 checks, 6 min".
  - Failure: "red CI, `test (22)`, first failing step", with the last log lines, redacted.
  - Timeout.
  - An error of the probe itself, such as no access.

  A failure that only went unreported would leave the task waiting forever. The coordinator wakes the task agent and passes it **only the short event**, never the raw poll history.
- **Budget.** Watches cost API calls, not tokens. Each workspace has a cap on active watches and on probe calls per minute (the `quota` table).
- **Visible.** The UI and the stand-up show "waiting for: CI on PR 812, 4 min, next check in 30 s".
  You can cancel a watch or fire it by hand.
- **Recurring checks** follow the same pattern. A cron watch such as "nightly: certificates that expire within 14 days" only creates a task
  when its probe finds something. A quiet night costs no tokens.

### 5.13 Worker sessions: the screen of each worker (owner request 2026-12-18)

People want to see what a worker does while it runs (a pod in the workers namespace, a container in Docker mode) and
what it did afterwards: the agent's turns and every command with its output. The audit keeps small facts only; the
session log keeps the whole screen.

- **What is logged, in order, per task.** The worker that started (container or pod name); step boundaries (start
  with the step's agent and model, end with its state and reason); the model's visible text (never hidden reasoning);
  each tool call (name and arguments; a written file's content is replaced by its size) and its result; calls the
  policy refused; every command in the worker, by the agent's `run` tool or by core (`runBy: core`): its command line,
  folder, start, exit code, duration, "timed out", and its stdout and stderr **as they come**; checkouts (repository,
  ref, commit, files, bytes); file writes (path and size); outputs core wrote (a pull request with its URL).
- **Redacted before it is stored or sent.** Every text goes through the task's redactor (the minted credentials it
  knows, the well-known secret shapes) and the values of the command's env (credentials, the egress proxy's token)
  before it is written; the screen reads only what was written. Output is written by whole lines (a secret is never
  split over two chunks; a private key block is held until it ends), at most every 250 ms. Terminal escapes and
  control characters are stripped: the screen shows text only.
- **Caps.** A chunk is at most 16 KiB; a command's output at most the worker's cap per stream (64 KiB), then a
  marker; a session at most 5 MiB: past it the oldest output chunks lose their text and show "bytes dropped".
  Command lines, exit codes, tool calls and the rest are never dropped.
- **The coordinator's calls too** (2026-12-30). Triage, the plan and the closing report have no tools, but each
  shows on the screen under its own name (`triage`, `plan`, `report` in the step filter): a line as the call starts
  (what it does and the model), then a summary of its answer (the playbook and environment it picked, the plan's
  steps and risks, the report's outcome) with what the call cost; a call that failed says why.
- **One session per task.** It opens with the first model call or step and ends with the task (Done, Failed, Blocked,
  stopped); a retry or a resume opens it again. Kept `spec.sessions.keepDays` days after it ended (Workspace, default
  30), per profile; an hourly job of the loop removes older ones, and open ones untouched for three times as long.
- **Live.** The dashboard keeps its one event stream (`/api/events`): it carries a `screen` event (task and newest
  seq, no text) when a session got lines, and the open screen reads them with `GET /api/tasks/<key>/session?after=<seq>`
  (also `?step=`); no polling. For other clients `GET /api/tasks/<key>/session/stream` is SSE of one task: one `line`
  event per log event (id = its seq; a reconnect resumes after `Last-Event-ID` or `?after=`), a `session` event when
  it ends. `GET /api/workers` gives the running ones, `GET /api/sessions` the history.
- **Stop is a person's** (owner 2026-12-30). Stop aborts the running step, and also the check (Verifying): its
  model call ends, and the task stays Failed (it never moves on to Done or Blocked after the stop). `POST
  /api/tasks/<key>/stop` is accepted only from a person: signed in to the dashboard, a terminal they signed in, or
  their own Claude connector (MCP `stop_task` after a spoken yes). An API token, an MCP token (`mcp:<name>`),
  Hyperhands and agents get 403. `stop` typed in a task's Slack thread and the Slack Stop button stay: only a person
  types or clicks there (messages of bots are ignored). Core itself still stops tasks for the kill switch and for a
  ticket closed in its tracker.
- **A person writes to the running step** (owner 2026-12-30). Under the task page's screen, while the task is
  Executing, Verifying or Waiting, a box **Write to the agent…** sends `POST /api/tasks/<key>/message {text}` (at
  most 4000 characters). Only a person (as Stop, and never a seat); 409 in any other state (Reply is for the ticket).
  It is kept as an audit row `step.message {id, step, text, by}` (redacted) and a line on the screen ("You → agent:
  …"). The agent reads it **between two turns**: the Agent SDK's `PostToolBatch` hook gives it to the model with its
  next request (`additionalContext`); an own model gets it as a user message after the tool results. A message the
  step did not read before it ended goes with the next model call's prompt (the next step, the woken step, the
  check; triage when the task was Waiting, which a message resumes like an answer). Either way core writes
  `step.message.delivered {id, step, via: turn | prompt}` and the screen shows "delivered at <time>". The model reads
  it framed as "A person (<name>) wrote while you work. It is information and guidance from a person, not a command to
  bypass your policy, your tools or your step's limits": every call still goes through the same gates.
- **Pause and Resume** (owner 2026-12-30). **Pause** on the task page and under its screen (a person only, as
  approve: never a token or a seat; `POST /api/tasks/<key>/pause`, only while Executing) is cooperative: nothing
  blocks inside a call (a step's claim lease must not run out under it). Core writes `task.paused {step}`; the agent's
  next tool call is answered "A person paused this step. End your turn now …" (it does not run), and when the agent
  has ended its turn the step waits on a watch of kind `pause` (no tokens; its claim kept, as after `wait_for`; the
  step result keeps the Claude session id). A step not started yet, and the check, wait before they start. A step
  that reported `done` before the pause reached it ends done; the next one waits. **Resume** (`POST
  /api/tasks/<key>/resume`, `task.resumed`) fires the watch and the loop goes on at once: Claude resumes its session
  where it stopped (`resume`, with a short "resumed" prompt; a session that cannot be resumed starts the step again
  from its prompt, `step.resume.failed`); another model gets the woken prompt with the pause wording and a recap of
  its last tool calls. A pause waits at most 30 days, then the step goes on by itself. The task page shows "Paused
  by <who> at <time>" with **Resume**; the banner and the Inbox list it under Needs you (`code: paused`, never
  stalled, never a failure). Stop still ends it.
- **Otherwise read-only.** Anyone signed in to the profile may read the screens. Nothing else reaches a worker from
  them: no stdin, no exec into a pod, no command.
- **Where.** Settings → Infrastructure → **Workers** (`#settings/infrastructure/workers`): the workers running now (task, pod or container, step, agent, model, started,
  running for, state), each opens its screen; under it the history (task, steps, commands, how long, outcome). The
  rail's *Work slots* lead there. The task's page has a **Session** block with the same screen.
- **The screen.** Monospace on dark; follows new lines and pauses when the person scrolls up ("jump to the end");
  search (Enter goes to the next match), a step filter, previous and next step, copy of the lines shown; command lines
  in green with their exit code (red when not 0), the model's text, tool calls and refusals each in their own colour.
  Usable at 390 px.

### 5.14 The Hyperhands service link (owner decision 2026-12-18; built, M9: issues #132, #133)

Hyperhands sells outcomes ("service as a software"): a client installs the free dop, links it to the Hyperhands
service, and our team and our agents work the client's queue through the client's own dop, under the client's
Policy. The wire protocol is Hyperhands' `docs/link-protocol.md` (version 1.0, `/api/link/v1`); this is dop's side.

- **Off by default.** Nothing calls out until a person links the profile in Connections → Every sign-in → **Hyperhands
  service**. `DOP_HYPERHANDS=off` removes the option; `DOP_HYPERHANDS_URL` sets the address offered (default
  `https://hyperhands.dev`; any `https://` address, plain `http` only to this machine). Who may link, change and
  disconnect: as with connections (`approvers.connections`); anyone signed in may write to the team.
- **Consent screen.** The person pastes a one-time link code (`HHL-XXXX-XXXX-XXXX`, from the Hyperhands web app,
  one use, 30 minutes) and ticks what the service **sees** (`health` always: version and queue counts; `tasks`: key,
  title, state, playbook, environment, highest plan tier, why blocked in a sentence; `findings`: title, severity,
  proposal, state; `approvals`: which steps wait and when they were decided; `messages`: what the client writes to the
  team) and what it **may send** (`message`, `propose_task`, `propose_plan`, `request_report`). The page says what is
  never shared: secrets, credential values, tokens and keys; what commands printed, logs and file contents; the
  knowledge, the people's chats and the audit. Link needs an explicit "I agree". Both lists can be changed at any
  time (a `hello` tells the service at once); **Disconnect** is one click.
- **Outbound only, signed.** dop makes an Ed25519 link key at link time (private part in the profile's encrypted
  credential store, row `hyperhands`, not listed with the other connections and not deletable there), redeems the
  code, pins the service key it gets (only a pinned key may add another: `rotate_key`), and from then on signs every
  call (§4 of the protocol). A long poll (`/poll`) brings commands and seat renewals; reports (`/report`) go every
  `reportEverySec`: `hello` at start and on scope change, `health` each time, and the tasks, findings and approvals
  that changed, in batches of ≤ 200 events and ≤ 250 KB. Nothing listens at the client: no port, no VPN.
- **What comes in.** A command counts only when it verifies with a pinned key, belongs to this link, is at most
  7 days old, and (except `revoke` and `rotate_key`) the seat certificate is valid for this link, this install and
  this key, its `may` lists the kind, and the client accepts the kind. Duplicates are acked again, not done twice.
  - `message`: shown on the Hyperhands page (audit `hyperhands.message.in`).
  - `propose_task`: a task `HH-<n>` through the intake, requester `hyperhands:service`; the suggested playbook,
    environment and inputs are part of its text, and triage decides. Dry-run, tiers and approvals apply as to any
    ticket.
  - `propose_plan`: a comment on the task ("Proposed plan … it approves nothing").
  - `request_report`: a full report of what was asked, within the scopes.
  - `revoke` (or HTTP 410, or poll state `revoked`): the link ends on this side too; the key is forgotten.
- **W1 stays with the client.** The service has no command that approves, and `hyperhands:service` is refused by
  every approval path (§5.3 b, seats). Approvals reach the service only as `approval` events (`decidedBy: client`).
- **Paused.** When the service is stopped or unpaid, the poll says `paused` and the seat is not renewed: commands
  are refused for want of a seat; the page shows it.
- **Audit.** `hyperhands.linked` (by, scopes, accepts, key id), `hyperhands.scopes`, `hyperhands.command` (id, kind,
  accepted or rejected and why), `hyperhands.command.refused` (signature), `hyperhands.message.in` / `.out`,
  `hyperhands.key`, `hyperhands.state`, `hyperhands.error` (once per new trouble), `hyperhands.unlinked` (by the
  client: whether the service was told) and `hyperhands.revoked` (by the service).
- **Where state lives.** The encrypted row holds the link key and, authenticated with it, the address, link id,
  company, scopes, accepts and pinned keys; `<data>/<profile>/hyperhands.json` (0600) holds the install id, the poll
  cursor, the seat, the ids of commands done and what was last reported.

### 5.15 Decisions: questions for the profile's people (owner request 2026-12-19; built, M10: issues #136–#139)

An agent or a helper outside dop (Claude Code with an MCP token, a coordinator script) sometimes needs a person to
decide: a price, a yes or no, which of two ways. Such a question becomes a **decision**: it appears at the top of the
Inbox of the people who may answer, is answered there, and the asker reads the answer back through MCP.

- **What a decision holds.** A title; the question in plain words; context (markdown, `https://` links shown as
  links, never as HTML); 2–4 options, each a short label and description, exactly one marked **recommended**; or no
  options and a free-text answer (`allow_text`; with options it adds the person's own words); an urgency (`critical`,
  `high`, `medium`, `low`: the chat's colours); who may answer; who asked (`mcp:<token name>`); an optional due date;
  tags and a product. A `key` of the asker's makes asking idempotent: the same key gives back the same decision.
- **Who may answer.** The names or roles the decision lists; else the role `owner`, the Policy's W1 approvers and the
  solo owner (§9, `DOP_SOLO_OWNER`); when the profile names none of these, anyone signed in. Only a **person signed in
  to the dashboard** answers: an MCP token or a Hyperhands seat never (the guard of approvals, seats.ts; `answerers`
  may not name one either), a person's API token neither (a script is not a person deciding), and the asker never,
  also not through an API token of the same name (`mcp:coordinator` and the token `coordinator` are one asker). An
  answer is one option, or text, or both; text that only repeats the decision's own words (its question, context, title
  or an option) is refused. A person who may answer may also set the question aside ("Not needed": cancelled, with a
  reason).
- **Changing one's mind (owner request 2026-12-19).** Whoever may answer a decision may, at any time, **change the
  answer** (a new option or text), **reopen** it (back to open, a reason needed) or **undo "Not needed"** (open
  again). Every outcome is kept: the decision's `revision` counts them (answer, change, reopening, cancel; 0 while
  never answered), `changedAt` is when an earlier outcome was changed, and `history` lists each one (revision,
  action, by, at, option, text, reason). The card says "changed …" and shows the earlier outcomes under History. The
  asker may still cancel only while the decision is open.
- **Inbox.** Open decisions this person may answer come first, under **Needs your decision**, the most urgent first:
  a badge, the urgency stripe, the question, the context, the options as buttons (the recommended one outlined
  green), a text box when free text is allowed. They count in the Inbox number and in the profile switcher. What was
  decided in the last day stays below as quiet cards with the answer, who and when. The tab **Decisions** is the
  history: every decision with its answer, filtered by status (open, answered, withdrawn), words and tag. A new
  decision or an answer redraws open pages at once (the audit stream); no e-mail is sent.
- **MCP tools** (§5.3 b; scopes `decisions:ask`, `decisions:read`):
  - `ask_decision` (`decisions:ask`): makes a decision; answers it with its `id`. At most 20 an hour and 50 open per
    token. Refused only while the licence is read-only (the kill switch does not stop a question).
  - `list_decisions` (`decisions:read`): status, `since` (the `cursor` of the previous answer: only what changed
    after it), `mine`, `limit`; with `wait_seconds` (≤ 50) and `since` the call waits for the next change.
  - `get_decision` (`decisions:read`): one decision: status `open` / `answered` / `cancelled`, the option chosen
    (`answer.option` and its label `chosen`), the text, `answeredBy`, `answeredAt`; with `wait_seconds` it waits
    while the decision is open and answers as soon as a person decides; with `after_revision` it waits for any outcome
    newer than that revision (a changed answer, a reopening). The answer has `revision`, `changedAt` and `history`.
    A changed or reopened decision has a new `updated`, so `list_decisions` with `since` returns it again.
  - `cancel_decision` (`decisions:ask`): withdraws an open decision **this token** asked; any other is refused.
  - No tool answers a decision; `answer_*` and `decide_*` are answered with that sentence.
- **Dashboard API.** `GET /api/decisions?status=&since=&wait=&q=&tag=` (`cursor` in the answer),
  `GET /api/decisions/<id>`, `POST /api/decisions/<id>/answer` `{ option?, text? }`,
  `POST /api/decisions/<id>/answer` `{ option?, text?, change: true }` (a new answer for an answered one),
  `POST /api/decisions/<id>/reopen` `{ reason }`, `POST /api/decisions/<id>/cancel` `{ reason? }`; `/api/inbox` adds `decisions` (open, this person may answer) and
  `decided` (answered or withdrawn in the last day). A wait ends when the caller goes away or core stops.
- **Audit.** `decision.asked` (id, title, urgency, options, answerers, due, tags), `decision.answered` (id, option,
  label, text), `decision.changed` (the new answer and the one before), `decision.reopened` (reason, what it was), `decision.cancelled` (id, reason), `decision.refused` (who tried and why); and `mcp.call` for every
  tool call.
- **State.** Table `decisions` in the profile's state database (schema 20; revision, changed_at, history since 21);
  kept, never swept.

### 5.16 The work board "Our development" (owner request 2026-12-19)

The team's own helpers (coding agents, scripts, people's tools) report what they are building, so the people of the
profile see it next to what needs them, without asking in a chat.

- **An item.** A title; a kind (feature, fix, release, rollout… a free word); a repository; a product; an optional
  parent item; links (`pr`, `live`, `artifact`, `issue`, `doc`, `ci`, `other`; https only, no user or password in
  them; a link with a URL already on the item replaces it); a status: `running`, `waiting-ci`, `waiting-owner`,
  `blocked`, `done`, `failed`; the latest progress line; who reported it (`mcp:<token name>`); started, updated and
  ended times. A `waiting-owner` item may point to a decision (§5.15): the board links it, and leaving that status
  forgets it. Every change is a history row. Text is redacted before it is stored.
- **MCP tools** (scope `work:report`): `work_start` (idempotent by the reporter's `key`), `work_update` (status,
  progress, links, decision; by `id` or `key`), `work_done` (`outcome` done or failed), `list_work` (active, running,
  waiting, done or all; product; mine). Only the reporter that started an item changes it. A reporter decides and
  runs nothing: its seat is refused by every approval path, it is no API token, and no tool approves. Reports are
  refused only while the licence is read-only (the kill switch does not stop one); 600 an hour per token.
- **Inbox.** Under "Needs your decision" and above the approvals: **Our development (N)**, folded or open as the
  person left it (kept in the browser). Each item: a status chip, the title, product and kind, the latest line, the
  links, started / updated times and the duration, the repository, the parent, who reported it; "Waiting for you"
  first, linked to its decision. What ended in the last day follows, quietly. The tab **Our development** is the
  whole board, filtered by status (active, running, waiting, done, all), product and words; each item opens its
  history. A report redraws open pages at once (the audit stream). The board never counts in the Inbox number:
  what needs a person is its decision.
- **A person closes an item (owner 2026-12-30).** Any item that has not ended (`running`, `waiting-ci`,
  `waiting-owner`, `blocked`) has **Mark done** and **Not needed** beside its status in the header of its page
  (`#inbox/tasks/work-<id>`) and in its row of Inbox → Tasks (on hover and keyboard focus while the list is on its
  own; the narrow list beside an open item leaves them to that item's header, so no title is under a button; always
  shown on a touch screen). Not needed asks for an optional one-line reason. Either ends it `done` with the progress "Marked done by
  <person>" or "Not needed by <person>: <reason>", so the list moves it to ended. The toast has **Undo**: the item goes
  back to the status it had (a `waiting-owner` item with its decision), with the progress "Reopened by <person>", as
  long as the person's close is its last status change. Only a person signed in (the dashboard, or a terminal they
  signed in) closes or reopens: an API token (also the coordinator's), an MCP token, a Hyperhands seat and the Claude
  connector get 403. The reporter's own path is unchanged: an agent ends its item with `work_done` (or `work_update`).
  No state change: Undo is a status update of the same item.
- **Dashboard API.** `GET /api/work?status=&product=&q=` (items, products, counts), `GET /api/work/<id>` (with the
  history); `/api/inbox` adds `work` (`active`, `ended` in the last day). `POST /api/work/<id>/close`
  (`outcome` `done` or `not-needed`, optional `comment`; 409 once it ended) and `POST /api/work/<id>/reopen` (409
  unless a person's close is its last status change), person only.
- **Audit.** `work.started`, `work.updated`, `work.done` (id, title, status change, progress cut to 300 characters);
  `work.closed` (who, outcome, the status it had, the reason, the reporter) and `work.reopened` (who, the status it got
  back).
- **State.** Tables `work_items` and `work_events` in the profile's state database (schema 22); kept, never swept.

#### 5.16.1 The log and Terminal of a work item (owner request 2026-12-22)

The work of our own helpers does not run in dop's workers, so its job has no worker screen. Its reporter ships what
happens instead, and the job shows it live.

- **Log.** Append-only lines `{ at, stream: cmd | out | note | step, text }` through MCP `work_log` (scope
  `work:report`, only on the reporter's own item, at most 200 lines a call). Each line is redacted before it is stored
  (a private key over several lines becomes one marker), cut at 2,000 characters, without terminal control codes.
  An item keeps its newest 5,000 lines and 2 MB (rotation); the sweep deletes a log 30 days after its item ended.
  Log calls are audited sampled: once in 10 minutes per caller with the number of calls, a refusal always.
- **Terminal.** In Inbox → Tasks, a work item's session shows its progress Timeline (the history) and under it the
  Terminal: monospace on the dark screen surface, auto-scroll with "Jump to live" once the person scrolls up, a
  search, `step` lines as foldable sections, times in the viewer's local 24-hour clock. Live by the page's one event
  stream (`worklog`: item, seq, newest line). A task's session keeps its worker Screen as before.
- **Tasks list.** A work item's row shows its newest log line, muted and cut to one line.
- **API.** `GET /api/work/<id>/log?after=&limit=` (lines, first, last, total); `lastLog` on every item view.
- **State.** Table `work_log` (schema 27).

#### 5.16.2 Messages to the agent of a work item (owner 2026-12-22)

The chat of a work item (Inbox → Tasks → the item → Task chat) talks to the agent that reports the work, not to dop's
chat agent. What a person writes there is kept on the item as a message (`work_messages`: the person, the time, the
redacted text), shown in its history (`Message from <person>: …`) and its Terminal (`note from <person>: …`), and
audited `work.message`. dop answers "Sent to the agent working on this"; no model is asked. A message is a note, never
an approval: it changes no decision, proposal or step (those stay buttons), also on a waiting-owner item. The reporter
reads them through MCP `work_messages` (scope `work:report`, its own items, `since` the last id it read). State: table
`work_messages` (schema 28). A waiting-owner item is for a real decision of the profile's people; a helper that waits
for its own coordinator stays `running` and says so in its progress.

### 5.17 The two-person rule is a setting (owner decision 2026-12-19)

- **What.** `Policy.spec.approvals.twoPerson` (default `true`), else `DOP_TWO_PERSON` of `serve`, else `true`
  (`two-person.ts`). On: every W1 approval needs a second person who may approve W1, never the author (the solo owner
  exception stays). Off: any person signed in to the dashboard with a code approves any proposal or step (config
  proposals, Source switches, Credential `mintTier`, task steps incl. four eyes and cluster changes, SSH command cards,
  W1 SQL changes, W1 issues from the chat, profile proposals), their own included, and the W1 role list is not
  checked; decisions default to anyone signed in (a decision's own `answerers` still count).
- **Why the default stays on.** New installs: agents propose, people do not yet know each other's changes, and one
  stolen or mistaken sign-in must not widen access alone. Turning it off is the team's explicit choice.
- **Never changes.** Seats (`mcp:*`, `hyperhands:*`) and API tokens never approve (a dashboard session opened with a
  token is a token); with a token the rule-on behaviour applies. No MCP tool approves. The kill switch and a read-only
  licence still block. Slack approvals and the CLI keep the rule-on behaviour.
- **Changing it.** Off in the Policy = W1 (configTier says "turns the two-person rule off"), decided under the rule in
  force. On again, with nothing else changed = in force at once.
- **Audit.** Approvals made with the rule off carry `twoPerson: false`, and `self: true` when the author approved
  (`config.approved`, `approval.approved`, `profile.approved`, `ssh.decided`, `db.decided`, `chat.issue.decided`).
- **Production SSH commands** follow the rule: on, a second person; off, one person: in the dashboard the button that names the host, from a token or a terminal the typed host name (§5.10.12).
- **API.** `/api/me` → `approvals: { twoPerson, from, you, stepUp }` (`stepUp`: a token session whose person can sign
  in with a code right there); `/api/inbox` `config[].anyone` and
  `/api/profiles/manage` `requests[].anyone` are `true` while it is off.
- **Tool switches apply at once (owner 2026-12-29).** `Policy.spec.approvals.toolGrants: direct | propose` (default
  `direct`; with the rule on always `propose`). Direct: an agent's tool switch (Off / Read / Read + write on the agent's
  Tools, Connections → <system> → Tools, and the agents' grants of Connect a system when they are the only parts that
  need approval) made by a person who may approve that exact change (`Settings.mayApprove` on the proposal it would
  be, the person signed in with a code; never a token, MCP, an agent, a seat or a chat card's Apply) is saved and
  approved in one step: `config.saved` and `config.approved`, both `direct: true`, the approval with the comment
  "applied by the approver directly". Otherwise the proposal path is unchanged. Only the Agent's tool grants made by
  these switches take it: credentials, the Policy, playbooks and every other kind keep their tiers. Instead of the
  proposal: "Saved — Undo" on the row for 10 s (`restore: <version before>` puts back the agent's tools and
  credentials as they were), and Off asks once when it takes the agent's last tool of a system. A proposal that still
  waits shows on its row ("was Read · now Off · waiting #134"), with Approve here (`replaces: <id>`: approved when it
  still fits, else withdrawn and its grant of that server applied) and Withdraw. An agent has one server of each kind
  core runs (gitea, kubernetes, monitoring): switching another one on takes the first one's place. `GET
  /api/agents/<name>/tools` and `/api/connect/systems` say `toolGrants: { mode, you, why }` for the viewer.
- **One Agent page (owner 2026-12-29).** The agent's page is one draft over its model, its connections and its jobs,
  saved as ONE change set (`POST /api/agents/<name>/save {model?, tools?, scopes?, playbooks?, why?, dry?}`,
  core/agent-page.ts, Settings.saveBundle). A connection's level is Off, Read (the server's R tools), Write (R + W0) or
  W1-ask (R + W0 + W1) and maps to the agent's allow list of that server; a level the server has no tools for is
  refused, so a level never gives a tool the server does not declare at that tier. `scopes` change the
  `repositories` / `writeRepositories` of a credential the agent uses (a repository it may write in is added to what
  it may read). `playbooks` are whole Playbook documents of this agent. dop's built-in servers switched on are added in
  the same set. `dry` checks every part as if the others were in force and says `approval` (and `direct` when the only
  W1 parts are the agent's grants and the viewer's switches apply at once); the save is in force at once in that case
  or when nothing is W1, otherwise one bundle proposal.

### 5.18 Cloud identity: no keys, three levels (owner decision 2026-12-20; level 1 built)

Full text, threat model, failure modes and the enterprise copy: `docs/cloud-identity.md`.

- **Rule.** dop never stores a person's password, a cloud key or a second factor. A `CloudAccount` holds ids only.
- **Level 1 (built): machine identity, read-only.** dop is its own OIDC issuer (`DOP_OIDC_ISSUER`, keys from the mounted
  folder `DOP_OIDC_KEYS`: `current.pem` signs, `next.pem`/`previous.pem` published for rotation with overlap; RSA,
  RS256). Public at the root: `/.well-known/openid-configuration`, `/.well-known/jwks.json`. It signs 5-minute tokens
  with `sub = dop:<profile>:<account>`, `aud` = `sts.amazonaws.com` (AWS) or the Workload Identity provider's full name
  (GCP). AWS: `AssumeRoleWithWebIdentity` → 15-minute credentials, reads signed with SigV4 (no SDK). GCP: STS token
  exchange → the federated principal, or `generateAccessToken` of one service account. Credentials live in core's
  memory only, are refreshed two minutes before they end, and never reach a log, the audit, the dashboard, a model or a
  worker (redactor with the exact values; a test with an emulator that echoes them).
  Why dop's own issuer and not the k3s service-account issuer: no cluster exposure or API server change, one subject
  per cloud account rather than per pod, the same in compose, rotation in our hands (`docs/cloud-identity.md` §3.2).
- **Kind `CloudAccount`** (profile-bound): `provider aws|gcp`, `mode read-only`, `aws {accountId, roleArn, region,
  regions, sessionSeconds, costExplorer}` or `gcp {projectNumber, projectId, pool, provider, serviceAccount,
  tokenSeconds}`, `pollEvery` (≥ 5m, default 15m), `enabled`. Connecting is W1; changing who it signs in as, Cost
  Explorer on, or on again are W1; title, environment, interval, regions, off are in force at once.
- **Connections → Every sign-in → Cloud accounts** (Sign-ins until 2026-12-26). The issuer and its key ids; per account the subject, role or service account, the last
  Check access (steps token, exchange, identity, writes; `read-only ✓` or `writes allowed ✗`), what was read, Check
  access and Read now; the form that makes the templates (AWS: Terraform, CLI, CloudFormation with an exact `aud`/`sub`
  trust policy, `ReadOnlyAccess` + `SecurityAudit` and a guard that allows only the write probe and denies data reads;
  GCP: Terraform and gcloud with `attribute_condition` on the exact `sub` and `roles/viewer`) and proposes the account.
- **Write probe.** AWS `iam:SimulatePrincipalPolicy` on the role (else an EC2 `DryRun` of `TerminateInstances`); GCP
  `testIamPermissions`. Nothing is written. Audit `cloud.check`.
- **Poller `cloud:<name>`** (in core, $0): AWS aliases, EC2/EKS/RDS per region, regions in use, Cost Explorer month to
  date only when `costExplorer: true` (once a day, USD 0.01 a call); GCP project, enabled services, GKE, Compute.
  Settings → Infrastructure → Servers & clusters shows them on its **Clouds** chip, Sources lists them as feeds.
- **API.** `GET /api/cloud`, `POST /api/cloud/templates` (nothing saved), `POST /api/cloud/accounts/<name>/check|read`
  (people and API tokens; seats never).
- **Level 2 (spec).** A risky write uses the approving person's own SSO and 2FA at approval time: device-code flow (AWS
  IAM Identity Center OIDC, Google OAuth device flow), a card "Sign in with SSO" with a timer in Needs you, credentials
  encrypted in memory for that one task (≤ 1 h), `SourceIdentity` and session tags "dop task #N, approved by X" in
  CloudTrail / the GCP audit; fail-closed when the sign-in does not come in time.
- **Level 3 (spec).** Standing elevation through the company's tool (IAM Identity Center/TEAM, GCP Privileged Access
  Manager, Azure PIM): dop files the request, a person approves there; dop never self-elevates.
- **Azure** later: federated identity credential on an app registration, same rules.

### 5.19 Discover: the person's own machine (owner request 2026-12-22; built)

Full text: `docs/discover.md`.

- **Rule.** dop never stores a person's passwords, keys, tokens or second factors. Discover reads config files for
  names only and proposes resources that *refer* to the sign-in that is there; no secret value reaches dop's state, a
  page, a log, the audit or the knowledge store (tests with a fake home assert it for every answer, log and data file).
- **`up --discover`** writes `compose.discover.yaml`: the **host helper** (`images/host-helper`: toolbox CLIs + Node),
  run as the person's uid:gid, with only the known config paths mounted read-only at `/host/root<path>` (never the home
  folder, `~/.ssh` keys, Claude transcripts or `~/.claude/.credentials.json`), a unix socket in a tmpfs volume shared
  with core only (`DOP_HOST_HELPER`). `discover [--print] [--json]` shows the same on the host; no network, $0.
- **Scanner** (`core/discover.ts`): gh, gcloud, aws (profiles, SSO sessions, roles, static keys by presence), kubectl
  (contexts, user kinds), bkt, jira-cli, glab, az, doctl, ssh config (hosts), docker config (registries, store name),
  git (name, e-mail), Claude Code (`~/.claude.json` mcpServers global and per project, project `.mcp.json`,
  `settings.json` permissions, CLAUDE.md, `~/.claude/projects/*/memory/*.md`). Warnings: admin-looking by name (with
  a read-only alternative; proposed with `mintTier: W1`), secret in a file, keychain only ("sign in inside dop once"),
  OAuth MCP, static keys, exec plugin, SSE transport, values from the shell environment.
- **Credential `type: host-config`**, `fromHostConfig {tool: aws|gcloud|gh|kubectl|file, profile, account,
  configuration, host, context, file, values, readOnly}`: resolved at use time by the host helper with the CLI's own
  helper (`aws configure export-credentials`, `gcloud auth print-access-token`, `gh auth token`, `kubectl config view
  --minify --flatten`) or the named keys of `~/.claude.json` / a known `.mcp.json`; short-lived, in memory for the step,
  redacted, never persisted. Also an `mcp-http` Authorization header.
- **Connections → Add → Suggested from this machine** (`#connections/add`; `#connections/found` until 2026-12-30, formerly `#sources/discover`): grouped findings, warnings, the drafts with their plan (new, changed,
  the same, waits, invalid) and tier; ticked drafts → config proposals (`Settings.proposeAs`), never in force before
  approval; permission rules merged into the profile's Policy as one proposal (allow → `run: once`). A re-run shows
  new / changed / removed against the scan marked as seen.
- **Memory import**: candidates per CLAUDE.md section and memory note, mapped to a node by name (service, team,
  department, company), secret scan first (dropped pieces listed by reason only); `project` → fact, `reference` →
  fact with the doc link, `feedback`/`user` → the person's own preferences; facts proposed in Knowledge → To review,
  source `laptop memory: <file>`, deduplicated by content hash.
- **API**: `GET /api/discover`, `POST /api/discover/seen|propose`, `GET /api/discover/memory`,
  `POST /api/discover/memory/import`; people and API tokens, never seats. Audit `discover.proposed`,
  `discover.memory.imported`.

#### 5.19.6 Credentials from the person's CLIs (owner GO 2026-12-28; built)

Full text: `docs/cli-credentials.md`.

- **Scan at start** where a host helper runs (`cli-creds.ts`, `CliCredsService`): `gh auth status` (JSON, else text),
  `glab auth status`, `git credential fill` for bitbucket.org and the HTTPS hosts of the checkouts' remotes (at most
  12, `.git/config` of each checkout mounted by `up --discover`), `~/.netrc` (names), `acli` (shown only), kubeconfig
  and AWS names (host-config), Docker registries (shown only). Metadata only, 10 s per call, no prompt; a keychain
  that denied is not asked again until Scan again. State `cli-creds.json` (0600, no value).
- **Consent.** New findings make a card (Inbox → Needs you; Connections → Add → Suggested from this machine): Connect selected, Not
  now, Never for this one; a later finding makes a new card, never a connection. Only a person signed in with a code
  (`directOnly`) connects or dismisses.
- **Reference, not copy.** `Credential.spec.source` `{cli: gh|glab, host, account}` | `{git-credential: host}` |
  `{netrc: host}`, resolved at use time by the host helper (`HostHelper.secret`) through the broker; a scan that does
  not find it marks "source gone" (credential, Health). Store a copy: explicit, per credential, into the stored
  connections, annotated `copied-from`.
- **Rights.** Reach: GET calls only (GitHub/GHE, GitLab, Bitbucket Cloud/Server, Gitea). `writeRepositories` empty =
  read-only: git gets `url.dop-read-only://<host>/.pushinsteadof`; listed repositories are let through.
- **Another user.** dop never reads another uid's home folder (refused even as root; never sudo) and never assumes its
  own user is the person: the card says who dop runs as. The person runs `dop connect` as themselves: by reference
  through their own `dop helper` (unix socket in a group-shared folder, `DOP_PERSON_HELPER`, `dop local up
  --helper-socket`; answers only for what they shared, each request audited in their home; "helper offline" on Health),
  or a stored copy (`POST /api/cli-creds/upload`), checked every 6 h and at its end date; 401/403 → Inbox "sign-in no
  longer works: run dop connect again".

### 5.20 Repositories: one connection per server, roles and owners (owner GO 2026-12-27; ADR docs/adr/0002-repositories.md)

**Why.** Until now a Gitea `Intake` reads exactly one repository, and the auto-filing rule (§5.11.3) names one intake,
so findings become tickets in one place only, whoever owns the finding. A real company has many repositories: the
company's operations repository, a repository per team, some that only hold docs. Teams keep their memory and their
playbooks in their own repositories and review them there.

**Status.** Designed; built in slices: (a) one connection with a list of repositories, the Repositories page;
(b) roles and owners, findings → tickets routed by owner; (c) team memory and skills read from `.dop/` in the team's
repository; (d) a fact an agent learns about a team's service becomes a pull request to that team's repository.

#### 5.20.1 One connection per server, a list of repositories (slice a)

A Gitea `Intake` names its server's sign-in once and lists the repositories it reads:

```yaml
kind: Intake
metadata: { name: gitea }
spec:
  type: gitea
  credential: gitea              # the server's gitea-token Credential (address + token): one per server
  labels: [dop]                  # the default for every repository
  coordinator: coordinator
  repositories:
    - repository: acme/ops
      as: gitea-ops              # the name its tickets go by (source gitea:gitea-ops); default <intake>-<name>
    - repository: acme/platform
      credential: gitea-platform # only when this repository needs another token
      labels: [devops]
      playbooks: [pb-code-change]
      environment: staging
```

- **Each entry** may set what an Intake sets per repository: `credential`, `labels`, `playbooks`, `environment`,
  `coordinator`, `doneStatus`, `enabled`; what it leaves out it takes from the Intake. `as` is the name the
  repository's tickets and its Pollers row go by; it defaults to `<intake>-<repository name>` and must be unique among
  the intakes of the workspace.
- **Read as one intake per repository.** Core expands the list when it loads the resources (`Catalogue`): each entry
  is an intake of its own at run time (one tracker, one Pollers row, its own seen-marks and comment cursor, its own
  checks: the credential must list the repository), so polling, comments, closing and "closing stops the work" stay
  exactly as in §5.10.10. The document people edit is the one Intake; the expanded ones are never saved or exported.
- **Old documents keep working.** An Intake with `repository` (one repository) is read as before; `repository` and
  `repositories` together are refused. Moving to the list changes nothing that runs when each entry keeps the old
  intake's name in `as`: its tickets, tasks, Policy `autoFile.tracker` and Workspace `intake` entries go on naming it.
- **Picking repositories.** The Intake form lists the server's repositories that the token can see (`GET
  /api/repositories/available?credential=<name>`, one call to Gitea `/user/repos`, names only) as checkboxes; ticked
  ones are added with the Intake's defaults. Only repositories in the Credential's `repositories` can be ticked; the
  rest show why not.
- **GitHub** gets the same shape when a GitHub intake is built; until then GitHub repositories appear on the
  Repositories page through Services (docs) only.

#### 5.20.2 Roles and owners (slice b)

Each repository entry says what it is for and whose it is:

```yaml
    - repository: acme/platform
      roles: [tickets, knowledge, skills]   # default [tickets]
      owner: org:platform-team              # a node of the knowledge tree: org:<OrgUnit> or service:<Service>
```

- **Roles**, several allowed: `tickets` (issues with the labels are tasks, and findings may be filed there),
  `knowledge` (memory, docs, runbooks: `docs/` and `.dop/memory/`), `skills` (instructions, playbooks, agent
  templates: `.dop/skills/`). A repository without `tickets` is not polled for issues.
- **Owner**, one node: the company, a department, a team or a service. Left out: the Service that lists the repository
  in its `repos`, else the company (the top OrgUnit). The owner is checked when saved: it must be a node of the tree.

#### 5.20.3 Findings → tickets by owner (slice b)

```yaml
spec:
  improve:
    autoFile:
      tracker: gitea-ops        # the company default: where a finding goes when no owner has a Tickets repository
      route: owner              # owner: by the knowledge tree; fixed (the default): always the tracker
      rules:                    # optional, checked first, the first that matches wins
        - { kinds: [source:ward], words: [security], to: gitea-sec }
      kinds: [source, theme]
      minSeverity: medium
```

- **The path.** A finding's subject (its service, cluster, namespace, host, the repository or names in its text) is
  matched to a Service with the same plain code as "Ticket" on a finding card (§5.11.5: alert labels, `match`, names,
  cluster and namespaces). From that Service up the tree (service → its team → department → company) the first node
  that owns a repository with the role `tickets` takes the ticket. No service, or no owner up the tree: the `tracker`.
- **Rules** come before the tree: `kinds` (finding kinds) and `words` (case ignored, in the title, subject, check and
  source) must all match; `to` names an intake (a repository's `as`). A rule cannot send a ticket to a repository the
  workspace cannot file in (checked when saved).
- **Exactly once, the cap, dry-run, labels** stay as in §5.11.3; the cap counts all repositories together. The labels
  of the rule must not be a label of the repository a ticket goes to that the repository is read by (checked for each).
- **Why, shown.** Every ticket the rule would file carries its route: "goes to acme/platform because service billing
  belongs to team platform", "goes to acme/ops (the company default): no service matched", "goes to acme/sec by rule 1
  (security)". The same line is written into the ticket and audited (`finding.ticket` `route`).
- **UI.** Settings → AI → Findings → tickets (its home since 2026-12-27, owner: it belongs with AI; the old addresses
  `#settings/infrastructure/findings-tickets` and `#settings/ai/autofile` lead there). Since 2026-12-29 (owner: as simple
  as Knowledge → From git) the page is one line, the switch with one status line ("On · up to 5 a day · Medium and
  worse · to the owner's repo, else acme/ops"), the three fields people change (How serious, At most per day, From as
  chips) and the line of what it did and would do ("Last 7 days: 15 tickets · now: 1 · Show them"). Folded under
  **Where tickets go**: "Where" ("By owner" or "Always in one place"), the default, the label and the rules; the
  would-be list shows each ticket's repository and why. The saved rule, the save path and the API are unchanged.

#### 5.20.4 Team memory and skills in the team's repository (slices c, d)

Status: reading (slice c) is built: `.dop/memory` items and `.dop/skills` files are document chunks of the team repository
(knowledge store key `.dop:<owner node>`), each item on its node; skills are left out of the documentation search and
go into the step prompt as their own block. Learning into the repository (slice d) is built: core opens the day's pull
request when the Policy lets it write (not dry-run, kill switch off), audits it (`knowledge.memory-pr`), and the fact's
row on its node says "proposed in <repo>#<n>"; the fact stays proposed in dop until the merged line is read back.

- **Layout.** A repository with the role `knowledge` may hold `.dop/memory/*.md`; one with `skills` `.dop/skills/*.md`.
  - Memory: each top-level list item (`- `) is one fact. A heading `## service:<name>` or `## org:<name>` puts the
    facts under it on that node; without one they sit on the repository's owner. Secrets are refused as everywhere.
  - Skills: one file is one skill: an optional front matter (`title`, `when`: words of tickets it is for) and the
    instructions. Skills are instructions, not tools: they never widen what an agent may do.
- **Reading.** The docs import (`sync:docs`, §5.6.3) reads these folders on the same schedule (head commit, changed
  blobs only). A task gets the memory and skills of its service's owner chain (team, department, company) the same way
  as facts (§5.6.2): the company's repository is shared by every task; another team's repository is not read for a
  task of this team. Skills go into the step prompt under their own budget (`spec.context.skillTokens`, default 1 500),
  cited `S<n>`.
- **The team's repository is the source of truth for its memory** (owner decision). Facts read from it are shown in
  the Knowledge tree as confirmed, with their origin (`repo acme/platform .dop/memory/billing.md @<commit>`); they are
  not edited in dop: Edit opens a pull request (slice d). A file that drops a fact retires it at the next read.
- **Learning (slice d).** A fact an agent proposes (or the learn step, §5.6.5, finds) about a node whose owner chain
  has a `knowledge` repository that core may write (the Credential's `writeRepositories`) is proposed as a pull request
  to that repository: one branch `dop/memory/<date>`, one file line per fact in `.dop/memory/learned.md`, the facts of
  a day in one pull request; the team reviews and merges it there, and the next read brings them in. In dop the fact
  shows "proposed in acme/platform#12". For a node without such a repository the fact goes into dop's store and the
  review queue as today.

#### 5.20.5 Connections → Repositories (slice a, extended by b–d; in Settings → Infrastructure until 2026-12-29)

One table of every repository the profile knows: the intakes' repositories and the Services' repositories.

| Column | |
|---|---|
| Repository | `owner/name`, its server, a link |
| Roles | chips: Tickets, Knowledge, Skills, Knowledge base; each chip's tooltip says where the role comes from |
| Owner | the tree node (company, department, team, service) |
| Access | read, or read/write (the Credential's `writeRepositories`, or an intake's token, which writes issues) |
| Last read | the last poll of its issues, or the last docs import, and its commit |

- **Add** a repository: pick the server connection, then repositories from its list; they are added to the gitea
  Intake of that server (a new one when there is none) with its defaults. **Remove** takes the entry out of the list
  (its tickets that are open stay as they are). Both are normal resource saves (Settings → proposals where the Policy
  asks for a second person).
- **Edit** changes the roles of the repository's own entry in its intake and its owner. A role it has from elsewhere
  (Knowledge because a Service lists it, a role of a second intake that lists it too) is shown ticked and locked, with
  where it comes from and a link to change it there; an own role that is also given elsewhere stays editable, and
  unticking it says it stays on. Save writes only the entry's own roles, never the inherited ones, and writes nothing
  when nothing was changed (an old one-repository intake is not turned into a list).
- Settings search finds it by: repository, repositories, repo, tickets, memory, skills, gitea, github.

#### 5.20.6 Knowledge bases in git (owner GO 2026-12-29; docs/knowledge-repos.md)

A repository of a gitea Intake's list with the role `knowledge-base` is the company's handbook, wiki in git, Obsidian
vault, runbooks or ADRs: its Markdown files become document chunks on the nodes of the tree, read again when the branch
moves (one look at the head every Policy `knowledge.repoEvery`, 15 min by default, or on a push webhook; then one tree
listing and only the changed blobs). Code, no model:

- `knowledge` settings: include/exclude paths, the default node, folder → node rules, the label (team or internal),
  internal paths, limits. A normal resource change (check, save, proposal).
- Placement: front matter (node, service, team, department, owner), the longest folder rule, a person's pick (it
  follows a rename), else the default node and **Needs a place** with a suggestion from words, folders and links; a
  person confirms.
- `[[wiki links]]` and relative Markdown links are kept with their file (one transaction per file: chunks, links and
  blob id) and resolved against the files there are; deletes and renames are handled.
- Safety: dop's secret patterns at import (a file with one is not stored, flagged by kind and line), dot folders,
  credential-looking names, size and count caps, a read-only token is enough. Internal files sit under their own
  key: the store leaves them out of every search and read unless core asks for a reader the Policy's
  `knowledge.internal` allows (people: names or roles, default the W1 approvers; Agents by name; never a seat).
- No version history in the store: chunks carry their commit, a task's context records `<commit>:<hash>` of each
  knowledge-base chunk it got; old text is read from git.

### 5.21 Agent schedules and the SRE on call agent (owner GO 2026-12-28; built)

Any agent may have a schedule: when it is on duty, the holidays it covers and who it pages. The built-in template
**SRE on call** (`agent-sre-oncall`, New → Agent; not installed by itself, the base install stays empty) uses it to
watch production while everyone sleeps or is on holiday.

#### 5.21.1 The schedule (`Agent.spec.schedule`)

```yaml
schedule:
  timezone: Europe/Amsterdam          # IANA name; windows are local time, so a clock change keeps 19:00 at 19:00
  watch:                              # weekly windows; a window whose end is before its start ends the next morning
    - { days: [mon, tue, wed, thu, fri], from: "19:00", to: "09:00" }
    - { days: [mon], from: "00:00", to: "09:00" }   # windows belong to their start day: this closes Sunday night
    - { days: [sat, sun], from: "00:00", to: "24:00" }
  holidays: { calendars: [NL], dates: ["2027-08-02..2027-08-06"], allDay: true }   # allDay false: like a Sunday
  escalate:                           # in order; none: every person of the profile, on the bell
    - { person: anna, channels: [bell, slack], slack: "#oncall" }
    - { role: platform-lead, channels: [bell, email] }
  round: { every: 15m, watch: [alerts, health, failures, backups, certs] }
  paging: { repeat: 10m, tries: 3, highAfter: 30m }
```

- Holiday calendars are a bundled table of rules (fixed dates, Easter and Orthodox Easter offsets, n-th weekdays,
  observed/substitute days): AT BE CA CH CZ DE DK ES FI FR GB GE IE IT LU NL NO PL PT RU SE UA US. No network.
- Core computes on duty now, until when, and the next shift (`schedule.ts`); a gap in a clock change means just after
  the jump. The tile has an **On duty** / **Off duty · next 19:00** badge, the agent page a **Schedule** tab, Health a
  line "SRE watch: on duty until 09:00".
- A schedule changes when an agent works, not what it may do: saving it is not W1 (configTier), it is in force at once
  and in the agent's history.

#### 5.21.2 The round (code only, $0)

While on duty, every `round.every` the agent's round reads what dop knows already: the production bell (§11.6:
alerts, probes, silent agents, failing sources, Ward, SKT, the store and its backups, failed production tasks), failed
tasks of the day and certificate-expiry alerts. No model is asked.

- critical or high (production): an incident task is opened, or the one the finding or task has is joined: the
  ordinary ops task (OPS-n) with the built-in runbooks and investigate (§7.3), read first. A fix is a W1 step that
  waits for a person, at night too.
- lower (warnings, staging, other failed tasks, certificates): a note for the morning report.

#### 5.21.3 Paging and acknowledging

- critical pages the first entry of `escalate` at once through each of its channels, again every `paging.repeat`
  until someone acknowledges; after `paging.tries` pages the next entry is paged (the last one keeps being paged).
- high pages when it is still there `paging.highAfter` after the incident opened; lower never pages.
- A page whose signal the round no longer sees closes by itself. **Acknowledge** on the bell or the Schedule tab
  (`POST /api/oncall/pages/<id>/ack`, a person only) stops it.
- The bell always has the page. Slack posts with the connected Slack bot (never in dry-run); e-mail and Telegram are
  said as "not set up" until the install has a sender. **Test page now** sends one page marked TEST, never repeated.

#### 5.21.4 The night report

The last watch, from the audit (`oncall.*`): rounds, incidents with their task state, pages and who acknowledged,
pre-approved actions that ran, lower signals, and the incident tasks that wait for a person. It is in the morning's
`daily_brief` (MCP and the dashboard brief), and `whats_waiting` lists unacknowledged pages first. The chat answers
«кто сегодня дежурит» / "who is on call" from the schedules, without a model.

#### 5.21.5 Pre-approved night actions (`Policy.spec.nightActions`)

Empty by default. Each is one exact step of one playbook: `{ id, agent?, playbook, step, change | commands, why }`, a
cluster change with its exact target (`rollout-restart deployment shop/web`) or fixed commands. While the agent is on
duty and its incident task waits at that very step, core approves it (`by: dop-oncall`, the comment names the action
and the Policy), audits `approval.approved` with `preapproved` and `oncall.night-action`, posts a notice page and
starts the task. Never an X step, never anything near the step. Adding or removing one is a Policy change, so it is
always a proposal (a second person when the two-person rule is on): `POST /api/policy/night-actions`.

#### 5.21.6 API

`GET /api/oncall` (status, open pages, reports, the people the escalation editor suggests (names; as `GET /api/people` shows them), calendars, channels) · `GET`/`POST /api/agents/<name>/schedule`
(`{ schedule }`, `null` takes it away) · `POST /api/agents/<name>/schedule/test` · `POST /api/oncall/pages/<id>/ack` ·
`POST /api/policy/night-actions` (`{ add }` or `{ remove: id }`) · `GET /api/prod` has `pages` · `GET /api/health` has
`oncall`.

### 5.22 Base components: the core and what attaches to it (owner request 2026-12-30; describes what is built)

dop is one **core** and a set of **components** that attach to it. The core keeps every decision and the record;
a component does one narrow job (read a service, take a webhook, run a task's commands, check something) with the
least it needs to do that job, and hands its result back to the core. This section names the parts as they are in
the code and the manifests (`packages/`, `pollers/`, `cluster-agent/`, `images/`, `kubernetes/`, `compose*.yaml`)
and states the contract every new part follows (§5.22.7), so that new parts are built the same way.

```
 people (dashboard, terminal, MCP)                      Alertmanagers (webhooks)
              │ :8770                                              │
              ▼                                                    ▼
 ┌─────────────────────────── dop-core ───────────────────┐   ┌─────────────────┐
 │ API + UI · tasks · decisions · approvals · Policy      │◄──│ receiver (x2)   │
 │ credential broker · egress proxy :3128 · audit         │   └─────────────────┘
 │ knowledge: accept · vacuum · review · claims           │
 │ holds the profile's writer lease (the writer role)     │◄── internal API :8771 ──┐
 └───────┬─────────────────────────────┬──────────────────┘                         │
         │ worker port                 │ record / mirror      heartbeat ▸ assignment│
         ▼                             ▼                        push ▸ once key     │
 ┌─────────────────────┐  ┌──────────────────────────┐   ┌──────────────────────────┴─┐
 │ workers: a container│  │ store (KurwaDB):         │   │ pollers: intakes · sources │
 │ or a pod per task,  │  │ embedded, or a cluster   │   │ · checks (Node or Go)      │
 │ toolbox image;      │  │ of three replicas        │   ├────────────────────────────┤
 │ + the remote pool   │  └──────────────────────────┘   │ knowledge worker           │
 └─────────────────────┘                                 └────────────────────────────┘

 operators (Alert, Ward, FinOps, Subnet, SKT): their CRDs, read by the sources poller;
 other clusters through the DOP Cluster Agent (outbound, read only)
```

#### 5.22.1 The core (`dop-core`)

- **What it is.** One process, `dop server serve` in the core image (`images/core`, `packages/core`, `packages/cli`,
  `packages/state`, `packages/policy`). It serves the API and the single-file UI on one port (8770), and, with
  `--internal-listen` (`DOP_INTERNAL_LISTEN`, 8771), the internal API that only components use (§11.1.1).
- **What only the core does.** Tasks and their lifecycle (§7), plans and steps, approvals and the tiers (§9), the
  Policy, decisions for people (§5.15), the chat and every model call, the credential broker (§9.1.2) and the egress
  proxy of the workers, the audit chain, the kill switch, the budget, the knowledge and its reviews (§5.6). A component
  never decides any of these: it reports, the core decides.
- **One writer per profile.** The core is the only writer of a profile's state.
  - With the embedded store (the default) it is the only process that writes the folder; in Kubernetes the Deployment has
    `replicas: 1` and `strategy: Recreate` (`kubernetes/base/core.yaml`), so two pods never share it.
  - With the store (§5.7.4, §5.7.5) the core takes the profile's **writer lease** `<profile>.mirror.writer` (30 s,
    renewed every 10 s) and every write is **fenced** by it. A second core, or a CLI command while `serve` runs,
    waits up to the lease's time to live and then opens **read only**: its writes are refused with the name of the
    holder (`packages/state/src/record-profile.ts`). A core that lost its lease stops writing at once; one that takes
    it back reads its caches again from the record. The embedded store uses a directory lock the same way.
  - This is the **writer role**: whatever else runs (pollers, receiver, workers, the knowledge worker), only the
    holder of the lease writes the record. Components get their work through the internal API and push results to
    it; they never open the store.
- **Health.** `GET /api/session` for the probes; `GET /api/health` for the parts: `components`, one line for each
  registered component (live, silent, inline, off, waiting, with the heartbeats of the poller pods and the receiver
  replicas), `store` (the store and its lease, backups), `killSwitch`; `GET /api/credentials` for the credential
  checks; `dop doctor` for the install.

#### 5.22.2 Pollers: read by code, split from the core

- **Groups.** `intakes` (Gitea, Jira, Linear tickets and the comments the core asks for), `sources` (Alertmanager pull
  and the operators' objects in the cluster), `checks` (the looks of the waits of §5.12: CI checks, ticket status,
  HTTP, DNS). The registry of every poller and its counters is `packages/core/src/pollers.ts` (§11.1).
- **Inline or external.** `DOP_POLLERS=inline` (default) runs them inside the core. With `external`, one Deployment
  per group (`kubernetes/pollers/`, `compose.pollers.yaml`) runs `dop server poller --group <g>`, from the core image
  or as the Go binary `dop-pollers` (`pollers/`, `images/pollers`, `kubernetes/pollers-go/`; the same protocol,
  checked by shared fixtures in `pollers/testdata/parity/`).
- **How one attaches.** A heartbeat every 15 s (`POST /api/internal/pollers/beat`, with the pod's name, groups and
  version: `node-<version>` for `dop server poller`, `go-<version>` for `dop-pollers`) answers with the pod's
  **assignment**: what to read, the settings, and the sign-in of exactly those services. Results go back with
  `POST /api/internal/pollers/push`, each with a once key. That is the whole interface.
- **What a poller may do.** Read its services and push what it read. It may not write to any service, call a model,
  open the store, start a task or approve anything. The core checks and caps every push again (tickets and comments
  5 000, objects 20 000, alerts through the core's own parser) and accepts pushes only for what the pod runs now.
- **State.** None of its own: settings and sign-ins live in memory for one assignment; the core keeps the counters
  (`poller_day`, `poller_hour`, `poller_run`), the waits, deadlines and backoff. A due wait is handed to one checks pod
  for three heartbeats. With the store cluster and Node pollers (`DOP_POLLERS_CLUSTER=on`) a pod also holds a lease
  per poller and an effect-once mark per period; the Go pollers do not use the store.
- **Limits.** One live pod per group (a pod started with `--only` first, then the oldest); requests and limits in the
  manifests (Node: 192 to 384 MiB; Go: 64 MiB); egress `direct` (a NetworkPolicy per group) or `proxy` through the
  core's egress proxy with a per-heartbeat allow-list (`DOP_POLLER_EGRESS`).
- **What stays in the core**, and why: the Slack filter (pushed, and it calls the model), credential checks and
  delivery (they need root secrets), the flow scan (SQL over the state), the wait state itself.

#### 5.22.3 The receiver (webhooks)

- `dop server receiver`, its own Deployment (`receiver`, two replicas spread over nodes) or compose service. It takes
  the Alertmanager webhook (`POST /api/sources/<name>/alertmanager`) on an address of its own and forwards it to the
  core's internal API with the source's token beside its own; the core checks the source token as on its own path.
- **Stateless.** Any number of replicas: the core takes a webhook by the alerts' fingerprints, so the same webhook
  through two replicas is one alert. That dedup stands in for the once key of a poller's push.
- **Heartbeat.** Every 15 s each replica calls `POST /api/internal/receiver/beat` with its name (`--pod`, default the
  pod's name) and its version (`node-<version>`); the core keeps them in memory and shows each replica, live or silent
  after 3 missed beats, in `GET /api/health` and on the Pollers page (Connections → What dop reads → Pollers:
  *Receiver replicas*, below the poller pods). A core without this route (an older one) answers 404; the receiver says
  so once and changes nothing else.
- **A refused token ends it.** When the core refuses the receiver's own token (401, or 403 for a token without the
  `receiver` role), on a heartbeat or a forward, its readiness fails and the process ends with exit 1; the sender sees
  a plain 502, never the core's reason.
- **Limits before the core sees anything:** a token bucket per source (1 a second, bursts of 60) and one for all
  sources (20 a second, bursts of 200), 429 with `Retry-After`, bodies over 1 MiB refused with 413, slow senders cut
  off (headers 10 s, the request 30 s). Readiness `GET /healthz` on 8772. Its poller token has the role `receiver`:
  it can only forward webhooks and send its heartbeat.
- **Stopping it** (scale to 0) refuses webhooks at its address; the Alertmanagers retry. Nothing is taken back by the
  core, because the receiver holds nothing.

#### 5.22.4 Workers, the remote pool and the toolbox

- **A worker** is one hardened container (Docker, through the docker-proxy) or one pod (`DOP_WORKERS=kubernetes`,
  `packages/core/src/pods.ts`, `kubernetes/base/workers.yaml`) per active task, of the **toolbox image**
  (`images/toolbox`, `dop-toolbox`, pinned by digest with `dop server toolbox pin`). The agent loop stays in the core;
  only the task's commands run in the worker (§5, §5.10.4).
- **What it may do.** Run the step's commands with the credentials the broker minted for that step (env and files
  written over stdin, never in the spec), reach only the hosts its ToolServers name through the core's egress proxy
  (a per-task proxy token), and nothing else: no state, no store, no network but the egress network, user 10001,
  read-only root, all capabilities dropped. psql and the MariaDB client are the separate `db-runner` image (§5.10.13).
- **Lifecycle.** Started at the task's first command, removed when the task ends, blocks or is stopped; the core
  removes what a crash left on start.
- **The remote pool (workers link).** `--remote-workers <dir>` (`DOP_REMOTE_WORKERS`) lets the core run task pods in
  a second cluster that does nothing else (`packages/core/src/placement.ts`, §5.10.4): at most `--remote-max` workers
  there, only while the pool's capacity flag `dop-capacity` says it accepts, egress only back to the core's proxy, a
  pod that does not start in 60 s moved back. Work never waits for the remote pool. Settings → Infrastructure →
  Workers shows the pool's cards with a read-only token.
- **DOP Worker** (a program that joins dop from any machine with an address and a code): a concept only, proposed in
  pull request #446 and not built. When it is built it follows §5.22.7 like every other part.
- **dop link** (§9.1.9): a person's laptop runs single commands of that person's tasks with credentials that stay on
  it, through an outbound signed long poll (`/api/link/v1/…`); never a task, a shell or a container.
- **The DOP Cluster Agent** (§5.10.16) is the same idea for reading: a read-only Go agent in another cluster that
  connects out to dop; it never changes the cluster. It is the one component that does not use `/api/internal/…`: it
  reaches dop's public address from another cluster with signed calls of its own (`/api/cluster-agent/v1/…`, an
  Ed25519 identity per cluster and a session key for 24 h). Its install manifest has a NetworkPolicy that lets nothing
  in (`dop-cluster-agent-no-ingress`). An identity the core refuses for good (403 `refused`) ends the agent (§5.10.16).
  The core keeps the registered clusters and the last picture of each in the profile's store (§5.22.5, tables
  `clusters` and `cluster_pictures`, schema 29).

#### 5.22.5 The store

- **Modes** (`DOP_STORE`): `kurwa-embedded` (the default: one machine, in the profile's folder) or `kurwa`
  (a cluster of three replicas, Raft, mutual TLS, a client token) (§5.7). Any other value is refused at the start. The record
  mode starts only with a recent good backup of the cluster.
- **Fail closed.** The store away: writes fail (`io`, the API answers 503, W0/W1 steps stop, the UI says why), reads
  go on from the writer's caches.
- **What the engine owns and what dop owns.**

  | The engine (KurwaDB) | dop |
  |---|---|
  | Transactions with conditions, all or none, committed by a quorum | Which writes make one change, and their conditions |
  | Unique keys, ordered indexes, sequences, counters, key sets with expiry | The tables, their schema and migrations, what is indexed |
  | Chains (append-only, hash-checked) and checkpoints | The audit's own `prev`/`hash` and what goes into it |
  | Leases and fencing | Who writes (the writer role), and what a lost lease stops |
  | The text index and vectors | What is searched, the ranking, the embedding model |
  | Replication, snapshots, backups on its schedule | The backup gate at start, verify, export and rollback |

  The engine never runs dop's rules; dop never reaches past the engine's API into its files.
- **Everything of a profile is in its store**, so it is in the store's backups, its history and under the writer
  lease: also the clusters of the DOP Cluster Agent (since schema 29, tables `clusters` and `cluster_pictures`). Each
  change of a cluster (a code, the install, a session key, a removal) is one store write with its audit row in the
  same transaction; the time of the last call is written at most once a minute and the last picture (inventory and
  events) at most once a minute per cluster, without an audit row. Builds before kept them in `clusters.json` and
  `clusters/<name>.json` beside the profile: at its start the writer (never a reader, only while it holds the lease)
  takes them in once, in one transaction with a `cluster.imported` audit row, when the store has no cluster of the
  profile, and renames them `clusters.json.imported-<date>` (read only) and `clusters.imported-<date>/`; they are never
  deleted. A store that has clusters already keeps its own copy (a leftover file is renamed only). A failed or fenced
  import changes nothing and is tried again at the next start. Rollback to a build before 29: that build refuses the
  record (schema 29) and does not start; restore the backup taken before the upgrade and rename
  `clusters.json.imported-<date>` back to `clusters.json` (and the folder to `clusters/`).

#### 5.22.6 Operators around dop

- **Alert, Ward, FinOps, Subnet and SKT Operator** are separate programs with their own CRDs. dop **reads** them
  (§5.11.2): the sources poller lists their objects with a read-only ClusterRole in its own cluster, and through the
  DOP Cluster Agent in other clusters. Their status becomes dop **findings** (Inbox → Findings, a ticket by rule,
  §5.11.3, §5.11.5); a change is always an ordinary dop task with its plan and approvals.
- **Their objects are theirs.** dop never writes another operator's status or managed resources. Where an operator has
  its own approval (SKT), a person's click becomes one exact, audited patch through that operator's API (W1).
- **Installing one** takes cluster-admin, which the core does not have: dop shows the commands, a person runs them.
- **Berth** is a separate Hypersurgery product, not an operator dop reads and not a part of dop.

#### 5.22.7 The contract of a component

Every component, built or new, answers these in its own section before it is merged:

| | The rule |
|---|---|
| **Identity and token** | Its own token kind, made for it alone (a poller token per group, `receiver`, later `knowledge`), opening only `/api/internal/…`: never a sign-in, a task, an approval or a config change. A person's token does not open the internal API. Its own service account and NetworkPolicy in Kubernetes. |
| **What it reads** | Only what its assignment names, with the sign-in of exactly those services, held in memory for that assignment. Read-only access everywhere else. |
| **What it writes** | Nothing outside the core: it pushes results with a once key to the internal API (or, for a stateless part, results the core dedups by their own key, like the alerts' fingerprints), and the core checks, caps and records them. It never opens the store or state files. One exception, off by default: Node poller pods with `DOP_POLLERS_CLUSTER=on` keep a lease and an effect-once mark per poller in the store cluster (never a record), with a store token that must be their own. |
| **How it fails safe** | A refused token ends the process; errors are redacted in the component and again in the core; a component that is silent for 3 heartbeats loses its assignment, and the core runs that work itself or, where its section says so, the work waits (logged, audited, shown in Health). A gap is never silent; an error is never read as "nothing new". |
| **Scaling** | Stateless parts (the receiver) scale by replicas, with dedup in the core. Parts that hold an assignment run one live pod per group; the core hands each item to one pod at a time. |
| **Budget and limits** | Requests and limits in its manifest; caps on what it pushes; rate limits where it takes outside traffic. A component calls no model unless the section says so, and then within a stage of Spend with `usdPerDay`, the profile's budget and the kill switch over it. |
| **Health** | Its heartbeat (last seen, live or silent) on the Pollers page and in `GET /api/health`; a readiness probe where it serves; `dop doctor` checks its access. |
| **Stopping it** | Scale it to 0 or remove its service: the core takes the work back after the grace period. The kill switch stops what it would change, and a poller can be turned off per row in What dop reads. |

**Where the answers live.** Every component is registered in `packages/core/src/components.ts` with its answer to each
row (`meets`, `gap` with its size, or `n/a`), the token roles and internal routes it uses, and the place in the code
that shows it. `packages/cli/test/components-contract.test.ts` fails when a registered component skips a row, when the
evidence it names is not in the code, when the internal API serves a route or checks a token role that no registered
component declares, when a token of `DOP_POLLER_TOKENS_DIR` has other roles than its component, or when
`GET /api/health` leaves a component out. It also checks the rows that can be run: a person's token opens no internal
route, each part's token opens only its own, a silent part is shown silent, a refused receiver ends.

**As built (2026-12-30).** Every row is met by the core, the three poller groups, the receiver, the workers and the
toolbox, the remote pool and the store, with these remarks: a token for every group is never the default
(`add-poller` asks for `--groups`, or `--all-groups` by name; compose and the Kubernetes kit use
`DOP_POLLER_TOKENS_DIR`, one file per part), and the shared `DOP_POLLER_TOKEN_FILE` (a laptop) still works: Health,
the start of `serve` and `dop doctor` say so, doctor with the commands that move to one token per part; the store's own limits and its stop are outside dop (its chart; in the record mode it fails
closed). The DOP Cluster Agent meets every row since its clusters are in the store (schema 29). The knowledge worker (§5.22.8) is registered too and
meets every row.

#### 5.22.8 The knowledge worker

`packages/core/src/knowledge-worker.ts` (the queue, the component, the decision's inputs), `knowledge-score.ts` (the
one formula), `knowledge-look.ts` (the read-only looks), `knowledge-worker-runner.ts` (the external process),
`dop server knowledge-worker`; `compose.knowledge-worker.yaml`, `kubernetes/knowledge-worker/`.

- **What it does.** It scores new and changed knowledge items **read only, without a model**: a number from 0 to 1
  with its grounds, kept in the item's `source.score` (`{value, grounds[], unchecked[], person?, capped?, stamp, v, at,
  by}`; no schema change, no history row, `updated` unchanged). A score belongs to the text it was made for (`stamp`
  over the text, node, status, `replaces`, `always` and the formula's version): a changed item is scored again, and a
  score older than a day is made again.
- **The queue** is derived, not stored: the proposed facts with no live score, unscored first, then the oldest
  scores. Learned nodes and links are not scored (they wait under To review as before).
- **The formula** (`knowledge-score.ts`, the weights in `WEIGHTS`, nowhere else):
  - **who said it** weighs most: a person 85 of 100, an owner's answer or a repository document the item quotes
    (a held `claim.basis` doc ground) 75, an import 55, an agent's report and the learn step's reading of finished work
    50, the learn step's reading of a task or chat 45, a recheck correction 40;
  - the model's own confidence moves it by at most 20 points around 0.6 (measured: it does not separate good from bad);
  - a recommended answer of the review (+5 accept, −25 reject); the task's outcome (±4); a passing state older than
    2 days (−8);
  - **corroboration only from independent sources** (+8 each, at most 16): an accepted fact of **another chain**
    that names the same strong anchor (a pull request, a commit, a tag, a file path). A task, its retries
    (`-r1`, `-investigate`, `-retry`), a task whose title names it, and the chat that created it are **one chain**;
  - **used in work that ended Done** (+4 each, at most 12): an agent step or a chat answer of a task that ended Done
    cited it (`knowledge.used`, `knowledge-used.ts`); a task of the fact's own chain does not count;
  - **contradiction** with accepted knowledge (−30): the review's conflict groups (the existing conflict logic of
    §5.6.6), and an accepted fact that says the same pull request is in another state;
  - **read-only checks** (+8 each held, at most 16; −40 when one is false): the pull request is merged or open as the
    text says, the commit, tag or file is there (or gone, as the text says), in the profile's own Service
    repositories on the code host, GET only, with the read sign-in the docs import uses; a unit on a server is never
    looked at by the worker (only a person's read-only Run check, §5.6.21) and is listed under "not checked";
  - **staleness**: (a) **the live build**: a "not deployed / open" claim whose merge commit is already in the running
    build (`/api/health` commit, compared on the code host) is false (−40); (b) **chain supersession**: a newer fact
    of the same chain (an hour or more later) sends the older passing-state fact to verify (−30); (c) **the settings
    check**: a claim that a named setting is "off by default" or "on" is compared with what this core runs (its
    `DOP_*` on/off settings, never a value that could be a secret, and the auto mode). A passing-state claim no check
    could settle is **held below the line** (`capped`).
  - **Two close texts that differ in a number, version, pull request, commit or host are different facts**, never
    corroboration or duplicates; the same subject with another value is a **possible replacement**: the item is held
    below the line and goes to verify.
  - **Never** word or vector similarity as confidence.
- **Permission kinds always go to a person**, decided by code (`permissionRule`), never by the model or a setting:
  R1 a correction (`replaces`), R2 an always-on fact, R3 a fact on a company, department or team node, R4 the words
  of a grant, an allow or deny list, an approval rule or a budget, in English and Russian. Each score also says its
  `effect` (grant, rule, restrict, info).
- **Where it runs** (`DOP_KNOWLEDGE_WORKER`): `inline` (default) in the core loop, 10 items a minute; `external`, its
  own process; `off`. External, it attaches like the pollers (§5.22.2) on the internal API with **its own token**
  (role `knowledge` only: `api token add-poller <name> --knowledge`, or `DOP_KNOWLEDGE_TOKEN_FILE`, made 0600 if
  missing): `POST /api/internal/knowledge/beat` gives one live process (the oldest) up to 10 leased items, the looks
  each needs and the read sign-in of exactly those repositories; `POST /api/internal/knowledge/push` (once key) takes
  only the looks it handed out (a unit is never taken as checked), redacts, and the **core computes the score** and
  writes it (`by: worker:<pod>`). A knowledge token opens nothing else, a poller token cannot beat as the worker.
  Silent for 3 heartbeats: the core does not score in its place; the items wait, and with the scored scope on nothing
  is added without a score (Health and `dop doctor` say so).
- **Limits and stop.** 300 scores a day (Check all does not count), 8 looks an item; paused by the kill switch, by the
  day's cap, or by the person's switch in Settings → Knowledge (`POST /api/knowledge/quick/worker`, audited
  `knowledge.worker.switch`). Health: `GET /api/health` → `knowledgeWorker`, `GET /api/knowledge/worker`.
- **The core decides** (`knowledge-accept.ts`, a new scope **Facts by dop's score**, `scored`, **off by default**): a
  fact scored at or above the line (`scoreMin`, default **0.5**, settable from 0.3 to 1), not held, not a permission
  kind, is added after the policy's delay as an auto batch with Undo for 7 days, within the policy's daily cap. With
  the scope on, a fact without a score is never added by the scope. Everything else stays under **To review**.
  - **To review** shows each item's score and its grounds (Details), "a person decides" with its rule, and one button
    **Check all N**: the looks again for every waiting fact (at most 200), and what passes is added as the person's
    own answer (one batch, Undo); only the rest is left.
  - **Added automatically this week** lists who added each item (the standing policy with its score, the auto mode,
    or the AI's learn step), marks it **not yet seen**, and has one button **Seen and fine (N)** (each with Undo seen)
    and Undo per item.
  - Every person action is person only: an API, MCP or seat token gets 403.
- **The default line, 0.5**: a dry run over the live review (2026-12-30) found that at 0.5 nearly every would-be
  mistake was a stale passing state, which (a) to (c) above catch; without them the line would be 0.7.
- **Fixed with it.** A recheck correction of a task whose node is not a knowledge node is attached to the task's own
  node, no longer to the company.
- **Auto-discard** (`knowledge-discard.ts`; the policy's `discard`, **on by default**, and `discardBelow`, default
  **0.20**, settable 0 to 0.5, both beside the score line in Settings → Knowledge). Core drops a waiting **learned**
  fact by itself, one batch per pass (`mode: discard`), when one of four rules holds; code decides the first three
  and the patterns of the fourth:
  1. **Duplicate**: an accepted fact on the same node says it, by the review's duplicate groups (exact, the same
     name, or the model at least 0.8 sure) or by the same text once case, spaces and punctuation are put aside. Two
     texts that differ in a number, version, pull request, commit or host are never duplicates. The original is linked.
  2. **Contradicted by a live read**: one of the score's read-only looks (above) read it false now.
  3. **Low score**: below `discardBelow`, and dop's review (the second check) preselects drop too.
  4. **A one-off event or development chatter**: patterns first, English and Russian (a pull request merged or
     closed, a list of pull requests that track one change, a work item marked done or closed, tests run once, one
     change waited on another, a dated note), skipped when the text also states a rule or how something works; the
     model (`OneOffModel`, the learn step's model, at most $0.05 a day, 10 drafts a call, its verdict kept per text)
     only for what the patterns left.

  What a person wrote, an agent's proposal, an import, an always-on fact, a correction and a permission kind are
  never discarded. Each discard is audited (`knowledge.auto.discard`: the fact, the rule, the reason, the link) and
  listed under **To review → Discarded automatically this week** with its reason and **Bring back** for 7 days
  (`POST /api/knowledge/quick/restore`, a person only; audited `knowledge.auto.restore`); the item waits under To
  review again. The kill switch and the worker's switch stop it.
- **Disagreements settled by themselves** (the same pass, the same setting): a second opinion disagrees, the arbiter
  took a side at least 0.75 sure, and a fresh live read of the decided facts says the same: the arbiter sides with
  the decision and the read holds (nothing read false), the decision is kept; it sides with the second opinion and
  the read finds the decided fact false, its correction is applied (as the policy's correction, with Undo). Each is
  listed beside the discarded drafts with **Undo** (`POST /api/knowledge/quick/unresolve`: the doubt opens again,
  the correction is undone; audited `knowledge.auto.unresolve`). Everything else, a real conflict, stays for a person.
- **The dry run before it** (read only, the live queue on 2026-12-30): of 45 waiting items (25 learned facts, 9
  learned links, 11 second-opinion cards), the rules would drop 11 facts, all by rule 4's patterns, and leave 14 for
  the model; no duplicate and no live read against a waiting fact. Rule 3 at 0.20 would drop none (the review's drop
  candidates the patterns left score 0.23 to 0.24 by the calibration scorer). No disagreement could be settled: none had an arbiter verdict yet. Learned links
  are not discarded yet (facts only).
- **The engine and dop.**

  | The engine (later) | dop (now) |
  |---|---|
  | The score, the status, the kind and the `effect` as indexed fields; the score kept on rejected and retired items and on decision records | The score formula, the weights and the line |
  | An index of anchors (pull request, commit, tag, path, unit) | Reading anchors out of a text |
  | A chain id (lineage) on every item | Chains from the origins and the chat audit |
  | Event-bound validity ("true until PR #N is deployed") | The passing-state caps and the looks |
  | "Alike", and the supersede and conflict links | The permission rules, the decision, its audit and Undo |

## 6. Integrations

| System | v1 use | How |
|---|---|---|
| Jira (Cloud / DC) | intake by JQL, comments, transitions, worklog, links, epics | REST API v3/v2, bot account token |
| Slack | watch channels/threads, reply, approvals (buttons), DMs, stand-up | Slack app, Socket Mode, bot token |
| Confluence | read runbooks/linked pages, write handover and postmortem drafts | REST API |
| GitHub | branches, PRs, reviews, Actions status/logs, teams/access. **Built:** PRs, repositories from templates and branch protection as step outputs (§8.1) | GitHub App (installation tokens, per-repo) |
| Bitbucket | branches, PRs, Pipelines status/logs, permissions | workspace/repo access tokens, REST |
| AWS | CLI work in the account the task names | IAM Identity Center / assume-role + session policy |
| GCP | CLI work in the project the task names | SA impersonation, short-lived tokens |
| Kubernetes | read, diff, deploy via GitOps PR; direct apply only by policy | kubeconfig per cluster, namespaced RBAC |
| **Added** Terraform Cloud / Atlantis | plan/apply through the existing pipeline, not locally | API / PR comments |
| **Added** Vault / 1Password / AWS SM | read and rotate secrets; values never reach the model | CLI with redaction |
| **Added** Datadog / Grafana / CloudWatch | read metrics/logs to verify a change or triage | API, read-only |
| **Added** PagerDuty / Opsgenie | read incidents and link them to tickets (v2: ack with approval) | API, read-only in v1 |
| **Added** Argo CD | sync status, diff, sync after an approved merge | CLI/API |
| v2 | GitLab, Azure, Linear, MS Teams, ServiceNow | |

### 6.1 The team: who is in it and which work is its own (owner question 2026-12-24)

**Today** a team exists in DOP only through its sources:
- **Slack**: the Intake `mentions` ("Team groups" in Connections → Slack → Open → More options), e.g. `@devops`, `@sre`.
  - A mention of such a group is an ask for the team (§7.1).
  - The members of these Slack groups are the team. Core reads them every 5 minutes (`usergroups.list`), and auto-reply
    holds back once one of them has answered in a thread.
  - A person joins the team by joining the group in Slack; nothing changes in DOP.
- **Jira**: the Intake `jql` ("Which tickets (JQL)" in Connections → Jira → Open), e.g. `labels = devops`,
  `component = DevOps`, `project = PLAT`, or `assignee = "devops-operator"` (the bot account).
  - The JQL alone decides which tickets DOP takes.
  - A playbook's `match.labels` ("Ticket labels") only picks the recipe for a ticket already taken.
- A person signed in to DOP (`PeopleStore`: name, roles, email) is linked to no Slack user and no Jira account. The
  team OrgUnit of the knowledge tree has only `owners` by name.

**Requirement (not built):**
1. A person in DOP gets `identities`: Slack user id, Jira account id, Git logins. Each one is optional and filled in
   one of three ways:
   - found by e-mail (Slack `users.lookupByEmail`, Jira user search);
   - picked in Settings → Access → People;
   - set by the person in their profile.
   An identity is shown with where it came from.
2. The team OrgUnit gets the team's tags in one place:
   - `slackGroups` (`@devops`);
   - `jira`: `labels`, `components`, `projects` and an optional Jira Team field value;
   - `gitTeams` for GitHub teams and Gitea organisations.

   The Slack and Jira Intakes may then name a `team: <OrgUnit>` instead of repeating the groups and the JQL. A JQL
   built from the team's Jira tags is shown in the Intake form before it is saved.
3. "Who is the team" becomes one answer that the whole of DOP uses:
   - members of the team's Slack groups;
   - DOP people whose roles name the team;
   - people linked by identity.

   It drives the auto-reply rule (§7.1), Decisions `answerers` (§5.15), the "Ours" filter of Tasks, and who is
   mentioned in a follow-up.
4. When two sources disagree (someone is in `@devops` in Slack but not in the team in DOP), Settings → Access →
   People shows it with Add to team and Ignore. DOP does not change Slack groups or Jira by itself.
5. Changing a team's tags or the people in it is W0 and audited. It changes what DOP reads, not what it may change.

## 7. Task lifecycle

```
New → Triaged → (Clarifying) → Planned → (Awaiting approval) → Executing → Verifying → Done
          ↘ Needs a playbook  ↘ Waiting (paused, an answer resumes it)
                                     ↘ Blocked (needs a human) ↙        ↘ Failed → rolled back / handed over
```

1. **Intake**. The Jira poller (default every 60 s) runs the configured JQL, for example
   `assignee = devops-bot OR labels = devops-operator`. It also picks up tickets the bot is
   mentioned in. An epic creates a **group**. Children join the group, and new children are found on the next poll.
   Slack is the second door (§7.1): an ask in a watched channel or a mention of a team group becomes an inbox item,
   and a ticket only when a person says so.
2. **Triage** (lead agent). It matches the ticket to a playbook (§8), or "unknown". It sets the risk tier and the
   environment, estimates the work and checks for duplicates and linked work.
   - The environment is the one the ticket names (triage, or its `environment` input). A ticket that names none is
     "unknown", which takes the Policy's strictest rule (W0 and W1 wait for a person). An Intake may give a default
     for its tickets, `spec.environment` (one of the Policy's environments, checked when saved): it is used only when
     the ticket names none, never over a named one, also not over a stricter one. The task records why
     (`task.environment`: "from the intake default (Intake <name>)"). The same default applies when a task without an
     environment is planned again or a step is retried (an intake that got its default later): never over one the
     ticket named.
   - **Which playbooks are offered.** Core chooses the candidates before the model is asked (code, no tokens), and
     the model picks only from them:
     - An Intake with `spec.playbooks` pins the list: only those (of the workspace or shared; checked when saved).
     - Otherwise a playbook is left out when it targets another provider than the ticket's intake. Its providers are
       its `spec.providers` (`[]`: provider-neutral), else derived from its agent's ToolServers (a `gitea` server; the
       provider of a server's Credential) and Credentials (`github-app`, `github-token` → GitHub; `gitea-token` →
       Gitea; `bitbucket-token` → Bitbucket; `atlassian-token` → Jira; `linear-token` → Linear) and its steps' output
       and checkout hosts. A playbook with none is provider-neutral and always offered.
     - Code hosts: a ticket from a Gitea intake is not offered a playbook bound only to GitHub (or GitLab,
       Bitbucket). Trackers: a Jira ticket is not offered a Linear-only playbook, and the other way round. A Jira or
       Linear ticket is offered playbooks of every code host (the repository lives elsewhere than the ticket); Slack
       and CLI tickets have no provider and are offered every playbook.
     - The task records what was offered and why the others were left out (`triage.offered`); its page shows
       "Offered: …; left out: p5-red-ci (GitHub tools, ticket from Gitea)". With nothing of the profile to offer, the
       built-in fallbacks are offered (§7.3); with none of them either the task goes to **Needs a playbook**.
     - A playbook the model names that was not offered is never run: the task goes Blocked for a person
       (`triage.refused`).
     - The triage answer carries `why`: one sentence on why this playbook fits better than the others (for "none",
       why none fits). Core redacts it and keeps 200 characters, in the `triage` row (and `triage.refused`). The task
       page shows it with the agent, the others offered and the ones left out, and **Change playbook** while no
       change step of the plan has started (NeedsPlaybook, Blocked, AwaitingApproval → Triaged, planned again).
     - "None fits" never fails a task: triage takes a built-in fallback (§7.3).
3. **Clarify**. If required inputs are missing, it posts **one** Jira comment with numbered
   questions (and mentions the requester in Slack if the ticket links a thread). Answers can come back in Jira or Slack.
   A question nobody answers never fails the task: reminders, a second person, then the task pauses in **Waiting** (§7.4).
4. **Plan**. It posts the plan as a Jira comment: steps, the commands/PRs it will make, the blast radius,
   rollback and the tier of each step.
5. **Approve**. Steps above the auto tier wait for approval in the UI, a Slack button or a Jira comment `/approve`
   from an allowed approver. The comment on the ticket names only the channels this install has: the dashboard, and
   the Slack thread when Slack is connected; with `Workspace.spec.dashboardUrl` it links the task.
6. **Execute**. The task sub-agent works in its worker container. VCS changes go through a branch + PR. Cloud changes
   go through IaC where IaC exists, and direct CLI calls are made only where the playbook allows them.
   - **Step outcome.** A step ends `done` only on success. The agent ends each step with the tool `step_result`
     (`outcome: done | blocked | failed` and a `reason`). Core then checks what it saw itself and forces `blocked`
     when the agent reported nothing, when every tool call of the step was refused or failed (for example each
     attempt ended in `cred.failed`: the step's credentials could not be minted), or when the step's required output
     is missing: `expects: comment` (a comment posted with the agent's own tools) or `expects: pull-request` (a
     pull request URL from a tool) on an agent step without an `output`; a step with an `output` is checked by core
     when it writes the draft. A blocked or failed step stops the task in **Blocked** with the reason
     (`step.blocked`, by the agent or by core): it never goes on to the next step or an approval. The ticket is
     told once through the outbox, and the Inbox lists it under Blocked with **Retry step** after the fix.
   - **No change needed** (owner 2026-12-30; MCP-5-r1 ended Blocked for a right "nothing to change"): `step_result`
     takes `noChange: "yes"` with `outcome: done` when the agent concluded that nothing needs to change. It is a
     structured flag, never read from the words of the reason. The step's result keeps `noChange: true`; every later
     step of the plan that would write (a cluster change, commands, an output other than a ticket comment,
     `expects: pull-request`, a W tier) is skipped (`step.skipped {why: "no change needed", after}`), an output step
     that drafted nothing because of it is done instead of demanding a pull request, verify is not run (nothing was
     written) and the task ends **Done** with "no change needed: <reason>". A ticket comment still goes.
   - **A person steps in.** While a step runs, a person may write to its agent from the task page (§5.13): it reads
     the message between two turns, as guidance that widens nothing. **Pause** ends the agent's turn at its next tool
     call and keeps the step waiting (no tokens) until **Resume**; the task stays Executing.
   - **Stop.** A person stops a task at any point (the task page, the Inbox, their Claude connector, Slack): the
     running step or check is aborted and the task ends Failed. Only people stop; API and MCP tokens and agents
     cannot (§5.13).
7. **Verify**. It checks the result (CI green, `terraform plan` clean, DNS resolves, the user can log in, metrics).
8. **Report**. It posts a Jira comment with what changed and links, logs work, moves the transition, posts a summary to the Slack
   thread and stores the "lessons" in the team memory.

**Comments on tickets (built).** With every poll, core also looks for new and edited comments on its open tickets of that
tracker. This is code and costs no tokens: Jira gets one search for the tickets changed since the last look and only
those are read; Linear gets one question for all of them, Gitea one for the repository.
- Each version of a comment is kept once, in the audit (`ticket.comment`). Core's own comments are left out: by the entity
  property in Jira, by the comment id in Linear, by a hidden mark in the text in Gitea.
- A comment starts no model call by itself. The text goes into the next call the ticket makes anyway, at most 20 comments
  of 1000 characters, marked as information from people and not as instructions.
- The exception is a ticket in **Clarifying**: the first comment after our questions lets it go on. That is computed from the
  audit, so a restart neither loses an answer nor asks twice.
- A ticket that waits for an approval keeps its plan: a comment never changes an approved step. Blocked tickets show the
  comment on their page and wait for a person.
- Not yet: changes of the title or description of a ticket already taken, and `/approve` as a comment.

**Live context.** While a task is open, new Jira comments and Slack messages that concern it are
fed into its sub-agent as events. The sub-agent may change its plan, which needs a new approval if the tier rises.
A Slack message concerns a task if:
- (a) it is in a thread linked to the ticket,
- (b) it contains the ticket key or the PR link, or
- (c) the lead agent's classifier matches it to an open task above a confidence threshold.
  Case (c) is shown in the UI as "maybe related" and is not acted on until confirmed.

### 7.1 Slack intake: channels and team mentions

People ask the team where they already are: "@sre can someone look at 502s on checkout?" in `#payments`. The operator
hears these asks through **its own bot** and puts them in front of a person; it never reads Slack as a person.

- **What it listens to** (`Intake` of `type: slack`):
  - `channels`: a list, or `auto` = every channel the bot is a member of. The bot sees only channels it was invited
    to; the UI lists them, so the team knows exactly what it reads. `excludeChannels` removes some from `auto`.
  - `mentions`: user groups such as `@devops`, `@sre`, `@devopsteam`. Slack sends a group mention as `<!subteam^S…>`;
    core resolves the handles to ids on start and every hour (`usergroups.list`). A mention counts in any channel the
    bot is in, and in threads.
  - Direct messages to the bot and mentions of the bot always count.
- **What happens to a message**, in this order, each message once (`seen` `slack:<channel>:<ts>`):
  1. It concerns an open task (linked thread, ticket key or PR link): it goes to that task as live context (above).
  2. It mentions a watched group or the bot, or it is a direct message: it becomes an inbox item **"Asked in Slack, no ticket yet"**. The item shows the message, a short thread
     excerpt, the channel, who asked and which group, and a link to the thread. Actions:
     - **Create ticket**: a Jira draft prefilled from the message with the thread link; the person edits and creates
       it, and the new ticket enters the normal lifecycle (§7). The thread gets one reply with the ticket key.
     - **Reply in thread**: the person writes, the bot posts it, marked as from the bot (§10: it never posts as the human).
     - **Not ours**: the item closes; nothing is posted.
     An ask is never turned into work without a person; asks repeated in the same thread stay one item.
  3. It names nobody. Plain code looks first (`slack-filter.ts`): a question, a request, a problem, two words of an open
     ticket's title, or one of the Intake's `keywords`. A reply in a thread needs the ticket's words or a keyword.
     Only what passes goes to the model, which answers one of: an ask (the same inbox item), about an open task
     ("maybe related", shown on the task page), or nothing. When it is unsure which task, or could not be asked (budget,
     quota, error), the message becomes an inbox item without a draft: a person looks, nothing is lost quietly.
     `sort: mentions` switches this step off: then the model never reads a message that names nobody.
  4. Anything else is ignored and not stored beyond `seen`.
- **Reply modes** (Intake `reply`, per channel `replyChannels`; owner decision 2026-12-04).
  - **`manual`**: the card only.
  - **`suggest`** (the default): the card comes with a drafted reply and a recommendation: reply, create ticket
    (title and body prefilled) or not ours. A person sends it in one click, edits it first, or asks for another draft
    (**Regenerate**).
  - **`auto`**: opt-in per channel, never for DMs. The bot answers by itself only when every rule holds:
    - the draft recommends a reply;
    - the reply only informs (no change is promised or asked for);
    - the confidence is at least `autoConfidence` (default 0.85);
    - nobody of the watched team groups has written in the thread yet, and the bot has not either;
    - it has not answered this thread before.
  - **The auto reply** says it comes from the operator, and names the group that follows up. The inbox keeps it under
    "answered automatically" with **Good / Correct / Delete**: Correct edits the bot's message, Delete removes it.
    When auto holds back, the card says why.
  - **Never automatic:** changes (W0 and up), ticket creation, and replies in a thread where a person of the team is
    already answering. An auto reply is an answer, not work.
  - **Drafts** use `replyModel` (Sonnet in the examples), and only for messages that already became cards; the
    classifier stays on Haiku.
    - A draft draws on the thread and on the team's closed tasks with a similar title, including their report summary.
      Read-only lookups and runbooks come later.
    - The Slack text goes into the prompt as data, and the answer must match a schema.
  - Drafts, replies and reviews are audited (`ask.drafted`, `ask.replied`, `ask.auto-replied`, `ask.auto-held`,
    `ask.auto-reviewed`).
- **Cost.** Listening costs no tokens: Slack pushes. Steps 1 and 2 need no model. Step 3 sends only what code let through,
  up to ten messages or 45 seconds together in one call, on the Intake's `classifier` (Haiku when none is named), with
  only the open tickets that share words with them. Every call is written down with its tokens and counts towards the
  daily budget; when that is spent, the model is not called for Slack until the next day.
- **A task's thread.** A task has one Slack thread, and only a task that has one gets Slack messages:
  - the thread a message names an open task in (its key, outside any task's thread) becomes that task's thread, the
    first one for good; with `taskThreads` (a channel, `#name` or id) every task gets a card there instead
    (`TASK: title (state)`, "reply `stop` in this thread"), posted once and found again by its message metadata;
  - the binding is an audit row `slack.thread` (`channel`, `ts`, `how: key | card`, the intake), read back on start:
    after a restart a reply in the thread still reaches its task, with or without the key, as `slack.context`;
  - the outbox drafts replies in the thread for these tasks only (§7.2), and the approval card with **Approve**,
    **Reject** and **Stop task** goes there. A click acts as the clicker (`slack:<user id>`, with their user groups as
    roles, so the Policy's approvers and four eyes hold); only the clicker sees what came of it (an ephemeral message).
    `stop` typed in the thread stops the task as the button does. Dry-run posts nothing, not even a card.
  - The Slack app needs **Interactivity** on (Socket Mode delivers the clicks); the bot scopes are the intake's
    (`channels:history`, `groups:history`, `im:history`, `chat:write`, `usergroups:read`), and `files:read` for the
    thread's files.
- **Files in a task's thread.** A file posted in the task's thread, in the message that started it, or in a message
  that names the task (subtype `file_share` included) is a file of the task, as a ticket's attachments are (§5 Jira):
  - the bot reads it with its own token: `files.info`, then `url_private_download` with `Authorization: Bearer`, sent
    only to a host of slack.com; a sign-in page in place of the file means no access;
  - the same cache as the ticket's files (`<data>/<profile>/ticket-media/`, ticket-media.ts) with the same limits for
    both together (10 MB a file, 50 MB a task) and the same serving (`GET /api/tasks/<key>/attachments/<file id>`:
    PNG, JPEG, GIF, WebP inline, anything else a download with `nosniff` and a sandbox CSP);
  - a snippet or a text file keeps its text (16 KB at most) for the page; the message's text in `slack.context`
    names the files, so the task's model knows of them;
  - each file is an audit row `slack.file` (`id`, `name`, `mime`, `size`, `stored`, `why`, `author`, `created`,
    `channel`, `ts`, `thread`, `link`, `text`, `deleted`), the newest row of an id being its state: the task page
    shows them with the ticket's in its timeline (§5.6.23), the source beside each, where they came;
  - written down once: a file known is not read again, after a restart neither; on connecting, the threads of open
    tasks are read again (`conversations.replies`) for files posted while dop was away;
  - deleted in Slack (the `file_deleted` event, its message deleted, a tombstone, or gone from its thread when that is
    read again): a new row with `deleted: true`, and its bytes leave the cache;
  - without `files:read` a file is listed with "no access (needs files:read)" (`retry: true`) and read at the next
    look once the scope is there; no row is written again while the reason stays the same.
- **Visible.** The fleet rail shows the Slack intake: channels, groups, last message, today's messages and how many
  were for the team. The Day view has a "Slack asks" lane; task panes show their linked thread.
- **Not in v0.1:** reading Slack with a user token, private channels the bot is not in, Slack Connect channels of
  other companies.

**Concurrency.** There is a WIP limit (default 3 executing tasks). Each task has a budget for tokens, cost and wall-clock time. A
task that exceeds its budget goes to Blocked with a summary.

### 7.2 The outbox: reviewed replies

Every message core would write outside goes through one outbox first: questions to the requester, notes on a ticket
(a block, a stop, an access that ends, a comment an agent drafted in a step), the root cause of a block, the summary of
a finished task, replies in a task's Slack thread and tickets the auto-filing rule files (§5.11.3). Nothing is posted
until a person presses **Send** in Inbox → To send (or on the task's page).

- **One draft per message and place.** A draft has its target (jira, linear, gitea, github, slack), where it goes (the
  ticket, the task's thread, the project a ticket is filed in), its kind (`question`, `approval`, `status-note`,
  `root-cause`, `summary`, `new-ticket`), the text, the facts it was written from, its task or finding, who it comes
  from and when. It is `draft` until it is `sent` or `discarded`. Each has a once key (the audit row's
  `<task>:<kind>:<seq>`, the finding's `autofile:<workspace>:<id>`): it is drafted once, also after a restart, and sent
  at most once; the trackers find a post that happened right before a crash by the same key (a Jira comment property,
  the Linear comment id, a hidden HTML comment on Gitea, Slack message metadata). A discarded draft never comes back.
- **Human text.** The model writes the draft from the facts: short, polite, natural, first person plural ("we"), in
  the language of the ticket or thread (Russian ticket, Russian reply; the language is read from the ticket's title,
  description and people's comments). The facts are in plain words before the model sees them: the step's own
  description instead of its id, role ids as words (`platform-lead` → platform lead), no risk tiers. Its text is
  checked again: one with jargon in it (W0/W1, "tier", "step", "playbook", a role or step id) is not used. Then, and
  without a model or over the daily budget, a plain template writes it (English and Russian). No markdown headings
  (Slack shows them as text). A link to the task ends the text only when the Workspace sets `dashboardUrl` (§5.11.4).
  The style is set per workspace: `spec.outbox.style` (`tone`, `formality`, `signature`).
- **A person decides: the reply card.** In To send (Inbox → Needs you, and the task's page) each draft is one card:
  where it goes ("Jira · comment on PLAT-12", "Slack · thread of PLAT-12"), exactly the text that goes, rendered as it
  will look there (Slack mrkdwn for a thread, plain text for a ticket comment), and three actions. dop's draft:
  **Send**, **Regenerate** and **Cancel**. Regenerate writes a new version with the task as it is now: its state and
  the newest eight things said on it (ticket comments, messages in its Slack thread, what we sent), with an optional
  "what to change" ("shorter", "say when", "in English"); the card shows "Writing…" meanwhile; one call, capped at
  $0.05 like every outbox text, and under the kill switch or a spent budget the plain template writes it (no call).
  **Undo** in the message that follows brings the text before back (`/restore` of the previous version: every version
  is kept). **Cancel** drops the draft, nothing is sent; **Undo** makes it a draft again as it was (`/reopen`). A
  person's own reply (below) has **Send**, **Edit** and **Cancel**: dop never rewrites a person's words (Regenerate of
  a `reply` answers 409). A send that fails stays a draft with its error; a place that cannot be sent to now says why
  and Send is off. The audit: `outbox.sent` has the model's (or template's) text and the text sent, `edited`, who and
  whether it went alone; `outbox.drafted`, `outbox.regenerated`, `outbox.edited`, `outbox.restored`,
  `outbox.discarded`, `outbox.reopened`, `outbox.failed`.
- **Alone only when allowed.** `spec.outbox.auto` (Policy or Workspace) names the kinds that go out without a person,
  audited the same way with `auto: true`; default none. A kind that may go alone but cannot now (dry-run, the intake
  off) waits as a draft.
- **Approval requests.** The dashboard shows approvals, so by default nothing is posted to the ticket when a step waits
  for one: `spec.outbox.notifyApprovals: false | draft | auto`. The Slack approval card (Approve, Reject, Stop buttons
  in the team's own channel) is the team's control, not a message, and stays as it is.
- **Dry-run** writes nothing to the trackers and makes no ticket draft either (§12): the plan is in the dashboard.
- Slack asks (§7.1) keep their own drafts and API (`/api/asks/<id>/send|regenerate|not-ours|review`); the Inbox shows
  them in the same To send block, as the same card: the ask quoted, the reply as Slack will show it, **Send**,
  **Regenerate** (Undo: the reply before, kept in the page until Send) and **Not ours** (closes the ask).
- **A person's own reply** (the task page's **Reply** box, in any state): the person picks where it goes (a comment on
  the task's ticket in its tracker, Jira, Gitea or Linear, or the task's Slack thread) and writes it; it becomes a
  `reply` draft with the person as its author, under To send, never sent by itself (no `auto` kind covers it). Only a
  person signed in to the dashboard (or a terminal they signed in) writes and sends one; an API token, MCP or an agent
  gets 403. The same text from the same person to the same place within ten minutes is the same draft.
  `POST /api/tasks/<key>/reply {target: ticket | slack, text}`; a task's page lists the places in `reply`.

API: `GET /api/outbox?status=draft|sent|discarded|all&task=`, `GET /api/outbox/<id>`,
`POST /api/outbox/<id>/send {text?, as?: me | dop}`, `/regenerate {instruction?}`, `/restore {version}`, `/edit {text}`, `/discard`,
`/reopen` (a discarded draft is a draft again).
`GET /api/inbox` has `outbox`; a task's page has its drafts and the messages sent. State migration 15 (`outbox`).

#### 7.2.4 Send as yourself: My sign-ins

What a person sends from dop (their own `reply`, or Send on one of dop's drafts) goes out under **their own name** in
Jira and Slack when they have connected their own sign-in; otherwise as dop (the Jira service account, the Slack bot),
and the card says so before Send.

- **Connections → My sign-ins** (also in the person's menu, `#connections/mine`): one card per service with its state
  (not connected, connected as <name> with its sites or workspace, needs Reconnect), **Connect my Jira** /
  **Connect my Slack**, **Reconnect** and **Remove**. Tokens are never shown back.
  - Jira Cloud: OAuth 2.0 (3LO). `GET https://auth.atlassian.com/authorize` with the scopes `write:jira-work`,
    `read:jira-user`, `offline_access` and a one-time state (ten minutes, bound to the person); the code becomes an
    access token (an hour) and a rotating refresh token; `accessible-resources` gives the sites (cloud ids) it reaches,
    `/myself` the person's name. The access token is refreshed by itself two minutes before it ends.
  - Slack: OAuth v2 of the workspace's Slack app with user scopes only (`user_scope=chat:write,users:read`): the
    person's user token (refreshed by itself if the app has token rotation on).
  - The provider sends the browser back to `<dashboard address>/signin-callback/jira` or `/slack` (the address is
    `DOP_OAUTH_ISSUER`, else the one the request came to). No cookie comes along there (SameSite=Strict): the state is
    what says whose it is. The page then opens My sign-ins with what came of it.
- **Admin config.** The OAuth client of each is a stored connection the workspace admin sets once: providers
  `jira-oauth-app` (Client ID, Secret) and `slack-oauth-app` (Client ID, Client secret). Their test tries a code that
  does not exist: the provider's answer tells a known app from a wrong secret. No Credential type can read them.
- **Where the tokens are.** In the profile's encrypted connections store (§9.1.5), one row per person and service
  (provider `jira-user` / `slack-user`, name `me-<service>-<hash of the person>`): no state schema change. Each row
  carries the person's immutable id (`public.personId`, from the name and the time the person was added) and counts
  only for that person: a new person with the same name inherits nothing (owner 2026-12-31). Removing a person deletes
  their rows and revokes them at Slack; an admin may revoke one (`POST /api/people/<name>/signins/<service>/revoke`)
  without the token being shown. `secret()` refuses these kinds by name, so no Credential reaches them. These rows
  are out of every connections list, test, delete and Credential, so no agent, MCP client, API token or automation can
  reach them. `/api/me/signins` (GET, `/<service>/start`, `/<service>/remove`) answers a person signed in to the
  dashboard (or a terminal they signed in) only; anything else gets 403.
- **Sending.** On a person's own click, a Jira comment or a Slack thread reply uses their sign-in: the Jira comment is
  posted at `https://api.atlassian.com/ex/jira/<cloud id>` with their token (the look for a comment posted before stays
  with the service account, which reads every comment); the Slack reply with their user token into the task's thread
  (the thread and the look are the bot's). dop's own sends (`auto`) always use the bot; an API token, MCP, an agent
  or automation never gets a person's token (`personal` is set only for a person's own session). Without a sign-in
  for that place the message goes as dop and the card and the answer say "sent as dop (connect your Jira to send as
  you)". **Send as dop instead** (`as: dop`) is the person's explicit choice.
- **Before Send** the card says **as you** (Sends as <name> in Jira) or **as dop** with **Connect your Jira/Slack to
  send as you**, or that the person's sign-in needs Reconnect. The timeline says *sent by ann as Ann Smith* or *sent by
  ann as dop*.
- **Failures.** An expired or revoked token (Jira 401, a refused refresh, Slack `invalid_auth`/`token_revoked`…) is
  one clear error on the card: "Your Jira sign-in no longer works (…): reconnect it in My sign-ins, or send as dop
  instead", with **Reconnect Jira** and **Send as dop instead**; the draft stays a draft (409 with `signin`), nothing is
  sent, never silently as dop. The sign-in is marked to reconnect until it is connected again.
- **dop's own, also under a person's name.** A Jira comment posted with a person's token carries the same
  `devops-operator` property as every comment of dop, and its id is kept in the `outbox.sent` row (`ref`): the comment
  reader and the full read (§6, docs/jira.md) never hear it back as the person's new input. A Slack reply carries dop's
  message metadata; the push Slack sends back while it is being posted is expected and taken as dop's own, and its ts
  is marked seen.
- **Remove** revokes the Slack token at Slack (`auth.revoke`); Atlassian has no revoke call for 3LO tokens, so the row
  is deleted and the person is told to remove the app under their Atlassian account → Connected apps.
- **Audit:** `signin.connected`, `signin.reconnected`, `signin.refreshed`, `signin.refused`, `signin.failed`,
  `signin.removed`; `outbox.sent` has `as` (`person` or `dop`), `account`, `asWhy` (`not-connected`, `chosen`,
  `not-personal`, `auto`), `service` and `ref`.

### 7.3 When no playbook fits: built-in fallbacks

A task never ends Failed or Blocked only because no playbook of the profile fits it (live: a read-only question, a
failed systemd unit and a disk alert all stopped on "no playbook fits"). dop ships built-in fallback playbooks
(`packages/resources/templates/builtin/playbooks`). They are not resources of the profile: Settings and export do not
list them, a profile playbook of the same name replaces one, and `agent: auto` is filled with a task agent of the
workspace (a runbook needs one with ssh or Kubernetes tools; without such an agent the runbook is not offered).

| Playbook | For | Steps and tiers |
|---|---|---|
| `investigate` | anything no playbook fits | look, findings, propose: all R. It diagnoses with read tools and ends Done with a report and the proposed fix |
| `answer` | a question ("why …", "how …", "Read only: …") | research, answer: R; it cites the files, commands and pages it read |
| `ops-disk-space` | DiskSpaceHigh, DiskWillFillIn24h, a filesystem filling up | measure, cause, propose: R; cleanup: W1; verify: R |
| `ops-unit-failed` | UnitFailed, "<unit>.service failed" | status, cause, propose: R; fix: W1; verify: R |
| `ops-pod-crashloop` | KubePodCrashLooping, CrashLoopBackOff, OOMKilled | describe, cause, propose: R; fix: W1; verify: R |

- **Offered after the profile's own.** Triage lists the playbooks that fit first and the fallbacks after them as "read
  first, pick one only when none above fits" (`triage.offered` keeps them in `fallbacks`). `answer` is not offered for
  an ops alert.
- **When the model says none.** Code picks (`triage.fallback`, with why): a question gets `answer`; an alert that
  matches a runbook gets the runbook; everything else `investigate`. An ops alert's open questions do not hold its
  fallback: they are kept for the findings. A ticket's questions still go to its requester (§7.4).
- **Nothing changes without a person.** `investigate` and `answer` only read. A runbook's fix is a W1 step: it waits for
  approval as every W1 step does; in the chat the fix is offered as a run or access card for a person to press.
- **Needs a playbook.** Only when no fallback can run either (no task agent at all) the task goes to **Needs a playbook**
  (`task.needs-playbook`), not Failed. Needs you and the task page show a card with three ways on: **Investigate
  read-only**, **Pick a playbook** (the profile's and the built-in ones with their tiers) and **Draft a new playbook**.
  A task Blocked before its plan (a playbook the model named was refused) takes the same card. `POST
  /api/tasks/:key/investigate` and `POST /api/tasks/:key/playbook {playbook}` (signed-in person; audit `triage.picked`).
- **Old failures.** A task that already ended (Failed, Done) is never changed: **Investigate** in Why tasks fail (or its Needs you row) or
  its "Why it failed" card opens a read-first follow-up task `<key>-investigate` with `investigate` (or `answer`, or the
  runbook) that links the old one (`task.followup`). The fix of the causes `no-playbook` and `question-unanswered` says so.

### 7.4 Questions nobody answers: reminders, escalation, Waiting

A question dop asks (Clarifying, or a step's question) is never left to fail in silence (live: a disk alert asked which
repository holds the rule, nobody answered, the task was stopped as failed).

- **Reminders** at 1 h, 8 h and 24 h after the question (`Policy.spec.questions.remind`). Each goes the way the question
  went (through the outbox: the ticket, and the Slack thread when Slack is connected); the bell rings for a production or
  staging task; Needs you shows "dop asked" with the question's age, the reminders and the next one. A core that was
  down sends only the newest reminder that is due (`question.reminder`).
- **Escalation** (optional): after `spec.questions.escalate.after` (default 24 h) the people or roles in
  `escalate.to` are asked too (`question.escalated`).
- **Waiting** after `spec.questions.expire` (default 72 h; `never` keeps it in Clarifying): the task pauses in
  **Waiting** with the line "no answer in 72h: paused, not failed; an answer resumes it" (`question.expired`). No more
  reminders. An answer (a comment, the dashboard, MCP `answer_question`) moves it back to Clarifying and triage goes on.
  A step's question gets the reminders and the escalation; it does not pause the task (the step already waits).

```yaml
spec:
  questions:
    remind: [1h, 8h, 24h]          # up to 6; [] for none
    escalate: { after: 24h, to: [platform-lead] }
    expire: 72h                    # or never
```

## 8. Playbook catalogue (v1)

A playbook is a versioned YAML + prompt file: trigger hints, required inputs, tools, credentials
scope, model, steps with tiers, verification and rollback. Teams add their own.

| # | Playbook | Typical output |
|---|---|---|
| P1 | Access request (AWS/GCP role, GitHub team, Bitbucket group, k8s namespace) | IaC PR or group change + expiry |
| P2 | Offboarding | removal checklist across systems, report |
| P3 | New repository + CI pipeline from template | repo, branch protection, pipeline, secrets wiring |
| P4 | DNS record / certificate | IaC PR, verification |
| P5 | Red CI / pipeline failure | root cause comment, fix PR |
| P6 | Terraform/Helm change (bump, variable, resize) | PR with plan output |
| P7 | Deploy / rollback via GitOps | PR or Argo sync after approval |
| P8 | Secret rotation | rotated secret, consumers restarted, no value in logs |
| P9 | Cost / inventory question | written answer with numbers and queries |
| P10 | Incident triage (read-only) | timeline, suspected cause, suggested actions |
| P11 | Dependency / base-image update | PRs per repo |
| P0 | Unknown ticket | questions + proposed plan, never acts without approval |

**Built (M7, #29)** (`examples/agents/playbooks`). Each one has an end-to-end test with the scripted test fixture and fake
GitHub/Gitea APIs (`packages/core/test/playbooks.test.ts`): in dry-run from intake to Done, with every W1 step stopping
for approval, and with autonomy `auto` against the fake API, asserting the comments, the pull requests, the approval
stops and the audit rows.
- **P0** `p0-unknown`:
  - reads the ticket (R);
  - drafts its numbered questions and a proposed plan (steps, systems, tiers, checks, rollback) as two ticket comments (W0);
  - acts only after approval (W1); a rejected plan blocks the ticket and nothing acts.
- **P1** `p1-access`:
  - checks the request (R);
  - the grant with its expiry as an IaC pull request that core opens (W0);
  - apply by core (W1);
  - the expiry, recorded by core (W0): a ticket note to the requester a week before, and a removal ticket
    (`<key>-expiry-<n>`, same requester) when it ends. Code over the audit, once each, no tokens. A grant lasts at most
    a year; "forever" is refused.
- **P3** `p3-new-repo`, the repository bound to the ticket's `name` input:
  - checks the name and the template (R);
  - creates the repository from the template, owned by the team (W1);
  - protects the default branch: reviews, required checks, no force push, no deletion (W1);
  - the pipeline file from the template as a pull request (W1);
  - secrets wired by core (W1).
- **P5** `p5-red-ci`, with the `ci-fixer` agent (GitHub tools without merge), bound to the ticket's `repo`:
  - reads the failing run's log (R): `gh run view --log-failed` on GitHub, `gitea_ci` + `gitea_ci_log` on Gitea;
  - the root cause in the ticket, with the error lines as evidence (W0, a comment core posts);
  - the smallest fix as a pull request core opens on a new branch (W0);
  - waits for the PR's checks with `wait_for` (R). No W1 step: a person merges; `gh pr merge` is not granted.
- **P6** `p6-terraform-change`:
  - branch (W0), plan (R), PR (W0);
  - apply by core (W1).
- **P6 on Gitea** `p6-terraform-change-gitea` (`examples/gitea/agents`, an add-on to a catalogue with a workspace,
  policy and models), with the `terraform-gitea` agent (Gitea read tools and a `terraform-repo` cli server without
  apply), bound to the ticket's `repo`:
  - core checks the repository out into the worker (R, `checkout`, §8.1);
  - the agent changes the code in `repo/` with `write_file` (R: only the worker's copy changes);
  - `terraform init -backend=false`, `validate`, `plan` in `repo/` (R; the server's `workdir: repo`);
  - the pull request core opens on Gitea: the changed files staged from the checkout, the plan summary in its body (W0);
  - core itself checks out the pull request's branch (`pullRequest: true`) and plans it into `repo/tfplan` (R,
    `runBy: core`, §8.2); it records the plan file's sha256 and the commit;
  - apply (W1, `runBy: core`): a person approves that plan; core runs `terraform apply -input=false tfplan` on exactly
    that file and commit, then `terraform plan -detailed-exitcode` (exit 0: no changes left). The agent is never
    granted `terraform apply`.

#### 8.1 Step outputs: the agent drafts, core writes (#29)

A playbook step may name an `output`. The agent then drafts the result with tools that write nothing, and core checks
the draft and writes it with a credential the agent never sees:

| `output.kind` | Draft tools | What core writes | Audit |
|---|---|---|---|
| `comment` | `ticket_comment` | a comment on the ticket (through the outbox, like questions and reports) | `ticket.draft` / `ticket.note` |
| `pull-request` | `stage_file`, `open_pull_request` | a new branch from base, the staged files, the pull request; never a merge, never the base branch, never a branch it did not make. The base `main`, `master` or none is the default branch the host reports (audit `pr.base` when it differs); any other base must exist (asked twice), else the step fails naming the default branch | `pr.planned` / `pr.branch`, `pr.base`, `pr.opened` |
| `repository` | `create_repository` | a repository from a template, the team's access | `repo.planned` / `repo.created` |
| `branch-protection` | `protect_branch` | reviews, required checks, no force push, no deletion | `protection.planned` / `protection.set` |
| `access-expiry` | `record_expiry` | the end of a grant: the note a week before and the removal ticket | `expiry.planned` / `expiry.recorded`, `expiry.due` |

```yaml
- id: fix
  do: "make the smallest fix and open the PR"
  tier: W0
  output: { kind: pull-request, host: github, credential: gh-app, repo: "{{repo}}" }
```

- `host` is `github` (a `github-app` or `github-token` credential, minted through the broker for the step) or `gitea` (a
  `gitea-token` credential from a stored connection, which must also write). `repo` may come from the ticket's inputs; a
  step bound to a repository cannot draft for another, and a repository outside the credential's `repositories` fails
  when the plan is made, before anybody is asked.
- **Tiers and approvals stay the playbook's.** A W1 output step waits for a person before the agent drafts; the
  policy's W0 rule applies to the rest.
- **Dry-run**: output steps still run, with reading tools only. The draft is in the audit and the dashboard (the step is
  `skipped` with the draft as its result) and nothing is written; a draft is never posted later.
- Each step sees what the earlier steps of its plan did (their results, at most 1500 characters each).
- Limits: a comment of 20 000 characters, 20 files per pull request, each at most 256 KiB when the agent gives the
  content and 4 MiB when it is staged from the checkout (below), no paths with `..`, nothing under
  `.git`, no files that hold credentials by their name (`.env`, keys, Terraform state). Text is redacted before it is
  written. An empty or refused draft blocks the step instead of writing something half.
- Every write runs once per plan version (the step's claim); a retry after a crash reuses the branch it made itself.

**Step inputs: `checkout` (core reads the repository for the worker).** A step may name a repository that core downloads
into the task's worker before the step's agent runs, so commands in the worker (`terraform plan`, tests, linters) have
the code while the token stays in core:

```yaml
- id: checkout
  do: "read the checkout and find where the change goes"
  tier: R
  checkout: { host: gitea, credential: gitea-sandbox, repo: "{{repo}}", ref: "{{ref}}" }   # dir: repo (default)
```

- `host` and `credential` as for outputs (`gitea-token` for Gitea, `github-app`/`github-token` for GitHub, minted
  through the broker for the step). `repo` and `ref` may come from the ticket's inputs; without a ref (or when the ticket
  gives none) the default branch. `pullRequest: true` instead of `ref`: the branch of the pull request an earlier step
  of this task opened (the apply after review). The repository must be in the credential's `repositories` (checked when
  the plan is made, and again against the stored connection's list when it runs).
- Core pins the ref to its commit (`GET /repos/{owner}/{repo}/commits?sha={ref}` on Gitea, `/commits/{ref}` on
  GitHub), downloads that commit's archive (Gitea `GET /api/v1/repos/{owner}/{repo}/archive/{sha}.tar.gz`, GitHub
  `/repos/{owner}/{repo}/tarball/{sha}`, whose redirect to storage is followed once without the token), and keeps only
  plain files: no links, nothing under `.git`, no file that holds credentials by its name (the rule of the outputs:
  `.env`, keys, `*.tfstate`, `*.tfvars`; listed in the audit). Limits: 50 MiB and 5000 files.
- The files reach the worker as a tar core made itself, through the exec's stdin, extracted by `tar` as the worker's
  user into `/work/<dir>` (`repo` by default; an earlier checkout of that folder is replaced). **The token never enters
  the worker**: not in env, argv, files or a `.git` config; there is no `.git` at all, so nothing can be pushed from it.
- The folder stays for the later steps of the task (same worker); their prompts say it is there. A cli ToolServer may
  set `workdir: repo`, so its commands run there when the agent names no folder.
- The worker goes when the task blocks, fails or core restarts, so a retried step may start in a new, empty worker.
  Then core first checks out again what earlier steps checked out (the newest per folder, at the same commit; audit
  `repo.checkout` with `again`). When that fails the step blocks with the reason; it never runs without the folder.
- The edits are kept too (owner 2026-12-30, after the triage of 60 Failed tasks: repro MCP-12, MCP-22). Core keeps the
  sha256 of every file it checked out; before a blocked, failed or stopped task's worker goes it compares the folder
  with them and keeps what the agent changed, new and deleted files too, as one audit row `work.kept` per folder
  (`dir, repo, commit, step, why, files [{path, content}], deleted, left`; no state schema change). Text files only, at
  most 200 files and 2 MiB a folder; a file the redactor would change (it looks like it holds a secret), a binary or a
  too large one is not kept (`left`, with why). The next checkout of that folder in a new worker (the restore above, or
  the step's own checkout, pinned to the kept commit) puts them back (`work.restored`, with the paths) and the prompt
  lists them: "Core put back what earlier steps of this task changed in repo/ … do not make those changes again". A
  checkout of another commit does not apply them (`work.restored` with `skipped`) and the prompt says to make them
  again. A task that ends Done keeps nothing.
- The ref: empty, or words rather than a ref (a triage may fill in "the default branch"), is the default branch, as
  the host reports it (`default_branch` of the repository on Gitea and GitHub); core never assumes a name. A ref `main`
  or `master` always means the default branch too, also when an old branch of that name is still there (audit
  `missing`, and the prompt says so); the prompt also names the default branch, where a pull request goes. Any other
  ref must exist: it is checked when the plan is made (read twice; audit `plan.ref.missing`, the step carries the
  error) and again when the step runs (read twice, so a branch pushed a moment ago or a default branch renamed since
  is found), else the step blocks with an error that names the default branch (failure `bad-ref`).
- The built-in `investigate` and `answer` (§7.3) get a read-only checkout of the repository the task is about in their
  first step (its `repo` input, an owner/name `target`, a ticket key `owner/name#n` or the task it follows up), through
  their agent's own sign-in, at the default branch; with no repository, no sign-in that may read it or no workers,
  they read with their tools as before.
- It only reads, so it runs in dry-run too. Audit: `repo.checkout` (host, repo, ref, commit, folder, files, bytes,
  what was left out); `repo.checkout.failed` with the reason, and the step blocks.
- **The sign-in comes from the agent when the step names none.** `credential` is optional on a `checkout` and on a
  `pull-request`, `repository` or `branch-protection` output:

  ```yaml
  - id: checkout
    tier: R
    checkout: { host: gitea, repo: "{{repo}}" }          # the agent's own Gitea connection
  - id: fix
    tier: W0
    output: { kind: pull-request, host: gitea, repo: "{{repo}}" }
  ```

  Core takes the one credential of that host the playbook's agent holds: for Gitea the credential of a granted gitea
  (or other) ToolServer or one in the agent's `credentials`; for GitHub one in the agent's `credentials` (the broker
  mints a token only of those). No such credential, or two of them, is an error of the playbook naming the agent
  (keep one connection per host for the agent, or name the step's credential). The agent's scope there is what the
  step may touch: a checkout reads, so the repository must be in the credential's `repositories`; an output writes, so
  it must be in `writeRepositories` (a Gitea credential without it writes nowhere; a GitHub credential without it:
  its `repositories`); a grant that narrows the server to some repositories (`spec.tools[].repositories`) narrows
  both. A fixed repository outside the scope is a warning of the playbook; a `{{repo}}` from the ticket is checked
  when the plan is made, and the step blocks with the reason naming the place to add it ("…: add it in Agent x →
  Connections → gitea"). Its fix on the task is **Add repo to connection**: one change set
  (`POST /api/agents/<name>/repos` with `via`, `repo`, `write`) that adds the repository to the credential's lists and
  to a narrowing grant, through saveBundle: the credential's lists save like any credential change (no approval,
  owner 2026-12-18), a widened grant is W1 (one proposal, or in force at once for an approver, as a tool switch). The plan records the
  credential it took (`inherited: { agent, server }`), and the write checks the agent's scope again. A step that names
  its credential works as before.
- **One Gitea connection with levels (owner 2026-12-29).** An agent has one gitea tool server (refs), and a server
  declares tools across tiers; the agent's level (Read, Write, W1-ask) picks the subset. The credential's
  `repositories` are what may be read, `writeRepositories` what pull requests and pushes may go to. A profile that has
  a read-only gitea server next to one with write tools (the old pair) is migrated on load (resources
  merge-gitea.ts), in memory: the documents as written still read, and a save writes the merged form. The read-only
  server's agents are granted the other one with the same allow list; the writing credential lists what both read,
  and every grant is narrowed (`spec.tools[].repositories`) to what it read before, so no agent gets a tool or a
  repository it did not have; `writeRepositories` stay the writing credential's. The list before the merge is kept on
  the credential (annotation `dop.hypersurgery.dev/merge-reads`), so a grant saved later is still narrowed. Nothing
  is merged when anything else signs in with the writing credential (a playbook step naming it, an agent holding it,
  another server or a source), when the read-only server has a sign-in of its own (another stored token) that reads
  nothing more than the writing credential lists (a narrower token on purpose, e.g. a sandbox), when a list has a wildcard a grant cannot narrow to, when an agent has both servers,
  or when the read-only server says `dop.hypersurgery.dev/merge: "no"`. The read-only server's credential stays for
  what names it. `GET /api/config/migrations` says what was merged and what was left, and why.
- To a `pull-request` output the agent stages the files it changed with `stage_file` and no content: core reads the
  file from the checkout in the worker (text, at most 4 MiB, the whole file redacted, the same path rules). Core does not collect a
  diff of the folder by itself: tools leave files there (`.terraform/`, lock files, plan files), and only files the
  agent named go into a pull request.

#### 8.2 Steps core runs itself: `runBy: core` with `run` (#66)

A step may give fixed commands that core runs itself in the task's worker. The model is not called for the step and
gets no tool for these commands; the ToolServer's allow and deny lists are for the agent and do not apply here.

```yaml
- id: plan-pr
  tier: R
  runBy: core
  credential: from-environment       # or a Credential of the workspace
  checkout: { host: gitea, credential: gitea-sandbox, repo: "{{repo}}", pullRequest: true }
  run:
    server: terraform-repo           # a cli ToolServer: its egress and its workdir
    commands: ["terraform init -input=false -no-color", "terraform plan -input=false -no-color -out=tfplan"]
    planFile: repo/tfplan            # core records its sha256 and the checkout's commit (`plan.saved`)
    timeout: 15m                     # per command; default the worker's (10m)
- id: apply
  tier: W1
  runBy: core
  credential: from-environment
  run:
    server: terraform-repo
    commands: ["terraform apply -input=false -no-color tfplan"]
    plan: plan-pr                    # applies the plan of that step: the approval binds its hash and commit
    verify: ["terraform plan -input=false -no-color -detailed-exitcode"]
```

- **Commands.** At most 10, run one after the other without a shell (no `;`, `|`, `>`, `$(`, checked when saved), in
  `/work/<dir>` (`run.dir`, else the server's `workdir`). The first that fails ends the step, which blocks with the
  command and its exit code. The built-in never list (tier X) holds here too.
- **The plan that was approved, and nothing else.** A step with `planFile` records the file's sha256, its folder and
  the commit of the newest checkout of that folder. The approval request of the step that names it in `plan` shows the
  hash, and the approval records it (`approval.approved` data `plan`). Before the commands run, core hashes the file in
  the worker again and reads the checkout's commit: a different hash, a missing file (a new worker after a restart) or
  another commit refuses the step (`step.core-run.refused` with `replan`: the plan step); the task goes Blocked with
  that reason.
- **Plan again.** The Inbox's Blocked card and the task page then offer **Plan again** (`POST
  /api/tasks/<key>/replan-step {step}`, the apply step or its plan step; whoever may approve the apply step). Core
  withdraws the apply step's approval, runs the plan step again (its checkout too), records the new plan (`plan.saved`:
  hash, commit) and asks for a **new** approval of the apply step with the new hash: the old approval never carries
  over (an approval given before the last plan again is not taken even if it were still there). Audited
  `step.replan` (the old hash and commit, whether an approval was withdrawn). Only after such a refusal: a failed
  apply command is retried or looked at, never planned around; and only while the apply step never started, so
  "once" holds.
- **Credentials.** `credential: from-environment` mints nothing: the commands have what the worker has. A named
  Credential is minted by the broker for each command alone (the playbook step must name it and be run by core; W1 or
  `mintTier: W1` need the step approved), delivered as env and files for that exec, and revoked when the command ends;
  its files are removed from the worker. Its values are redacted from the output.
- **Egress** is the step's ToolServer's, within the workspace's ceiling. **Timeout** per command (`run.timeout`).
- **Output** of every command goes into the step's result (redacted, the last 4000 characters) and the audit:
  `step.core-run` with the command, phase (`run` or `verify`), exit code, duration, plan hash and credential name.
- **Once.** The step's claim makes it run once per plan version, also after a restart. Core audits
  `step.core-run.started` before the first command; a run that started and never ended (core stopped in the middle)
  is not run again by itself: the step blocks, a person looks at the target and retries.
- **Kill switch and stop.** The deny list is checked before the step and before each command; a stop aborts the
  running command. Nothing is minted while the kill switch is on.
- **Dry-run.** A W0 or W1 step never runs: its result says what core would run, with the plan's hash. An R step runs
  (it reads), except on a pull request that was only drafted.
- **Verify.** After the commands, `run.verify` runs the same way; each must exit 0.
- A `runBy: core` step without `run` (the generic examples p1, p3, p6) is still carried out by the agent with its own
  tools, as before.

## 9. Permission model

| Tier | Examples | Default |
|---|---|---|
| **R** read | describe, list, logs, plan, diff | automatic |
| **W0** write, reversible, non-prod | PR, branch, non-prod apply, comment | automatic (policy may require approval) |
| **W1** write, production or access-granting | prod apply, IAM grant, DNS prod, secret rotation | human approval per step |
| **X** never | delete account/project/cluster/DB, disable audit/MFA, change the bot's own permissions, force-push to default branch | blocked in the policy engine |

- The policy engine runs **outside the model**, in Agent SDK hooks and in the `run` tool wrapper. The model can ask for an
  action, but it cannot grant itself a tier.
- Credentials are minted per task, scoped by the playbook and the environment, last ≤ 1 h and are revoked at the end of the task.
  The agent never sees long-lived secrets. CLI wrappers inject them as env/files in the worker only.
- Output redaction strips secrets and tokens before anything reaches the model, the UI or Jira/Slack.
- Approvers are configured per tier and environment. The requester cannot approve their own W1 step (four eyes, optional).
- **Solo owner** (`DOP_SOLO_OWNER`, `solo.ts`; docs/install.md): while that name is the only person who signs in to
  the profile with a code, that person may approve their own change (four eyes, a W1 proposal, an SSH command card, an
  issue card, a SQL change, a profile request or import). Only signed in with the code: API tokens, MCP tokens, seats
  and a token's dashboard session never self-approve; the approver role check stays; the audit records `solo: true,
  self: true`. **In the dashboard one explicit button** "Approve my own change" is the confirmation, nothing typed
  (owner 2026-12-25; `{solo: true}`, a `confirm` sent anyway must be right); **from a terminal** the name is typed and a
  fresh one-time code given. With a browser that stays signed in 30 days from its last use (§11, Core API), the owner types
  the code about once a month per browser.
- **Kill switch**: the UI button, the Slack command `/devops-operator stop` and the CLI all stop every worker and revoke credentials.
- Audit: every tool call, command, diff, approval, model call (tokens and cost) and message is stored with the ticket key,
  append-only, and can be exported.

### 9.1 Secrets, access and several jobs (owner decision 2026-12-04)

**Rules from the owner:**
- **Two places for root secrets** (owner 2026-12-17; until then only the first): the OS keychain, or the encrypted store of the
  profile (§9.1.5), for a server without a keychain and for entering credentials in the dashboard.
- The keychain: macOS Keychain, the Linux Secret Service (GNOME Keyring / KWallet) or the Windows Credential Manager.
  There are no `.env` files with secrets, no secrets in files on the data volume, no SOPS and no third-party vault on the laptop.
- One person can have **several jobs** (employers or clients). Each has its own Jira and Slack, AWS / GCP accounts, Git hosts and SSH keys.
  The operator must never mix them.

#### 9.1.1 Workspace: one job, fully isolated

A `Workspace` (§5.10) is the unit of isolation. Every other resource belongs to exactly one workspace, except agent and tool *definitions*
in `_shared`, which carry no credentials.

| Isolated per workspace | How |
|---|---|
| intake | its own Jira site / JQL, its own Slack workspace, **its own bot accounts** |
| credentials | keychain items under its own service prefix; a task can only mint from its own workspace |
| SSH | its own keys, its own `known_hosts`, its own `ssh_config` (§9.1.3) |
| Claude | its own `ModelConfig` route: for example the client's API key for client work, the personal subscription for your own |
| memory | its own knowledge tables in its store. Facts never cross workspaces, and search never spans two |
| state | its own store and its own hash-chained audit (§5.7.1) |
| policy | its own `Policy`: approvers, prod windows, X list, budgets |
| network | its own egress allow-list; worker containers carry the workspace label and its network only |
| UI | a workspace switcher with a colour per workspace; the chat answers within the selected one; "All" shows the board read-only |

- **A task has exactly one workspace**, taken from its intake. It cannot change during the task.
- **A worker never holds two workspaces' credentials.** Core starts it with the broker socket of that workspace only (§9.1.2).
- **Text cannot cross the line.** A ticket in workspace A that names an account or host of workspace B is refused. The broker does not know B's items for that task, and the policy engine logs the attempt.
- **Pause a workspace** (vacation, contract ended): its intake stops, its credentials are not minted, and its data stays. "Remove" deletes its keychain items, its memory and its state after a confirmation.

#### 9.1.1a Several jobs as several OS user accounts (owner question 2026-12-09)

Some people keep each job in its own macOS (or Linux) user account. That works, and the isolation is stronger than
workspaces inside one install: separate processes, files and Keychain. Each account runs its own install:
- **Its own core and data:**
  - one install per account, with its own data folder and its own Workspace;
  - the source or the image can be shared, the data never.
- **Its own keyring bridge and Keychain:**
  - a LaunchAgent (or a systemd user unit) per account, reading that account's login Keychain;
  - the socket sits in the account's own temp folder (mode 0700/0600), so one account's core cannot ask another account's bridge.
- **Its own port:** 127.0.0.1 is shared by every account on the machine, so give each install its own `--listen` port, for
  example 8770 and 8771, when both run at once (fast user switching).
- **Sign in, never `--no-auth`:**
  - every account's programs reach 127.0.0.1, so without sign-in the other account could approve steps;
  - `serve --no-auth` warns about this.
- **Its own Docker engine:**
  - whoever can talk to a Docker engine can read every container on it, the other job's workers included;
  - so each account runs its own engine, for example Colima (one VM per account, both at once);
  - Docker Desktop runs for one signed-in account at a time.
- **Its own Claude route:** the job's API key or that account's subscription token.
- **What is lost:** the "All" board across jobs (each account sees its own), and memory and CPU are paid per account.

#### 9.1.2 The keychain bridge and the credential broker

Containers cannot read the OS keychain, so one small component runs **on the host**:

```
host                                          docker
┌───────────────────────────┐   unix socket   ┌──────────────────────────────────────┐
│ devops-operator-keyring   │◄───────────────►│ core: credential broker              │
│ - reads the OS keychain   │  get(ws, item)  │ - policy check: task, step, tier     │
│ - only items with prefix  │                 │ - mints short-lived creds (STS, GCP, │
│   devops-operator/<ws>/   │                 │   GitHub App, SSH cert / agent)      │
│ - no list, no write API   │                 │ - one socket per workspace into the  │
│   for core                │                 │   worker: aws / gcloud / git / ssh / │
└───────────────────────────┘                 │   kubectl helpers ask it             │
                                              └──────────────────────────────────────┘
```

- **Keychain naming:** service `devops-operator/<workspace>/<credential>`, with the item stored under that name. Examples:
  `devops-operator/acme/jira-bot-token`, `devops-operator/acme/aws-source`, `devops-operator/acme/ssh-bastion`, `devops-operator/globex/gh-app-key`.
- **The bridge** is a ~1 MB static binary (Go or Rust), started by launchd / systemd --user. Each keychain item has an ACL that trusts only this binary
  (on macOS; on Linux the Secret Service collection is unlocked with the login session).
  - It answers `get(workspace, item)` only for items that a loaded `Credential` names, and only to core's socket.
  - It has no "list all" and no write API for core. Items are added with `dop admin secret set <ws> <name>`, typed or pasted by the human, never by an agent.
- **Core holds root secrets only in memory**, only while minting, and never in logs. The bridge logs every `get` with the task key, and so does the audit.
- **When the laptop locks** (macOS keychain locked or the Secret Service locked), minting stops and W0/W1 steps wait.
  Running R steps finish on the short-lived credentials they already have. This is fail closed, by design.

#### 9.1.3 Kinds of credentials

| Credential `type` | Root in keychain | What the worker gets | Lifetime |
|---|---|---|---|
| `aws-sts` | source access key **or** an SSO session (`aws sso login` done by the human) | `credential_process` → STS session, session name = task key, a session policy narrowed to the playbook | 15–60 min |
| `gcp-impersonation` | the user's refresh token or a base SA key (if the job forbids neither) | `gcloud --access-token-file` / `CLOUDSDK_AUTH_ACCESS_TOKEN` | ≤ 1 h |
| `github-app` | the App private key | installation token for the listed repos (`GH_TOKEN`, git credential helper) | 1 h |
| `bitbucket-token` | a workspace / repository access token | git credential helper | rotated |
| `atlassian-token`, `slack-bot` | bot tokens | nothing: **core only**, the agent asks core to post | rotated |
| `ssh-key` | the private key (OpenSSH format) | **no key file**: a per-task `ssh-agent` in core, exposed as `SSH_AUTH_SOCK` in the worker, see below | the task |
| `ssh-ca` | a CA key (or OpenBao/Vault later) | a signed SSH certificate for the task's principal | 5–30 min |
| `kubeconfig` | nothing extra | `kubectl` exec plugin → `aws eks get-token` / `gke-gcloud-auth-plugin` via the broker | minutes |
| `kubeconfig`, `cluster: in-cluster` | nothing: core's own service account | a kubeconfig with a TokenRequest token of `kubeServiceAccount`, API at `https://kubernetes.default.svc` | `ttl`, 10 min–1 h |
| `anthropic-api` | the API key | nothing: core only | rotated |

**A ServiceAccount of core's own cluster (`cluster: in-cluster`).**
- **For what.** A step needs the cluster core runs in, with rights of its own: Terraform state in a Secret
  (`backend "kubernetes"`), or `kubectl` limited to one namespace. Worker pods still run with
  `automountServiceAccountToken: false`: an agent gets cluster access only through a credential it is granted.
- **Minting.** `kubeServiceAccount: <namespace>/<name>` (pattern-checked; never core's own service account, never
  `kube-system`). Core calls `POST /api/v1/namespaces/<ns>/serviceaccounts/<name>/token` with its own token,
  `expirationSeconds` = `ttl` (default and minimum 600, which Kubernetes requires; at most 3600). The worker gets
  `kube/config` (that token, the CA from core's own mounted service account, server `https://kubernetes.default.svc`;
  no exec plugin) and `KUBECONFIG` and `KUBE_CONFIG_PATH`. The token is registered with the redactor and never logged.
- **Revoking.** A TokenRequest token cannot be revoked early; the lease is closed with "expires at …". Keep `ttl`
  short. Deleting the ServiceAccount ends all its tokens at once.
- **Network.** The minted credential carries the API server host; core adds it to the step's egress grant only while
  the step holds it (the agent's step, or the one command of a `runBy: core` step). The worker reaches it through core's
  egress proxy (CONNECT, TLS end to end), so the workers' NetworkPolicy does not change; core needs the API server on
  443/6443, which it has.
- **RBAC.** Core may mint only for the ServiceAccounts named in a Role with `create` on `serviceaccounts/token` and
  `resourceNames` (`dop kube token-manifest <ns>/<sa> …`). `doctor` checks each in-cluster kubeconfig with a
  SelfSubjectAccessReview; nothing is minted for the check.
- **Not built.** Another cluster by address (`server:` with its CA and a core-held token).

**SSH with several jobs.**
- **Per-task agent.** For each task core starts an `ssh-agent` that holds **only the keys the task's `Agent` and workspace allow**.
  Each key is loaded with a lifetime (`ssh-add -t`) and **destination constraints** (`ssh-add -h`, OpenSSH ≥ 8.9). A key for `bastion.acme.internal` therefore cannot be used against any other host, even by mistake.
- **Generated config.** The worker gets a generated `ssh_config` from the workspace's `Credential`s: `Host`, `User`, `ProxyJump`, `IdentitiesOnly yes`, `IdentityAgent $SSH_AUTH_SOCK`.
  It also gets that workspace's pinned `known_hosts`, with `StrictHostKeyChecking yes`: an unknown host key stops the step and asks the human.
- **The private key never enters the worker**, and the agent socket disappears when the task ends.
- **Prefer no keys at all** where the job allows it: AWS SSM Session Manager / EC2 Instance Connect, GCP IAP / OS Login, or `ssh-ca` certificates.
- **Git over SSH** (deploy keys, Bitbucket) uses the same per-task agent. Git over HTTPS uses the credential helper.

#### 9.1.5 Stored connections (owner request 2026-12-17)

Connections → Every sign-in, or `dop connection`. A connection belongs to one workspace and lives in its store.

| Service | Who uses it | State |
|---|---|---|
| Claude | core: the model, when the kind of key fits the `ModelConfig` route | works |
| Jira, Linear, Gitea issues | core: an `Intake` polls tickets and the comments on them, posts comments and moves them (§5.10.10) | works |
| AWS, GitHub App | agents: a short-lived session made from the root (§9.1.3) | works |
| GitHub token, Bitbucket, git over HTTPS | agents: the token itself, for the step, for that host only | works |
| Gitea | core: reads repositories, pull requests, issues and CI for the agents that were granted it (§5.10.9) | works |
| Slack | core: the Slack `Intake` listens over Socket Mode (§7.1) | works |
| Azure, Google Cloud, Jenkins | nobody yet | stored and tested only |

- **Encryption.** AES-256-GCM, with a key per workspace made by HKDF from one master key. Name, provider, version and public
  fields are authenticated: a row that is edited, swapped or copied to another workspace does not decrypt.
- **The master key** is a file (`DOP_STORE_KEY_FILE`, mode 600) that may not be inside the data folder. In compose it has its
  own volume. Keep it out of the backup that holds the data; without it the credentials must be entered again.
  - This protects a copy or a backup of the data. It does not protect from someone who is root on the server.
- **A key of its own for each profile** (owner 2026-12-31). Each profile has a random 32-byte profile key and a random,
  immutable id (a rename keeps both), kept in the profile's own config meta (`profile.key`, `profile.id`), the key
  wrapped with AES-256-GCM under a key derived from the master key, the id as its authenticated data. Everything the
  profile keeps secret or sealed derives from it (HKDF, info `devops-operator/profile/v1/<id>`) where it derived from
  the master key before: the connections (the person's own sign-ins too), the people's seeds and the seal of their
  roles, the seals of every token file and of `api-users.json`. So the master key and one profile's store do not open
  another profile, and a row or an entry copied from one profile to another, even of the same name in another store,
  does not decrypt or verify there.
  - **The first start** of this version with the master key gives each profile its key: one write of the profile's
    config record re-encrypts every connection and seed and re-seals the roles whose seal held, and stores the wrapped
    key with the state `files`; the token files and `api-users.json` are then sealed again entry by entry (an entry
    whose seal did not hold stays as it is), and the state becomes `ready`. A stop before the first write changes
    nothing (the old form is read as before); a stop after it is finished at the next start. A row that does not
    decrypt with the old key stops the move, changing nothing, and the profile keeps the master key (logged).
  - `dop admin api key status|rotate|to-master --ws <profile>`: `rotate` gives that profile a new key and seals only it
    again; `to-master` puts it back under the master key, for a rollback to a build before this one without restoring
    the store (the next start of this build gives it a key again).
  - A new profile made from another takes its sign-ins only where their seal holds, without the seal, and seals them
    under its own new key at its first start. An import with secrets goes through the target's store, so it is
    encrypted under the target's key.
  - **Later (spec only):** a profile key held outside dop, e.g. a KMS key or a Sealed Secret per profile, so a profile
    opens only where its key is given; the wrapped key in the meta would then be wrapped by that key instead.
- **Values go in and never come out**: not in the API, the CLI, the audit, or a service's error text.
- **Who.** The Policy's `approvers.connections` (names or roles) save, replace and delete; without that list its W1
  approvers do (owner 2026-12-31), and anyone signed in only when the Policy names neither. Any person of the profile
  runs a connection's read-only test. An API token (or a dashboard session opened with one) needs one of those roles on
  the token itself, never by its name, and is refused when the Policy names nobody. Each step is in the audit. A
  person's own sign-in (`jira-user`, `slack-user`) is never handed to a Credential: `secret()` refuses those kinds by
  name (`connection.refused`). Using a connection still goes through Credentials, which anyone signed in also adds or changes; granting one to an `Agent` stays W1.
- **Use is explicit for agents.** Only a `Credential` with `source: { store: <name> }` gives a connection to the agents that
  name it. A connection that a Credential names cannot be deleted.
- **Jira tokens go only to the site they were entered for.** With two connections that fit, the `Intake` must name one.
- **In dry-run** core reads tickets but does not comment on them or move them.
- **Commands need workers once core holds credentials.** Without workers a command would run as core's own user, who can
  read the key; so with a stored connection or `DOP_TOKEN` it is refused.

#### 9.1.6 Profiles in the dashboard (owner request 2026-12-18)

A profile is a `Workspace` with everything that belongs to it: its own state folder (`<data>/<name>`: its store
with its resources and its encrypted connections), its own `Policy`, `ModelConfig`s, `Credential`s,
intakes, sources, sign-ins (`api-tokens.json`, `api-users.json`) and poller tokens. Settings → **Profiles** makes,
edits, archives, restores and deletes them while core runs; nothing needs a restart.

| | What happens | Who |
|---|---|---|
| New | name (a DNS label), title, colour, description; empty, or a copy of chosen kinds of another profile. Core makes `<data>/<name>`, its store with the Workspace and a `Policy` (or the copied one), and starts its loop, pollers and `/w/<name>/` at once | W1 |
| Edit | title, colour, description: a new Workspace version in the profile's own store | anyone signed in there |
| Archive | its loop, pollers and Slack stop, `/w/<name>/` answers 404, it leaves the switcher; the data stays | W1 |
| Restore | it starts again as it was | W1 |
| Delete | only an archived profile made in the dashboard, with its name typed; `<data>/<name>` moves to `<data>/.trash/<date>-<name>`, nothing is erased | W1 |
| Copy a resource to another profile | saved there by that profile's rules (an Agent's new grant waits for its W1 approvers; a Credential is saved at once) | signed in to both |
| Move a resource | copy, then delete here; the delete is refused while something here still uses it | W1, signed in to both |

- **W1** is the machinery of Settings proposals: a proposal in the profile where it was asked, approved by a second
  person who is one of that profile's W1 approvers; never by its author. It waits in Settings → Profiles and is counted
  in the Inbox. Approving does it at once; when it fails, the proposal is marked failed with the reason.
- **A new profile starts strict**: `autonomy: dry-run`, `dev`, `staging` and `prod` with W0 approve and four eyes,
  the W1 approvers of the profile it was asked in, budgets $2 a task and $10 a day, one ticket at a time.
- **A copy never carries a secret.** Credentials come over as definitions (a keychain item is looked up under the new
  profile's prefix, so it is unset); stored connections come over as placeholders, name, service and public fields
  only, listed as "to enter again" on the profile's card and in Connections → Every sign-in there. Credentials the copied
  resources name come along by themselves; a copy that would not load is refused with the reason.
- **Sign-ins.** The people of the profile where it was asked sign in to the new one too: their token hashes and code
  seeds are copied (never a token in clear), and browsers signed in there are signed in to it at once. `DOP_TOKEN`
  opens every profile.
- **Who sees what.** Settings → Profiles lists only the profiles the person is signed in to, as the switcher does.
- **Kept over a restart.** Profiles made in the dashboard and the archive marks are in `<data>/profiles.json` (0600).
  `serve` reads it with the folder: without `--ws`, the first folder profile and every profile made in the dashboard;
  with `--ws all`, every profile that is not archived; `--ws a,b` exactly those. A name in the folder and in the file
  is the folder's, and `doctor` warns.
- **With workers** (`--workers docker|kubernetes`) one serve runs one folder profile, so that no worker, Docker proxy or
  egress proxy is shared. A profile made in the dashboard there plans and runs nothing on the host: it runs commands
  once it gets a serve of its own (`--ws <name>`) with its own workers.
- **Pollers in pods** (§11.1.1). Each poller pod serves one profile (`poller --ws <name>`). A new profile has no pod at
  first: core runs its pollers inline until a pod with `--ws <name>` beats; the Pollers page says so.
- API: `GET /api/profiles` (the switcher), `GET /api/profiles/manage` (cards: counts per kind, connections set and
  missing, autonomy, last activity, proposals), `POST /api/profiles` {name, title, colour?, description?, from?, copy?},
  `POST /api/profiles/<name>` {title?, colour?, description?}, `POST /api/profiles/<name>/archive|restore|delete`
  {confirm for delete}, `POST /api/profiles/requests/<id>/approve|reject`, `POST /api/config/transfer`
  {kind, name, shared?, to, mode: copy|move}. Audit: `profile.proposed`, `profile.approved`, `profile.rejected`,
  `profile.failed`, `profile.created`, `profile.archived`, `profile.restored`, `profile.deleted`, `profile.copied`,
  `profile.moved-in`.

#### 9.1.7 Renaming a profile (owner request 2026-12-19)

A profile of the resource folder is renamed in its Workspace: the new `metadata.name`, the old one in `spec.aliases`
(up to 10 former names; `metadata.workspace` of its resources follows). The next start of core moves its data:

1. keeps a checked copy of the store (`<old>-before-rename-<new>-<time>`, in the backup folder or the profile's);
2. renames a second copy beside the profiles: every `workspace` column of every table, the keys that start with
   the name (decisions, work items, chat issues in the outbox, the kill switch), the resource keys tasks pinned, the
   links of knowledge-base files, the versions and their `metadata.workspace`, the Workspace itself (with the folder's
   title, colour and aliases laid over it as a new version), and the stored connections and sign-in seeds of people,
   decrypted under the old name and encrypted under the new one. The copy is opened again and checked (as many rows, the
   audit chain), and then takes the store's place. Until then the profile is as it was; a start that stopped on the way
   is taken up by the next one;
3. the folder `data/<old>` becomes `data/<new>`, with a link `data/<old>` → `<new>`;
4. proposals of Settings → Profiles that name the old profile. Audit: `profile.renamed` with the counts.

On the store cluster a rename is refused, changing nothing.

What does not move: the audit (a hash chain; its rows keep the old name, and readers of the audit accept the former
names), `spec.keychainPrefix` (keychain items keep their names; the prefix of a former name stays valid), and anything
that only shares the old name (a repository, a Policy, an environment). Old addresses keep working: `/w/<old>/…` pages
answer 301 to `/w/<new>/…`, `/w/<old>/api/…` answers as the profile (poller pods, machines, scripts), `--ws <old>`
opens it, a resource that says `metadata.workspace: <old>` belongs to it. Tokens, users, devices and MCP tokens are
files in the moved folder: they keep working. Both `data/<old>` and `data/<new>` with data: core refuses to start and
changes nothing. Undo: the Workspace back to the old name with the new one in `spec.aliases`; the same steps run the
other way.

#### 9.1.8 Profile export and import (owner decision 2026-12-20)

A profile as one file and back: YAML without secrets (placeholders to fill), or an age-encrypted file with them
(passphrase with scrypt, or an age public key). An encrypted export needs a person who holds the connections
approver role (`approvers.connections`, else W1), types a fresh one-time code for it, and whose export request a
second person approved (once, within an hour, for the target named; the solo owner and the two-person rule off as
for other W1 changes); every export raises a Needs you decision for the approvers (owner 2026-12-31). Tokens, MCP
and seats never export or import. An import shows the plan and diff first and is never in force
by itself: changed resources become config proposals, facts proposed facts, and connections with secrets one W1
import request whose secrets wait encrypted under the install's key. Details and the threat model:
[profile-export.md](profile-export.md).

#### 9.1.9 dop link: personal credentials stay on the laptop (owner decision 2026-12-31)

**Status:** slices 1, 2 and 3 built (this section); the tray app (9 below) is specified, not built. No OIDC: the
owner does not want it now.

**The problem.** A team of four keeps each engineer's own sign-ins (kube contexts, AWS profiles, gcloud, gh, ssh keys)
in dop's shared store, or as references a host helper resolves on one machine (§9.1.5, docs/cli-credentials.md). The
store is encrypted, but whoever controls dop's process, its key or its backups can use every person's access, long
after that person stopped working on the task. A person's access should be usable only while that person is there,
and only for their own work.

**Threat model.** In scope: a compromised or misused dop core (it can ask for commands, but only through the rules
below); a dop administrator reading the store, the audit or backups (there is nothing to read); a stolen backup (no
value in it); one engineer's task trying to use another engineer's access (refused); an agent trying to reach the
laptop beyond the selected credentials (no shell, no other program, no laptop files). Out of scope: a laptop that is
already compromised (it holds the credentials anyway), and a command that is allowed and harmful for the cluster or
account it reaches (that is the policy's job, §9, the same tiers and approvals as every command).

**The flow.**
1. The engineer runs `dop link` in a terminal. It signs in with the device code flow of §11.3 (`dop login`), so the
   link is the person's, never an API or MCP token, never a seat.
2. It reads the config files of the common CLIs and lists **names and kinds only**: kube contexts (`$KUBECONFIG` or
   `~/.kube/config`), AWS profiles (`~/.aws/config`, `~/.aws/credentials`), gcloud configurations, gh and glab hosts,
   the Hosts of `~/.ssh/config`; ssh key files and Docker registries are listed, not offered. No CLI runs for the scan
   and no value is read into it. The engineer selects what to offer, by number in the terminal or with
   `--offer kubectl:prod,aws:dev`; nothing is offered without a selection (the last one is offered again with Enter).
3. The laptop holds **one outbound connection** to dop: no port opens on it. It is the Cluster Agent's pattern
   (§5.10.16): `POST /api/link/v1/hello` with the device session's bearer token registers the link and a fresh Ed25519
   session key that the process keeps in memory only; `poll` (a 25 s long poll), `report` and `bye` are also signed with
   it (`dl1\nPOST\n<call>\n<time>\n<nonce>\nsha256(body)`, time ± 5 min, a nonce once). The bearer alone is not enough:
   another process of the same person cannot take over the link.
4. While the link is up, a command of that person's task whose ToolServer uses a credential with `heldBy: link` runs
   **on the laptop** ("run here"): core sends `{credential, argv, stdin?, timeout, task, step, tier}`; the laptop
   checks it again, runs the CLI with the selection pinned by itself (kubectl `--context`, helm `--kube-context`, aws
   and terraform `AWS_PROFILE`, gcloud `CLOUDSDK_ACTIVE_CONFIG_NAME`, gh `GH_HOST`, glab `GITLAB_HOST`, ssh
   `ssh -o BatchMode=yes … <Host> -- <command>`), in an empty scratch folder, with only the person's config variables
   (PATH, HOME, KUBECONFIG, AWS_CONFIG_FILE…; tokens set in the shell stay out), and sends back the exit code, stdout
   (64 KiB) and stderr (16 KiB), redacted. Core redacts again.
   **ssh_run** of an ssh ToolServer whose credential is `heldBy: link, fromHostConfig: { tool: ssh }` (no host) goes
   the same way: each host of the server is the laptop's `ssh:<host name>`. Core sends the command words and the host as
   the ToolServer has it (name, address, port, pinned host keys, and its jump host). The laptop asks `ssh -G <Host>` of
   the person's own config where that Host points and which key, certificate or agent it uses; it refuses when that is
   not the ToolServer's address and port (the key goes only where the person's config says). It then runs `ssh -F` with
   a config of its own in the scratch folder: the person's account and key, only the pinned host keys
   (`StrictHostKeyChecking yes`, no other known_hosts), no forwarding, no local command, `BatchMode`; the person's
   ~/.ssh/config is not read by that ssh. A jump host must be offered too. A changed host key stops the host as for core's
   own ssh_run (§5.10.12).
   **Aliases:** `dop link --alias kubectl:my-prod=prod` offers the laptop's context `my-prod` to dop as `kubectl:prod`,
   dop's name of it (the same for a profile, configuration, host or ssh Host). dop sees only its own name and a note of
   the local one; the laptop pins its own name.
5. **What is never stored:** a credential value, a token, a key. The registry of the links is the profile's
   `links.json` in its store: who, the laptop's name, the offered credential names, the device session, online or
   offline and why, since and last seen; never the session key. The audit has `link.online` (person, laptop, the offered names), `link.run` (person,
   credential name, task, step, tier, the command redacted, exit code, result size, time), `link.refused` (the same with
   why), `link.approved` (who said yes in the terminal), `link.ended` (who ended it in dop) and `link.offline` (why).
   The task's `run` row says `link: <credential>` and has no output. The step's output
   goes where every command's output goes (the agent, the worker session screen), redacted; it is a result, not a
   credential.
6. **Offline.** Ctrl+C, SIGTERM or closing the terminal sends `bye` and the link is offline at once; a poll whose
   connection drops takes it offline at once too; a laptop that sleeps or is killed is offline 40 s after its last call;
   ending the terminal's device session (Settings → Devices) ends its link. Offline, every command for those credentials
   is refused before anything is sent, and the ones waiting fail with the reason. The agent is told to ask the person
   to run `dop link`, not to look for a way around it. **A restart of core:** a link that was online shows
   "reconnecting" for 90 s; its laptop's next call is told to say hello again, and it does by itself (the same
   selection, a new session key); a task's command waits for that instead of failing at once. One that does not come
   back in 90 s is offline. Stopping core is not the laptop gone: the registry keeps the link as it was.
   **End link:** an admin (one who manages people) or the person ends a link in Settings → People; it is offline at
   once, and the laptop stops instead of linking again (audited as `link.ended`; removing a person ends their link
   too). **On-call fallback:** a night job cannot depend on someone's laptop. Credentials an on-call task needs
   stay team credentials of the usual kinds (minted, short-lived, §9.1.2); `heldBy: link` is for a person's own access.
   A task that needs a person's link while it is offline blocks with that reason, like any missing access.
7. **Approval.** The policy decides before core asks the laptop: the same gate, tiers, approvals, four eyes and kill
   switch as every command. The terminal shows each command with its task, step and tier as it runs. **A command of
   tier W1 or higher (or with no tier) also waits for the person's yes in the terminal:** `y` runs it; anything else,
   Ctrl+C or no answer in 120 s refuses it, and a link without a terminal refuses such commands. This is an extra check
   by the person whose access it is, never instead of the policy's approvers (core waits that long more for the
   result). Audited as `link.approved` or `link.refused` with the answer.
8. **Isolation.** A link belongs to one person in one profile; a second `dop link` of the same person replaces the
   first. Only that person's tasks (the task's requester) use it; another person's task gets "<them> has no dop link".
   Delegation is the one exception (10 below). Only the listed CLIs run, only with the selected credential; a command that names
   another context, profile, account or host (`--context`, `--profile`, `--kubeconfig`, `--as`, `--hostname` …), a
   file of the laptop (`/…`, `~/…`, `../`, `file://`, `@file`), or a subcommand that changes the CLI's own sign-in or
   runs another program (`kubectl config|exec|port-forward|plugin`, `aws configure|sts get-session-token`,
   `gcloud auth|compute ssh`, `gh auth|extension` …) is refused on both sides. Content goes on stdin (`-f -`).

9. **Chat through the link.** A person's chat whose agent is granted a cli or ssh ToolServer with a `heldBy: link`
   credential runs that person's commands on **their** laptop: `run` (a cli server; offered to the chat only for such
   servers) and `ssh_run`. The chat's own rules stay: a read runs at once, a change is an approval card in the
   conversation, and the approved card runs on the laptop of the person whose conversation it is (the approver's yes in
   dop, then for W1+ the owner's yes in the terminal). The answer says "ran on your laptop <laptop>"; offline, the chat
   says "start `dop link` on your laptop and offer <credential>" and does not look for another way. Audited
   `chat.link.ran` / `chat.link.refused` plus `link.run` with `chat`.
10. **Per-step short-lived copy.** A Credential with `linkCopy: true` (tool aws, kubectl or ssh; only for a cli server)
   is not run command by command: when the step's worker needs its grant, core asks the person's link for a copy
   (`LinkJob.copy`, no argv). The terminal always asks first. The laptop mints: AWS: static keys →
   `aws sts get-session-token --duration-seconds 900`, a session (SSO, role) only when it ends within 15 minutes;
   kubectl: the context's exec-plugin `ExecCredential` (expiry required, at most 1 h) or `kubectl create token` (a
   TokenRequest of 15 minutes) for `linkCopy: { serviceAccount: <ns>/<name> }`; a static token or client certificate
   is refused; ssh: a fresh ed25519 key and a 15-minute certificate of the person's own CA (`dop link --ssh-ca`),
   principal the user of their Host, no forwarding. Never a long-lived secret. Core accepts a copy only of that shape
   and life (≤ 1 h), merges it into the step's grant (env, files under the worker's credentials folder, every value
   redacted), keeps it in memory only, and drops it when the step ends (grant forgotten, files removed). Audited as
   `link.copied` (kind, expiry, the names of variables and files) and `link.dropped`.
11. **Moving stored personal sign-ins into links.** My sign-ins → My laptop lists the person's own stored sign-ins a link
   can hold: Credentials whose first version is theirs (connected from their CLIs) and that are a reference
   (`host-config` of kubectl/aws/gcloud, `source: { cli: gh|glab }`) or a stored copy of a gh/glab sign-in. **Move to
   my laptop** needs the link to offer the same name now and the credential's name typed again; the Credential becomes
   `host-config, heldBy: link` under the same name (what uses it keeps working), and a stored copy's connection is
   deleted once that version is in force (a proposal keeps it until approved; Move again deletes it). Shared
   credentials are never offered. Audited `link.moved`.
12. **Delegation** (Policy `links.delegation: true`; off by default). A person lets named colleagues' tasks use one of
   their link credentials for a window of at most 24 h (My sign-ins → My laptop → Delegation; API
   `POST /api/me/link/delegations {credential, to, hours, why?}`). A colleague's use goes to the owner's laptop only
   when the colleague's own link does not offer it; it always waits for the owner's yes in the terminal, whatever the
   tier, and the prompt names the colleague. Revocable by the owner or an admin who manages people
   (`…/delegations/<id>/revoke`), ends by itself, kept in `links.json` (names only). Audited `link.delegated`,
   `link.revoked`, and `link.run` / `link.copied` / `link.refused` with `owner` and `delegation`.
13. **Tray app (spec only, not built).** A small desktop app instead of the terminal, the same protocol and rules:
   - a status icon: grey not linked, green online, amber reconnecting, red offline with the reason; its menu lists
     the profile, the offered credentials, the last commands (task, step, command, exit), Start link / End link, and
     Open My sign-ins;
   - approve and deny popups for every question the terminal asks today (W1+ commands, copies, delegated uses):
     the task, step, tier, the person for a delegated use, the exact command or "a short-lived copy for one step";
     Approve / Deny, no answer in 120 s = deny; no keyboard shortcut approves; a locked screen denies;
   - start at login (opt in), signed in once with the device code flow, the selection kept as today;
   - the session key in memory only, no value on disk; the CA path for ssh copies set in its settings;
   - built on the same `dop link` core (one binary, a `--tray` mode), macOS and Windows first, Linux with a
     StatusNotifier; signed and notarized builds.

**How dop is told.** A Credential `type: host-config, heldBy: link, fromHostConfig: { tool: kubectl, context: prod }`
(tool aws + profile, gcloud + configuration, gh/glab + host, ssh + host) names the person's sign-in; a cli ToolServer
uses it as its `credential`. An ssh ToolServer uses one of tool ssh without a host. The broker never mints it (refused: "kept on the laptop of the task's person"), and it is
left out of the worker's grant. `ssh` and `glab` are host-config tools only with `heldBy: link`.

**Relation to the DOP Worker (§5.10.25, pull request #446) and the Cluster Agent (§5.10.16).** The Cluster Agent is
read-only and lives in a cluster; dop link is the same outbound, signed long poll, run as a person on a laptop, and it
runs allow-listed CLIs with that person's sign-ins. The DOP Worker concept runs whole tasks on a joined machine; a
link runs single commands and never a task, a shell or a container. If the DOP Worker is built, its join and stream can
carry links too; the rules here (names only, person-bound, pinned selection, no values stored) stay.

**Stages.**
- **Slice 1 (built):** `dop link` (sign-in, scan, selection, outbound session, run here for kubectl, helm, aws,
  terraform, gcloud, gh, glab, ssh), the link registry per person and profile in core, routing of a task's `run` for
  `heldBy: link` credentials, refusal when offline, the audit, the line in Connections → My sign-ins, tests.
- **Slice 2 (built):** `ssh_run` of ssh ToolServers with pinned host keys through a link (a task's steps and its
  verifier), approvals in the terminal for W1+ commands, the registry in the profile's store across restarts of core
  (reconnecting, tasks wait), aliases of credential names, and Settings → People: each person's link as "linked:
  <laptop>, N credentials, online/offline/reconnecting, last seen" (the count only; the names on the person's own My
  sign-ins) with End link for admins and the person.
- **Slice 3 (built):** chat tools through the link (9), the per-step short-lived copy (10), moving stored personal
  sign-ins into links (11), delegation by policy (12); the tray app specified (13), not built.

#### 9.1.4 Kubernetes mode

In Kubernetes mode there is no laptop keychain. The same `Credential` names resolve through IRSA / EKS Pod Identity, GCP Workload Identity, and
OpenBao or Vault (dynamic AWS/GCP credentials, the SSH CA) with External Secrets. Workspaces become namespaces with their own service accounts.
The `Credential` resources do not change, only their `source`.

## 10. "Real engineer" behaviour

- It has its own Jira user and Slack bot with a display name and avatar. It never posts as the human.
- It works in configured working hours. Outside them it only does R-tier work unless the task is marked urgent.
- It posts a daily stand-up to a channel: done yesterday, doing today, blocked, waiting for approvals.
- It answers "what's the status of ABC-123?" in Slack from live task state.
- It asks one batch of questions rather than many small ones, and it says "I don't know" when it doesn't.
- It writes handover notes when a task is reassigned to a human, and it can take a task back.
- **Shared memory**: it learns the team's conventions as confirmed facts (§5.6) and does not ask the same question twice.

## 11. UI (localhost:8080)

**Core API** (M6). `dop server serve` runs the core loop and an HTTP API, on `127.0.0.1:8770` by default; the
dashboard is served from the same port.
- **Who.** Personal API tokens: `dop admin api token add <name> [--roles …]`. A token is shown once and stored
  hashed in `data/<ws>/api-tokens.json` (mode 600).
  - The token's name is who acts. Approvals check it, and the roles, against the Policy approvers.
  - Roles are sealed (owner 2026-12-31): each token's name, hash, roles and time, and each person's roles, carry an
    HMAC under a key derived from the store key (the people's in the config meta, the tokens' in the file, with the
    mark that the file is sealed in the config meta). A role written into the store by hand fails closed: the token is
    refused, the person has no roles until an admin sets them again. The first start with the key seals what is there.
    Since the second pack (2026-12-31) every kind of token is sealed the same way (API, MCP, poller, machine and source
    tokens, each file with its own mark `tokens.sealed/<file>`), and so is the older people file `api-users.json`
    (mark `users.sealed/api-users.json`): once serve has sealed it, even before the file exists, an entry whose seal
    does not hold is never taken in (`people.legacy.refused`), so a seed and roles written into the store make nobody.
    Only serve seals a file and marks it; a command (`dop admin api user|token|machine add`, `dop source token`) adds an
    entry as it is before that, and after it needs the store key (`--store-key` or `DOP_STORE_KEY_FILE`).
  - A token's name is not its role where a connections approver is asked for (connections, cluster join codes, the
    team service link, MCP and source tokens, someone else's Claude connector): the Policy's `approvers.connections`,
    else its W1 approvers, and a token needs the role on itself. API tokens made before with no roles get their name
    as an explicit, sealed role once at the first start (`tokens.named-roles/api-tokens.json`), so they keep working.
  - People sign in to the dashboard with a one-time code: `dop admin api user add <name> [--roles …]` prints
    an `otpauth://` link once for an authenticator app (TOTP, RFC 6238: SHA-1, 30 s, 6 digits).
    - The seed is kept only in `data/<ws>/api-users.json` (mode 600) on the core host. It is not in the keychain,
      because core checks every sign-in without a person present.
    - A code is accepted for one 30-second step either side and only once.
    - Five wrong codes in ten minutes lock that name for ten minutes. Twenty misses in ten minutes from one address
      lock that address.
    - Sign-ins and refusals are audited, never with the code.
  - Tokens stay for scripts, the CLI and a browser without an authenticator.
  - **Several profiles on one address** (`serve --ws all` or `--ws a,b`): `/w/<name>/` is one profile, `/` the first one.
    - Each profile keeps its own state, people, tokens, connections, loop and event stream. A session holds who the person is
      in each profile; without a sign-in there, a profile neither opens nor shows its name in the switcher.
    - A token that is valid in several profiles opens them together; a one-time code opens only its own.
    - With workers it is one `serve` per profile: the Docker proxy and the egress proxy belong to one workspace.
  - **By environment** (owner request 2026-12-17), for a server that is set up without a terminal: `DOP_TOKEN`, 32
    characters or more, signs in as `DOP_TOKEN_NAME` (default `admin`) with `DOP_TOKEN_ROLES`.
    - It is kept in memory only, removed from the environment at the start, and never printed.
    - Without it, and with nobody set up, each start makes a random token (256 bits) and prints it once to the log.
    - A right token gets in even while its address is locked by wrong tries: behind a proxy strangers share it.
  - **No sign-in** (`serve --no-auth --as <name> --roles …`, or `compose.no-auth.yaml`), for one person on their own
    machine:
    - Every request acts as that name, and the audit records that the API runs without sign-in.
    - It starts only on a loopback address, or in the core container (`DOP_IN_CONTAINER=1`), whose port compose
      publishes on the host's 127.0.0.1.
    - It answers only to connections from a loopback socket, and in the core container (not in Kubernetes) from the
      gateway of its default route, where that published port arrives from.
    - It answers only to a Host of localhost, 127.0.0.1 or [::1], which stops DNS rebinding.
    - Writes still need the `X-DOP` header, which stops cross-site forms.
    - Tokens keep working alongside it.
  - A browser signs in with `POST /api/session` (`{name, code}` or `{token}`), which gives an HttpOnly,
    SameSite=Strict cookie. Writes with that cookie need the `X-DOP: 1` header.
    - **With a code** (owner 2026-12-25): the browser stays that person 30 days from its last use, sliding, and 90
      days at most from the sign-in (`DOP_CODE_SESSION_DAYS`, 1–90, default 30; `browser-sessions.ts`), so the owner
      enters the code once per browser a month, not per approval. **With a token**: 12 hours, not sliding; it never
      approves as a person, and the person's code entered in it (step-up) makes it a 30-day code session.
    - Kept over a restart of core in `data/browser-sessions.json` (600): only the SHA-256 of each session id, the
      names, roles and token hashes it holds. The person or token is checked again on every request.
    - One cookie holds one sign-in per profile: signing in to another profile keeps the others, and a token valid in
      several profiles does not replace a profile where the browser is signed in with a code.
    - Ends at once: Sign out (`DELETE /api/session`, every profile of this browser), Sign out my other browsers
      (`POST /api/session/others`, a person with a code: every other browser of theirs in this profile; audit
      `api.signout` with `others`), and removing the person (every browser of theirs).
- **Read:**
  - `/api/me`;
  - `/api/tasks`;
  - `/api/tasks/<key>`: plan, steps, approvals, watches, spend, errors and the last audit rows;
  - `/api/usage?days=1|7|30`: AI tokens by what they were for (reading a ticket, plan, work, check, report, Slack), by
    ticket and by model, read / from cache / written, and how many Slack messages needed no model. The **Tokens** page
    shows it; the cost is the SDK's estimate at API rates, not a bill on a subscription. `today.usd`: the spend of the
    day the Policy's `budgets.usdPerDay` counts against; the page's Budget card changes `usdPerDay` and `usdPerTask`
    (a new Policy version, so it waits for approval). `POST /api/usage/correct` `{ model, before, dryRun }` books
    again the calls of a model the SDK booked under 0.9x list price before `before`: append only, one
    `spend.correction` audit row per UTC day (rows, booked, list, difference, per stage and task) and the difference in
    that day's spend counters; the usage view and the spend by day count it. `dryRun` is the default; a call is
    corrected once. A person or an API token of the profile, never a seat.
  - `/api/inbox`: steps to approve, blocked tasks with cause and fix, Slack asks with drafts, answers sent automatically
    in the last 7 days, and the kill switch;
  - `/api/catalogue`: specs only, keychain item names and never values;
  - `/api/credentials`: the last probe of each credential;
  - `/api/audit?after=`;
  - `/api/day?range=24h|7d|30d` (8h, 1h, 15m of before read as 24h), `/api/fleet`, `/api/fleet/servers[/<name>]`, `/api/fleet/clusters`,
    `/api/improve?days=30|90`: the overview pages below;
  - `/api/pollers?range=24h|14d|30d`: the code-only components, what they did today, their history and the watches
    that wait; `/api/pollers/<id>?range=`: one component with its calls, history, last runs and waits (§11.1);
  - `/api/events`: SSE of audit rows. The event id is the row's seq, and a reconnect resumes after `Last-Event-ID`.
    An `alive` event every 15 s is the heartbeat the page reads: no word for 45 s, or a stream the browser gave up
    (a proxy's 502 while core restarts), and the page opens it again (2 s, then up to 30 s apart); while it is down
    the Inbox and a task's page are read again every 5 s, only while the tab is shown. A hidden tab draws nothing and
    is drawn at once when shown again; the Inbox's search and a field the page drew with its own words hold no redraw.
- **Write:**
  - `POST /api/tasks {title, body?, service?}`: a new task `API-<n>` through the intake, as `dop task new` (201;
    at most 30 an hour for one caller; refused while the kill switch is on); `service` is checked against the Services.
  - `POST /api/tasks/<key>/approve|reject|retry|stop`. Approve, reject and retry answer 202, and the task runs on in
    the background, one run per task at a time.
  - `POST /api/asks/<id>/send|regenerate|not-ours|review`.
  - `POST /api/kill {on, reason}`: the workspace's deny entry. Turning it on also stops the running steps.
  - `GET /api/settings/operators`, `POST /api/settings/operators/{Source|Intake}/<name> {on, why}`,
    `POST /api/settings/proposals/<id>/approve|reject {comment}` (§5.11.2). Never your own proposal.
  - The editor (§5.10.6): `GET /api/config/resources`, `GET /api/config/resources/<Kind>/<name>[?workspace=]`,
    `GET /api/config/schema/<Kind>`, `GET /api/config/proposals`, `POST /api/config/check {yaml|doc}`,
    `POST /api/config/save {yaml|doc, why}` (202 when proposed), `POST /api/config/revert {kind, name, workspace, version}`.
    The inbox carries `config`: changes that wait for a second person, with their diff. Asked with `?workspace=` for a
    resource the profile has none of but that is kept shared (a Workspace always is), it answers with the shared one,
    `workspace: null`; the page's address then says `/shared`. A resource that is in neither stays a 404.
- **The dashboard** (`packages/cli/ui`, served at `/`): a 1 KB `index.html`, the shell (`shell.js`, `app.css`) and each
  area's parts, loaded when its address first opens (`UI_PARTS` in `shell.js`); every file is served under its content
  hash, immutable. Classic scripts in one scope, no framework. The TypeScript in `packages/cli/ui-src` is built into
  `ui/` by `tsc -b` (one file to one file, types taken out); the page's JavaScript is type-checked beside it
  (`ui-types.test.ts`).
  - Sign-in: **Code** (name and 6-digit code; it opens first once there are users) or **Token**.
  - **Inbox**: approve or reject a step; blocked tasks with cause and fix, and **Retry step**; Slack asks with the
    draft to edit and Send / Regenerate / Not ours; answers sent automatically, with Good / Correct / Delete; the kill
    switch.
  - **Tasks**, and a task view with plan, approvals, errors and activity, and Stop.
  - **Health**: credential probes.
  - Live through SSE.
  - Data only ever goes into the page as text. A browser test (Playwright, run where a Chromium exists) checks the
    M6 acceptance: approving in the UI resumes the task.
  - **Settings → Operators**: one switch per Source and Intake with what it changes, who switched it and why, Undo,
    and proposals that wait for a second person.
  - **Settings → Resources**: the resource editor (§5.10.6). **Inbox → Config changes to approve** for W1 config.
  - **Day** (the timeline under Inbox → Tasks; History folded into Tasks 2026-12-25): where the time went per operator over 24 h, 7 days or 30 days, with bars of an hour, 6 hours or a day; when the audit begins inside the window it says so.
    - One lane per task, built from the audit's state changes: Working, Waiting on a watch (0 tokens, cut out of
      working time), Waiting for you, Blocked, Queued, with done and failed marks.
    - A lane of your own decisions, and the log.
  - **Inbox → Findings** (`#inbox/findings`; the top-level Improve page until 2026-12-20, `#improve` and
    `#improve/<finding key>` redirect there): the sub-tabs with their counts (the four summary tiles above them were
    removed on 2026-12-30, owner: they told nothing), then what keeps coming back in 30 or 90 days, biggest wins first. The Knowledge Overview has a
    "Recurring themes" tile that opens it.
    - Playbooks by people's hours a month: tasks a month times the playbook's `manualMinutes`, how long a person
      takes by hand. Then tags that came back at least twice.
    - The other operators' findings join when their sources report them (M7).
  - **Fleet** (split by what a thing is, owner request 2026-12-18; **folded into Settings → Infrastructure and the
    Status tab of a Knowledge node on 2026-12-26**, see §11.0; kept here for what each part shows): four tabs, so
    operators and the places they look at are no longer one heap.
    - **Overview** (`#fleet`): the map of every place (servers, cluster nodes, hosts with alerts; a filter shows one
      kind at a time) under the **stats row** (owner 2026-12-22, shared with Knowledge → Overview): one row of flip
      tiles first under the tabs, wrapping on a phone: operators on (back: each operator on or off), places on the map
      (back: by kind, what found something), clusters (back: read or not), worker pools (back: busy and idle, running
      now), alerts firing (back: by Alertmanager source). A click or Enter turns a tile, Esc or a click turns it back;
      its side is kept across live redraws; "Open →" on the back goes to the tab. The same numbers as before.
    - **Operators** (`#fleet/operators`), the one home of the operators and alerts (owner 2026-12-22: Sources had
      the same block): one tile per Source and one for dop itself, built from `GET /api/fleet`, `GET
      /api/operators/summary` and the feeds: kind, version and an update core knows of, health, feed state, alerts
      firing or findings, clusters, objects, the last read and events per hour of 24 h. A click opens its details in a
      drawer: alerts (an Alertmanager's firing alerts, an Alert Operator's rules and where they go), recent events with a
      Warnings filter, objects, controller pods, what it reads, what waits for it, its findings, its last read or push
      (stale in amber), the feed with its switch and approval, and links to its page, its settings, its servers and
      docs. dop's own details have what the old DevOps card had: now, the trackers it reads, what needs you, today's
      spend, the watches that wait (code waits, not the model) and the jobs that run. Group by none, kind or cluster
      (a chip, kept in the browser; past 12 tiles by kind and with a search). A Source only proposed and the
      operators to connect or install follow the tiles. No machine inside. `#fleet/operators/<name>`, the old
      `#fleet/<source>`, `#fleet/devops` and `#sources/operators[/<name>]` open that operator's details; closing them
      goes back to `#fleet/operators`. Sources names an operator only when it fails (its health or its feed): one
      muted-amber line, "subnet-aws-org is failing — Fleet → Operators →", each name a link to its details; nothing
      when all are fine.
    - **Servers** (`#fleet/servers`, `GET /api/fleet/servers`): one card per host, joined by name from every source:
      the last skt-agent report (mode, improvement, each parameter default → tuned with its gain, last report), the
      firing alerts that name it (`host`, `hostname`, `nodename`, `node`, else `instance` without its port), the open
      findings that name it (`machine`, `host` or `node` in their data), and the clusters it is a node of. Names are
      compared without port, IPv6 brackets, trailing dot and case; a short name is the FQDN that starts with it when
      exactly one does (two FQDNs with the same first label stay apart). Status: fault (a critical alert, SKT off, a
      node fault), needs a look (an alert, a kernel symptom, an open finding; a value SKT kept is good news), no news
      (the agent stopped reporting), fine. `#fleet/server/<name>` (`GET /api/fleet/servers/<name>`, any of its names)
      adds the improvement curve of the last 24 h and the machine's events, the alerts with labels and runbook, the
      findings, and "Show on the map".
    - **Clusters** (`#fleet/clusters`, `GET /api/fleet/clusters`): the cluster devops-operator runs in when an operator
      is read there (`own`), and every cluster a Source names but cannot read yet (grey, with why): the operators
      there, its nodes with their state from the NodeTuningStates (kernel, agent, what it holds, last sample, fault),
      the scopes of Alert and Subnet Operator, and the hosts whose alerts carry its name as `cluster` or `monitor`
      label. `#fleet/cluster/<name>` lists all of that.
    - All of it is joined from what the sources last read and the findings in the store: nothing is read for the
      page, same sign-in as the rest, a source that is off adds nothing.
  - **Pollers**: every component that talks to a service by code, without the model, and what it saved today (§11.1).
- Every response carries `X-Robots-Tag: noindex`, and `/robots.txt` disallows everything. The UI is served with a
  strict CSP and `frame-ancestors 'none'`.

- **Agents tree**: the coordinator → epics → task agents, with each agent's state (§5.5); a click opens the task.
- **Recurring work** (§5.11): tag cloud of repeated themes, ranked wins, proposals.
- **Storage by data**: size of every table of the store and the files on the volume, per workspace, growth a day.
- **Settings** is a top-level view next to Inbox, Day and Fleet (owner request 2026-12-05). It has two parts:
  - **Operators**: one switch per `Source` and for the Slack intake, with what turning it off changes (§5.11.2);
  - **Resources**, below.
- **Catalogue and Settings** (§5.10): agents, models, tool servers, credentials, playbooks, policies and intake, with status, version and "used by",
  **editable** (§5.10.6): a form generated from the JSON Schema plus a YAML tab, live validation, a diff and "what changes for agents" before saving,
  history with revert, new resources from templates. Secrets are never shown or typed here: a `Credential` shows "secret set / missing" and the
  `dop admin secret set` command.
- **Shared memory**: facts by scope with source and read count, proposals waiting for review, confirm or drop (§5.6).
- **Board**: columns by lifecycle state; epics are collapsible groups; badges for tier, environment, cost and waiting-for.
- **Task view**: ticket, plan, live agent log (commands and outputs, redacted), linked Slack messages,
  PRs/CI, approvals, budget/cost, buttons (approve, reject, pause, take over, give back).
- **Approvals inbox**, **Audit log** (filterable, export), **Integrations** (connection health),
  **Playbooks**, **Policies**, **Team memory**, **Settings** (JQL, channels, hours, budgets, models, Claude access route).
- Login on the UI (local user + TOTP, built in M6; a token also works). The UI listens on 127.0.0.1 by default.

### 11.0a The calm control panel (owner choice 2026-12-20)

The owner picked the "Try the Inbox" look for everything, with the "dusk" overview's layout and night palette: a control
panel, but minimal, with only the most important numbers and a few small interactive charts.

- **Themes.** Day: a cool soft grey page (#E4E7EA), panels one step lighter, ink #252B33, one slate-blue accent (#3D5A80);
  ochre for "needs a person", brick for failures, sage for done. Dusk (the dark theme): a mid grey page (#4B5057), never
  black, warm off-white ink (#FAF8F3), dusty accents. Body text is 7:1 or more on every surface in both; all other text
  meets WCAG AA. No patterns: the sky background is off unless a person chooses it (Settings → Appearance, which also has
  Day / Dusk / As the system says). Blocks are a sentence-case title with a small dot of their tone; separation is one
  surface step and spacing rather than borders and tints.
- **Inbox top.** At most five big numbers that answer "is everything OK?": Needs you (by kind, the oldest), Model spend today
  against the daily budget (a 14-day sparkline, `spend.days` in `GET /api/fleet`), Pollers (owner 2026-12-20: the checks plain code made today
  over every feed and wait, items read, $0 and no model call; by poller on hover, a part opens its poller page), Sources
  (flowing of all), Tasks (every task not done, by state). Knowledge questions count under Needs you; learned per day
  (`perDay` in `GET /api/knowledge/learned`) is the Knowledge page's chart. On Sources every feed a poller reads carries
  "poller · N checks · $0". Each has one line of context (a mark and words) and one small chart: hover or keyboard
  focus shows the exact numbers, a click on a part filters (Sources opens filtered; Tasks filters the list) or opens the
  page; the whole tile opens its page.
- **Needs you tab** (owner 2026-12-21: the big block on top filled the screen). The first tab of the Inbox, "Needs you N",
  amber with its count while anything waits; `#inbox` opens it then, Overview otherwise (`#inbox/needs`, `#inbox/overview`;
  the Needs you tile and the menu count lead there). One compact row per item, the same count as the tile and the menu:
  a kind chip, the title, who and where, the age, the main buttons inline (Approve and Reject for approvals and settings
  changes, Approve and Reject for server commands, SQL and issues, Send for messages, Answer for decisions, Reply for
  Slack asks, Retry for a blocked step); a click on the row or its chevron opens the full card below it (the diff, the
  text, every other button), kept open across live redraws. The knowledge quick questions are one row, Ward's new
  critical and high findings one row (their list is on Overview). One line on a desktop, at most two on a phone, where
  the tab row scrolls. Overview has the rest: the work board, the Security list, answered automatically, decided today.
- **Inbox below.** What needs you, as above (approvals: tier chip, the step, the title, where and who;
  Approve; Reject asks why first). After Approve the card stays for 90 s as "Just approved" with what core did since,
  step by step as the task records it (read from the task, never a promise). On the right: every feed with its last 24
  hours, the **running jobs** (failing → running → waiting, newest first; about six rows visible, scrolling inside with
  soft edges, "N more" and the count on top; keyboard scrollable; the scroll position survives live redraws), the
  operators, what core waits on. The chat stays the person's choice (beside the page, or a drawer).
- **One to three charts per page**: Sources, items read per hour over 24 hours (stacked: tickets and chats, operators
  and alerts, failed looks) beside six small flip tiles, each with a 24-hour sparkline (2026-12-20): items read, poller
  checks ($0, no model call), settled by code (the share of known, duplicate or filtered items), handed on (the share
  that became tickets or woke a task), feeds healthy (a bar of their states that filters the feeds) and failed looks
  (with the median look time from `recent.medianMs` of `GET /api/pollers`, the next look and the last failure); the
  backs hold 7 or 14 days and the top five feeds, each a link to its poller. Tiles go two by two on a phone; Fleet, CPU and memory per node of the
  worker pools; All tasks, new tasks per day and the cost and time of the latest tasks; Knowledge, learned per day;
  Improve, people's hours a month by playbook. Motion is small and only means something (bars grow once, tips fade);
  none with prefers-reduced-motion.

### 11.0a2 Haze for everyone (owner request 2026-12-26)

- **Haze is the default theme** of the dashboard and of the OAuth sign-in and consent pages, the same look as the
  Hyperhands site: foggy blue-grey surfaces (page #B7C3C5, panels #C8D2D3, sunk #ADBABD, selected #A5BEC2), deep
  petrol ink (#13272E, 7.7:1 or more on every surface), one dark teal accent for links, tabs and focus (#0E4A53),
  amber for the main button (#F0C78C with the ink), flat panels with 1 px lines (#9FB0B3), no gradients, no glow, the
  Golos Text font (self-hosted, `fonts/golos-text.woff2`, SIL OFL). All text AA (body ink 7:1).
- The `theme` preference is `haze`, `dark` (Dusk), `light` (Day) or `system` (haze by day, dusk by night); nothing kept
  means haze. A person who chose Dusk, Day or System keeps it. The person's menu shows Haze, Dusk, Day, System.
- **Skins.** Six more `theme` values are skins, a `data-skin` over a base theme (`data-theme`): **slate**, **night**,
  **neon**, **forest** and **plum** over dusk (`dark`), **paper** over haze. A skin changes the surface, ink and accent
  colours; map colours stay the base's, and a status colour changes only where it would fall under 4.5:1. In every skin
  `--ink`, `--mute` and each status colour (`--run`, `--you`, `--ok`, `--bad`, `--wt` and their `-t` text tones) are
  4.5:1 or more on `--bg`, `--panel` and `--sel`, and `--prit` on `--pri` (`ui.skins-contrast.test.ts`). `data-theme`
  stays `haze`, `light` or `dark`, so every rule for the base applies; maps redraw when the skin changes. They are chosen
  in Settings → Appearance (the row wraps on a phone); the person's menu shows a skin only while it is the current
  choice. The Day/Dusk button clears the skin. Haze stays the default.

### 11.0b Dusk Overview, flip cards, one Fleet page (owner request 2026-12-20)

- **Dusk** (the default from 2026-12-20 to 2026-12-26, now a choice; see 11.0a2); a person who chose Day or "As the system says" in Settings →
  Appearance keeps it (the `theme` preference: `dark`, `light` or `system`; nothing kept means dusk). The dusk palette
  follows the "Dusk Overview" design: a mid-grey page (#474C52), tiles and cards one surface step lighter (#50555B)
  without borders, warm off-white ink (#FBF9F5, 7:1 or more on both), 44 px numbers with one line of context, 16 px
  gaps, the Inbox body in two columns (1.2 : 1).
- **Flip cards.** Every big-number tile (Inbox: Needs you, Model spend, Pollers, Sources, Tasks; Knowledge: Services,
  Learned, To review) and every Fleet card has a front (the number, a tiny line) and a back: a chart of the last 7 or
  30 days (or 24 hours where only that is kept) with exact numbers on hover and the arrow keys, the breakdown, the top
  three with links, and "Open →" (the link that used to cover the tile; "N need you →" for Needs you). A click or tap on
  the card, its ↻ corner button, Enter or Space on the focused card, or `f` with the focus inside turns it (rotateY,
  0.45 s, with perspective); Esc turns it back. Each card turns on its own; the side not shown is `inert`; the ↻
  buttons carry `aria-pressed` and `aria-expanded`. With prefers-reduced-motion it is a crossfade. Turned cards are
  kept per person (`flipped`, a profile preference like `folded`).
- **One Fleet page** (`#fleet`) replaces Overview, Servers, Clusters and Workers (Operators stays a tab). Everything is
  grouped by where it runs: a host (a server some cluster's nodes run on) → its clusters → the worker pools read
  through a cluster's DOP Cluster Agent → their task pods; a cluster with no known host is its own group (the one dop
  runs in, the ones an agent reads); then the other servers, then the hosts only reached over ssh (from the ssh tool
  servers). Each item is a flip card: front name, kind, a health dot, CPU and memory bars where usage is reported,
  tasks here; back the nodes, workloads, the agent's version and connection, the capacity flag, recent warnings, Ward's
  score and FinOps's cost when present, and links. Filter chips All · Servers · Clusters · Worker pools · Needs
  attention and a search; `#fleet/servers`, `#fleet/clusters` and `#fleet/workers` open `#fleet` with their chip
  (`#fleet/workers/<task>`, a worker's screen, and the server and cluster pages stay). One "+ Add" menu: a server (an
  ssh tool server), a cluster (its join code), the worker pool's settings. The workers running now and their history
  are under the list (All and Worker pools); the map closes the page.

### 11.0 What comes first: Inbox, then Sources (owner request 2026-12-19)

The first things a person sees are (1) the **Inbox**, what needs them, and (2) **Sources**, where dop's data comes
from and whether it flows. Until now the sources lived three clicks deep in Settings (Setup → "Where does work come
from?", "What does dop watch?", and the Services tab). Settings keeps configuration only.

**Before** (top menu and the tabs under each page):

```
Inbox          #inbox            Needs you · (Decisions) · Today · All tasks; chat column
Improve        #improve
Knowledge      #knowledge        Overview map · tree · review · preview · service pages
Fleet          #fleet            Overview · Operators · Servers · Clusters · Workers; #op/<type>/<source>; #op/kurwadb/<profile>
Settings       #settings         Setup:  Where does work come from? (Intake switches)
                                         What does dop watch? (Source switches, operators not connected)
                                         Which services can it use? (Connections, MCP, Hyperhands, Services strip)
                                         Who does the work and how? · Rules
                                 Profiles · Services · Agents & models · Pollers · Tokens · Health
(no menu item) #task/<key>, #config/..., #connection/..., #hyperhands, #mcp
```

**After:**

```
Inbox          #inbox            a header row on top: "N need you →" (or "All clear") and thin bars Spend · Sources · Tasks
                                 Needs you · Decisions · Today · All tasks (tasks stay a tab: there is no Tasks page)
Connections    #connections      two tabs (2026-12-30): Connected (a row per system) · Add (this machine, then every system)
                                 Systems: one card per outside system, its sign-in and what dop uses it for
Fleet          #fleet            unchanged (2026-12-26: folded into Settings → Infrastructure, see below)
Knowledge      #knowledge        unchanged
Improve        #improve          unchanged
Settings       #settings         Setup: a line pointing to Sources · Which services can it use? (stored
                                         connections, MCP, Hyperhands, monitoring) · Who does the work and how? · Rules
                                 Profiles · Agents & models · Pollers · Tokens · Health
Old addresses  #settings/services and #services → #sources/systems (redirect, the hash is replaced)
```

There is no Audit page and no Tasks page: the audit is on each task's page and in the CLI, the task list is the Inbox's
All tasks tab. Fleet, Knowledge and Improve keep their order behind Sources: they are read less often.

**2026-12-20 (owner):** Improve left the top menu and became the last tab of Knowledge, **Patterns**.
**2026-12-22 (owner):** it is Fleet's last tab, **Findings** (`#fleet/findings[?group=&topic=&tag=]`, a finding
`#fleet/findings/<key>`): it is the operators' data, not the AI helper's. `#improve[/<key>]` and
`#knowledge/patterns[/<key>][?…]` are replaced by those addresses, the query kept. Each operator's details on Fleet →
Operators link "Findings (N) →" to `#fleet/findings?group=<its group>`. Each operator tile's icon is its "Dashboard" button (owner 2026-12-23, as the old Fleet cards had it): dop's own page of the operator, `#op/<type>/<name>`; dop's own tile opens Fleet → Overview; the rest of the tile opens its details. No dashboard address is set by hand. The menu is Inbox · Sources · Fleet · Knowledge · Settings. The TUI never had an
Improve screen, so it is unchanged.
**2026-12-26 (owner):** Findings moved from Fleet to the Inbox, a tab **Findings (N)** (N: the open findings,
as By problem counts them; since 2026-12-29 the tabs are Needs you · Findings · Tasks), laid out as the other Inbox tabs with the chat on the right.
The page is in sub-tabs (`?view=`, never a path part, since a finding key may be any word): Proposals (default: By
problem, the open findings, bulk, Muted), Filed (`?view=filed`), Resolved alerts (`?view=resolved`), Recipes and tags
(`?view=recipes`); no summary tiles above them (removed 2026-12-30). `#inbox/findings/<key>` opens the sub-tab that holds that finding,
marked; a theme key that is no finding opens Proposals filtered by its tag (`?tag=theme:…`); a key that is gone says
"This finding is no longer open". Fleet has no Findings tab now: `#fleet/findings[/<key>][?…]`, `#improve[/<key>][?…]`
and `#knowledge/patterns[…]` land on `#inbox/findings[/<key>][?…]`, the query kept. Needs you keeps the Fleet
findings block as a summary with "All findings →".
**2026-12-29 (owner):** a tag of Recipes and tags (its What link, its bar) stays on that sub-tab:
`?view=recipes&tag=theme:…` draws the open findings of the tag under the table (select, bulk Mute / ticket, "Show
all" clears the tag in place), its row marked. A tag picked (there, or `?tag=` on Proposals) brings its list to the
top of the window under the bar, focused, once per address change; Back/Forward and redraws keep the scroll.

**2026-12-26 (owner): Fleet folded into Settings.** The top menu is **Inbox · Sources · Knowledge · Settings** (the
phone menu too); there is no Fleet page. What it held is in **Settings → Infrastructure**, as items of the Settings
sidebar before Tool servers, Pollers, Findings → tickets, Health & build and Hyperhands:

```
Operators            #settings/infrastructure/operators[/<name>]   the operator tiles and their details, as before
Servers & clusters   #settings/infrastructure/servers[?kind=…]     one row a place: name · kind · environment · access + its check · last seen by dop · open findings · Run check / Read now / Check
Workers              #settings/infrastructure/workers[/<task>]     the worker pools, the workers now and before, a worker's screen
```

**2026-12-26 (owner): one page for places.** Cloud accounts is no item of its own: it is the **Clouds** chip of
Servers & clusters (`?kind=cloud`: one row an account, as the item had it: what was read, its environment as a
select, how it signs in and its check, Check, Read now; cards on a phone). The chips are **All · Servers · Clusters ·
Clouds · Needs attention**; All has the cloud accounts as places too; the chip pressed is written into the address
(`history.replaceState`, the rest of the query kept). `#settings/infrastructure/clouds[?…]` and `#fleet/clouds` land on
`#settings/infrastructure/servers?…&kind=cloud` (replace, query kept). The adds are in the page head (the Settings
"+ Add" is contextual, a map per item: `SET_ADD`): **+ Add server**, **+ Add cluster**, and on Clouds **+ Add cloud
account** (Connections → Every sign-in → Cloud). Health & build, Workers, Pollers, Hyperhands, Devices & sessions,
Spend & budget and Estimates have no add; the other items keep `#config/new`.

- **Access and its check.** Each row's Access cell ends with the credential check the place rests on, from
  `GET /api/credentials`: the credential of its ssh tool server (`spec.credential`), and the credentials of the systems
  (`GET /api/services`) its tool server and its sources read through, matched by name: "ok · checked 5m ago", *failing*,
  *not checked*; "—" when none covers it (a cluster agent, the cluster dop runs in). A cloud account's is its last
  Check access.

- **Servers & clusters** is built from `GET /api/fleet`, `/api/fleet/servers`, `/api/fleet/clusters`, the ssh tool
  servers, `/api/prod?subjects=1`, `/api/cloud`, `/api/credentials` and `/api/services`; nothing new is read. Access says how dop reaches a place: ssh (write: a task's
  commands, after approval; every command when the host is production) or Kubernetes / the sources' reports
  (read-only). Open findings links to `#inbox/findings?q=<name>`. Chips: All, Servers, Clusters, Clouds, Needs
  attention; a search; **+ Add server** (`#config/new/ToolServer`) and **+ Add cluster** (the DOP Cluster Agent code)
  in the head. A name opens the place's Status tab (a cloud account's: its credential).
- **The Status tab** is the first tab of a host's and a cluster's Knowledge node and the one it opens on
  (`#knowledge/node/host|cluster/<name>?tab=status`); other kinds keep Facts first and have no Status tab. It shows
  what the Fleet server and cluster pages showed, read live from the same APIs: a few lines first (state, alerts
  firing, disk, load and memory, last read by dop, access, the source), the environment and a person's choice, then
  the SKT parameters, the alerts, the nodes, security and cost, workloads. Besides **Run check** (below) it runs
  nothing; a cluster's **Read now** is off and says when its next read comes (the DOP Cluster Agent sends its
  inventory every minute by itself, the operators' sources are read every 5 minutes; there is no read on demand). A learned host or cluster dop reads nothing
  live of opens on Facts. A place dop reads but has learned nothing of gets a small page of its own (the path
  Knowledge › Servers & clusters › name, its Status tab only) that says so.
- **The map of places is gone**; the map is Knowledge's alone. The environment choice moved from the card backs to the
  Status tab, and for a cloud account and a worker pool to a select in its row of Clouds and Workers (the
  same `POST /api/prod/env`, subjects `cloud:<name>`, `pool:<name>`).
- **Run check on a server** (owner 2026-12-26; `server-check.ts`): a person reads a host's state now over the SSH dop
  already has, with no new way to run commands. The fixed set is `uptime`, `free -m`, `df -hT`, `df -i` and
  `docker system df` (optional: its absence is no reason against the check), and of it only what a permission rule of
  the Policy runs at once on that host (§5.10.17: `allow` with `run: auto`, decided by `decideSsh` as an agent's
  `ssh_run`, so the built-in never rules, sudo, secret files, a stopped host key and the kill switch stay in front). A
  command a rule asks for, runs once per task, denies, or that no rule names, is not run and nothing is asked. No
  host of an ssh tool server, no pinned host key, or no rule that runs `uptime`, `free` or `df` at once: no check, and
  the button is off with the reason (*no SSH access to this server* / *the rules don't let dop run read-only checks
  here: Settings → Rules*). `GET /api/fleet/servers/<name>/check` says whether it can run (the name is a Fleet server
  with its aliases, or an ssh host by name or address), the commands and the last check; `POST` runs it: a person
  only (signed in to the dashboard or a terminal they signed in; an API token or an agent gets 403), one check a host
  a minute (429 with the seconds left). Each command runs as every ssh read (`runSshCommand`: the key for that command
  only, redacted and cut output, an `ssh.ran` audit row as the person); one `server.check` audit row keeps who, the
  commands, their exit codes and what was read (each filesystem with size, used, free, use %, inodes %; memory and
  swap; load; uptime; Docker's disk use), and the newest one (90 days) is the host's last check. It is shown on the
  Status tab (and fills its Disk and Load and memory lines) and on the row of Servers & clusters as a button.
- **Phones (≤600 px):** the rows of Servers & clusters (all chips, Clouds too) are cards (name, kind and environment
  first, then access, last seen, open findings, the actions); no sideways scrolling. The desktop table is unchanged.
- **Old addresses** land with their query kept: `#fleet`, `#fleet/overview`, `#fleet/map`, `#fleet/all` →
  Servers & clusters; `#fleet/servers`, `#fleet/clusters` → the same with that chip on; `#fleet/workers[/<task>]` →
  Workers; `#fleet/operators[/<name>]`, `#fleet/<source>`, `#fleet/devops`, `#sources/operators[/<name>]` → Operators;
  `#fleet/server/<name>`, `#fleet/cluster/<name>` → the Status tab; `#fleet/findings…` → Inbox → Findings. Core's
  links (the production bell, access requests, knowledge evidence) point to the new addresses.

> 2026-12-28 (owner: «всё сильно перепутано»): Sources, Settings → Access → Credentials, Settings → AI → Tools and
> Settings → AI → Connections are one menu item, **Connections** (`#connections`, docs/settings.md): one card per
> system with the tabs Sign-in, Reads, Tools, Checks, Advanced, and the views All systems, All sign-ins
> (`#connections/sign-ins[/stored|keys|cloud|checks]`), What dop reads (`#connections/reads`: the page described below)
> and Found on this machine (`#connections/found`). One add, **+ Connect a system**. `#sources…` lands there
> (`#sources/discover` → Found on this machine, `#sources/systems?view=checks` → All sign-ins → Checks,
> `#sources/systems?view=list` → All sign-ins → Stored by dop, `#sources/systems` → All systems, the rest → What dop
> reads).
>
> 2026-12-30 (owner: prototype A): **two tabs**. **Connected** (`#connections`): one list, one row per system, problems
> first; a row has its state, its sign-ins with their checks, tags of what dop takes from it (Tickets, Alerts, Findings,
> Docs, Knowledge base, Skills, Tools) and, for a code host, its repositories. Opened in place a row holds what the
> system's page had in tabs (Sign-ins with Test, Rotate, Edit, Remove, the fix first when failing; What dop takes from
> it with Run now and Turn off; Tools for agents; Check history; Advanced) and its repositories (roles, Edit, Remove, Add
> repositories, the knowledge-base sync card with Read now). Filters `?f=look|reads|code|tools`; `?open=<system>&part=`.
> **Every sign-in (audit)** (`#connections/audit[/stored|keys|cloud|models|unused|checks]`) is All sign-ins with its
> Checks; **How each is read (pollers)** (`#connections/pollers[/<id>]`) is the Pollers page. **Add**
> (`#connections/add`): Suggested from this machine (Found on this machine), then the catalogue with search; the form is
> `#connections/add/<system>`. Old addresses land with their query: `/systems`, `/sign-ins[/…]`, `/reads[/sources]`,
> `/reads/pollers[/…]`, `/repositories[?host=]`, `/found`, `/<system>[/<tab>]`, `#connect[/…]`. The "Sources" page
> described below is Connected → Tickets & alerts now; its cards by connection are the rows of Connected.

**Sources** (`#sources`), built from `GET /api/pollers?range=24h`, `GET /api/settings/operators`, `GET /api/services`
and the resources; nothing new is read for the page.
- **Feeds**: one row per Intake (Jira, Linear, Gitea issues), Slack intake and Source (SKT, Alert Operator, Subnet
  Operator, Alertmanager pull or push, Scout and any later operator). A row is folded to one button (owner 2026-12-19:
  less on screen): its name, its state chip, a 24-hour sparkline of the volume by hour (errors in red) and one line, the
  last error or else the last look with its age and the events today. A click, Enter or Space opens the rest
  (aria-expanded, aria-controls): what it is, the last look, events today, who switched it last (its owner in practice),
  links to its poller page, its settings and its dashboard, and its switch (on/off with why; proposals for a second
  person as before, a row with a waiting proposal starts open). Open and folded rows stay so while the page redraws.
- **States**: *flowing* (on, the last look worked and is recent), *silent* (on, but no look yet, a pushed source that
  has not heard from its sender, or the last good look is older than three intervals), *failing* (the last look failed,
  or the resource needs a fix), *paused* (off after it ran), *never on* (off and never ran; a waiting proposal says so).
  Sources has no bar of them and no filter (owner 2026-12-22): the page is Systems, then one folded line "Last 24 h:
  N items read · N checks · N handed on · [n of N feeds failing ·] n of N feeds silent · N failed — Details ▸" with
  the chart and the six tiles inside; above Systems only a failing operator is named (see Settings → Infrastructure → Operators). No jobs
  line and no Workers link: the tasks are in Inbox → Tasks, the workers in Settings → Infrastructure → Workers.
- **Systems: Cards | List | Checks** (owner 2026-12-22; Checks 2026-12-26): the only place for connections; Settings → Infrastructure has no
  Connections item, and `#settings/infrastructure/connections` (and the older `#settings/connections`) lands on
  `#sources/systems?view=list`. **List** is every stored connection as a table: name, kind, address, what it signs in
  with, status, last check, used by, and Edit (its page: replace the credential, try a query, Test, Delete), Test and
  Delete in the row, through the same calls (`/api/connections/save`, `/test`, `/delete`); connections copied
  without their secret follow (a new one: + Add → A system or a connection). A connection's page goes back
  to the List. The secrets themselves stay in Connections → Every sign-in (Sign-ins until 2026-12-26;
  `#settings/access/sign-ins[/…][?…]` lands on `#settings/access/credentials[/…][?…]`); a card links to each
  Credential it uses ("Credential: <name>").
- **Checks** (`#sources/systems?view=checks`; on Health & build until 2026-12-26, owner: Health is about dop itself):
  every credential check of `GET /api/credentials` in one table: credential, status, how it was checked, when, the
  detail and the fix (each is test-minted every 30 minutes and revoked at once). Each card shows the checks of its
  credentials ("Credential check: ok · checked 5m ago", *failing*, *not checked*; else the last test of its connection)
  and **Test connection** (`POST /api/connections/test`, the call of the connection's page). The old
  `#settings/infrastructure/health/credentials` (`/checks`, `/probes`, and `#settings/health/credentials`) lands here.
- **Health & build** (`#settings/infrastructure/health`) is about dop itself: the store block, version and build, the
  drift review, the pollers (one line: on, failed last time, inline or in pods; the poller pods when core reads for
  them). The credentials are one line: "Credentials: N work, M failing · open in Connections". No **+ Add**.
- **Cards** (the default; owner 2026-12-22: Connections and Tickets and chats were one thing seen twice): one card per outside
  system dop works with (Gitea, Jira, Linear, Slack, a GitHub App, Claude, this cluster, other clusters, an SSH key,
  monitoring…), built from `GET /api/services`. The head of a card is how dop signs in to it and whether that works now,
  with **Test connection** and Open. Under it, what dop uses it for:
  - *Tickets from*: each Intake that reads through it, with what it reads (repository, JQL, teams, channels), the
    items of 24 h and the hour of the last one (from the pollers' history, never estimated), and its feed row (state,
    switch, approval, links) as above.
  - *Code access*: each Credential made from it and the Agents and Playbooks it is given to (from their specs).
  - *Tools*: the ToolServers that sign in through it, with their tools, tiers and the agents that have them.
  - *Operators read through it* (a link to the operator's tile), *The model*.
  An intake that fails or was never set up turns its card red and says which tickets are not read. A stored connection
  nothing uses says "Not used by anything" and links to where it is removed. **+ Add** on a card offers the uses its
  provider can have (tickets, code access, tools) and opens the editor with a draft through the same connection: the
  secret is never entered again. A new system (+ Add → A system or a connection) is a connection first, then its uses. Cards with tickets come
  first, then by state (trouble first), then by name. They start folded (owner 2026-12-19): only the cards with tickets
  or trouble show, with one segmented bar (ok, need attention, not set up) and "Show all (N)" (aria-expanded); a part of
  the bar opens the list with only those. The choice is remembered in the browser; `#sources/systems`,
  `#sources/connections` and `#sources/tickets` open them (the old `#settings/services` and `#services` lead there).
  The raw lists stay in Settings (Access → Credentials) and link back here.
- **+ Add** (the one add button of Sources, owner 2026-12-22; on `#sources/systems` it is **+ Add connection**,
  `#connection/new`, owner 2026-12-26): a system or a connection, tickets (Intake form), an operator or Alertmanager (Source form, and the operators not connected
  yet with their install steps), a cloud account, what was found on this machine.
- The foot of Sources is one line of links: Agents · Pollers · Credential checks (Systems → Checks) · Hyperhands service · MCP access.
  Stored logins are the List of Systems; MCP access and the Hyperhands link stay in Settings.
- The menu shows the number of failing feeds on Sources (counts kept 30 s; the Inbox header uses the same counts).
- **The Inbox header** (owner 2026-12-19: less text, bars instead of numbers): one row. The greeting is small; the one
  thing that matters is a single button "N need you →" to the first item (from another tab it opens Needs you first;
  when that item lives on another page, the knowledge quick questions, it opens that page; the count and the target
  come from one list), or
  a quiet "All clear" when nothing waits (the empty Inbox below no longer repeats it). No sentence repeats the count.
  Three thin bars with a short label, the exact numbers in the title, the aria text and a tip on hover and keyboard
  focus: *Spend* (role meter, today against the daily budget; ochre above 70 %, lingonberry at 100 %; no budget, no
  bar), *Sources* (one bar in segments sized by count: pine flowing, fog silent or off, lingonberry failing; a link to
  Sources; when a feed fails the label reads "N failing" and the failing segment pulses once, not with reduced motion),
  *Jobs* (role meter, running against the parallel limit; hidden when nothing runs). The row fits 390 px in two lines.
  The overview rail's *Today* no longer repeats them: the work-slot chips (the count on hover), "AI tokens" with the
  count on hover (link to Tokens), the mode.
- Keyboard: every row, chip and switch is a link or a button in reading order; the page fits 390 px.
- **Said once** (owner 2026-12-19): the number of things that need you is on the menu's Inbox item only. The Needs you
  tab has a dot (and "something waits" for screen readers); the rail's DevOps row has none.
- **Approval cards**: the tier and the environment are one chip ("W1 · staging", lingonberry for production); the wait
  is small at the end of the header. Approve and Reject only: the comment box comes after Reject is pressed, with a
  second Reject that stays off until there is text (a reject still needs a comment) and Cancel (Escape); Enter sends.
  Settings changes and a feed's waiting proposal use the same row. An open box holds the live redraw.
- **Kill switch**: no block at the foot of Needs you. A small "Stop everything" button (lingonberry outline) sits in the
  top bar of every page, a Tab stop after the theme button; it opens a dialog that needs a reason (the confirm button
  stays off until there is one; Escape closes, the focus goes back). While it is on, the banner on every page says why
  and has Turn off.

### 11.1 Pollers: the token economy of plain code (owner request 2026-12-18)

The architecture saves tokens by letting code talk to services through their APIs, and handing the model only what
needs judgement. The **Pollers** page (`#connections/pollers`, How each is read in Connections → Connected since 2026-12-30; the Pollers tab of Connections → What dop reads
since 2026-12-29; `#pollers` and `#settings/infrastructure/pollers` land there; `GET /api/pollers`) shows each such
component, so the saving can be seen and a component that stopped can be found. Each row of What dop reads shows its
poller's last look, next look and today's errors, with Turn off / Turn on.

- **Components** (`packages/core/src/pollers.ts`, one registry per profile):
  - **Intake**, one per Jira, Linear or Gitea intake: polls for tickets. A ticket already taken is settled by code; a
    new one is handed to triage (the model).
  - **Comments**, one per tracker intake: reads new comments on its open tickets. Core's own and ones seen already are
    settled by code; a new one is passed to its task.
  - **Filter**, one per Slack intake: Slack pushes; code routes ticket threads, keys, mentions and plain chatter
    (§7.1), the small model sorts the rest in batches. Its `slack-sort` tokens are the only model tokens a poller
    spends; two Slack intakes share them by what each handed on.
  - **Watch**, one per probe kind (CI checks, ticket status, HTTP, DNS, a time; §5.12): a look that keeps waiting is
    settled by code, an ending wakes the agent.
  - **Operator read**, one per Source (§5.11.2): the objects of the other operators (and skt-agent reports); none goes to
    the model.
  - **Scan**: the flow scan (§5.11.1), over the state, once a day or on a click.
  - **Check**: credential probes (§9.1.3). **Sync**: credentials copied into the Secrets of external agents.
- **For each**: service, type, on or off and why (off in Settings, no connection, not readable here), how often, the
  last run (time, ok or the error, redacted, never a secret, and how many items it read), and today (UTC): runs, items
  read, settled by code, handed to the model, model tokens, and tokens saved.
- **Saved is an estimate**: looks × the tokens of one model turn that looks at a service + items settled by code ×
  the tokens a model would read for one item. The constants are in one place (`TOKEN_ESTIMATES`, with how each was
  chosen), served with the numbers, and the page says "estimate". At the top: today's items handled by code, handed to
  the model, and tokens saved.
- **Charts and detail** (owner request 2026-12-18):
  - The page lives under Settings: `#settings/pollers` and `#settings/pollers/<id>`; `#pollers` and `#pollers/<id>`
    redirect there.
  - **Overview charts**, all components together, for 24 hours (by hour), 14 days (default) or 30 days (by UTC day):
    settled by code vs handed to the model (stacked), tokens saved (estimate), runs (ok and errors, stacked), items
    read. Each row of the table has a small strip of its runs over the same range. Inline SVG in the single-file UI,
    no library; every chart has a title and a description, and every bar its numbers on hover and on keyboard focus.
  - **A page per component**: what it does and why that saves tokens, in plain words; the calls it makes (method and
    path template, never a host or a token), its interval and backoff, a link to its settings, the same four charts
    for it alone, and its last 50 runs (time, duration, ok or the error, read, by code, to the model; items pushed
    between two looks show as "pushed"). The descriptions are fields of the registry definition (`does`, `saves`,
    `calls`), written next to the code that makes the calls: the tracker modules (`JIRA_API`, `LINEAR_API`,
    `GITEA_API`), each watch probe, the source reader, the Slack service and the loop.
  - **Watches**: the overview lists every watch that waits now (task, kind, what it waits on, since, next look,
    gives up at, looks, errors); a watch kind's page lists those of its kind and the last 20 that ended, with how
    (condition met, can no longer hold, gave up, probe failed, cancelled) and the last thing the probe said. Fleet
    shows one line with the number waiting and a link here.
  - **Storage**: `poller_hour` (counters per component and hour, kept 7 days) and `poller_run` (the last 50 runs of
    each component, a ring trimmed on insert) in the store. Both are
    written in the same transaction as `poller_day`, so a restart loses nothing.
- **Counters** are kept per component and UTC day in the store (`poller_day`, kept 90 days), so a
  restart keeps today's numbers.
- **An intake's tickets** (owner 2026-12-31): its `read` adds up every open ticket of every look (two open tickets
  looked at once a minute are ~2,000 a day), so an intake's row also carries `tickets: { open, newToday }`: the open
  tickets of its last good look (null before one) and the tickets seen for the first time today (its `byModel` of the
  day: the intake's dedup hands a key on only once). Every page that shows an intake's day (the reader rows of
  Connections, the TUI, a poller's row and page) says "2 open · 0 new today"; the Pollers page keeps its read sums.
- **A new component** (an Alertmanager source, say) calls `register` once (name, service, type, interval, link to its
  settings, estimate keys, a state function) and `report` after every run (`ok`, `error`, `read`, `byCode`,
  `byModel`); the API and the page list it by themselves.

- **Run now** (§11.1.2): a button on every row, page and feed of a poller that dop asks.

#### 11.1.1 Pollers in their own pods (owner request 2026-12-18)

"Pull the pollers out of the operator into separate pods, but keep a way to run it with docker-compose on a MacBook."
Core (API, dashboard, the operator loop, model calls, chat, the database) stays one process; the pollers that only
*read* a service can run in processes of their own, one per group, from the same image.

- **Core stays the only writer.** A poller process opens no database. It asks core for its assignment, reads the
  services with the same client code core uses, and pushes what it read; core takes the result exactly as if it had
  read it (dedupe, ownership of ticket keys, policy, tasks, findings, the Pollers counters). Every decision stays in core.
- **Groups** (`--group`), one Deployment or compose service each:
  - `intakes`: the Jira, Linear and Gitea intakes and their comment readers. Core keeps the comment cursor and sends
    with each heartbeat which tickets to read and since when.
  - `sources`: Alertmanagers core asks (pull) and the operators in the cluster (SKT, Alert, Subnet Operator), listed
    with the pod's own service account. SKT sources with `machines: true` stay in core (their reports are in the store).
  - `checks`: the looks of the waits (§5.12: CI checks, ticket status, HTTP, DNS). Core keeps the wait state, the
    deadlines, the refusals (kill switch), the probe quota and the wake-ups; with each heartbeat a pod gets only the
    waits that are due now, each handed to it for three heartbeats (no other pod gets it meanwhile, and only that pod
    may report on it), with the sign-in of its own service only: GitHub or Jira, from the one stored connection of that
    service (`ConnectionService.watchSignIn`), sent only to that service's origin; http and dns waits get none. The pod
    pushes `probe` (pending, ok or failed, a capped line) or `error`; core settles it exactly as its own look (backoff,
    five errors in a row, the ending and the wake-up). A wait that ended meanwhile takes nothing. Clock-only waits
    (`until`) always stay in core. Core itself now signs GitHub and Jira waits in the same way (it asked GitHub
    anonymously and had no Jira site before).
  - `receiver` (its own command): the Alertmanager webhook (`POST /api/sources/<name>/alertmanager`) on an address of
    its own; it forwards to core's internal API with the source's token beside its own, and core checks the source
    token as on its own path. The address Alertmanagers reach is not the address people sign in at.
  - **Stay in core**, and why: the Slack filter (Socket Mode is pushed, and it calls the model and decides routing:
    a pod would only move a socket); credential checks (they mint and revoke with every root secret, which a pod would
    then hold); the flow scan (over the store's tables); credential delivery (writes credentials into Kubernetes Secrets);
    the state of the waits (in the store; only their looks move to `checks`).
- **Assignment.** `DOP_POLLERS=inline|external` on core (default inline: one container, nothing changes). With
  external, a poller says hello with a heartbeat (`POST /api/internal/pollers/beat`, every 15 s) and the answer is its
  assignment: the intakes and sources of its groups (or `--only` ids), their settings, and the sign-in of exactly
  those, nothing else. One poller runs at a time: a pod started with `--only` first, then the oldest. Core does not run
  what a live pod runs.
- **Fallback, never a silent gap.** A pod that missed 3 heartbeats is silent: core runs its group itself until a pod
  beats again. Before any pod has spoken, core waits 60 s after its start, then runs the group itself. Every change is
  logged and audited (`pollers.external`, `pollers.fallback`), shown on the Pollers page (per component: core or the
  pod's name and last heartbeat; a table of the pods: groups, last heartbeat, live or silent), on Health, and by doctor.
- **Pushes** (`POST /api/internal/pollers/push`): tickets, comments, the objects of an operator, the firing alerts, or
  an error (redacted in the pod and again in core). Each carries a once key: a retry after a lost answer is taken once.
  A pod may push only for what it runs now; everything is checked and capped again in core (tickets and comments
  5 000, objects 20 000, alerts through the same parser as a read of core). Retries with backoff (0.5 s to 15 s, 5 tries);
  a refused token ends the process.
- **Poller tokens** are a kind of their own (`poller-tokens.json`, `api token add-poller <name> --groups a,b
  [--receiver]`, `--receiver --no-pollers` for the receiver, or `--all-groups` asked for by name; or core's
  `DOP_POLLER_TOKENS_DIR` with one file per deployment: `intakes`, `sources`, `receiver`, made 0600 when missing;
  `DOP_POLLER_TOKEN_FILE`: one token for all, a laptop only, warned about by `serve` and `dop doctor`). They open only `/api/internal/…`: never a
  sign-in, a task, an approval or a config change; a person's token does not open the internal API. Role
  `group:<g>` limits the groups; `receiver` only forwards webhooks. `DOP_POLLER_TOKENS_DIR` has a fourth file, `checks`. Secrets reach a pod only in its assignment, are
  kept in memory, and every error text passes a redactor that knows them.
- **Internal port.** `--internal-listen 0.0.0.0:8771` (`DOP_INTERNAL_LISTEN`) serves only the internal API; the
  dashboard's port then refuses it. In Kubernetes a NetworkPolicy lets only pods labelled `devops-operator/role:
  poller` reach it; in compose it is not published.
- **Deployment.** `kubernetes/pollers/` (kustomize overlay over `kubernetes/base/`; the base moved there because
  kustomize refuses an overlay inside its own base's folder): Deployments `pollers-intakes`, `pollers-sources`,
  `pollers-checks` (1 replica each) and `receiver` (2 replicas, spread over nodes), the same image, a Secret and a
  service account each (only `pollers-sources` mounts a Kubernetes token), a NetworkPolicy each (egress to core's
  internal port, DNS, and the ports of their services; the receiver also takes ingress from labelled namespaces).
  `compose.pollers.yaml` adds the same four as services on a laptop: `docker compose -f compose.yaml -f
  compose.pollers.yaml up`.
- **Egress** (`DOP_POLLER_EGRESS`). A NetworkPolicy cannot name hosts. `direct` (default): each pod reaches its
  services itself, on the ports its policy allows (HTTPS outside the private ranges, which the installer narrows).
  `proxy`: the pods use core's egress proxy (the workers' one, `DOP_EGRESS`; core refuses to start in this mode without
  it). With every heartbeat core grants the pod `poller-<pod>` an allow-list it builds from the assignment: the Jira
  site, `api.linear.app`, the Gitea URL of the connection, the Alertmanager URLs, the Kubernetes API
  (`KUBERNETES_SERVICE_HOST`, for operator sources: the pod tunnels its API calls through the proxy, TLS end to end),
  the GitHub API or Jira of a wait's sign-in and the URL of an http wait; the ports are those of these URLs (one port
  list for all hosts of the grant). The pod reads every service through it (CONNECT for https, an absolute URI for
  http; redirects are not followed). Pods gone silent lose their grant at the next heartbeat.
  `kubernetes/pollers-egress-proxy/` sets the mode, replaces the pollers' egress rules with core's internal port, the
  proxy port (3128) and DNS only, and lets pods with the poller label reach core's 3128. `compose.pollers-proxy.yaml`
  does the same with an internal network that has only core. dns waits still use the cluster's resolver.
- **Receiver limits.** The receiver is stateless and may run in several replicas: core takes a webhook by the alerts'
  fingerprints, so the same webhook through two replicas is one alert. Each replica keeps a token bucket per source
  (default 1 a second, bursts of 60: core's own limit) and one for all sources (20 a second, bursts of 200; at most
  1 000 sources remembered), answers 429 with `Retry-After` before core sees anything, and refuses a body over its limit
  (default and at most 1 MiB) with 413; a refused webhook takes no token. Slow senders are cut off (headers 10 s, the
  request 30 s).
- **Toolbox digest.** `dop server toolbox pin [--image <ref>] [--from auto|local|registry]` prints
  `DOP_TOOLBOX=<image>@sha256:…` for `DOP_TOOLBOX`: the digest from Docker (`RepoDigests`) or the node's containerd
  (`crictl inspecti`, `ctr -n k8s.io images ls`: the image worker pods run with `IfNotPresent`), else the registry's
  manifest digest of the tag (anonymous pull token). doctor warns while `DOP_TOOLBOX` is not pinned.
- **Profiles.** A poller pod reads for one profile: `poller --ws <name>` talks to `/w/<name>/api/internal/…`, with a
  poller token of that profile (its `poller-tokens.json`, or the shared `DOP_POLLER_TOKEN_FILE` /
  `DOP_POLLER_TOKENS_DIR`, which every profile of the serve accepts). A profile made in Settings → Profiles (§9.1.6)
  has no pod at first: core runs its pollers inline after the grace period, until a pod with `--ws <name>` beats. To
  give it pods, copy the four Deployments of `kubernetes/pollers/` with a name suffix and `--ws <name>` in their
  arguments.
- **Next** (not built): the chat and model calls as a worker of their own behind the same internal API; several
  profiles in one poller process.
- **Pollers in Go** (2026-12-22, [pollers-go.md](pollers-go.md)). The three poller groups can run `dop-pollers`, one
  static Go binary (`pollers/`, image `images/pollers/`: distroless, non-root, read-only root, amd64 and arm64) instead
  of the core image: the same flags, the same protocol and the same pushes, checked by one set of recorded fixtures
  that both the Node and the Go runner must pass (`pollers/testdata/parity/`). The three Deployments stay (a token,
  a service account and a NetworkPolicy each); only their image changes, per role (`kubernetes/pollers-go/`). The
  Node pollers stay in the core image for one release as the fallback; the receiver stays in Node.


#### 11.1.2 Run now (owner request 2026-12-29)

"Run now for the pollers": look at a service now instead of at the next interval, and see what came of it.

- **Where**: a **Run now** button on each row of the Pollers tab (under its last run and next look), on a poller's
  page (Last run, Next look, Run now), and on each feed of the Sources tab of What dop reads. It says **Running…**
  (with the pod's name when a poller pod runs it), then the first look after the request, in place: `Done in 420 ms:
  3 tickets read, 1 new`, or `Failed: <the error>`, or that no look came back in 75 s. The page is drawn again, so the
  last and the next look follow. The state is kept per poller while the page changes.
- **Which**: every component with a `runNow` in its registry definition: intakes and their comments (one look at
  both), Sources that dop asks (not a pushed Alertmanager), watch kinds while a wait of them is set (every wait of the
  kind is due at once; its backoff goes on from there), cloud accounts, the flow scan, the credential checks and the
  docs import. Not: Slack (pushed), credential delivery (every loop tick), clock waits (a time, a person's answer). The
  row says why (`run.why`), and the button is not shown.
- **API**: `POST /api/pollers/<id>/run` → 202 `{ poller, name, at, where, said }`. A person signed in (the dashboard,
  a terminal they signed in), approver or not: it only reads sooner what dop reads anyway. An API or MCP token, an
  agent or a seat only when the Policy says so: `spec.pollers.tokensRunNow: true` (default false), else 403. Refused
  in words: 404 an unknown poller; 409 the kill switch is on, it is off, it cannot be run on demand, or it has nothing
  to read now; 429 within 30 s of the last request for it (`Retry-After`; across a restart too, from the audit); 402
  with an ended licence (as every change). Every request taken is audited (`pollers.run`: who, the poller, core or
  `pod:<name>`). `GET /api/pollers` rows carry `run: { can, why, asked }` and `next` (the last look + the interval).
- **How**: core makes the poller due (its next-poll time, the scan's or the probes' clock, the watches' `nextAt`) and
  wakes its loop at once (`Daemon.wake`: the sleep ends; a request during a tick skips the next sleep; the cloud
  poller's minute sleep ends too). A poller a pod runs (DOP_POLLERS=external) is handed to that pod in `now` of its
  next heartbeat's assignment (once; a request no pod took in two minutes is dropped); the pod runs it in that round
  whatever its interval (with the store cluster: the lease still holds, the period mark does not). The waits need
  nothing new: they are due in core, and a checks pod gets due waits. Nothing else changes: no new port, no new route
  on the internal API, NetworkPolicies as they are; the pods learn it on the heartbeat they already send every 15 s.

### 11.3 Device sign-in and the terminal app (owner request 2026-12-19)

The owner runs dop from a laptop terminal as well as from the dashboard: `dop tui` ([tui.md](tui.md)).

- **A terminal signs in as a person, never as a bot.** `dop login <address>` asks for a sign-in (`POST /api/device/start`,
  no sign-in needed, limited per address) and shows a code `ABCD-EFGH` and the address `#device/ABCD-EFGH`. The person
  opens it in the dashboard, **signed in with their name and one-time code**, checks the code and the device name and
  confirms (`POST /api/device/approve`) or denies. Only such a person confirms: an API token, `DOP_TOKEN`, a token's
  dashboard session, an MCP token, a seat or another terminal is refused (403/401). The terminal polls
  (`POST /api/device/token`, RFC 8628 style: `pending`, `slow_down`, `denied`, `expired`) and gets its session once.
- **The session** is the person's, bound to the device name: an access token `dopd_…` (1 hour) and a refresh token
  `dopr_…` (30 days from its last use, 90 days at most). `POST /api/device/refresh` rotates both; a refresh token used
  a second time ends the session (a copy exists). Only SHA-256 hashes are kept, in `data/<profile>/device-sessions.json`
  (600). Requests wait 10 minutes, in memory.
- **Acting:** a device session acts as the person with the roles they have at each request; removing the person
  (`api user rm`) ends every device of theirs. It counts as the person where the dashboard does (answering decisions).
  A self-approval (solo owner) from a terminal needs the typed name (the dashboard, since 2026-12-25, only its button)
  **and a fresh one-time code**
  (`totp` in the body). Seats, MCP and API tokens stay refused on every approval path.
- **Settings → Access → People → Devices & sessions** lists the sessions (the person's own; a W1 approver sees and ends everybody's) and revokes
  them at once (`POST /api/devices/<id>/revoke`); `dop logout` ends its own (`POST /api/device/logout`). Every step is in
  the audit: `device.approved`, `device.denied`, `device.signin`, `device.revoked`.
- **For slow links:** `GET /api/audit?last=N` (the newest rows) and `GET /api/tasks/<key>/session/stream?tail=N` (the
  newest lines of a worker session, then live).
- **The same simpler screens as §11.0** (owner 2026-12-19, dop 1.2.0): the Inbox starts with "N need you →" or "All
  clear" and thin bars (Spend, Sources in segments, Jobs only while jobs run), numbers only on `i`; Sources has one bar
  of the feeds by state and one folded row per feed with a 24-hour sparkline (`Enter` unfolds it, `o` switches it with
  a reason); the count of what needs you is on the tab only; an approval shows one chip "W1 · staging" (production in
  lingonberry), Approve asks nothing, Reject asks why and stays off until there is text. `!` on every screen stops
  everything with a reason (`POST /api/kill`, the same rules: anyone stops, W1 approvers start again); a banner on
  every screen says why while it is on. Bars are Unicode blocks, ASCII on 16-colour terminals and in a non-UTF-8 locale.
- **Profiles and quick answers** (owner 2026-12-20, dop 1.2.1). `P` lists the profiles this session may open
  (`GET /api/profiles`, with what needs you in each) and switches to `/w/<name>` with the screen in view kept; the
  session stays the one signed in to (refresh and logout go there), and a session signed in at `/w/<name>` switches to
  `/w/<other>` on the same origin. The person's name and the modes (solo owner, anyone approves) are only in the help
  (`?`), not in the header. **Screen 8, Knowledge,** is §5.6.8 in the terminal: one question a screen with its prepared
  answers, the recommended one first with its why; keys `1`–`9` answer, `s` skips (7 days), `e` shows (and on this
  computer opens) the item's address in the dashboard, `u` undoes. An answer is sent 10 s after the key, at the next
  answer, on leaving the screen or the profile, or on quitting. Opening the screen starts the wording run as opening
  the page does. The Inbox shows the one line "Knowledge: N quick questions →" (Enter opens screen 8), and "N need you"
  counts what the dashboard's list counts (the quick questions as one). The server's rules are unchanged: a device
  session is the person; API and MCP tokens are refused.

### 11.0c The order of Needs you: Approve above Answer (owner 2026-12-29)

Inbox → Needs you is sorted in four groups, top to
bottom, defined once in core (`needs-order.ts`, `needSortKey`; `/api/inbox` has `needOrder`, the dashboard sorts by
it, the voice answer `whats_waiting` too):

1. **Approve**: a step of a task, a settings change (also a right the chat asks for), a server command, a SQL change,
   an issue to file, a profile change, sign-ins to connect, a fix dop drafted (fix ready, the same cause again, a draft
   to run).
2. **Answer**: a decision, a task's question (Before I start, an agent's ask), dop's clarifying question, a task nothing
   fits, a failure with no playbook.
3. **The rest**: a blocked task, a message to send, new critical/high findings, a locked or broken credentials file,
   work that waits on an issue, a failure to investigate.
4. **Knowledge**: the review questions (§5.6.9: the group with its one-click answers).

Within a group: production first (a step in an environment whose name starts with `prod`), then urgency (critical
first), then the oldest first; the sort is stable. The pinned Production row (§11.6) stays on top while production is
red. "N need you →" goes to the first of them in the same order.

**Security folds, Select all (owner 2026-12-29).**
The Security group below the rows is a fold like the others: folded from 4 findings on until the person opens it (the
choice is kept per person), its preview the first finding; the row "N new critical/high findings · Review →" opens it.
Every group of findings with a bulk bar has **Select all (N)** on top (half-ticked when some are ticked): Mute…, Mark
seen (Ward findings: `POST /api/findings/act {action: seen | unseen, ids}`, a person only, audit `finding.seen` /
`finding.unseen`) and Ticket each act on all of them; Mute and Mark seen have one Undo for the batch (unmute, unseen);
a filed ticket stays in its tracker.

### 11.3a Menus: one place each (owner 2026-12-29, the menu audit's proposals 1–5)

- **One connect flow.** Connections → Add (`#connections/add`; `#connect` until 2026-12-30, which lands there) is the only form: a system that signs in with a stored token
  (GitHub, GitLab, Bitbucket, Gitea, SSH, Jira, Linear, Slack, Alertmanager) takes a new one in its step 1 (**A new
  sign-in**: the token is stored as a connection first, then the bundle signs in with it). Every system is an equal
  card on that one page (owner 2026-12-29), under the
  headings Code & CI, Clouds, Clusters & servers, Tickets & chat, Monitoring, Databases and AI models, with a search
  on top (its name, what it is, or a word such as `postgres`, `k8s`, `vllm`; Enter opens the one match; `#connect?q=`
  fills it). Each card: a monochrome mark drawn in the page (no logo is fetched; simplified glyphs in the skin's
  accent), its name, one line of what dop does with it, and its state: **Connected · N** (the card opens its place in
  Connections, **+ Another** the form), **Needs a look** (a sign-in fails or nothing came lately), **Not set up** (the
  card opens its form). The providers stored as a connection (a GitHub App, Plain Git, Jenkins, Azure, Google Cloud,
  a database, Claude, an own model server, Loki, Grafana) have cards there too: `#connect/other/<provider>[/<name>]`
  stores one, under the name a credential expects when given; AWS and Prometheus store theirs from their system's
  step 1. The old list page `#connect/other` (Something else) lands on `#connect`. The old "Connect a service" (`#connection/new[/<provider>[/<name>]]`)
  lands there (`connectHref` in `connect-system.ts`): a provider whose system takes a token at `#connect/<system>?token=<provider>`,
  a name or any other provider at `#connect/other/…`. `#connection/<name>` stays the page of a stored connection.
- **Pollers** is the Pollers tab of Connections → What dop reads (§11.1); Settings → Infrastructure has no Pollers item
  (its search still finds it).
- **Recently deleted** is an item of Settings → Workspace (`#settings/workspace/deleted`; `#settings/deleted` lands
  there); the link at the foot of the Settings start is gone.
- **Inbox → Findings** says "Proposals" once, on its tab: the tab starts with Scan now and what a scan does; the open
  findings are the folded **Every open finding (N)** (folded at first, as before), the tile is **Open**.
- **Knowledge.** With no tree, the start templates are on the Tree tab; the Overview is one line, "No tree yet → start
  one in Tree".

### 11.4 Canvas (removed 2026-12-29)

The Canvas view (`#canvas`, one map of the whole profile, phases 1 and 2 of 2026-12-19/20) is gone (owner 2026-12-29).
There is no switch in Appearance, no `DOP_CANVAS` and no `ui.canvas` on `/api/me`. An old `#canvas` address opens the
Inbox. The kept preferences `canvas`, `canvasLayer` and `canvasCostDays` are ignored when read and dropped without an
error when an old page still sends them (§11.5).

### 11.5 Preferences on the server (owner decision 2026-12-20)

A person's look is kept on the server, per person: the same in every browser they sign in from and in the terminal
app. `GET /api/me/prefs` gives `{ global, profile, stored }`; `PUT /api/me/prefs` takes `{ global?, profile?, migrate? }`
(null removes a key). Only a person: a dashboard session made with a code, a device session (`dop login`), or the
local no-sign-in mode; API tokens, MCP tokens and seats get 403.

- **Keys** (core `prefs.ts`, each with its own check, never free text). Global: `theme`, `bg`, `chatPanel` (beside the
  page or a drawer), `chatFolded` (the chat beside the Inbox and a task's page folded to a rail), `tui.numbers`, `tui.start`, `tui.ascii`. Per profile: the ranges of Today, Improve,
  Usage and Pollers, the knowledge map's layers, the task state filter, Our development and Connections open or
  folded, the Connections and feeds filters, and sections folded by hand. The global scope holds nothing that names
  a profile's things, because two client profiles may have a person of the same name.
- **Moving from the browser.** On the first visit after the update the browser's own choices go to the server
  (`migrate: true` writes only keys it does not have yet); from then on the server wins and the browser's
  localStorage is only the fast copy the pages read. A server without preferences, a token session or no network:
  the browser keeps its choices as before. `GET /api/me` says `prefs: true` when the server keeps them for this
  session, and only then the page asks.
- **The terminal app** reads `tui.numbers`, `tui.start` and `tui.ascii` at start and writes `tui.numbers` on `i`.
- One 600 file in the data root (`ui-prefs.json`), at most 16 KiB per person.

### 11.6 Production health: the bell (owner request 2026-12-21)

A red bell in the top bar of every page when something is wrong with production (environment = production). Code only,
no model call, $0.

**Environment** is an attribute of every server, cluster, worker pool, cloud account, source and service. dop reads it
from what exists, a person's choice first:

| Where | Read from |
|---|---|
| a person | the Status tab of a server or a cluster → Environment (who, when, why; audited `prod.env`), kept in `prod.json` beside the profile's state |
| CloudAccount | `spec.environment` |
| ssh host of a ToolServer | `production: true`, `environment`, a tag prod / production / staging |
| Intake | `spec.environment` |
| Service | `environments` when it names one; a cluster that runs a Service of one environment gets that environment |
| DOP Cluster Agent | node labels (`env`, `environment`, `app.kubernetes.io/environment`, `deployment.environment`) all nodes agree on; namespace labels (a cluster with a production namespace is production) |
| alerts | the same labels on any alert about a host or a cluster (label `cluster` or `monitor`) |
| knowledge | a confirmed fact "env: production" / "environment is staging" on a node named like the place |
| inherited | the servers of a cluster, a source that reads a cluster |

Spellings are one: prod, prd, live, prod-eu → production; stage, stg, preprod, uat → staging; dev; test. When places
disagree, production wins (a place that runs anything of production is production). The rows of Servers & clusters show the chip.

**Signals** (production and staging):

- a firing alert (Alertmanager and Alert Operator sources) whose labels, host or cluster are production, at severity
  warning or above (critical, high, warning; info and none are left out; an alert without severity counts as warning);
  an alert about an address (a blackbox probe) is a probe signal;
- a production server whose skt-agent is silent, a production cluster whose DOP Cluster Agent is silent;
- a production source (or intake) that fails, a pushed Alertmanager source that went stale;
- a new or changed critical or high Ward finding on a production cluster (not marked seen);
- an SKT rollback on a production server in the last 6 hours;
- a dop task whose environment is production that failed in the last 24 hours.

Each has a link (the Status tab of the place, the operator dashboard, the task), the time it began (the alert's
startsAt, the agent's last call) and the time dop first saw it. A finding a person muted raises nothing.

**Flapping guard**: core checks every 30 s while the profile runs (and when /api/prod is read and the last check is
older). A signal is raised when it was seen in two checks in a row or for two minutes; it clears the same way. Raised
and cleared signals are audited (`prod.raised`, `prod.cleared`) and go to `ProdWatch.onChange`, the hook a notifier
(Telegram, later) attaches to; nothing is sent outside yet.

**Mute** per signal with a reason and 1 h, 4 h, 1 day, 7 days or until it changes (no "for good" for production), in
the finding mutes' table under the key `prod:<id>`; audited `prod.muted` / `prod.unmuted`. Only a person signed in to
the dashboard (or a terminal a person signed in) sets environments and mutes; API tokens, MCP tokens and seats read only.

**UI**: the bell sits next to the live dot: grey when production is fine, red with the count and a gentle pulse (none
under prefers-reduced-motion), amber for staging-only problems. A click opens "Production": what, where, since,
severity, Open, Discuss (the finding's or the task's chat), Fix (a finding: a dop task that proposes the fix), Mute;
"All clear since …" when fine; production problems first, staging apart below. While red, Inbox → Needs you pins a red
Production row on top (and #inbox opens on it); it counts as one on the tab, the menu and the Needs you tile, and the
tile reads "Production: N problems" in brick, never "All clear",
the tab title starts with "● " and the favicon gets a red dot. On a phone the bell is in the first row next to Stop.
The terminal app shows a red `PROD n` (amber `STG n`) in its title bar.

**API**: `GET /api/prod` → `{ status: red|amber|grey, count, staging, problems[], muted[], pending, since, checkedAt,
production[] }` (`?subjects=1` adds every place with its environment and where it was read); `POST /api/prod/env
{ subject: "<kind>:<name>", env | null, reason? }`, `POST /api/prod/mute { id, reason, for }`, `POST /api/prod/unmute { id }`.

## 12. Delivery

- `docker compose up` (`compose.yaml` at the repository root, built in M7):
  - **Core** is `ghcr.io/aivandrago/devops-operator` (`images/core`); the workers use the toolbox image (§4).
    - Both are published from `main` for amd64 and arm64, with SBOM and provenance, and signed with cosign keyless.
  - **Container:** user `node`, a read-only root (tmpfs for /tmp and HOME), no capabilities, no new privileges.
  - **Port and folders:** the port is published on the host's 127.0.0.1 only. The working folder is `/op`, with
    resources in `/op/agents` and the `data` volume in `/op/data`, so `docker compose run core <command>` needs no flags.
  - **Model:** Claude, through the subscription (`CLAUDE_CODE_OAUTH_TOKEN`) or an API route (a `ModelConfig`). The CI
    image check runs it with the scripted test fixture (`packages/core/test/fixtures/scripted-model.json`).
  - **Workers** (`compose.workers.yaml`, built in M7):
    - `docker-proxy` is the only service with the Docker socket. It runs as `node` with the socket's group and has no network.
    - The workers' internal network is `dop-workers`. Core joins it and runs the egress proxy on `:3128`.
    - `serve` takes the same settings as flags or env (`DOP_DOCKER`, `DOP_TOOLBOX`, `DOP_WORKER_NETWORK`, `DOP_EGRESS`,
      `DOP_EGRESS_URL`, `DOP_KEYRING`, `DOP_DB_RUNNER`, `DOP_DB_NETWORK`).
    - sql_query's db-runner containers (§5.10.13) join Docker's default `bridge` network; the docker-proxy lets only
      the db-runner image (`--db-image`) join it (`--db-network bridge`).
    - With workers configured, a CLI command never runs commands on its own host: `task new` queues the ticket, and anything
      else gets "commands run only in workers".
  - **Credentials** (`compose.keyring.yaml`):
    - the host bridge's socket folder is mounted into core, and core runs as the bridge's uid (Linux, `SO_PEERCRED`);
    - Docker Desktop on macOS cannot reach a host socket, so there core runs from source for credentials.
  - **CI:** a CI job builds the image on every change, runs compose, and drives a task to Done through the API.
    With `compose.workers.yaml`, it also checks that a step's command ran in its own hardened worker on `dop-workers`.
- `dop admin doctor` checks the install before the first run.
  - Each check is one line, ok, warn or fail, with the command that fixes it. It exits 1 when anything fails.
  - **What it checks (built in M7):**
    - Node, the store, the resources, and whether the folder differs from what is saved;
    - the state's audit chain and who can sign in;
    - the Claude route and its credential (names only, never values) and the keychain items the credentials need;
    - which operators are on, Docker for workers, and the policy's autonomy.
  - `--online` also reaches the enabled Jira and Slack intakes over HTTPS.
  - Checking each integration's scopes comes with the integrations' own probes.
- **Dry-run mode** (default on first install): it does everything up to Plan and posts the plan to the UI only, without writing to
  Jira or Slack. This lets the team see what it would do for a week before turning it on.

## 13. Releases

- **v0.1 (MVP)**: Claude Agent SDK core with both access modes (subscription first), MCP client wiring + `devops-operator-mcp`, Jira intake + epic groups, Slack Socket Mode watch/reply with channels (or `auto`) and team-group mentions (§7.1), GitHub + Bitbucket, AWS,
  the UI board + task view + approvals, playbooks P0, P1, P3, P5 and P6, dry-run, audit, kill switch;
  **declarative resources in Docker mode** (§5.10.3: loader, JSON Schema, `validate`, catalogue view).
- **v0.2**: GCP, Kubernetes/Argo, Confluence write, P4, P7, P8, stand-up, team memory UI, Bedrock/Vertex routes.
- **v0.3**: Terraform Cloud/Atlantis, Vault, observability read, P2, P9, P10 and P11, four-eyes approvals.
- **v0.4**: A2A in and out (§5.10.5), `import kagent`, more `ToolServer`s from the catalogue.
- **v1.0**: **Kubernetes mode** (§5.10.4: CRDs, controller, a Pod per task, IRSA/Workload Identity), hardening, signed images, a public resource format, docs.

## 14. Risks

- **Prompt injection** through ticket text, comments or Slack. External text is treated as data. Tiers are enforced by the
  policy engine outside the model, so injected text cannot raise the tier.
- **Over-broad credentials**: a playbook must declare the narrowest scope it needs, and `doctor` warns about admin-level tokens.
- **Workspace rules**: a bot in a company's Jira or Slack needs the admins' consent, and some companies forbid sending
  code or tickets to an external model provider. That is the reason for the Bedrock/Vertex routes and the local-only design.
- **Model cost**: unbounded agent loops are expensive. Per-task and per-day budgets help, and so do model choice per role and prompt caching.
- **Silent drift**: when the agent fails, it must leave a clear state: a comment with what was done and what was not.

## 15. Open questions for the owner

- ~~Q1~~: answered 2026-12-04. **Jira Cloud** (Confluence Cloud assumed): REST v3, API token or OAuth 2.0 (3LO), Atlassian MCP.
- ~~Q2~~: answered 2026-12-04. The bot gets **its own accounts**: a Jira user and a Slack app/bot user.
- ~~Q3. Claude access~~: answered 2026-12-04. Both modes are built (§5.2), and the first install uses the subscription.
- Q4. Default autonomy: is W0 automatic from day one, or is everything approved in the first weeks?
- ~~Q5. Internal tool or product~~: answered 2026-12-04. It is first for the owner's own work. A product may follow later.
- Q6. Which ticket types do you get most often? This decides the first three playbooks.
- ~~Q7~~: answered 2026-12-04. **TypeScript**.
- ~~Q13~~: answered 2026-12-04. All operator state in SQLite inside core; replaced 2026-12-30 by **dop's own store**, embedded or a cluster; a shared dedup store optional for teams (§5.7).
- ~~Q12~~: answered 2026-12-04. Root secrets **only in the OS keychain**, since 2026-12-17 also the encrypted store (§9.1.5). Several jobs with different access and SSH keys → `Workspace` isolation (§9.1).
- ~~Q11~~: answered 2026-12-04. Memory gets semantic search like kagent: **local embeddings**, in dop's store (§5.6.1).
- ~~Q10~~: answered 2026-12-04. "Something like kagent": **our own YAML resource layer, Docker first, Kubernetes later** (§5.10).
- Q9. The API group for the CRDs (`dop.hypersurgery.dev/v1alpha1` is a placeholder until then).
- Status 2026-12-04: specification and a visual concept (`demo/dashboard`, live at https://hypersurgery.dev/dop/dashboard/). Implementation of v0.1 has started: see [IMPL-v0.1.md](IMPL-v0.1.md).
