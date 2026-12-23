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
  - **Access**: its credentials and tool servers (each tool with its tier), whether each works and when it was last
    checked, and **Test connection** (read only). **Connect**, **Change** and **Remove** are there too.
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
