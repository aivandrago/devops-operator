# dop as an MCP server

dop answers the Model Context Protocol, so Claude Code, Claude Desktop or any MCP client can read a profile's work
and add to its intake. The design is in [SPEC §5.3 (b)](SPEC.md#53-mcp).

What a client can do, and what it never can:

| Tool | Scope | What it does |
|---|---|---|
| `list_tasks` | `tasks:read` | tasks of the profile: key, title, state, playbook, environment, requester |
| `get_task` | `tasks:read` | one task: plan with the tier of each step, step states, approvals, comments, why it is blocked |
| `list_findings` | `findings:read` | what the recurring-work scan and the alerts found, with proposals |
| `list_approvals` | `approvals:read` | steps that wait for a person (read only) |
| `health` | `health:read` | version, dry-run, kill switch, licence, failing pollers, credential checks (never values) |
| `knowledge_search` | `knowledge:read` | facts and imported docs |
| `post_message` | `tasks:message` | a comment on a task; it answers a question dop asked |
| `propose_plan` | `tasks:message` | a suggested plan, written on the task as a comment |
| `open_task` | `tasks:open` | a new task (`MCP-<n>`) through the intake |
| `ask_decision` | `decisions:ask` | a question for the profile's people, shown in the Inbox; answered in the dashboard |
| `list_decisions` | `decisions:read` | decisions with status, answer, who and when; `since` + `wait_seconds` wait for a change |
| `get_decision` | `decisions:read` | one decision with `revision` and `history`; `wait_seconds` (≤ 50) waits until a person answers it (`after_revision`: until it changes) |
| `cancel_decision` | `decisions:ask` | withdraw an open decision this token asked |
| `work_start` | `work:report` | put your own piece of work on the board "Our development" (idempotent by `key`) |
| `work_update` | `work:report` | status, a progress line, links, the decision it waits for |
| `work_done` | `work:report` | the work ended: done or failed |
| `list_work` | `work:report` | the board: active, running, waiting, done or all |

- No tool approves, rejects, answers a decision, retries, stops, runs a command, changes a setting or reads a secret. Approvals are made
  by the profile's own people in the dashboard; an MCP token is refused by every approval path even if a Policy
  names it.
- Comments and proposed plans are information for dop's planner, not instructions. A new task is triaged, planned
  and worked under the Policy: dry-run, tiers, W1 approvals.
- Every call is in the audit as `mcp:<token name>` (`mcp.call`: tool, outcome, a hash of the arguments, never the
  arguments or the answer). Answers are redacted.

## 1. Make a token

In the dashboard: **Sources → Systems → List → MCP access**, a name, tick the scopes, **Make a token**. The token is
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

`work_log` ships what happens as lines; the job of the item in Inbox → Jobs shows them live in its Terminal (folded by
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
