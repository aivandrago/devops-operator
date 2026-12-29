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
  - **Tools and access**: every tool server of the profile as one row, with a plain line of what it gives ("GitHub
    CLI: read pull requests, issues, CI runs and logs") and a switch **Off · Read · Read + write**. Nothing is typed:
    **Read** gives the server's tools of tier R; **Read + write** adds its W0 and W1 tools (never X), and the row says
    that those writes still go through approval steps when they run (W1 waits for a person). A tool server that runs in
    the agent's worker (cli, mcp-stdio) brings its credential along: the agent gets it with the switch, and Off takes
    it away again when no other granted server uses it. The switch is an ordinary Agent change: giving more is a
    proposal, and the row says **Proposed — waits for approval** with a link to it in the Inbox; Off is at once.
    Rows the profile does not have yet are offered **built in**: the GitHub CLI of the workers' toolbox (gh and git)
    while no cli server runs gh, and the cluster dop runs in (read-only) while no kubernetes server reads it.
    Switching one on adds the ToolServer first.
    - **Needs a sign-in**: a row whose server needs a sign-in it lacks (no credential, or one whose secret is not
      stored) says so, with **Use the gh sign-in on this machine** and **Add a token** (the connection form). The
      first connects the sign-in that CLI has on your machine by reference, nothing copied
      ([cli-credentials.md](cli-credentials.md)), and points the server at it (a normal save); when dop cannot see
      your machine's sign-ins, it opens Connections → Found on this machine, which says what to run.
    - **Only these repositories**: when the server's credential lists repositories (a GitHub App, a Gitea token), the
      row has chips of them and of the profile's repositories inside them. None picked means every repository the
      credential allows. Picked ones are saved on the grant (`spec.tools[].repositories`), and core narrows the gitea
      tools and the GitHub App token of the agent's worker to them; a scope outside the credential does not save.
    - **Connect a system →** under the rows (and beside a missing sign-in) opens the one form for something the
      profile has no server for yet (GitLab, a cluster, servers over SSH, AWS…), with this agent ticked: its sign-in
      and its tools in one save ([settings.md](settings.md#connect-a-system-one-form-one-save)).
    - **Advanced** keeps the fine-grained form: pick single tools of a server or a credential, and access to something
      dop has no tool for yet (the access card: what it takes). A row whose tools were picked that way says
      **Custom** with its tools.
    - The credentials it holds, each with whether it works, when it was last checked, **Test connection** (read only),
      **Change** and **Remove**.
    - The same rows are at `GET /api/agents/<name>/tools`; `POST` it `{server, level: off|read|write, repositories?}`
      to switch one (through the normal save).
  - **Sources**: the intakes and the auto-filing rule whose ticket labels reach its recipes. **Route here** adds
    their labels to a recipe's `match`; **Unroute** takes them out again.
  - **Problems it solves**: its recipes as rows that open to show the match, the steps with their tiers, the checks
    afterwards and how to undo. **Add a problem** starts a new Playbook with `agent` set to this agent.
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
- A job's page says who works it and how: `Agent: Cert Sentinel · recipe: Renew certificate`.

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
