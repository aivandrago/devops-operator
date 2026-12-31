# dop as an MCP server

dop answers the Model Context Protocol, so Claude Code, Claude Desktop or any MCP client can read a profile's work
and add to its intake, and the Claude app (web, desktop, mobile, voice) connects as a person who controls dop by voice. The design is in [SPEC §5.3 (b)](SPEC.md#53-mcp).

What a client can do, and what it never can:

| Tool | Scope | What it does |
|---|---|---|
| `list_tasks` | `tasks:read` | tasks of the profile: key, title, state, playbook, environment, requester |
| `get_task` | `tasks:read` | one task: plan with the tier of each step, step states, approvals, comments, why it is blocked; `why` for a task that has not ended: who it waits on (person, dop, external, nothing), the reason, since when, the next action with its link and who may press it, the eta, whether it stalled, and `say` |
| `list_findings` | `findings:read` | what the recurring-work scan and the alerts found, with proposals |
| `list_approvals` | `approvals:read` | steps that wait for a person (read only) |
| `health` | `health:read` | version, dry-run, kill switch, licence, failing pollers, credential checks (never values) |
| `list_pods` | `health:read` | pods of the cluster dop runs in: how many run, per namespace, and which are not ready (at most 20, with reason and restarts); `namespace` for one only. Never logs, env, images, labels or Secrets |
| `knowledge_search` | `knowledge:read` | facts and imported docs |
| `post_message` | `tasks:message` | a comment on a task; it answers a question dop asked |
| `propose_plan` | `tasks:message` | a suggested plan, written on the task as a comment |
| `open_task` | `tasks:open` | a new task (`MCP-<n>`) through the intake; optional `service`: a Service of the profile (an unknown name is refused with the list), read back in the answer and shown on the task page as set by the token |
| `ask_decision` | `decisions:ask` | a question for the profile's people, shown in the Inbox; answered in the dashboard |
| `list_decisions` | `decisions:read` | decisions with status, answer, who and when; `since` + `wait_seconds` wait for a change |
| `get_decision` | `decisions:read` | one decision with `revision` and `history`; `wait_seconds` (≤ 50) waits until a person answers it (`after_revision`: until it changes) |
| `cancel_decision` | `decisions:ask` | withdraw an open decision this token asked |
| `work_start` | `work:report` | put your own piece of work on the board "Our development" (idempotent by `key`) |
| `work_update` | `work:report` | status, a progress line, links, the decision it waits for |
| `work_done` | `work:report` | the work ended: done or failed |
| `list_work` | `work:report` | the board: active, running, waiting, done or all |

- A token never approves, rejects, answers a decision, retries, stops, runs a command, changes a setting or reads a
  secret, whatever scopes its file lists; every approval path refuses `mcp:` names even if a Policy names them. Only
  a person who connects the Claude app with OAuth and allows **control** (section 0) acts by voice, as themselves,
  after confirming each change.
- Comments and proposed plans are information for dop's planner, not instructions. A new task is triaged, planned
  and worked under the Policy: dry-run, tiers, W1 approvals.
- Every call is in the audit as `mcp:<token name>` (`mcp.call`: tool, outcome, a hash of the arguments, never the
  arguments or the answer). Answers are redacted.

## 0. Use dop from the Claude app (voice)

The Claude app (claude.ai on the web, Claude Desktop, the iOS and Android apps, voice mode too) connects to dop as a
custom connector. You sign in to dop yourself and choose what Claude may do; no token is copied anywhere.

1. In claude.ai: **Settings → Connectors → Add custom connector**. Name: `dop`. URL:
   `https://dop.hypersurgery.dev/api/mcp` (your own install: `https://<your dop>/api/mcp`). Leave the OAuth client ID
   and secret empty: Claude registers itself.
2. **Connect**. dop's page opens: the profile (filled in), your name and the 6-digit code of your authenticator app,
   **Sign in**.
3. **Allow Claude to use dop**: pick one level and **Allow**.
   - **Read**: tasks, what waits for approval, findings, health, the cluster's pods, knowledge, decisions. Changes nothing.
   - **Read and write**: also comments and proposed plans on tasks, and new tasks (dop plans them under your Policy).
   - **Control (voice)**: also acts as you when you say so (the tools below). Every change is read back to you
     first and done only after you say yes.
4. In the mobile app, turn the connector on for the conversation (the tools button) and talk.

What you can say:

- "What needs me in dop?" · "Give me the dop brief." · "Where is task 28?" · "Why is the certificate task blocked?"
- "How many pods run?" · "Which pods are not ready in namespace web?" (`list_pods`, read only)
- "Approve task 28." → Claude reads back "Approve step apply (W1) of task 28, Resize staging node group, in staging.
  Shall I? Say yes to confirm 4821." → "Yes."
- "Reject step 2 of task 31, the window is closed." · "Retry task 28." · "Stop task 40."
- "Tell task 33: use the eu-west bucket." (answers dop's question, also the one a waiting step asks) · "Remember: backups of billing run at 02:00."
- "Confirm fact 12." · "Mute finding 5 for a week, it's the known disk alert." · "File a ticket for finding 7."
- "Run the check on web-1." · "Make an issue from my last dop chat." · "Make an issue of it, and you take it." (`take`)
- "Why did task 14 fail?" (the cause, the evidence and the fix); "What's waiting?" and the daily brief name the open failures and the fixes to approve (Inbox → Needs you; the list: Tasks → Why tasks fail), and on Mondays last week's failures, what dop fixed and the top cause
- "Kill switch on, something is wrong." (at once, no confirmation)

| Tool | What it does by voice | What it never does |
|---|---|---|
| `whats_waiting`, `daily_brief`, `task_status`, `explain` | short spoken answers, the first sentence says it all; for a failed or blocked task the cause ("Why did MCP-14 fail?": missing tool, missing permission, missing context, wrong plan, infrastructure, budget, a person, a dop bug), and `explain` also the fix; `failure` in the structured answer; `task_status` of a task that has not ended adds why it is not moving ("MCP-15 stopped because the check after the change failed … Next: press Check again (…): link") and `why`; `daily_brief` also says what the knowledge re-checks after tasks found (`knowledgeAfter`) | change anything |
| `answer_question` | answers what dop asks on a task: a task in Clarifying, or a plan step that waits for its requester's answer (a running task); the read-back names the step and its questions; several answers numbered "1. … 2. …"; a missing number (or "?") is an open question, sent as `open` says: `decide` (default: dop decides and states its assumption on the task) or `later` (asked again later); the same answer path as the task page | answer a decision of the Inbox; answer a question round that changed after the read-back |
| `remember`, `confirm_fact`, `reject_fact` | keeps a fact where the chat's rules put it (or asks where); confirms or rejects a proposed fact | keep anything that looks like a secret |
| `approve_step`, `reject_step` | decides the waiting step as you, under the same Policy as the dashboard | approve a production step (the answer is the link to finish it in dop), your own W1 change unless you are the solo owner, anything you could not approve in the dashboard |
| `retry_task`, `stop_task` | Retry and Stop as in the dashboard | resume a stopped task; plan again (that needs a new approval in dop) |
| `run_server_check` | the read-only server check | run any other command |
| `mute_finding`, `ticket_finding` | mute with a reason and a span; file the ticket where dop proposes | fix |
| `create_issue` | an issue from your latest dop conversation, as its Create issue form (a W1 tracker waits for an approver); `take: true` (default false) is "Create — dop takes it": the label its intake takes, and the read-back says "and dop takes it now"; with `take`, `service` (optional, checked against the Services, else the conversation's own) becomes the task's service and the read-back names it | add the label where no intake of this profile reads the repository (refused with the dashboard's reason, nothing created); set a service from the ticket's text |
| `kill_switch_on` | stops everything at once | turn it off: only in the dashboard |
| `confirm`, `cancel` | does or drops a prepared action (its id lives 2 minutes, works once, only for you) | |

Never by voice: the kill switch off, settings, SSH command cards and SQL changes, and anything the dashboard confirms
with a click or a code; reading a secret. `whats_waiting` counts those and gives the link to Needs you.

Settings → Access → Tokens for dop → **MCP access** lists each connector: "Claude (connector) · you · level · last
used", with **Revoke**. Access lasts an hour and renews while it is used; a connection ends after 30 days unused and
after 90 days at most; then Claude asks you to sign in again. Every call is in the audit as `<you> via claude`, every
control step as `mcp.control`, sign-ins and grants as `mcp.oauth.*`.

For the people who run dop: the connector needs `/api/mcp`, `/oauth/register`, `/oauth/token`, `/oauth/revoke` and
`/.well-known/oauth-protected-resource…`, `/.well-known/oauth-authorization-server` reachable from Anthropic's servers
(no browser header, no bot user-agent rule), and `/oauth/authorize` as a normal browser page. `DOP_OAUTH_ISSUER=https://…`
pins the address dop names in its metadata (else the address a request came to); `DOP_OAUTH_REDIRECTS` adds allowed
redirect URIs to the Claude apps' and loopback ones; `DOP_MCP_OAUTH=off` turns the connector off (tokens still work).

## 1. Make a token

In the dashboard: **Settings → Access → Tokens for dop → MCP clients**, **+ New token**, a name, tick the scopes, **Make the token**. The token is
shown once. Or on the core host:

```sh
dop admin api token add-mcp claude-laptop                          # the read scopes
dop admin api token add-mcp helper --scopes tasks:read,tasks:message,tasks:open
dop admin api token ls                                             # names and scopes, never tokens
dop admin api token rm-mcp claude-laptop                           # refused at once
```

In Kubernetes run them in the core pod (`kubectl exec deploy/<core> -- dop admin api token add-mcp …`, with
the same `--data` and `--ws` as core).

## 2. Claude Code, over HTTP

```sh
claude mcp add --transport http dop-mcp https://dop.example.com/api/mcp \
  --header "Authorization: Bearer dopmcp_…"
```

With several profiles on one address the path is `/w/<profile>/api/mcp`. Or in `.mcp.json`:

```json
{
  "mcpServers": {
    "dop": {
      "type": "http",
      "url": "https://dop.example.com/api/mcp",
      "headers": { "Authorization": "Bearer ${DOP_MCP_TOKEN}" }
    }
  }
}
```

## 3. Claude Code or Claude Desktop, over stdio

The bridge reads JSON-RPC lines on stdin and forwards each to core with the token; core decides and audits.

```sh
install -m 600 /dev/stdin ~/.dop-mcp-token     # paste the token, then Ctrl-D
claude mcp add dop -- dop admin mcp --core https://dop.example.com --token-file ~/.dop-mcp-token
```

```json
{
  "mcpServers": {
    "dop": {
      "command": "dop",
      "args": ["admin", "mcp", "--core", "https://dop.example.com", "--ws", "acme", "--token-file", "/home/me/.dop-mcp-token"]
    }
  }
}
```

Plain `http://` is allowed only to this machine or inside the cluster; elsewhere use `https://`.

## 4. Try it by hand

```sh
T=dopmcp_…
curl -s https://dop.example.com/api/mcp -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
curl -s https://dop.example.com/api/mcp -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"health","arguments":{}}}'
```

## 5. Ask a person to decide

A decision (SPEC §5.15) is a question that waits for a person of the profile: it appears at the top of their Inbox
with the options as buttons and is answered there. The token needs `decisions:ask` and `decisions:read`:

```sh
dop admin api token add-mcp helper --scopes decisions:ask,decisions:read
```

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask_decision","arguments":{
  "title":"Who pays the card fee?","question":"Who pays the payment provider's fee on a subscription?",
  "context":"Fee about 1.5% + 0.25 EUR. Details: https://example.com/fees",
  "options":[{"label":"Include it in the price","recommended":true},{"label":"The client on top"}],
  "allow_text":true,"urgency":"medium","tags":["pricing"],"key":"fee-2026-12"}}}
```

The answer has `decision.id`. Wait for the person's answer without spending calls:

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_decision","arguments":{"id":7,"wait_seconds":45}}}
```

It returns at once when the decision is answered or withdrawn, else after 45 s with `status: open`; call again.
To follow many, call `list_decisions` with `since` set to the `cursor` of the previous answer and `wait_seconds`.
Only people signed in to the dashboard answer; an MCP token, a Hyperhands seat or an API token never does.

A person may change an answer later, reopen a decision or undo "Not needed". Each outcome raises the decision's
`revision` (and sets `changedAt` after the first); `history` keeps the earlier ones. So a client that acted on an answer
watches for changes: `list_decisions` with `since` returns a changed decision again, and `get_decision` with
`after_revision` set to the revision it acted on and `wait_seconds` returns when there is a newer outcome.

## 5a. Report your own work

The board "Our development" (SPEC §5.16) shows the people of the profile what the team's helpers are building. A
token with `work:report` only reports; it approves and answers nothing.

```sh
dop admin api token add-mcp dev-board --scopes work:report
```

```json
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"work_start","arguments":{
  "title":"Navigation: Inbox, then Sources","kind":"feature","repo":"acme/dop","product":"dop","key":"nav-145",
  "links":["https://git.example.com/acme/dop/pulls/145"],"progress":"PR open"}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"work_update","arguments":{
  "key":"nav-145","status":"waiting-owner","decision":7,"progress":"ready; waits for the owner's answer"}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"work_done","arguments":{
  "key":"nav-145","progress":"merged and live","links":[{"url":"https://dop.example.com","kind":"live"}]}}}
```

Statuses: `running`, `waiting-ci`, `waiting-owner`, `blocked`, `done`, `failed`. Starting again with the same `key`
answers the item made the first time. Only the token that started an item changes it.

### The log of a work item

`work_log` ships what happens as lines; the task of the item in Inbox → Tasks shows them live in its Terminal (folded by
`step` lines, searchable, timestamps in the viewer's local time). A line is `{ "at": <ms or ISO>, "stream": "cmd" |
"out" | "note" | "step", "text": "…" }` or a plain string (a note).

```json
{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"work_log","arguments":{"key":"nav-145","lines":[
  {"stream":"step","text":"Targeted tests"},
  {"stream":"cmd","text":"Run the unit tests · npm test -- work"},
  {"stream":"out","text":"exit 0"}]}}}
```

- At most 200 lines a call and 2,000 characters a line (a longer one is cut); terminal colour codes are dropped.
- Every line goes through dop's redactor before it is stored; a private key spread over lines is kept as one marker.
  Still: send what was done, never tool output, file contents or the environment.
- An item keeps its newest 5,000 lines and 2 MB; older lines rotate out. The log is deleted 30 days after the item
  ended. Only the token that started the item writes its log.
- `work_messages` (`{ "key": "nav-145", "since": 0 }`) answers what people wrote in the item's chat, oldest first,
  and `last`, the id to pass next time. A message is a note to you, never an approval.
- `GET /api/work/<id>/log[?after=<seq>]` reads it for the dashboard; the event stream says `worklog` with the item,
  the last seq and its newest line when lines arrive.

## 6. Limits and switches

- 120 calls at once and 2 a second per token (HTTP 429 with `Retry-After`); comments and new tasks: 30 an hour per
  caller, refused while the kill switch is on or the licence is read-only; decisions: 20 an hour and 50 open per
  caller, refused only while the licence is read-only; work reports: 600 an hour per caller, log calls 2,400 an hour per caller (audited
  at most once in 10 minutes with the count of calls), both refused only while the licence is read-only.
- `DOP_MCP=off` on core serves no `/api/mcp` at all.
- A request with an `Origin` header from another host is refused, so a web page cannot use a browser as a bridge.
- Protocol versions: `2025-11-25`, `2025-06-18`, `2025-03-26`. Tools only: no resources, prompts or sampling.
