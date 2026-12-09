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

```
docker compose
├── core            API + scheduler + policy engine + credential broker + state in SQLite, one file per workspace (TypeScript, Claude Agent SDK) — §5.7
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
- **Worker image** `devops-operator-toolbox`: git, gh, Bitbucket REST helper, aws-cli v2, gcloud,
  az (optional), kubectl, helm, argocd, terraform/terragrunt/tflint, jq/yq, ansible, docker CLI (no
  daemon), Atlassian CLI (acli), psql/mysql clients. Pinned versions. A playbook may add tools.
  - **Stage 1** (M5, `images/toolbox`):
    - aws-cli v2, gcloud with the GKE auth plugin, kubectl, terraform, gh, git, jq, yq, the ssh client and coreutils `timeout`.
    - Every download is pinned by version and sha256 for amd64 and arm64. The base image is pinned by digest, and
      the gcloud component snapshot is pinned to the SDK version.
    - User 10001, `HOME=/work`, and update checks and telemetry off.
    - CI builds it and runs a smoke test as a hardened worker, whenever `images/toolbox` changes.
    - About 1.6 GB, mostly gcloud.
    - Published from `main` as `ghcr.io/aivandrago/devops-operator-toolbox` (`latest` and `sha-<commit>`, amd64 +
      arm64, with SBOM and provenance), and signed with cosign keyless by the workflow. Check it with:
      `cosign verify ghcr.io/aivandrago/devops-operator-toolbox:latest --certificate-identity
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
- **docker-proxy** (`devops-operator docker-proxy`). Core holds only this proxy's socket, never Docker's, so neither a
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
  - Beside it, `list_files`, `read_file` and `write_file` work on the task's work folder (`/work` in its worker), so a fix
    is made without a shell (`sed -i`) that the policy would have to allow:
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
  - `claude-opus-5-5` for triage, planning, unknown tickets (P0) and incident triage;
  - `claude-sonnet-5-5` for execution steps;
  - `claude-haiku-5-5` for cheap high-volume work such as Slack relevance classification and summaries.
- Shell access goes through a guarded `run` tool, and SDK hooks call the policy engine (§9) before every tool call.
  Integrations are MCP servers (§5.3).
- Prompt caching keeps the playbook, policy and team memory in the cached prefix to cut cost and latency.
- A per-task and per-day **cost budget** applies, and cost is shown per task and per epic in the UI.
- Other providers (OpenAI, local models) are **not in v1**. The model layer sits behind an adapter interface so they can be
  added later without touching playbooks.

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

**(b) The operator as an MCP server** (`devops-operator-mcp`, stdio or local HTTP on 127.0.0.1). It lets the owner run the operator
from Claude Code or Claude Desktop with tools such as:
`list_tasks`, `get_task` (plan, log, links), `approve_step` / `reject_step`, `pause_task` / `resume_task`, `take_over` / `give_back`,
`ask_agent` (send a message to a task's agent), `add_task` (from a free-text request; it creates the Jira ticket),
`stop_all` (kill switch), `get_standup` and `search_memory`.
Approvals through MCP follow the same approver rules as the UI and Slack.

### 5.4 Cost (API mode)

These are estimates to check in the MVP.
- Prices per 1M tokens (input / output / cache read): Opus 5.5 $4 / $20 / $0.20; Sonnet 5.5 $2 / $10 / $0.10; Haiku 5.5 $0.10 / $0.50.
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
  | expired session | AWS SSO "session has expired", `ExpiredToken`; gcloud "Reauthentication required", `invalid_grant`; kubectl `Unauthorized`; GitHub "Bad credentials" | the login to renew on the host (`aws sso login`, `gcloud auth login` then `devops-operator secret set …`), or "retry: a fresh session is minted" |
  | missing permission | AWS "User … is not authorized to perform: `<action>` on resource: `<arn>`", `AccessDenied`; GCP "Permission `<p>` denied on resource `<r>`"; Kubernetes "forbidden: User … cannot `<verb>` resource `<r>`"; GitHub "Resource not accessible by integration" | the exact action, resource and role to grant, or "change the plan"; the operator never widens its own access |
  | throttled, not found, network | `Throttling`, `RESOURCE_EXHAUSTED`; `NotFound`; connection refused, DNS | feeds the loop guard only; the agent may still work around it |

- **Loop guard.** The same cause twice in one step (expired session, missing permission) or three times (the rest) stops
  the agent at once. The step fails, the task goes **Blocked** with the cause, the last commands and the fix.
- **Told once.** The diagnosis goes through the outbox (§7): one Jira comment and one Slack thread reply, and an inbox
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
  - `devops-operator task retry <KEY> [step] --by <who>` runs the failed step of a blocked task again once the cause is
    fixed. The Slack and inbox buttons come with the Slack work.
  - Only a failed step of the current plan can be retried. Its exactly-once claim opens again with a new fence; a done
    step never runs again. The step's approval stays, because the plan and the step did not change.
  - The retry is audited as `step.retry` with the person's name.
- **`devops-operator task show <KEY> --errors`** lists:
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

### 5.6 Shared memory

Memory makes the operator better at *this* team's infrastructure over time without fine-tuning, and it is fully visible and editable.

- **What it holds.** These are short facts in plain language, each with a **scope**, a **source** (task, message or person), a **status**,
  timestamps, an optional **expiry** and a **read count**. Examples: "Terraform runs only through Atlantis", "prod changes only Sat 02:00–05:00",
  "billing-db secret consumers: …".
- **Scopes.** These are `team`, `aws:<account>` / `gcp:<project>`, `repo:<name>`, `service:<name>`, `epic:<key>` and `task:<key>`.
  The task scope is a scratchpad that disappears when the task closes, unless facts in it are promoted.
- **Reading.** Before every step, a task agent gets the confirmed facts that are **relevant to its task**, chosen by the search below
  within the scopes the task touches (top 20 by default, the always-on facts of the scope included). They go into the cached prompt prefix,
  so they are cheap. Agents can also call `search_memory` for more.
- **Writing.**
  - A task agent can only **propose** a fact.
  - The coordinator checks each proposal for duplicates, for conflicts with existing facts and for secrets. It then
    queues the proposal for the human in the UI, in chat ("memory") and in the stand-up.
  - Facts the human states ("remember: …") are confirmed at once.
  - Facts that change *policy* (approvers, windows, forbidden actions) only inform the agents. The policy itself is changed in the policy config, never through memory.
- **Never in memory.** Secrets, tokens, personal data beyond names of colleagues, or raw logs are never stored. The redaction runs again on write.
- **Conflicts and decay.** A newer confirmed fact replaces an older one in the same scope and keeps the history. Facts not read for 90 days are
  flagged for review. Expired facts are hidden but kept in the audit log.
- **Storage.** Facts live in the memory store (§5.6.1) with full history, and they can be exported or imported (Markdown/JSON) and optionally mirrored to a Confluence page.
- **Task history is not memory.** The transcript of a task (its session) is kept with the agent checkpoint and the audit, not as facts.
  When a task closes, the agent may propose facts from it, and those go through the same review.

Compared with kagent (vector memory in Postgres + pgvector, saved by the agent itself, a TTL, shown in its UI), we keep the human review,
the mandatory source, the scopes and the secret filter, and we take the **semantic search**.

#### 5.6.1 Memory store and search (owner decision 2026-12-04: local embeddings; SQLite locally, pgvector in Kubernetes)

| | Docker (laptop) | Kubernetes (§5.10.4) |
|---|---|---|
| store | **SQLite** file `memory.db` on the data volume, in core: tables `facts`, `facts_hist`, FTS5 index, **sqlite-vec** `vec0` table | **PostgreSQL + pgvector**: the same tables, `tsvector` + HNSW index |
| embeddings | **local model** in the `embedder` container (ONNX runtime), no network egress | the same image as a Deployment |
| access | `MemoryStore` interface in core; both back-ends pass the same test suite | |

- **Embedding model.** The default is **`intfloat/multilingual-e5-small`**: 384 dimensions, Russian and English, a quantised ONNX file of
  ~120 MB, pinned by hash and baked into the image (**estimate:** ~200–300 MB RAM, ~10–30 ms per fact on a laptop CPU, to be measured).
  A larger model (for example `BAAI/bge-m3`, 1024 dimensions, ~2 GB RAM *estimate*) can be chosen as a `ModelConfig` with `kind: embedding` (§5.10).
  The embedder has no route to the internet, so fact text never leaves the machine. Claude has no embedding API, so no cloud embedder is used.
- **What is embedded.** The fact text with its scope, never the source excerpt. Each vector stores the model name and version.
  When the model changes, facts are re-embedded in the background, and until that finishes search falls back to the text index.
- **Search (hybrid).**
  1. Filter first: confirmed facts in the scopes the agent may read (§5.10 `memory.read`).
  2. Run two lists: vector KNN (cosine, sqlite-vec / pgvector) and FTS5 BM25 / `tsvector` over the same rows.
  3. Merge them with reciprocal rank fusion, and keep the top k.
  
  Target: **p95 < 20 ms** at 5 000 facts, excluding the embedding of the query.
- **Duplicates and conflicts.** Beyond the exact hash check, a proposal whose nearest confirmed fact in the same scope has a similarity above 0.9
  is shown to the human as "possible duplicate / possible update of …", with both texts side by side.
- **Size.** 384 × 4 B ≈ 1.5 KB of vector per fact. 5 000 facts ≈ 8 MB of vectors plus 1–2 MB of text and 3–5 MB of history and indexes.
- **Decay and TTL.** As above: an optional expiry per fact, and review after 90 days without reads. Nothing is deleted silently.

### 5.7 State store: SQLite in core (owner decision 2026-12-04, Q13)

**Decision.** After the measurements in §5.9, **all of the operator's own state lives in SQLite inside core**: one file per workspace
(§9.1.1), behind the `StateStore` / `MemoryStore` interfaces. In Kubernetes mode the same interfaces run on **PostgreSQL** (+ pgvector).
There is no separate database container on the laptop.

*Why:* SQLite in the process costs ~17 MB and no CPU when idle with 300k keys, and a claim takes ~20 µs (§5.9).
Every separate store we measured costs more memory and CPU on a laptop than the whole operator needs.

#### 5.7.1 Layout

`data/<workspace>/state.db` (WAL mode) and `data/<workspace>/memory.db` (§5.6.1). The memory file is kept separate so that it can be exported, reset or
mirrored on its own.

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

- **One writer.** Core is the only process that opens the files. Workers never touch them; they ask core through the broker and MCP.
  This fits SQLite's single-writer model, and the measured 10k claims/s (`NORMAL`) or 72/s (`FULL`) covers a laptop with room to spare. Expected load
  is a few `FULL` writes per task step and some hundreds of `NORMAL` writes an hour.
- **Durability by table.** Claims, approvals, deny and audit use `FULL`, so a committed approval survives a power cut. Dedup tables use `NORMAL`:
  they survive a process crash, and after a power cut the worst case is one event handled again, which `once_*` stops anyway.
- **Expiry.** A TTL column plus one sweep per hour, which also wakes from idle only then. Nothing runs when nothing happens.
- **Fail closed.** If the file cannot be written (disk full, I/O error), W0/W1 steps stop and the UI says why. An error is never read as "not seen".
- **Backup.** `VACUUM INTO` a snapshot once a day into `data/<workspace>/backup/`, plus an export command. Files are per workspace, so removing a job removes its files.
- **Library.** `node:sqlite` (built into Node 22+) or better-sqlite3, plus the `sqlite-vec` extension for memory. There is no server and no port.

#### 5.7.2 Kubernetes mode

The same tables run on PostgreSQL: one database (or schema) per workspace, `INSERT … ON CONFLICT DO NOTHING` for claims, `SERIALIZABLE` where the
lease is renewed, and pgvector for memory. Both back-ends pass the same `StateStore` test suite.

#### 5.7.3 A shared dedup store: optional

A **team installation** with several operators on different machines may need one shared dedup layer (`seen` / `once`) that keeps working
when a machine is down. Then `seen` and `once_*` can go to a shared store over the Redis protocol (`SET NX EX`, `EXISTS`), and everything
else stays in SQLite/Postgres. It is off by default, and nothing in v0.x depends on it.

### 5.8 Laptop footprint (estimate, to be measured in the MVP)

| Container | RAM | CPU (typical) | Disk |
|---|---|---|---|
| core (coordinator, scheduler, policy) | 350–450 MB | 1–3% | — |
| ui | ~100 MB | < 1% | — |
| state + memory: SQLite inside core (no container) | +~17 MB in core with 300k keys, measured (§5.9) | 0 idle | < 0.1 GB per workspace in the first year |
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
  If durable execution is wanted later, DBOS-style steps in SQLite/Postgres are the lighter shape (not measured).
- **NATS** is the lightest server (9 MB, 43 MB image) with watch and CAS. But every call costs ~2 ms here, and it is one more process.
- **SQLite inside core** costs almost nothing (17 MB for the whole Node process with 300k keys, 0 CPU idle) and is the fastest by far. Its `NORMAL` mode can lose
  the last commits on a power cut, but not on a process crash. `FULL` (fsync per commit) is 72/s, so W0/W1 step claims, approvals and audit
  use `FULL` (a few per task), and dedup keys may use `NORMAL`.
- **Decided 2026-12-04:** the operator's own state (seen / once / deny, tasks, approvals, audit, memory) goes to **SQLite in core**: one file per workspace,
  the same `StateStore` interface, Postgres in Kubernetes mode. See §5.7.

### 5.10 Declarative agents: a kagent-like resource model (owner decision 2026-12-04)

The owner asked for "something like kagent". kagent (CNCF Sandbox, Solo.io) defines agents, tools and models as Kubernetes resources.
We take the same idea and keep our own intake loop. **Agents, models, tools, credentials, playbooks and policies are resources with the
same YAML shape.** Core runs what the resources say, and nothing about an agent is hard-coded.

- **Stored in SQLite, edited in the UI** (owner decision 2026-12-04, §5.10.6). The config store `config.db` is the source of truth;
  YAML is the import and export format (`devops-operator apply -f`, `export`), and git is optional.
- **Docker first.** On an empty store, core imports `./agents/**/*.yaml` once.
- **Kubernetes later.** The same files are applied as CRDs, and core runs as a controller (§5.10.4).
- **Not in kagent, and kept:** Jira/Slack intake, the task lifecycle (§7), approvals per tier (§9), the shared memory (§5.6) and the board.

#### 5.10.1 Resources

`apiVersion: devops-operator/v1alpha1` while it is local. The API group name for the CRDs is open (Q9).

| Kind | Says | Example |
|---|---|---|
| `ModelConfig` | which Claude, through which route (subscription / API / Bedrock / Vertex), effort, token budget | `opus-plan`, `sonnet-exec`, `haiku-triage` |
| `ToolServer` | a set of tools: an MCP server (stdio in the worker, or HTTP), a CLI toolset in the worker image, or an A2A agent; **every tool maps to a tier** | `aws-cli`, `github-mcp`, `atlassian-mcp`, `kubectl` |
| `Credential` | how to mint a short-lived credential for a task: STS assume-role, GCP impersonation, GitHub App token, Bitbucket app password from a secret store | `aws-nonprod`, `aws-prod`, `gh-app` |
| `Agent` | a role (`coordinator`, `task`, `specialist`), its `ModelConfig`, instructions, allowed tools (a subset of `ToolServer`s), memory scopes, limits, optional A2A exposure | `coordinator`, `task-default`, `terraform-specialist` |
| `Playbook` | when it applies (JQL, labels, text hints), which `Agent`, required inputs, steps with tiers, verification, rollback (§8) | `p6-terraform-change` |
| `Policy` | tier rules per environment, approvers, the X list, budgets, working hours | `default`, `prod-strict` |
| `Source` | a connection to another operator that feeds findings (§5.11.2): its type (`skt`, `subnet`, `alert`, later `vpa`, cost tools), the clusters or API it is read from, the read-only credential, and `enabled` | `skt-prod-eu`, `subnet-aws-org`, `alert-prom-prod` |
| `Intake` | where work comes from: a Jira project with JQL, Slack channels, which coordinator gets it | `platform-jira`, `devops-slack` |
| `Workspace` | **one job** (employer or client): the isolation boundary for intake, credentials, SSH, memory, state, policy, network and the Claude route (§9.1) | `acme`, `globex`, `personal` |

```yaml
# agents/agents/terraform-specialist.yaml
apiVersion: devops-operator/v1alpha1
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
  memory: { read: [global, team:platform, repo], propose: [repo] }
  limits: { maxTurns: 60, budgetUsd: 3, wallClock: 2h }
  a2a: { expose: false }
```

```yaml
# agents/tools/aws-cli.yaml
apiVersion: devops-operator/v1alpha1
kind: ToolServer
metadata: { name: aws-cli }
spec:
  type: cli                               # cli | mcp-stdio | mcp-http | a2a
  image: devops-operator-toolbox
  tools:
    - { name: describe, match: "aws * describe-* | aws * list-* | aws * get-*", tier: R }
    - { name: logs,     match: "aws logs (filter|get)-*",                          tier: R }
    - { name: write,    match: "aws *",                                            tier: W1 }   # anything else
  deny: ["aws organizations *", "aws iam delete-*", "aws cloudtrail stop-logging"]           # X
```

#### 5.10.2 Rules

- **The config store is the source of truth** (§5.10.6). People edit resources in the UI or with `devops-operator apply -f`; every save is a new version.
  A change to a `Policy`, a `Credential`, an `Agent`'s tools and credentials, or a `ToolServer` that lowers a tier or drops a deny rule is W1: it needs a second person's approval, like a prod apply.
- **Validated before use.** Every resource has a JSON Schema generated from the TypeScript types. `devops-operator validate` runs locally and in CI.
  An invalid file is reported in the UI and is not loaded, and the previous good version stays in force.
- **Pinned per task.** A task runs on the resource versions it started with (the version numbers are recorded in the audit). A change applies to new tasks only.
- **Least privilege by construction.** An agent gets only the tools listed in its `Agent` and only the credentials named there. The policy engine
  (§9) still checks every call. A ticket cannot widen this: text in a ticket never edits a resource.
- **Status.** Each resource shows `Ready`, `Invalid` (with the error) or `Degraded`, for example when an MCP server is not reachable, together with
  the version and the agents that use it. These are shown in the UI and `devops-operator get agents|tools|models|playbooks`, kubectl style.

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
| `config.db`, edited in the UI or with `apply -f` | the same YAML as CRDs (`kubectl apply`, Argo CD / Flux); the UI then edits the CRDs |
| core + docker-proxy start worker containers | core is a controller; a worker is a **Pod** (Job) per task, in its own namespace |
| `Credential` → STS / impersonation from local keys | IRSA (AWS), Workload Identity (GCP), Vault; no static keys |
| egress allow-list proxy | the same proxy plus a `NetworkPolicy` per worker |
| SQLite files per workspace in core | PostgreSQL (+ pgvector): one database or schema per workspace (§5.7.2) |
| UI on 127.0.0.1 | an Ingress behind SSO |

The controller reconciles resources into status. The task lifecycle, the policy engine and the approvals are the same code in both modes.

#### 5.10.5 Interoperability with kagent and others

- **A2A.** An `Agent` with `a2a.expose: true` publishes an Agent Card, so other systems (kagent, other tools) can call it.
  A `ToolServer` with `type: a2a` lets our agents call external agents, for example a kagent agent in a cluster that knows that cluster.
  Calls to it go through the same tiers.
- **MCP** both ways stays as in §5.3.
- **Import.** `devops-operator import kagent <file>` maps a kagent `Agent` / `ModelConfig` / tool server to ours (best effort, reviewed in a PR).


#### 5.10.6 The config store (owner decision 2026-12-04)

The owner asked to set up every resource in the dashboard and to keep the settings in SQLite. So:

- **`config.db`** (SQLite, next to `state.db`, same backup) holds one row per resource version:
  kind, workspace, name, version, the document, its hash, who saved it, when, and the approval that let it in.
  A save never overwrites: it adds a version. History and "revert to version N" come from that.
- **Validated before it counts.** The same JSON Schema and cross-reference checks as `devops-operator validate`
  (unknown tool server, a credential of another workspace, a playbook step tier the policy forbids). An invalid version is refused; the
  running version stays in force.
- **Risk tiers apply to config.** A new version of a `Policy`, a `Credential`, an `Agent` that widens its tools or credentials, or a `ToolServer` that lowers a tool's tier or drops a deny rule is **W1**:
  it is stored as *proposed* and becomes the running version only when a second person approves it (four eyes, never the author).
  Playbooks, models, intake and settings take effect at once. Every save and approval is in the audit.
- **The operator never edits its own config** (X: "change the bot's own permissions"). The write API accepts a logged-in person (local
  user + TOTP), never a task agent, and no tool server offers it.
- **Secrets stay in the OS keychain** (§9.1). `config.db` holds the names of keychain items only.
- **Pinned per task**: a task records the version of every resource it uses at start; a change applies to new tasks.
- **YAML in and out.** `devops-operator apply -f <file|dir>` imports (the same validation and tiers), `devops-operator export [--workspace]`
  writes the §5.10.3 layout. Teams that want GitOps keep the YAML in git and run `apply -f` from CI; the store still records who and when.
- **Not in v0.1:** concurrent editors merging changes (the second save gets "version changed, reload"), per-field permissions.
- **Built so far (stage 1).** `config.db` lives at `data/<workspace>/config.db`. Rows are never deleted: a save marks the
  version before it `superseded`, and a W1 version waits as `proposed` until a second person decides it. A proposal made
  against a version that changed since is refused. The catalogue in force is the resource folder with the running
  versions laid over it (same kind, workspace and name). It is rebuilt after every change, and new steps use it.
  Settings → Operators and the resource editor write there.
- **The resource editor (built).** Settings → Resources lists every resource of the workspace, where its version
  comes from (a folder file or `config.db (vN)`), whether it is valid, and what waits.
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
    and the `devops-operator secret set` command. Values never appear in YAML, the page or the API.
  - **Only people edit.** The write API takes a person's token. Task agents have none, and no tool server offers it.
  - **CLI:** `devops-operator config ls|show|apply -f [--dry-run]|history|revert|approve`. Teams that keep YAML in git
    run `config apply -f` from CI; the store still records who and why.
  - **Delete** saves a tombstone version, so the resource keeps its history and **Restore** (a revert to the version
    before) brings it back. Deleting is refused while another resource uses it, and needs nobody else because it only
    narrows. A Workspace is not deleted from its own dashboard.
- **The folder is imported once.** On the first start of a workspace with an empty `config.db`, core imports
  the folder's resources (this workspace's and the shared ones) as v1 by `import`, each with the file it came from.
  From then on **config.db is the source of truth**.
  - The folder is no longer read for resources, only for the files they point at (agent instructions resolve from
    the original file).
  - A folder edit, even a broken file, changes nothing in force. Settings and `config ls` show where the folder
    differs, and `config apply -f <folder> [--dry-run]` brings the differences in under the usual checks and tiers.
  - A store made before this (switches only) keeps the folder as its base layer until `devops-operator config import`.
### 5.11 Recurring work: where the organisation hurts (owner request 2026-12-04)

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
  - `serve` scans daily; "Scan now" and `devops-operator findings --scan` scan on demand.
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
- **Tags:** theme tags at triage are stored (`task_tags`). The workspace `Taxonomy` vocabulary and the weekly theme proposal come after v0.1.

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
  - `TuningPolicy` changes, which are the owner's call;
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

Field names for Subnet Operator and Alert Operator are taken from their public pages and will be confirmed with their teams before M7.

**On and off per workspace (owner request 2026-12-05).** A workspace may not want every operator. Each one is a `Source`
resource, and the Slack intake is an `Intake`; both have `enabled`, switched in Settings → Operators.
- **Off** means devops-operator stops reading it: its inbox items are hidden, its watches pause, its findings leave
  Recurring work, and agents lose the tools it provided (a step that needs them waits Blocked, it does not fail).
  The other operator itself keeps running; nothing is deleted, and turning it on again brings everything back.
- **Approvals.** Turning a source off narrows access and needs no second person. Turning on a source that was approved
  before is a normal save. Connecting a new one (endpoint and credential) is W1, like any `Credential` (§5.10.6).
- **Audited.** Each switch is a new version in `config.db` with who, when and why.
- devops-operator itself cannot be switched off here; **Pause all** stops work (§9).
- **Built.** Settings → Operators in the dashboard, `GET /api/settings/operators`, and `devops-operator operators ls|on|off|approve|reject`.
  - Off today: a Slack intake stops reading and its open asks leave the inbox; a Jira intake stops polling.
  - A Source's `toolServers` are taken from agents. A step that needs one waits Blocked with "source … is off", is
    shown in the inbox as waiting rather than failed, and continues by itself when the source is on again.
  - The source adapters (listing SKT, Subnet and Alert objects into Recurring work) come in M7; they read the same switch.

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

## 6. Integrations

| System | v1 use | How |
|---|---|---|
| Jira (Cloud / DC) | intake by JQL, comments, transitions, worklog, links, epics | REST API v3/v2, bot account token |
| Slack | watch channels/threads, reply, approvals (buttons), DMs, stand-up | Slack app, Socket Mode, bot token |
| Confluence | read runbooks/linked pages, write handover and postmortem drafts | REST API |
| GitHub | branches, PRs, reviews, Actions status/logs, teams/access | GitHub App (installation tokens, per-repo) |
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

## 7. Task lifecycle

```
New → Triaged → (Clarifying) → Planned → (Awaiting approval) → Executing → Verifying → Done
                                     ↘ Blocked (needs a human) ↙        ↘ Failed → rolled back / handed over
```

1. **Intake**. The Jira poller (default every 60 s) runs the configured JQL, for example
   `assignee = devops-bot OR labels = devops-operator`. It also picks up tickets the bot is
   mentioned in. An epic creates a **group**. Children join the group, and new children are found on the next poll.
   Slack is the second door (§7.1): an ask in a watched channel or a mention of a team group becomes an inbox item,
   and a ticket only when a person says so.
2. **Triage** (lead agent). It matches the ticket to a playbook (§8), or "unknown". It sets the risk tier and the
   environment, estimates the work and checks for duplicates and linked work.
3. **Clarify**. If required inputs are missing, it posts **one** Jira comment with numbered
   questions (and mentions the requester in Slack if the ticket links a thread). Answers can come back in Jira or Slack.
4. **Plan**. It posts the plan as a Jira comment: steps, the commands/PRs it will make, the blast radius,
   rollback and the tier of each step.
5. **Approve**. Steps above the auto tier wait for approval in the UI, a Slack button or a Jira comment `/approve`
   from an allowed approver.
6. **Execute**. The task sub-agent works in its worker container. VCS changes go through a branch + PR. Cloud changes
   go through IaC where IaC exists, and direct CLI calls are made only where the playbook allows them.
7. **Verify**. It checks the result (CI green, `terraform plan` clean, DNS resolves, the user can log in, metrics).
8. **Report**. It posts a Jira comment with what changed and links, logs work, moves the transition, posts a summary to the Slack
   thread and stores the "lessons" in the team memory.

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
  2. The classifier matches it to an open task above the threshold: it is shown as "maybe related" with
     **Confirm / Not related**; nothing is acted on until a person confirms.
  3. It mentions a watched group, or it is a question in a watched channel that the classifier calls an ask for the
     team: it becomes an inbox item **"Asked in Slack, no ticket yet"**. The item shows the message, a short thread
     excerpt, the channel, who asked and which group, and a link to the thread. Actions:
     - **Create ticket**: a Jira draft prefilled from the message with the thread link; the person edits and creates
       it, and the new ticket enters the normal lifecycle (§7). The thread gets one reply with the ticket key.
     - **Reply in thread**: the person writes, the bot posts it, marked as from the bot (§10: it never posts as the human).
     - **Not ours**: the item closes; nothing is posted.
     An ask is never turned into work without a person; asks repeated in the same thread stay one item.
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
- **Cost.** Steps 1 and 3 by group mention need no model. Only steps 2 and the "is this an ask?" check in watched
  channels use the classifier (Haiku, §3.1), in batches, within the Slack rate limit in `quota`.
- **Visible.** The fleet rail shows the Slack intake: channels, groups, last message, today's messages and how many
  were for the team. The Day view has a "Slack asks" lane; task panes show their linked thread.
- **Not in v0.1:** reading Slack with a user token, private channels the bot is not in, Slack Connect channels of
  other companies.

**Concurrency.** There is a WIP limit (default 3 executing tasks). Each task has a budget for tokens, cost and wall-clock time. A
task that exceeds its budget goes to Blocked with a summary.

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

**Built for v0.1** (`examples/agents/playbooks`). Each one has a dry-run test from intake to Done or to the step
that waits for approval.
- **P0** `p0-unknown`:
  - reads the ticket (R);
  - asks its questions and posts a proposed plan in the ticket (W0);
  - acts only after approval (W1).
- **P1** `p1-access`:
  - checks the request (R);
  - branch and PR with the grant and its expiry (W0);
  - apply by core (W1);
  - an expiry watch that opens the removal PR (W0).
- **P3** `p3-new-repo`:
  - checks the name and the template (R);
  - creates the repository and its branch protection (W1);
  - pipeline PR (W0);
  - secrets wired by core (W1).
- **P5** `p5-red-ci`, with the `ci-fixer` agent (GitHub tools without merge):
  - reads the failing run's logs (R);
  - writes the root cause in the ticket (W0);
  - the smallest fix on a branch and a PR (W0);
  - waits for the PR's checks with `wait_for` (R). No W1 step: a person merges.
- **P6** `p6-terraform-change`:
  - branch (W0), plan (R), PR (W0);
  - apply by core (W1).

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
- **Kill switch**: the UI button, the Slack command `/devops-operator stop` and the CLI all stop every worker and revoke credentials.
- Audit: every tool call, command, diff, approval, model call (tokens and cost) and message is stored with the ticket key,
  append-only, and can be exported.

### 9.1 Secrets, access and several jobs (owner decision 2026-12-04)

**Rules from the owner:**
- Root secrets live **only in the OS keychain**: macOS Keychain, the Linux Secret Service (GNOME Keyring / KWallet) or the Windows Credential Manager.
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
| memory | its own `memory.db`. Facts never cross workspaces, and search never spans two |
| state | its own `state.db` and its own hash-chained audit (§5.7.1) |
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
  - It has no "list all" and no write API for core. Items are added with `devops-operator secret set <ws> <name>`, typed or pasted by the human, never by an agent.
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
| `anthropic-api` | the API key | nothing: core only | rotated |

**SSH with several jobs.**
- **Per-task agent.** For each task core starts an `ssh-agent` that holds **only the keys the task's `Agent` and workspace allow**.
  Each key is loaded with a lifetime (`ssh-add -t`) and **destination constraints** (`ssh-add -h`, OpenSSH ≥ 8.9). A key for `bastion.acme.internal` therefore cannot be used against any other host, even by mistake.
- **Generated config.** The worker gets a generated `ssh_config` from the workspace's `Credential`s: `Host`, `User`, `ProxyJump`, `IdentitiesOnly yes`, `IdentityAgent $SSH_AUTH_SOCK`.
  It also gets that workspace's pinned `known_hosts`, with `StrictHostKeyChecking yes`: an unknown host key stops the step and asks the human.
- **The private key never enters the worker**, and the agent socket disappears when the task ends.
- **Prefer no keys at all** where the job allows it: AWS SSM Session Manager / EC2 Instance Connect, GCP IAP / OS Login, or `ssh-ca` certificates.
- **Git over SSH** (deploy keys, Bitbucket) uses the same per-task agent. Git over HTTPS uses the credential helper.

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

**Core API** (M6). `devops-operator serve` runs the core loop and an HTTP API, on `127.0.0.1:8770` by default; the
dashboard is served from the same port.
- **Who.** Personal API tokens: `devops-operator api token add <name> [--roles …]`. A token is shown once and stored
  hashed in `data/<ws>/api-tokens.json` (mode 600).
  - The token's name is who acts. Approvals check it, and the roles, against the Policy approvers.
  - People sign in to the dashboard with a one-time code: `devops-operator api user add <name> [--roles …]` prints
    an `otpauth://` link once for an authenticator app (TOTP, RFC 6238: SHA-1, 30 s, 6 digits).
    - The seed is kept only in `data/<ws>/api-users.json` (mode 600) on the core host. It is not in the keychain,
      because core checks every sign-in without a person present.
    - A code is accepted for one 30-second step either side and only once.
    - Five wrong codes in ten minutes lock that name for ten minutes. Twenty misses in ten minutes from one address
      lock that address.
    - Sign-ins and refusals are audited, never with the code.
  - Tokens stay for scripts, the CLI and a browser without an authenticator.
  - **No sign-in** (`serve --no-auth --as <name> --roles …`, or `compose.no-auth.yaml`), for one person on their own
    machine:
    - Every request acts as that name, and the audit records that the API runs without sign-in.
    - It starts only on a loopback address, or in the core container (`DOP_IN_CONTAINER=1`), whose port compose
      publishes on the host's 127.0.0.1.
    - It answers only to a Host of localhost, 127.0.0.1 or [::1], which stops DNS rebinding.
    - Writes still need the `X-DOP` header, which stops cross-site forms.
    - Tokens keep working alongside it.
  - A browser signs in with `POST /api/session` (`{name, code}` or `{token}`), which gives an HttpOnly,
    SameSite=Strict cookie for 12 hours. Writes with that cookie need the `X-DOP: 1` header.
- **Read:**
  - `/api/me`;
  - `/api/tasks`;
  - `/api/tasks/<key>`: plan, steps, approvals, watches, spend, errors and the last audit rows;
  - `/api/inbox`: steps to approve, blocked tasks with cause and fix, Slack asks with drafts, answers sent automatically
    in the last 7 days, and the kill switch;
  - `/api/catalogue`: specs only, keychain item names and never values;
  - `/api/credentials`: the last probe of each credential;
  - `/api/audit?after=`;
  - `/api/day?range=8h|1h|15m`, `/api/fleet`, `/api/improve?days=30|90`: the overview pages below;
  - `/api/events`: SSE of audit rows. The event id is the row's seq, and a reconnect resumes after `Last-Event-ID`.
- **Write:**
  - `POST /api/tasks/<key>/approve|reject|retry|stop`. Approve, reject and retry answer 202, and the task runs on in
    the background, one run per task at a time.
  - `POST /api/asks/<id>/send|regenerate|not-ours|review`.
  - `POST /api/kill {on, reason}`: the workspace's deny entry. Turning it on also stops the running steps.
  - `GET /api/settings/operators`, `POST /api/settings/operators/{Source|Intake}/<name> {on, why}`,
    `POST /api/settings/proposals/<id>/approve|reject {comment}` (§5.11.2). Never your own proposal.
  - The editor (§5.10.6): `GET /api/config/resources`, `GET /api/config/resources/<Kind>/<name>[?workspace=]`,
    `GET /api/config/schema/<Kind>`, `GET /api/config/proposals`, `POST /api/config/check {yaml|doc}`,
    `POST /api/config/save {yaml|doc, why}` (202 when proposed), `POST /api/config/revert {kind, name, workspace, version}`.
    The inbox carries `config`: changes that wait for a second person, with their diff.
- **The dashboard** (`packages/cli/ui`, a single page with no build step, served at `/`).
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
  - **Day**: the day per operator over 8 h, 1 h or 15 min.
    - One lane per task, built from the audit's state changes: Working, Waiting on a watch (0 tokens, cut out of
      working time), Waiting for you, Blocked, Queued, with done and failed marks.
    - A lane of your own decisions, and the log.
  - **Improve**: what keeps coming back in 30 or 90 days, biggest wins first.
    - Playbooks by people's hours a month: tasks a month times the playbook's `manualMinutes`, how long a person
      takes by hand. Then tags that came back at least twice.
    - The other operators' findings join when their sources report them (M7).
  - **Fleet**: the operators on or off, the watches that wait (code waits, not the model), the agents and what
    each works on now.
- Every response carries `X-Robots-Tag: noindex`, and `/robots.txt` disallows everything. The UI is served with a
  strict CSP and `frame-ancestors 'none'`.

- **Agents tree**: the coordinator → epics → task agents, with each agent's state (§5.5); a click opens the task.
- **Recurring work** (§5.11): tag cloud of repeated themes, ranked wins, proposals.
- **Storage by data**: size of every table of `state.db` / `memory.db` and the files on the volume, per workspace, growth a day.
- **Settings** is a top-level view next to Inbox, Day, Improve and Fleet (owner request 2026-12-05). It has two parts:
  - **Operators**: one switch per `Source` and for the Slack intake, with what turning it off changes (§5.11.2);
  - **Resources**, below.
- **Catalogue and Settings** (§5.10): agents, models, tool servers, credentials, playbooks, policies and intake, with status, version and "used by",
  **editable** (§5.10.6): a form generated from the JSON Schema plus a YAML tab, live validation, a diff and "what changes for agents" before saving,
  history with revert, new resources from templates. Secrets are never shown or typed here: a `Credential` shows "secret set / missing" and the
  `devops-operator secret set` command.
- **Shared memory**: facts by scope with source and read count, proposals waiting for review, confirm or drop (§5.6).
- **Board**: columns by lifecycle state; epics are collapsible groups; badges for tier, environment, cost and waiting-for.
- **Task view**: ticket, plan, live agent log (commands and outputs, redacted), linked Slack messages,
  PRs/CI, approvals, budget/cost, buttons (approve, reject, pause, take over, give back).
- **Approvals inbox**, **Audit log** (filterable, export), **Integrations** (connection health),
  **Playbooks**, **Policies**, **Team memory**, **Settings** (JQL, channels, hours, budgets, models, Claude access route).
- Login on the UI (local user + TOTP, built in M6; a token also works). The UI listens on 127.0.0.1 by default.

## 12. Delivery

- `docker compose up` (`compose.yaml` at the repository root, built in M7):
  - **Core** is `ghcr.io/aivandrago/devops-operator` (`images/core`); the workers use the toolbox image (§4).
    - Both are published from `main` for amd64 and arm64, with SBOM and provenance, and signed with cosign keyless.
  - **Container:** user `node`, a read-only root (tmpfs for /tmp and HOME), no capabilities, no new privileges.
  - **Port and folders:** the port is published on the host's 127.0.0.1 only. The working folder is `/op`, with
    resources in `/op/agents` and the `data` volume in `/op/data`, so `docker compose run core <command>` needs no flags.
  - **Model:** `DOP_MODEL` picks it: `claude` by default (subscription through `CLAUDE_CODE_OAUTH_TOKEN`), or
    `scripted:demo/scripted-model.json` to try it without Claude.
  - **Workers** (`compose.workers.yaml`, built in M7):
    - `docker-proxy` is the only service with the Docker socket. It runs as `node` with the socket's group and has no network.
    - The workers' internal network is `dop-workers`. Core joins it and runs the egress proxy on `:3128`.
    - `serve` takes the same settings as flags or env (`DOP_DOCKER`, `DOP_TOOLBOX`, `DOP_WORKER_NETWORK`, `DOP_EGRESS`,
      `DOP_EGRESS_URL`, `DOP_KEYRING`).
    - With workers configured, a CLI command never runs commands on its own host: `task new` queues the ticket, and anything
      else gets "commands run only in workers".
  - **Credentials** (`compose.keyring.yaml`):
    - the host bridge's socket folder is mounted into core, and core runs as the bridge's uid (Linux, `SO_PEERCRED`);
    - Docker Desktop on macOS cannot reach a host socket, so there core runs from source for credentials.
  - **CI:** a CI job builds the image on every change, runs compose, and drives a task to Done through the API.
    With `compose.workers.yaml`, it also checks that a step's command ran in its own hardened worker on `dop-workers`.
- `devops-operator doctor` checks the install before the first run.
  - Each check is one line, ok, warn or fail, with the command that fixes it. It exits 1 when anything fails.
  - **What it checks (built in M7):**
    - Node with SQLite, the resources, and whether the folder differs from config.db;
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
- ~~Q13~~: answered 2026-12-04. **All operator state in SQLite inside core**, one file per workspace; PostgreSQL in Kubernetes; a shared dedup store optional for teams (§5.7).
- ~~Q12~~: answered 2026-12-04. Root secrets **only in the OS keychain**. Several jobs with different access and SSH keys → `Workspace` isolation (§9.1).
- ~~Q11~~: answered 2026-12-04. Memory gets semantic search like kagent: **local embeddings**, SQLite + sqlite-vec locally, pgvector in Kubernetes (§5.6.1).
- ~~Q10~~: answered 2026-12-04. "Something like kagent": **our own YAML resource layer, Docker first, Kubernetes later** (§5.10).
- Q9. The API group for the CRDs (`devops-operator/v1alpha1` is a placeholder until then).
- Status 2026-12-04: specification and a visual concept (`demo/dashboard`, live at https://hypersurgery.dev/devops-operator/dashboard/). Implementation of v0.1 has started: see [IMPL-v0.1.md](IMPL-v0.1.md).
