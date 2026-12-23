# devops-operator v0.1: implementation plan

Status: **in progress** (started 2026-12-04); acceptance state in §3.1.
Source of truth for *what* to build: [SPEC.md](SPEC.md). This document says *how* v0.1 is built, in which order, and what "done" means.
Code lives at https://github.com/aivandrago/devops-operator.

## 1. Decisions taken for the start (assumptions where the owner has not answered yet)

| # | Topic | Decision | Kind |
|---|---|---|---|
| D1 | Runtime | **Node.js 22 LTS**, TypeScript (ESM, `strict`), npm workspaces. | from Q7 |
| D2 | SQLite | **`node:sqlite`** (built into Node 22): no native build, no extra container. The `StateStore` interface hides it, so better-sqlite3 or PostgreSQL can replace it. | SPEC §5.7 |
| D3 | Schemas | **TypeBox**: one TypeScript source gives both the types and the JSON Schema; validation with Ajv. `devops-operator schema` writes the JSON Schemas for editors and CI. | SPEC §5.10.2 |
| D4 | Tests | Vitest. The `StateStore` contract suite runs against every back-end. | — |
| D5 | Autonomy (**Q4, assumed**) | First install runs in **dry-run** (plans only, nothing written to Jira/Slack/clouds). After dry-run is switched off: `R` automatic, `W0` automatic in non-prod, `W1` per-step approval, `X` blocked, as in SPEC §9. `Policy.spec.autonomy: dry-run \| assisted \| auto` (`assisted` = W0 also needs approval) lets the owner change it in one line. | **assumption**, owner can change |
| D6 | First playbooks (**Q6, assumed**) | **P5** red CI, **P6** Terraform/Helm change, **P1** access request, plus **P0** unknown ticket. P3 (new repo) follows within v0.1 if time allows. | **assumption**, owner can change |
| D7 | Claude | Claude Agent SDK (TypeScript). Models: Opus 5.5 plan, Sonnet 5.5 execute, Haiku 5.5 triage. Subscription mode first, API mode next (SPEC §5.2). | SPEC §5.1 |
| D8 | Keychain bridge | A small **Go** binary `devops-operator-keyring` (macOS Keychain + Linux Secret Service), unix socket, `get(ws,item)` only. | SPEC §9.1.2 |
| D9 | Hosting | Public on GitHub (`aivandrago/devops-operator`), CI on GitHub Actions. | owner 2026-12-04 |

## 2. Repository layout

```
packages/
  resources/   kinds (TypeBox), YAML loader, validation, catalogue status, pinning by content hash
  state/       StateStore interface + SQLite implementation + contract tests (§5.7)
  policy/      the policy engine: command → tool → tier, deny lists, environment rules, decisions (§9)
  core/        task lifecycle, coordinator, task agents (Agent SDK), hooks into policy, broker, connectors   [M2+]
  cli/         `devops-operator` command: validate, get, schema, audit verify, doctor, secret set           [grows]
  ui/          the dashboard on core's API (from demo/dashboard)                                           [M6]
keyring/       Go bridge                                                                                    [M3]
deploy/        docker compose, worker images                                                                [M5]
examples/agents/   the reference resources; CI validates them
demo/dashboard/    the visual concept (kept as the UI reference)
```

## 3. Milestones

Each milestone ends green in CI and is merged to `master`.

| M | Scope | Done when |
|---|---|---|
| **M1 Foundation** | resources (all 8 kinds, loader, validation, status, `validate`/`get`/`schema`), state (all §5.7.1 tables, claims with lease + fencing, approvals, audit hash chain + verify, TTL sweep, backup), policy engine (classification, deny/X, env + tier → `allow` / `ask` / `deny`, dry-run), CLI | `devops-operator validate examples/agents` passes; contract + policy tests green; audit tampering is detected |
| **M2 Runtime** | task state machine (§7), coordinator triage + plan with Haiku/Opus, task agent with Sonnet in-process, Agent SDK `PreToolUse` hook → policy engine, `run` tool wrapper, output redaction, budgets + Claude quota watch, checkpoints, **watches** (SPEC §5.12: `wait_for` tool, `watches` table, scheduler with backoff, probes for GitHub checks, Jira status, HTTP/DNS; every outcome reported to the coordinator) | a fake ticket goes New → Done in dry-run with a plan, and a W1 step stops for approval; a task waiting on a watch spends 0 tokens until the watch fires, and a failed or timed-out watch wakes it too |
| **M3 Credentials** | keyring bridge (Go), credential broker (aws-sts, github-app, ssh-key with per-task ssh-agent + destination constraints, kubeconfig exec), `secret set` | an STS session named after the task, revoked at the end; no root secret in logs or audit |
| **M4 Intake + posting** | Jira Cloud (REST v3 poll, comments, transitions, worklog), Slack Socket Mode (threads, buttons, `/devops-operator stop`, channels `auto`, team-group mentions → "asked in Slack" inbox items, SPEC §7.1), `seen` / `once_post` | a Jira ticket with the label is picked up once, answered once, even across restarts |
| **M5 Workers** | worker container per task through a docker socket proxy, toolbox image (aws, terraform, gh, kubectl, git), egress allow-list proxy | a task's commands run only in its worker, and only to allowed hosts |
| **M6 UI** | the dashboard from `demo/dashboard` on core's API (SSE): inbox, board, task view, approvals, catalogue, kill switch | approving in the UI resumes the task |
| **M7 Playbooks + release** | P0, P5, P6, P1 (+P3), recurring work (SPEC §5.11: theme tags at triage, the daily flow-scan watch, theme and bottleneck proposals with "Create ticket"), `doctor`, compose file, signed images, docs | the v0.1 acceptance list below |

**v0.1 acceptance:** on a laptop with Docker, `docker compose up` + `devops-operator doctor` green; a red-CI ticket gets a root-cause comment
and a fix PR; a Terraform bump ticket gets a PR with the plan; a prod apply waits for approval; the kill switch stops everything and
revokes credentials; the audit chain verifies.

### 3.1 v0.1 acceptance: where it stands (2026-12-17)

Each item with the test or command that proves it. "Tests" are in the repository's test suite; "e2e" was run against
the built core image in a container; "owner run" needs real Claude, a real repository and cloud credentials, which no
automated check here has.

| # | Item | State | Proof |
|---|---|---|---|
| A1 | `docker compose up` on a laptop with Docker | **met** (in containers) | `docker compose config -q` for every documented combination (`compose.yaml` alone, `+ compose.no-auth.yaml`, `+ compose.workers.yaml`, `+ compose.keyring.yaml`, `compose.host-core.yaml`); `packages/cli/test/install-files.test.ts` (only the docker-proxy has the socket, workers on an internal network, egress wiring, keyring uid); the compose job of `.github/workflows/core-image.yml` (up, doctor, a task to Done, workers) |
| A2 | `devops-operator doctor` green | **met** | `packages/cli/test/doctor.test.ts` (fails without a Claude route, `ready` once there is one; storage, sign-in incl. `DOP_TOKEN`, keyring bridge answers); e2e: `doctor` in the core image says `ready` with the scripted model |
| A3 | a red-CI ticket gets a root-cause comment and a fix PR | **met in dry-run, not met end to end** | `packages/core/test/playbooks.test.ts` "P5 red CI" (reads the logs, waits on checks, writes skipped in dry-run); the real run (Claude + GitHub App + workers, `autonomy: assisted`) is written down in `docs/run-on-macos.md` but has no automated proof: owner run |
| A4 | a Terraform bump ticket gets a PR with the plan | **met against fake APIs, real run open** | `packages/core/test/operator.test.ts` "a ticket goes New → Done in dry-run with a plan, and the W1 step stops for approval" (P6); `packages/cli/test/cli.test.ts` "new → show → approve drives a ticket to Done in dry-run"; `packages/core/test/playbooks.test.ts` "P6 on Gitea" (step checkout into the worker, terraform plan there, the PR on Gitea with the plan, apply waits); the PR itself on a real repository: owner run with `examples/gitea` |
| A5 | a prod apply waits for approval | **met** | `packages/core/test/operator.test.ts` "only listed approvers approve, and four eyes holds on prod", "never applies without the person"; `packages/policy/test/policy.test.ts` "W1 always asks; X always denies" |
| A6 | the kill switch stops everything and revokes credentials | **met** (gap fixed in #31) | `packages/core/test/broker.test.ts` "the kill switch stops running tasks and revokes what waiting ones still hold" (before, a task waiting for approval kept its minted credentials until they expired), "refuses … a stopped workspace"; `packages/core/test/api.test.ts` "kill switch" |
| A7 | the audit chain verifies | **met** | `packages/state/test/sqlite.test.ts` "detects tampering done behind the triggers"; `packages/cli/test/cli.test.ts` "audit verify reports ok and broken chains"; `doctor` (`state` line); e2e: `audit verify` on the image's state |

M7 items besides the list: `doctor` (done, `--online` tests every stored connection), compose file (done), docs
(`docs/install.md`, `first-ticket.md`, `settings.md`, `sign-in.md`, `release.md`), Kubernetes manifests for core
(`kubernetes/core.yaml`), signed images: **prepared, not done** — the release workflow builds images, SBOMs and
checksums; publishing to a registry and cosign signing are switched off until the owner says yes
(`docs/release.md`). Playbooks and recurring work are tracked in their own issues.

## 4. M1 in detail

### 4.1 resources
- `apiVersion: devops-operator/v1alpha1`; kinds `Workspace`, `ModelConfig`, `ToolServer`, `Credential`, `Agent`, `Playbook`, `Policy`, `Intake`.
- Loader reads `**/*.yaml` (multi-document), skips `prompts/`, validates each document, then **cross-checks references**
  (agent → model, tools, credentials; playbook → agent; intake → coordinator agent; credential/intake/policy → workspace).
- Every resource gets a status: `Ready`, `Invalid` (schema or reference error, with the path) or `Degraded` (set later by probes).
- A catalogue snapshot has a **content hash** per resource; a task records the hashes it started with (pinning, §5.10.2).
- An invalid file never replaces the last good version of the same resource (hot reload keeps serving the old one).

### 4.2 state (`StateStore`)
- Files `data/<workspace>/state.db`, WAL, `foreign_keys=ON`, `busy_timeout`. `synchronous=FULL` (one connection; claims, approvals, deny and audit are written through it).
  Dedup tables accept the cost: the measured 72 FULL commits/s are far above the expected load.
- `seen(source,id)`, `once_post(key)`: `markSeen()` returns `true` only the first time.
- `once_step`: `claimStep(key, owner, ttlMs)` → `{ won, fence }`. The first claim wins and gets fence 1. A claim on an **expired lease** is taken over and the fence increments;
  `completeStep(key, owner, fence)` succeeds only with the current fence (a stale worker cannot finish someone else's step).
- `approvals`: unique `(task, step)`; `approve()` refuses a second decision and (optionally) the requester approving their own W1 step.
- `audit`: append-only, `hash = sha256(prev_hash ‖ canonical_json(row))`; `verifyAudit()` walks the chain and reports the first broken row; `exportAudit()` → JSONL.
- `tasks`, `plans`, `steps`, `quota`, `task_tags`, `checkpoints`, `deny` as in SPEC §5.7.1.
- `sweep(now)` deletes expired rows; `backup(path)` runs `VACUUM INTO`.
- **Fail closed:** any write error surfaces as an exception; nothing treats an error as "not seen".

### 4.3 policy
- Input: workspace policy, the agent, its tool servers, the environment of the task, and a proposed **call** (`cli` command line or `mcp` tool name).
- Classification: the tool server's `deny` patterns → `X`; otherwise the first matching tool entry gives the tier; no match → **not allowed**
  (tools that are not declared are never offered). The agent's `allow` list narrows the tool server.
- Decision: `deny` (X, deny table, policy X-list, dry-run for anything above R, budget exhausted), `ask` (W1, or W0 when the environment
  or autonomy requires it), `allow`. Every decision carries a reason that is written to the audit.
- Command matching: glob-like patterns with `*` and `|` alternatives; commands are split into argv first and rejected if they contain shell
  control operators (`;`, `&&`, `|`, backticks, `$(`) unless the tool server allows a shell.

## 5. Conventions
- English everywhere in code, docs, commit messages and UI.
- No AI attribution lines in commits or PRs (owner rule).
- No secrets in the repository; examples name keychain items, never values.
