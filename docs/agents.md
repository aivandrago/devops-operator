# Agents: a role and the problems it solves

In the dashboard there is one thing to look at: an **Agent**. Each agent is a solved problem, not a tool: a role
(Cert Sentinel, Server Keeper, Red CI fixer) and the problems it solves, its **recipes**. This is the same shape as the
agent store on the public site.

Underneath there are still two resource kinds, and the YAML keeps both:

| Kind       | Says           | Holds                                                                    |
|------------|----------------|--------------------------------------------------------------------------|
| `Agent`    | who does it    | role, model, instructions, tools and credentials, memory, limits         |
| `Playbook` | how it is done | `match` (labels, hints, JQL), `steps` with their tiers, `verify`, `rollback` |

A Playbook names its agent (`spec.agent`). That link is what puts a recipe on an agent: the agent "solves" every
problem whose Playbook names it.

## Where it is

- **Settings → AI → Agents** (`#settings/ai/agents`) is the shelf: one card per agent with what it solves (its
  recipes' titles), each recipe as a chip with its highest tier (R, W0, W1), the model, its access, its limits, how
  many runs it had this week, and a short health line (success rate, runs and cost per run over 30 days). A recipe with
  finished runs also says how long it usually takes and how often its estimate held ("usually ~12 min · on time 80%"). **Describe the problem** filters the shelf by the recipes' titles, match hints and
  labels: "certificate expires" finds the agent whose recipe matches it.
- **An agent's page** (`#settings/ai/agents/<name>`) has:
  - One page for the role (owner 2026-12-29): its **Model**, its **Connections** and its **Tasks** are seen and
    changed together, and what you change is a draft until **Save**. The Save bar at the bottom says how many changes
    wait, what they need (a dry run: "In force at once", or "One proposal: more access waits for Approve"), and has
    **Save** and **Discard**. One Save is ONE change set over the resources underneath (the Agent, its Playbooks, the
    credentials of its connections, a built-in ToolServer it switches on), through the normal save: in force at once
    when nothing gives more access, or when the only parts that need approval are the agent's own tool grants and you
    may approve them yourself (two-person rule off, docs/settings.md "Tool switches"), with **Undo** for 10 s;
    otherwise one proposal, and nothing of it is in force before it is approved. The same change is
    `POST /api/agents/<name>/save {model?, tools?: [{server, level}], scopes?: [{credential, repositories?,
    writeRepositories?}], playbooks?: [<Playbook>], why?, dry?}`.
  - **Model**: a pick of the profile's ModelConfigs, or the profile's default; the line beside it says the model and
    its route (the Claude subscription, the API billed per token, Bedrock, Vertex, or your own model).
  - **Connections** ("Systems it may use"): each system the agent may use is one row with a plain line of what it gives and a level
    **Off · Read · Write · W1-ask**. **Read** gives the server's tools of tier R; **Write** adds its W0 tools (they run
    as your policy says); **W1-ask** adds its W1 tools too (each waits for a person when it runs). A level the server
    has no tools for is greyed out with why. A level never gives a tool the server does not have at that tier, and a
    tool server that runs in the agent's worker (cli, mcp-stdio) brings its credential along (Off takes it away again
    when no other granted server uses it). An agent has one Gitea (cluster, monitoring) tool server: switching on
    another one takes its place. **Add a connection** lists the servers of the profile (and dop's built-in ones) by
    what they are, never a raw name to type; **Connect a system →** is the one form for something not listed.
    - **May read / May open pull requests in**: for a Gitea or GitHub sign-in, the credential's `repositories` and
      `writeRepositories` as chips you remove or add (owner/name, or owner/\*). They are the sign-in's lists, so the row
      says which other agents use it too: a change is theirs as well. A repository it may write in is one it may read.
      Playbook steps sign in with this connection (SPEC §8.1), so a step's repository must be in these lists.
    - Hosts of a server over SSH are listed with a link to change them in Connections.
    - A missing sign-in says so with **Connect <system>**; a proposal that waits shows on its row with **Approve
      here** (when you may) and **Withdraw**; a server without write commands says why, and where they are.
    - The rows are at `GET /api/agents/<name>/tools`; `POST` it `{server, level: off|read|write, repositories?}` to
      switch one at once (Connections → <system> → Tools does that, with Undo on the row).
  - **Tasks** ("What it does and where the tickets come from"): its playbooks (`spec.agent` is this agent) as rows with the title, the highest tier and the steps in
    one line ("read R → fix W0 → pr W0"). Opened, a task shows when it is picked and its steps, and its title, the words
    that pick it, its ticket labels and each step's tier are fields of the same draft. Its steps, checks and undo are
    **edit (form or YAML)**. **+ New task** starts one from a playbook template with this agent filled in, or **Blank**.
    Where its work comes from is part of each task, not a block of its own: **Gets tickets from** names the intakes
    and the auto-filing rule whose ticket labels are in the task's labels (triage also reads the task's words), each
    with **Unroute** (takes those labels out of the task's labels). Under the tasks, **Unrouted sources** lists the
    intakes and auto-filing that reach none of its tasks, each with **Route to task…** (adds its labels to the task
    picked). Routing is a change of the task's labels in the same draft, saved with the page's one **Save**. With no
    intake or auto-filing rule yet the line links **Tickets & alerts** (Connections → Connected, `#connections?f=reads`).
  - **Advanced** (folded): the resources underneath as raw editors (the Agent, each Playbook, ToolServer and
    Credential it uses), the fine-grained form (single tools of a server, a credential: a row whose tools were picked
    that way says **Custom**; a grant narrowed to some repositories, `spec.tools[].repositories`, is in the Agent's
    editor and the Connections row says so), and the
    credentials it holds, each with whether it works, **Test connection**, **Change** and **Remove**.
  - **Instructions**: the text the agent works by, its versions, and an edit.
  - **Stats**: plain code over the task history, with no model and no cost. It shows runs and how they ended (done,
    failed, stopped), how often verify passed, rework (retried or replanned), steps people rejected, how often it asked
    a person, spend and tokens per run, and median time. It shows them per recipe and per version of the agent, and a
    version changes whenever its instructions do, so you can compare before and after an edit. **Findings** flag weak
    spots by rule: a step that ends blocked in 30% of runs or more, a step that people often reject or retry, spend
    per run up by half, success down by 20 points after the agent changed, a tool that is allowed but never called,
    and a tool that was refused 3 times or more. Each finding links to the change for a person to make. Nothing is
    applied by itself. The same numbers are at `GET /api/agents/<name>/stats?days=7|30|90`.
- Recipes whose agent does not exist are listed under **Unassigned problems** on the shelf. Each has a fix: give it
  to an agent.
- Each card on the shelf has a line of its tools and their level: `Tools: github-cli (read), cluster (read)`.
- In a chat, "give ci-fixer GitHub access" or «дай агенту ci-fixer доступ к github» (add "write" / «на запись» for
  Read + write) shows the same change as a card: the row, its tools, the note on writes, a missing sign-in. Words
  change nothing: only **Apply** on the card does, and only the person whose conversation it is, signed in with a
  one-time code (never an API token, MCP or an agent). Apply is the same save as the switch: more access is a proposal.
- An agent's page has two tabs, **Overview** and **Schedule**. Any agent may have a schedule: when it is on duty
  (weekly windows in its time zone, holidays of the countries you pick, days of your own) and who it pages. Its tile
  then says **On duty** or **Off duty · next 19:00**. The **SRE on call** template (New → Agent; search "sre",
  "on call", «дежурный») is the agent made for it: read-only rounds while on duty, incident tasks read first,
  paging by severity with **Acknowledge**, a night report in the morning brief, and no fix at night without a person
  unless the Policy pre-approved that exact step. See docs/settings.md (Agent schedules) and SPEC §5.21.
- **Settings → AI → Models** lists the models the agents run on, and your own model servers.
- A task's page says who works it and how: `Agent: Cert Sentinel · recipe: Renew certificate`.

Every change on these pages goes through the normal config save, the same one the resource editor uses. Taking access
away takes effect at once. Giving an agent more tools, credentials or higher limits becomes a proposal, and it does
nothing until someone presses Approve, as everywhere else. The editor for each kind (form and YAML) is still there at
`#config/Agent/<name>/edit` and `#config/Playbook/<name>/edit`. Open it from the agent's page.

Old addresses still work. `#settings/ai/playbooks` and `#settings/components` go to the shelf. `#config/Agent/<name>`
goes to the agent's page, and `#config/Playbook/<name>` goes to its agent's page with that recipe open.

## Names and the store mark

The card shows the agent's name in words (`cert-sentinel` becomes "Cert Sentinel"). To show a different title, set
the annotation `dop.hypersurgery.dev/title`. An agent installed from the Hyperhands store carries the label
`dop.hypersurgery.dev/source: store`. It sits on the same shelf as your own agents, marked "from the store".

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata:
  name: cert-sentinel
  labels: { dop.hypersurgery.dev/source: store }
  annotations: { dop.hypersurgery.dev/title: Cert Sentinel }
spec:
  role: task
  model: sonnet-exec
  instructions: prompts/cert-sentinel.md
```
