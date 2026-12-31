# Settings

Everything the operator does is set by resources: `Workspace`, `ModelConfig`, `ToolServer`, `Credential`, `Agent`,
`Playbook`, `Policy`, `Intake` (and `Source` for the operators it reads). They start as YAML files in a folder
(a fresh install has only the base one, `images/core/agents`: a profile `main` and its strictest rules;
`examples/agents` is the reference catalogue, never loaded by itself); on the first start they are imported into
the profile's store, and from then on the store is the source of truth. Every save is a version with who, when and why.

The dashboard's **Settings** page and the `config`, `connection` and `operators` commands do the same things. From
source, add the folder flags (`--agents <dir> --data <dir> --ws <name>`); in Docker, prefix with
`docker compose run -T --rm core`.

## Connect a system: one form, one save

Connecting something used to mean four editors: a Credential, a Source or Intake, a ToolServer and each Agent's
grants. **Connect a system** (Connections → **Add**, `#connections/add/<system>`; every other add in dop, an agent's Tools, or the chat: "connect GitHub", «подключи github») is one form:

1. **The system**: GitHub, GitLab, Bitbucket, Gitea, Kubernetes, servers over SSH, AWS, Jira, Linear, Slack,
   Prometheus Alertmanager, Datadog, Prometheus.
2. **Its sign-in**: what the system has already comes first ("You already have a GitHub sign-in: github (token). Use
   it?"), then a Credential of the profile, a sign-in **found on this machine** (gh, glab, kubeconfig, AWS
   profiles; connected by reference, nothing copied: [cli-credentials.md](cli-credentials.md)), or a stored connection
   (**Add a token** stores one on the secret form first; the value never goes into a resource).
3. **What dop does with it**: **Read tickets** or **Read alerts** (an Intake or a Source that signs in with it) and
   **Tools for agents** (a ToolServer from the template catalogue, at **Read** or **Read + write**, for the agents
   ticked; writes still go through their tier when they run).

The form shows what one save makes before it is made (`POST /api/connect` with `dry: true`). What exists is reused:
the server or the reader that signs in with that credential is not made twice. The save makes or changes every part
together (`POST /api/connect`). When none of the parts gives more access, all of it is in force at once; when one
does (an agent gets tools or a credential), the whole bundle is **one proposal**: the last part that needs approval
is its head, the others wait with it (in the Inbox: "One approval makes all of it: new ToolServer/…"); Approve makes
every part in order, Reject drops every part.

## Connections: two tabs, Connected and Add

**Connections** is an item of the menu (`#connections`) with two tabs (2026-12-30): **Connected** (what is connected,
and is it OK?) and **Add** (how do I add one?). The **Add** tab is the one way in to adding a system (no second
button in the title row); an empty Connected links to it.

### Connected

One list (`#connections`), one row per external system dop works with (GitHub, Gitea, a cluster, servers over SSH,
Jira, Slack, an Alertmanager…), grouped automatically (`GET /api/connect/systems`), problems first, then the rest by
name. The tab counts the systems, with a small amber count beside it of those that need a look (its words in the
tooltip). A row shows:

- its state (a dot and words) and its sign-ins with whether they work and the last check ("2 sign-ins · 1 fails ·
  checked 4m ago");
- what dop takes from it, as tags: **Tickets**, **Alerts**, **Findings** (its readers), **Docs**, **Knowledge base**,
  **Skills** (its repositories' roles), **Tools** (its tool servers);
- for a code host (Gitea, GitHub, Bitbucket), how many repositories dop reads there. A host with repositories but no
  sign-in in dop has a row too ("repositories dop reads, no sign-in of it here").

One line under the tabs: on the left the filters (`?f=`) **All**, **Needs a look** (`look`), **Tickets & alerts**
(`reads`), **Code & repositories** (`code`) and **Tools for agents** (`tools`), each with how many systems it shows
(the tooltip of Tickets & alerts says the readers that flow and what they read today, that of Code & repositories the
repositories dop reads); on the right the view switch **By system | Every sign-in** (with the number of sign-ins,
checked every 30 minutes; Every sign-in is below) and **Pollers →**.

A row's state:

- **works**: every sign-in of it works.
- **connected, no sign-in needed**: its parts need none and are on: an Alertmanager that pushes to dop's webhook (a
  Source with `alertmanager.receive: true`), a polled Alertmanager without a credential, tools that reach a system
  inside your network without a credential (Prometheus over curl, the cluster by the pod's service account).
- **connected, nothing received lately** (needs a look): a receiver got no push for longer than its `staleAfter`
  (default 3h); the row says when the last alert came and which webhook to check.
- **failing**: a sign-in fails, or a reader without a credential fails to read.
- **not set up**: nothing of the system exists, or a reader is there without the sign-in it needs.

**Open a row** (in place; `#connections?open=<system>[&part=<part>]` opens one from a link, `?credential=<name>` opens
the row that signs in with it) for every part of the system:

- **Sign-ins**: each sign-in (a stored token, by reference from a CLI, a helper, an encrypted credentials file, an app)
  with its state, type, expiry and last check; **Test** (one read-only call), **Rotate** (a stored token: enter the new
  one; by reference: where it lives), **Edit** (the Connect a system form, filled), **Remove…** (asks what: the agents
  lose the tools first, then the servers and readers go, and the credential is kept while something else still uses
  it; `POST /api/connect/remove`). A failing sign-in shows its fix first (**Rotate**, else **Edit**). **+ Another
  sign-in** opens the form.
- **What dop takes from it**: the Intakes and Sources that read tickets, alerts or findings from it, each with its state,
  last and next look, today's count, **Run now**, **Turn off** / **Turn on**, its poller and its settings. A receiver
  shows the webhook to set in the Alertmanager (`https://<dashboard>/api/sources/<name>/alertmanager`, with several
  profiles `/w/<profile>/api/sources/<name>/alertmanager`; its token is in Settings → Tokens → Webhooks) and its last
  alert.
- **Tools for agents**: its tool servers, and for each agent **Off · Read · Read + write** (the same switch as on the
  agent's page).
- **Repositories** (a code host): see [Repositories](#connections-repositories) below.
- **Check history** (folded): the credential checks of its sign-ins with their history of errors (`GET /api/connect/checks`).
- **Advanced (YAML)** (folded): each part in its own editor (`#config/Credential/<name>` and the others).

**Tickets & alerts** also lists what reads on no system's row, the cloud accounts, the 24 h numbers (folded) and a
failing operator. **Pollers →** (`#connections/pollers[/<id>]`) opens the Pollers page: how each is read.

Not a system, so no row: a sign-in only models use (a Claude key or subscription token, the key of an own model
server) is on **Settings → AI → Models** ("Model sign-in: claude — used by opus-plan, sonnet-exec") and in Every
sign-in → **Used by models**; `#connections/claude` lands on Models. A stored connection or a model key nothing uses
is in Every sign-in → **Unused** (`#connections/audit/unused`), with **Use it** (Connect a system) and **Remove**. The
response of `GET /api/connect/systems` is `{ systems, models, unused }`.

### Every sign-in (the audit view)

`#connections/audit[/<filter>]`: every sign-in in one list, for an audit or a rotation, with the filters **Stored by
dop** (`stored`), **Tokens & keys** (`keys`, each with its last check), **Keyless / cloud** (`cloud`), **Used by
models** (`models`), **Unused** (`unused`) and **Checks** (`checks`: every credential check in one table).

### Add

`#connections/add`: **Suggested from this machine** on top (the sign-ins of your CLIs and what the scan found:
[discover.md](discover.md), [cli-credentials.md](cli-credentials.md); a dop on a server shows it only once a scan was sent with
`dop discover --send`), then every system dop connects to as a card,
with **Find a system**. Both open the same Connect a system form (`#connections/add/<system>`; a provider whose sign-in
is a stored connection: `#connections/add/other/<provider>[/<name>]`).

### Older addresses

Every older address lands on its place, its query kept: `#connections/systems` → Connected;
`#connections/<system>[/<tab>]` (a system's page until 2026-12-30) → Connected with that row open at that part;
`#connections/sign-ins[/<filter>]` → `#connections/audit[/<filter>]`; `#connections/reads[/sources]` → Connected,
Tickets & alerts; `#connections/reads/pollers[/<id>]` → `#connections/pollers[/<id>]`; `#connections/repositories[?host=]`
→ Connected, Code & repositories (with `?host=` that host's row open at its repositories); `#connections/found` →
Add; `#connect[/<system>…]` → `#connections/add[/<system>…]`. The older ones still land too: `#sources…`,
`#settings/access/credentials…`, `#settings/ai/tools` and `#settings/ai/connections…`. An agent's page only switches
the tools of what is connected; a missing sign-in links to Connect a system for that system and agent.

## Connections: the credentials

Connections → **Add** (a token: **Add a token** in its sign-in step), or on the command line:

```sh
dop connection providers                       # the services and their fields
dop connection set jira --provider jira --by anna        # asks for each field; secrets at a hidden prompt
dop connection test jira --by anna             # one read-only call to the service
dop connection ls                              # names, public fields, last test; never values
```

- Values are encrypted with the store key (the `key` volume, `DOP_STORE_KEY_FILE`) and never shown again.
- Claude, Jira, Linear, Slack, Gitea and Alertmanager are used by core itself: an intake or the model finds its connection when
  there is exactly one of the type.
- AWS, GitHub, Bitbucket, git over HTTPS are for agents. Being connected gives an agent nothing: that takes a
  `Credential` that names the connection and an `Agent` that is granted it; the grant is a W1 change.
- Who stores, replaces or deletes connections (also SSH key pairs and host keys): the names or roles in the Policy's
  `approvers.connections`, else its W1 approvers; anyone signed in only when the Policy names neither. An API token
  needs one of those roles on the token itself (`dop admin api token add <name> --roles <role>`); its name alone is
  not enough. Any person of the profile runs *Test*. Each step is audited by name.
- `dop admin doctor --online` runs the test of every connection at once.
- Gitea's test reads the token's own user. A token with repository scope but no `read:user` gets 403 there; that is
  fine for reading, so the test then reads the first repository named by a Credential on the connection
  (`repositories`, wildcards left out), by an Intake on it (`repository`), or in the connection's optional
  *Repository for the test*, and says "works for owner/name (token cannot read its own user; that is fine)". It fails
  only when that read fails too, or when no repository is named anywhere.

Credentials can also stay in the OS keychain (`dop admin secret set <workspace> <name>`), read through the
keyring bridge ([keyring/README.md](../keyring/README.md)).

Or they refer to a sign-in of your own CLIs, asked at use time ([cli-credentials.md](cli-credentials.md)):
`source: { cli: gh|glab, host, account }`, `{ git-credential: <host> }` or `{ netrc: <host> }` (one way per
credential; `github-token`, `git-https`, and `bitbucket-token` for bitbucket.org). The Credentials page shows "from
gh · github.com · anna-dev", "source gone", "helper offline" or "no longer works", and "read-only" until
`writeRepositories` lists the repositories git may push to. Store a copy (on the credential's form, or
`dop connect --copy`) turns one into a stored connection, on purpose.

### kubeconfig of a ServiceAccount in core's cluster

When core runs in Kubernetes, a step can get a kubeconfig of one ServiceAccount of that cluster. Worker pods have no
service account token of their own; this is the only way they reach the cluster, and only with what that
ServiceAccount's RBAC allows.

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: tfstate, workspace: sandbox }
spec:
  type: kubeconfig
  cluster: in-cluster                                 # the cluster core runs in
  kubeServiceAccount: hypersurgery-workers/dop-tfstate  # <namespace>/<name>
  ttl: 10m                                            # 10m at least (Kubernetes), 1h at most; default 10m
```

- Grant it to the agent (`credentials: [tfstate]`) or name it in a `runBy: core` step (`credential: tfstate`).
- The worker gets `~/.dop/kube/config` (a short TokenRequest token, the cluster CA, `https://kubernetes.default.svc`)
  and `KUBECONFIG`, `KUBE_CONFIG_PATH`. No `via`, no `source`: core mints with its own service account.
- The token expires; it cannot be revoked earlier. It is redacted from every output.
- Core needs the right to mint it: `dop kube token-manifest hypersurgery-workers/dop-tfstate | kubectl apply -f -`
  (`create` on `serviceaccounts/token`, only for the names given). `doctor` checks it.
- Never core's own service account and never `kube-system`.

Terraform keeps its state in a Secret of that namespace with:

```hcl
terraform {
  backend "kubernetes" {
    secret_suffix = "dop-sandbox"            # Secret tfstate-default-dop-sandbox, Lease lock-tfstate-default-dop-sandbox
    namespace     = "hypersurgery-workers"
    # config_path comes from KUBE_CONFIG_PATH, which the credential sets
  }
}
```

The ServiceAccount, the Secret and Lease made in advance, and a Role limited to them are in
[`kubernetes/terraform-state/terraform-state.yaml`](../kubernetes/terraform-state/terraform-state.yaml).

## Settings tabs, and Services: is everything working?

> Agents and their recipes (Playbooks) are one page now, Settings → AI → Agents: see [agents.md](agents.md).
> An agent's tools are switches on its page (Off · Read · Read + write, a sign-in it lacks, only these repositories,
> Advanced for single tools): see [agents.md](agents.md#where-it-is).

> Settings groups (2026-12-22):
> - **Access**: People · Permissions · Devices & sessions · Credentials · Tokens for dop.
>   - **People** lists who signs in with a one-time code: roles, e-mail, last sign-in, sessions. Since 2026-12-29 its section **Devices & sessions** lists the terminals (dop login, dop tui) and browsers, each with **Revoke**; a person's "N sessions" link shows only theirs (`#settings/access/people?devices=<name>`), `?devices` shows everybody's. The old `#settings/access/devices` lands there with its query.
>     - An admin can add, change and remove people right there. An admin is a person signed in with a code who holds a W1 approver role of the Policy. The change is immediate, needs no second person (owner decision 2026-12-22), and is audited as `people.add`, `people.role`, `people.email`, `people.invite` or `people.remove`.
>     - Tokens, MCP tokens, agents and Hyperhands seats get 403.
>     - The last admin can be neither removed nor demoted (409).
>     - Removing a person ends their sessions and devices, and deletes their own Jira and Slack sign-ins (My sign-ins), revoked at Slack (`auth.revoke`); Atlassian has no revoke call, so the row is deleted and the answer says so (the person removes the app under their Atlassian account). Audit: `people.remove` with the services, `signin.removed` by the admin.
>     - **Revoke Jira / Slack sign-in** (an admin, per person): deletes that person's own sign-in and revokes it where the provider can, without showing the token to anyone (`people.signin.revoked`).
>     - **Add** makes a one-time invite link (`#invite/<token>`, 24 hours, works once) for the admin to pass on; nothing is mailed. The link shows the new person a QR code and their key once, then stops working. A new link gives the person a new key, and the old link and key stop working.
>     - **New invite link** for a person who has signed in already (owner 2026-12-31): whoever opens it signs in as them, so with the two-person rule on it waits for a second admin (*New invite links waiting for a second admin*, `POST /api/people-requests/<id>/approve|reject`; the solo owner approves their own with the explicit confirmation). Once approved, the admin who asked makes it within an hour; then every session and terminal of that person ends, and they are told: the audit (`people.invite` with `active`), a Needs you item only they answer at their next sign-in, and a mail when this install sends mail. A person who never signed in gets a new link at once.
>     - A person's own sign-ins belong to that person, not to the name: each row carries the person's immutable id (made when they are added). A person removed and a new one added with the same name share nothing. Rows of before get the id at the first start when they are younger than the person; an older row stays unused until an admin revokes it.
>     - People are kept in the profile's store, with their seeds encrypted under the key of the credential store. `dop admin api user add|rm|ls` still works: `add` writes the older `api-users.json`, which a running core takes in when it changes; `rm` removes the person from both.
>   - **Credentials** (now **Connections → Every sign-in**, `#connections/audit`; All sign-ins `#connections/sign-ins` until 2026-12-30; called *Sign-ins* until 2026-12-26; `#settings/access/credentials[/…]` and `#settings/access/sign-ins[/…]` still land there with what follows and the query) is how dop signs in to other things (dop → them). It has three groups, with chips at the top to show one: **Stored by dop** (`…/credentials/stored`: the connections dop keeps in its encrypted store for this profile, as the table of Connections → Every sign-in, with Edit, Test and Delete; its count is the *Connections: N set* of the profile's card on Settings → Profiles, which links here), **Tokens & keys** (`…/keys`: each with what uses it, or *unused*) and **Keyless / cloud** (`…/cloud`). The settings search finds it by *connections*, *connection* and *stored secrets* too. Whether each works now is on Connections → Every sign-in → Checks. The person's own sign-in (the login page, the MCP sign-in page) keeps its name.
>   - **Tokens for dop** is what lets other things into dop (others → dop): MCP clients and Alertmanager webhooks.
> - **AI → Findings → tickets** (AI → Auto-filing until 2026-12-22, then Infrastructure → Findings → tickets until 2026-12-27) shows the Policy rule that files findings as tickets. Since 2026-12-29 it is one line ("Turn findings into tickets an agent then works on."), the switch with one status line of what is in force, then **How serious**, **At most per day** and **From** (one chip per operator, and repeating ticket themes), and right under them "Last 7 days: N tickets · now: M · Show them". The rest is folded under **Where tickets go**, closed on a new visit. **Where** is either **By owner** or **Always in one place**. By owner, a finding goes to the Tickets repository of its service's owner, the nearest one up the tree (service → team → department → company); with none, to the **Default**. **+ Rule** adds a rule that comes first: a kind of finding and/or words (all of them, case ignored, in the title, subject, check or source) → a repository; the first that matches wins. **Show them** lists each ticket it would file with where it goes and why ("Goes to acme/platform because service billing belongs to team platform"); the same line is written into the ticket and the audit (`finding.ticket`, `route`). A repository's owner is set on Settings → Repositories (`owner: org:<unit>` or `service:<name>` in the intake's list); without one it is the Service that lists the repository, else the company.
> - **Workspace → Profiles** is one item: the current profile comes first and open, with its settings.
>
> Old addresses (`access/sign-ins`, `access/cloud`, `access/mcp`, `access/webhooks`, `ai/autofile`, `infrastructure/findings-tickets`, `workspace/profile`) redirect to the new pages.
>
> **+ Add** in the Settings head is contextual (2026-12-26), from one map per item: Servers & clusters has **+ Add server** and **+ Add cluster** there (and **+ Add cloud account** on its Clouds chip); Health & build, Workers, Hyperhands, Devices & sessions, Spend & budget and Recently deleted have none (nothing is added there); every other item, a group and the Settings start keep the generic **+ Add** (`#config/new`). On Connections the head's one add is **+ Connect a system** (`#connect`; since 2026-12-29 also where a new token is typed, the old `#connection/new` lands there).

Settings has five tabs: **Setup** (connections, what is read, resources), **Services**, **Agents & models** (the one place for the
agents and models devops-operator itself is made of: role, model, the tools each may use, limits, what each works on
now), **Tokens** (what the model cost) and **Health** (dop itself). The old addresses `#services`,
`#usage` and `#health` lead to these tabs.

The **Services** tab (`#settings/services`, also a strip at the top of Setup; `GET /api/services`) shows every outside
service the profile uses, one card per channel: a stored connection (Gitea, Jira, Linear, Slack, GitHub, Bitbucket,
Claude…), keychain items, this cluster, other clusters, the operators it reads. Each card lists what goes through
it: the Credentials made from it and their last check, the tool servers that use those credentials with their tools
and tiers (and which agents have them), and the Intakes and Sources that read through it.

| State | Dot | Means |
|---|---|---|
| Works | green | the last test or check passed |
| Failing | red | it is set up, but the service refuses or cannot be reached now |
| Not checked yet | amber | it is set up and was not tested or checked yet |
| Never set up | grey | something names a connection that was never stored: *Set up* opens its form |
| Off | grey | everything that uses it is switched off |

A Claude subscription has no free test call: its card says when the model last answered in a task, or that it was
not used yet. *Test* runs the connection's read-only test (the same rule as in Connections: any person of the profile; an API token only with a connections or W1 approver role).

Each card says its check: the credential checks of its credentials ("Credential check: ok · checked 5m ago",
*failing* or *not checked*), else the last test of its connection. **Checks** (`#connections/audit/checks`, a filter
of Every sign-in) has every credential check in one table: each credential is test-minted every 30 minutes and revoked
at once, with how it was checked, when, the detail and the fix. These were on Health & build until 2026-12-26; the old
`#settings/infrastructure/health/credentials` (and `#settings/health/credentials`) lands on Checks.

**Health & build** (`#settings/infrastructure/health`) is about dop itself: the KurwaDB store block, this version and
build, what differs from the YAML folder (Review), and whether the pollers run (one line, plus the poller pods when
core reads for them). The credentials are one line there: "Credentials: N work, M failing · open in Connections".
It has no **+ Add**.


## Monitoring: Prometheus, Loki, Grafana (optional)

1. Connections → Every sign-in → *Monitoring*: choose Prometheus-compatible (also Thanos, VictoriaMetrics, Mimir), Loki or
   Grafana; the address, and a user and password, a bearer token or a client certificate when it needs one. Optional
   limits: allowed queries (one regular expression per line), the longest time range (default 7d), queries a minute
   (default 30), log lines per query (default 200). *Save and test*, then *Try a query* on the same page.
2. Findings of Alertmanager and SKT get links into it at once.
3. For agents: *Make a ToolServer* on the connection's page (type `monitoring`), then grant it to the agents that
   should query (Agent → Tools, `allow: [query, range, logs, dashboards, annotations]`); the grant waits for a second
   person. Agents keep "before" numbers that core measures again when the task is verified.

## Intake and operators: what is read

The Setup tab of Settings reads as answers to plain questions, top to bottom: *Waiting for approval* (only when
something waits), *Where does work come from?* (the Intakes: Jira, Linear, Gitea issues, Slack, each with its switch
and when it was last read), *What does devops-operator watch?* (the Sources: the operators it reads in the cluster or
from servers, and Alertmanagers, each a compact row with a link to its dashboard or Settings → Infrastructure → Operators), *Which services can it
use?* (the connections), *Who does the work and how?* (Agents, Playbooks, Tool servers, Models, Credentials: one
sentence each on why the group exists, folded when long) and *Rules* (the Policy and its mode, the auto-filing rule,
Alertmanager webhook tokens). *Add an operator* offers only operators that are not there yet: one with a Source here,
or whose objects are visible in the cluster, is never offered for install (one that runs but is not read gets a
Connect button instead). Each Intake and Source can be switched on and off:

```sh
dop operators ls
dop operators off devops-slack --by anna --why "too noisy this week"
dop operators on platform-jira --by anna      # the first time: waits for a second person
dop operators approve 3 --by ben
```

An intake may give its tickets a default environment, for tickets that name none (otherwise they are "unknown" and take
the Policy's strictest rule, so even a W0 comment waits for a person):

```yaml
kind: Intake
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  repository: acme/ops-requests
  labels: [devops-operator]
  environment: sandbox          # one of the Policy's environments; a ticket that names one keeps it
```

The task's history says "from the intake default (Intake gitea-sandbox)" when it was used. A task without an
environment that is planned again or retried takes the default too.

Triage offers a ticket only the playbooks that fit its intake: a Gitea ticket is not offered a playbook whose agent has
only GitHub tools and a GitHub App (its every command would be refused). The fit comes from each playbook's
`spec.providers`, else from its agent's ToolServers and Credentials; `providers: []` marks a playbook as
provider-neutral (offered for every ticket). An intake can pin the list instead:

```yaml
kind: Intake
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  credential: gitea-sandbox
  repository: owner/repo
  labels: [devops-operator]
  playbooks: [p5-red-ci-gitea, p0-unknown]   # triage picks only from these; each must exist in the workspace or shared
  coordinator: coordinator
```

### One Gitea intake per server: a list of repositories

A Gitea intake can read every repository of its server (SPEC §5.20). It names the sign-in once and lists the
repositories; each entry may change what is per repository, and takes the rest from the intake:

```yaml
kind: Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea                 # the server's gitea-token Credential
  labels: [dop]
  coordinator: coordinator
  repositories:
    - repository: acme/ops
      as: gitea-ops                 # the name its tickets go by; keep an old intake's name here
    - repository: acme/sandbox
      as: gitea-sandbox
      credential: gitea-sandbox     # only when this repository needs another token
      labels: [devops-operator]
      environment: sandbox
      playbooks: [p5-red-ci-gitea, p0-unknown]
```

- Each repository is read as an intake of its own named by `as` (default `<intake>-<repository name>`): one row on
  Pollers and Services, its own tickets, comments and stops, exactly as a one-repository intake. The Policy's
  `improve.autoFile.tracker` and the Workspace's `intake` may name a repository's `as` or the intake (then its first
  repository).
- `repository` (one repository) still works; `repository` and `repositories` together are refused.
- **Moving two intakes into one.** Put both repositories in one intake with the old names in `as`, then delete the old
  intakes in the same change: open tasks, the tickets' sources and the auto-filing rule go on as before.
- Switching a repository off (Settings → Infrastructure → Operators) sets `enabled: false` on its entry.

**The role words.** The dashboard names the config's role ids in plain words; the ids themselves do not change:

| Role id (config, API) | Shown as | Means |
|---|---|---|
| `tickets` | **Tickets** | dop takes tasks from its issues |
| `knowledge` | **Docs** | dop reads its docs/ into its service's knowledge (and `.dop/memory/`, below) |
| `skills` | **Skills** | dop reads its `.dop/skills/` into its team's skills |
| `knowledge-base` | **Knowledge base** | the whole repo is your team's knowledge (handbook, runbooks, wiki): [knowledge-repos.md](knowledge-repos.md) |

The same short hint is under each checkbox in **Edit** and in each role chip's tooltip, with where the repository has
the role from (for example "Docs: dop reads its docs/ into its service's knowledge. Here: its Service billing lists
it"). Until 1.8.1 the role `knowledge` was shown as **Knowledge**. The Settings search finds the list by either word.

**Team memory and skills in the team's repository** (SPEC §5.20.4). A repository with the role `knowledge` (**Docs**) may hold
`.dop/memory/*.md`, one with `skills` `.dop/skills/*.md`; the docs import (`sync:docs` on Pollers) reads them every hour,
only the files that changed:

```markdown
<!-- .dop/memory/billing.md: each top-level list item is one fact, on the repository's owner -->
- Billing restarts take 5 minutes; do them through the runbook.

## service:billing            <!-- the items under it sit on the service billing (or ## org:<unit>) -->
- The billing queue is SQS.
```

```markdown
---
title: Rotate certificates
when: cert, tls                <!-- words of the tickets it is for; without them it is for every ticket of the team -->
---
Run the playbook rotate-cert, then check the expiry date.
```

- A task gets the memory of its service's owners (the service, its team, the department, the company) the way it gets
  documentation, and their skills in a block of their own, cited `[S<id>]`, under `spec.context.skillTokens` of the
  Policy or Workspace (1500 tokens by default; 0: none). Skills are instructions: they never widen what an agent may do.
- The repository is the source of truth: an item deleted there is gone at the next read. The Knowledge tree shows each
  file on its node with the repository and path it came from.
- **Learned facts go there as a pull request.** A fact an agent proposes (or the learn step finds) about a node whose
  owner chain has a knowledge repository that a Credential's `writeRepositories` lets core write is added as a line
  to `.dop/memory/learned.md` on the branch `dop/memory/<date>`; the facts of a day share one pull request. The team
  merges it there and the next read brings the facts in. The fact's row says "proposed in acme/platform#12". Nothing
  is written while the Policy is dry-run or the kill switch is on; facts of other nodes stay in dop's review queue.

<a id="connections-repositories"></a>**Repositories** sit in their code host's row of Connections → Connected (2026-12-30;
the filter **Code & repositories**, `#connections?f=code`; Connections → Repositories `#connections/repositories` and
Settings → Infrastructure → Repositories `#settings/infrastructure/repositories` before, whose addresses land there with
their query). They are every repository dop reads: the intakes' and the Services' (for their docs). Each row has its roles (Tickets, Docs, Skills, Knowledge base), its owner
in the knowledge tree (the one it names, else the Service that lists it, else the company), its access (read, or
read/write: an intake's token writes its issues; a Credential's `writeRepositories`) and its last read (issues or docs,
with the commit), with a link to the connection that gives the access (**via <credential> →**, its sign-in on
its system's row). A Gitea, GitHub or Bitbucket row says how many there are; open, it lists them
(`#connections?open=gitea&part=repositories`). A knowledge base's sync card sits under its repository. **+ Add
repositories** (on the Gitea row): pick the server's intake (or a new one with a Credential), *List the
repositories* that its token sees (names only, one call to Gitea), tick them and add: they get the intake's labels and
coordinator. Repositories outside the Credential's `repositories` cannot be ticked. **Remove** takes one out of its
intake. Both are normal saves; an old one-repository intake becomes a list that keeps its name as `as`.

The task page shows what was offered and why the others were left out, e.g. "Offered: p5-red-ci-gitea, p0-unknown;
left out: p5-red-ci (GitHub tools, ticket from Gitea)". A playbook the model names that was not offered never runs:
the task waits in Blocked for a person.

Above that, the line **Playbook: p5-red-ci-gitea · agent ci-fixer-gitea — <why>** says why the coordinator picked it,
in its own sentence (the `why` of its triage answer, redacted, 200 characters at most). The fold **Other playbooks
offered (N)** lists every other playbook with its agent and why it was not picked: another fitted better, a built-in
fallback (only when nothing of the profile fits), or left out by the intake. While no step of the plan that changes
anything (above R, or one that opens a pull request) has started, **Change playbook** in that fold plans the task
again with the playbook a person picks (`POST /api/tasks/<key>/playbook`, audited as `triage.picked` with `was`).

Every intake and source shows up on the **Pollers** page too (`#pollers`), with the other parts that work by plain code
(comment readers, watches, the flow scan, credential checks): on or off and why, how often, the last run and its
error, and what each did today: items read, settled by code, handed to the model, and an estimate of the tokens this
saved. Each row links back to its settings here.

The Pollers page sits under Settings (`#settings/pollers`; the old `#pollers` still works). Above the table, four
charts show all pollers together over 24 hours (by hour), 14 or 30 days (by UTC day): settled by code or handed to the
model, tokens saved (estimate), runs and errors, items read. Hover a bar, or move to it with Tab, for its numbers. Each
row has a small strip of its runs over the same time. Click a component's name for its own page: what it does in plain
words and why that saves tokens, the calls it makes to its service (for example `POST /rest/api/3/search/jql` for a
Jira intake, `GET /api/v2/alerts` for an Alertmanager source), how often and with what backoff, a link to its
settings, its charts, and its last 50 runs with how long each took. The watches that wait now are listed on the
overview; a watch kind's page also lists the waits that ended and how (condition met, gave up, probe failed).

### Datadog

Datadog monitors in Alert, Warn or No Data become alerts in the same way an Alertmanager's do. dop either polls the
monitors API (an API key and an application key with `monitors_read`) or receives Datadog's Webhooks integration
(`POST /api/sources/<name>/datadog` with the source's token). It is read-only. Keys, sites, the webhook payload and
the mapping are in [datadog.md](datadog.md).

### An Alertmanager

Firing alerts of a Prometheus Alertmanager show in Settings → Infrastructure (a card on Operators, the open findings
of each host on Servers & clusters, its alerts on the host's Status tab in Knowledge) and in Inbox → Findings
(one finding per alert, which "Create ticket" files). Core reads them every minute over the API v2, read-only.

1. Connections → Every sign-in → *Alertmanager*: the address (with its path, if it is served under one) and a user and
   password or a bearer token; leave them empty when it needs no sign-in. *Test* calls `GET /api/v2/status`.
   A password or token goes only over https (plain http only to a `*.svc` address in the cluster).
2. A Credential that names it, and a Source that names the Credential:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: alertmanager, workspace: acme }
spec:
  type: alertmanager-auth
  source: { store: alertmanager }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: prom-prod, workspace: acme }
spec:
  type: alertmanager
  credential: alertmanager
  alertmanager:
    pollEvery: 60s                          # default; at least 15s
    match: { severity: "warning|critical" } # optional, regular expressions of the whole value
    exclude: [{ alertname: Watchdog }]       # optional
```

Without sign-in, leave out the Credential and give the address in the Source: `alertmanager: { url: http://… }`.
Turning the Source on for the first time is W1, like any new connection. An alert that stops firing is kept as
resolved and opens again when it fires again; turning the Source off removes its unfiled alerts.

#### When devops-operator cannot reach the Alertmanager: push

Polling needs a way from devops-operator to the Alertmanager. When there is none (the Alertmanager listens only on
`127.0.0.1` or a private network, and devops-operator runs where private networks are closed to it), let the
Alertmanager push instead: it sends its webhook to the dashboard's https address, through the same reverse proxy as
the dashboard. No Credential and no address in the Source:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: infra-alerts, workspace: acme }
spec:
  type: alertmanager
  alertmanager:
    receive: true                           # push: no url, credential or pollEvery
    staleAfter: 3h                          # default; about 3 x repeat_interval of the route
    exclude: [{ alertname: Watchdog }]       # optional, as when polled
```

Once the Source is in force (turning it on the first time is W1), make its token. It is shown once; only its hash is
kept. In Settings → Access → Tokens for dop → Webhooks (*Make token*, *Rotate*, *Revoke* on the source's row), or:

```sh
dop source token infra-alerts              # makes it and prints it once
dop source token infra-alerts --rotate     # a new one; the old one stops working at once
dop source token infra-alerts --revoke     # none: every webhook is refused
dop source tokens                          # which sources have one, since when
```

On the Alertmanager host, put the token in a file only the Alertmanager reads
(`install -m 600 -o alertmanager /dev/stdin /etc/alertmanager/devops-operator.token`, paste, Ctrl-D), and add a
receiver and a route with `continue: true` at the top of the routes, so the receivers you have keep getting every alert:

```yaml
route:
  receiver: team-mail                       # your receiver as before
  routes:
    - receiver: devops-operator
      matchers: ['severity=~"warning|critical"']   # optional: only these alerts go there
      continue: true                        # go on to the routes below as before
      repeat_interval: 1h                   # staleAfter is about three times this
    # ... your routes as before
receivers:
  - name: team-mail
    # ... as before
  - name: devops-operator
    webhook_configs:
      - url: https://<dashboard>/api/sources/infra-alerts/alertmanager
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials_file: /etc/alertmanager/devops-operator.token
```

With several profiles on one address the path is `/w/<profile>/api/sources/<name>/alertmanager`. `amtool check-config
alertmanager.yml`, then reload the Alertmanager (`SIGHUP` or `POST /-/reload`).

What to expect: the webhook path takes only this token (no browser session, no person's token) and the token opens
nothing else. 401 without the right token, 413 above 1 MiB, 429 above 60 webhooks at once and one a second.
`send_resolved: true` matters: a webhook only reports changes, so a firing alert stays firing in devops-operator
until a resolved webhook says otherwise. When no webhook came for longer than `staleAfter`, the Pollers row and the
operator card turn amber ("no push since …"); the alerts stay as they were. The Alertmanager repeats firing groups every
`repeat_interval`, so a quiet but working pipe is never stale when `staleAfter` is about three times that.

The reverse proxy in front of the dashboard needs nothing special: the path is under the dashboard's origin. If it
limits body sizes, allow at least 1 MiB on that path (nginx: `client_max_body_size 1m;`, its default).

### Settings → Infrastructure: operators, places (servers, clusters, cloud accounts), workers

There is no Fleet page any more (since 2026-12-26): what it held is in **Settings → Infrastructure**, beside Tool
servers, Pollers, Health & build and Hyperhands (Repositories is in Connections since 2026-12-29), and the live state of one server or cluster is
the **Status** tab of its Knowledge node. Every old `#fleet…` address lands on its new place with its query.

- **Operators** (`#settings/infrastructure/operators[/<name>]`): one card per Source and one for DevOps Operator:
  state, what it reads, last read, findings, its dashboard and its settings; `/<name>` opens that card's details.
  `#fleet/<source>`, `#fleet/operators/<name>` and `#sources/operators/<name>` land here.
- **Servers & clusters** (`#settings/infrastructure/servers[?kind=server|cluster|cloud|attention]`): the one page for
  places (2026-12-26). One compact row per place: its name, kind, environment, access (ssh with write, after approval;
  Kubernetes, the sources' reports or a cloud by federation, read-only), when dop last read it, and its open findings
  (a link to Inbox → Findings filtered by its name). The Access cell also says the credential check the place rests on:
  the credential of its ssh tool server and the credentials of the systems its tool server and sources read through,
  matched by name ("ok · checked 5m ago", *failing*, *not checked*; "—" when no check covers it, such as a cluster agent).
  Chips **All · Servers · Clusters · Clouds · Needs attention** (the chip is kept in the address), a search, and in the
  page head **+ Add server** (an ssh tool server), **+ Add cluster** (the DOP Cluster Agent) and, on Clouds,
  **+ Add cloud account**. A server is everything
  the sources know of it, joined by name: the skt-agent report of the machine, the alerts whose `host` or `instance`
  label names it, and the findings about it. `web-1`, `web-1:9100` and `WEB-1` are the same host, and so are `web-1`
  and `web-1.example.com` when only one FQDN starts with `web-1`. The name opens its Status tab. Each server row has
  **Run check** (see below), each cluster row **Read now** (off: there is no read on demand). On a phone (600 px or
  narrower) the rows are cards.
  `#fleet`, `#fleet/overview`, `#fleet/all`, `#fleet/servers` and `#fleet/clusters` land here (the last two with
  their chip on).
- **Workers** (`#settings/infrastructure/workers[/<task>]`): the worker pools (each with its environment as a select)
  and the workers now and before (see *Worker screens* below).
- **Clouds** (the chip of Servers & clusters; the Cloud accounts item until 2026-12-26: `#settings/infrastructure/clouds`
  and `#fleet/clouds` land on `#settings/infrastructure/servers?kind=cloud`, their query kept): one row per account:
  what dop read of it, its environment (a select: as read, production, staging, dev or test; kept with who chose it, as
  on a Status tab), how it signs in and its check, **Check** (read-only?) and **Read now**. Adding one is in
  Connections → Every sign-in → Cloud (**+ Add cloud account**). Cards on a phone.

**Status** is the first tab of a host's and a cluster's Knowledge node and the one it opens on
(`#knowledge/node/host/<name>?tab=status`, `#knowledge/node/cluster/<name>?tab=status`; `#fleet/server/<name>` and
`#fleet/cluster/<name>` land there). It reads the live state from the same APIs as before and runs nothing but **Run check**: first a
few lines (state, alerts firing, disk, load and memory, last read by dop, access, the source), the environment with
where it was read and a person's choice, then for a server each parameter default → tuned with its gain, the
improvement over 24 hours, the events of the agent, the alerts with their labels; for a cluster its nodes, its
security and cost, its workloads. A place dop reads but has learned nothing of yet gets a small page of its own with
only this tab, and says so. Other kinds of node keep Facts first and have no Status tab. The map of places is
Knowledge's alone.

**Run check** (on a host's Status tab and its row) reads the host now over the SSH dop already has: `uptime`,
`free -m`, `df -hT`, `df -i` and `docker system df`, but only those a permission rule in **Settings → Rules** runs at
once on that host (an allow rule with *run at once*; the starter rules do for all five). It never asks for an
approval and never runs anything else. The result: each filesystem with its use and inodes, memory and swap, load,
uptime, Docker's disk use, when and by whom; the newest check is kept and fills the Disk and Load and memory lines.
Every command is in the audit as an ssh read of the person who pressed it, with its exit code. One check a host a
minute, and only a person signed in (an API token cannot). Without SSH access to the host, or without a rule that
runs `uptime`, `free` or `df` at once there, the button is off and says why. A cluster's **Read now** is off and says
when the next read comes: the DOP Cluster Agent reports every minute by itself, and there is no read on demand.

### An operator's dashboard and its settings

Each Source of SKT, Alert or Subnet Operator has its own dashboard here: **Open dashboard** on its card in Settings →
Infrastructure → Operators, or beside its row in the rail. The panels are the ones of the operator's own dashboard, filled with
what devops-operator read of its objects; a panel the objects have nothing for says "not reported by this operator yet".

Its **Settings** tab shows the objects that configure the operator (a TuningPolicy, an AlertScope, a NetworkScope) in a
form and as YAML. Change a field and press *Show what would change*: you get the change field by field. *Propose this
change* makes it a task that a second person approves (W1); core then patches that object, a dry run first.

This works only where the kubernetes tool server allows changes in the operator's namespace:

```yaml
# tools/cluster.yaml (ToolServer cluster), under spec:
  changes:
    namespaces:
      - { namespace: hypersurgery, environment: prod }   # TuningPolicy objects of SKT
```

and core has the rights: `dop operators access settings | kubectl apply -f -`. Without `changes` the tab
says "changes are off for this cluster": you still see what would be applied, and nothing is written. AlertRule objects
are read-only (change the PrometheusRule instead), and SKT on a plain machine is set in `/etc/skt/config.yaml` there.

## Agent schedules: on call

Settings → AI → Agents → an agent → **Schedule** (and the Schedule section of the Agent form): the time zone, the
week grid (drag over the hours; presets Nights and weekends, Around the clock, Weekends only), holiday calendars of
the countries you pick (offline) and days of your own, who it pages in order and through what (bell, Slack with its
channel, e-mail, Telegram with its chat id), and the round. **Test page now** sends one test page. Below: the duty
now, the pages of the last days with **Acknowledge**, the night report, and the Policy's **pre-approved night
actions** with **Propose a night action** (a Policy change: always a proposal).

The **SRE on call** template (New → Agent, search "sre", "on call", «дежурный») is an agent with read-only cluster
tools (list, get, logs, events; metrics when Prometheus is there) and a nights-and-weekends schedule:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: sre-oncall, labels: { skill: oncall } }
spec:
  role: task
  model: sonnet
  tools: [{ server: cluster, allow: [list, get, logs, events] }]
  schedule:
    timezone: Europe/Amsterdam
    watch:
      - { days: [mon, tue, wed, thu, fri], from: "19:00", to: "09:00" }
      - { days: [mon], from: "00:00", to: "09:00" }
      - { days: [sat, sun], from: "00:00", to: "24:00" }
    holidays: { calendars: [NL], allDay: true }
    escalate: [{ person: anna, channels: [bell] }]
```

A night action in the Policy (empty by default, see SPEC §5.21.5):

```yaml
spec:
  nightActions:
    - id: restart-web
      agent: sre-oncall
      playbook: ops-pod-crashloop
      step: restart
      change: { action: rollout-restart, kind: deployment, namespace: shop, name: web }
      why: web crash-loops after a node drain; a restart is safe
```

Run now of a poller (SPEC §11.1.2) is for a person signed in. To let API and MCP tokens (and agents) ask for it too:

```yaml
spec:
  pollers:
    tokensRunNow: true
```

## Resources

Settings → Resources shows every resource, its status and its history, and edits it (*New resource*, from a
template: see below). The same from
the terminal:

```sh
dop admin config ls
dop admin config apply -f my-agents/ --dry-run      # errors, what it breaks, tier, diff
dop admin config apply -f my-agents/ --by anna --why "P6 for the infra repo"
dop admin config history Policy/default
dop admin config revert Policy/default 3 --by anna
```

W1 changes wait for a second person (`config approve <id>`, or Approve in the Inbox): any `Policy`,
an `Agent` that gets more tools or credentials, a `ToolServer` that adds or widens a tool, lowers a tier or drops a
deny rule, a `Workspace` that switches its policy, and a Source turned on for the first time. The rest counts at once,
`Credential`s too: anyone signed in adds or changes one, since it gives nobody anything until an `Agent` is granted it.
A Credential proposed under the older rules is applied by anyone signed in from the Inbox, its author too.

### The two-person rule: who approves

By default a W1 change (a proposal above, a W1 step of a task, a command on a production host, a W1 SQL change, a W1
issue from the chat, a W1 profile change) waits for **a second person** who may approve W1 (the Policy's
`approvers.W1`), never its author. That is the product default on purpose: a new install has people who do not yet
know each other's changes, agents propose on their behalf, and one mistaken or stolen sign-in should not be enough to
widen what dop may do.

A team that has decided otherwise turns it off:

```yaml
kind: Policy
metadata: { name: default }
spec:
  approvals:
    twoPerson: false      # default true
```

or, for the whole install where the Policy does not say, `DOP_TWO_PERSON=false` in the environment of `serve`
(the Policy wins where it sets `approvals.twoPerson`). With the rule off:

- any **person** signed in to the dashboard with a code (`api user add`) approves any proposal or step, their own
  too, without the W1 role; the page shows Approve directly and, on one's own W1 change, "You approve your own W1
  change (two-person rule is off)". The header shows *Anyone approves*.
- agents, MCP tokens, the Hyperhands service and API tokens **never** approve; a dashboard session opened with a token
  is a token, not a person. With a token the old rules apply.
- every approval made this way is audited with `twoPerson: false`, and `self: true` when the author approved it.
- the kill switch and an ended licence still stop everything.
- decisions (§5.15 of the SPEC) are answered by any person signed in, unless a decision names who answers it.

Turning the rule off in the Policy is a W1 change, decided under the rule still in force (by a second person, or the
solo owner). Turning it on again (`twoPerson: true`, nothing else changed) takes effect at once. `/api/me` says what is
in force: `approvals: { twoPerson, from: policy | environment | default, you }`; `/api/inbox` marks each waiting
settings change `anyone: true` while it is off.

### Tool switches: in force at once for an approver

With the rule off, an agent's tool switch (Off / Read / Read + write on the agent's page, on Connections → <system> →
Tools, and the "Tools for agents" step of Connect a system) is **in force at once** when you may approve that change
yourself: you are signed in with a one-time code, and the approval rules would let you press Approve on it. dop then
saves and approves it in one step (the audit has `config.saved` and `config.approved`, both `direct: true`, "applied by
the approver directly"). No proposal waits in the Inbox for your own click.

Instead of the proposal:

- the row says **Saved — Undo** for 10 seconds; Undo puts the agent's tools back as they were;
- **Off** asks once when it would take the agent's last tool of that system ("developer loses gitea-dop, its last tool
  of this system — Off?");
- a proposal that still waits for that row (one from before) shows on it, "was Read · now Off · waiting #134: Read +
  write", with **Approve here** and **Withdraw**;
- a server without write commands says so on the row (and where the write commands are, when another server of the
  same system has them). An agent has one Gitea (cluster, monitoring) tool server: switching another one on takes its
  place.

A team that wants every grant as a proposal keeps it:

```yaml
kind: Policy
spec:
  approvals:
    twoPerson: false
    toolGrants: propose   # default direct while the two-person rule is off
```

With the two-person rule on, a switch that gives more is always a proposal. A token, MCP, an agent and a chat card's
Apply always propose. Only these tool grants apply at once: credentials, the Policy, playbooks and every other change
keep their approval.

### Solo owner: one button, the code once a month

With `DOP_SOLO_OWNER=<you>` and you the only person of the profile (docs/install.md), your own change (a settings
proposal, a widened SSH rule from "Allow always…", an SSH command card, an issue card, a four-eyes step) shows one
button, **Approve my own change** (on a command card *Approve my own change and run*). The card says it is your own
change and that the audit records a self-approval; nothing is typed. The audit is as before (`solo: true, self: true`).

The code is asked once per browser, not per approval: a browser signed in with your code stays signed in **30 days
after its last use** (90 days at most from the sign-in), also over a restart of core. In the environment of `serve`:

```sh
DOP_CODE_SESSION_DAYS=30    # 1–90; how long a browser signed in with a code stays signed in after its last use
```

A browser signed in with a token stays 12 hours and never approves; enter your code there once (the card asks) and it
is a 30-day code session. Sign out, Settings → Access → People → Devices & sessions → **Sign out my other browsers**, and removing the
person end it at once. The two-person rule, tokens, MCP tokens and seats are unchanged. From a terminal (`dop login`)
a self-approval still needs the typed name and a fresh code.

## Knowledge: the tree, facts and docs

The menu item **Knowledge** (next to Inbox; its number is the facts that wait for review) shows what the team
knows, on a tree: company → department → team → service. Two resource kinds make the tree (SPEC §5.6):

```yaml
kind: OrgUnit
metadata: { name: acme, workspace: acme }
spec: { level: company }                     # company | department | team; title defaults to the name
---
kind: OrgUnit
metadata: { name: payments, workspace: acme }
spec: { level: team, parent: platform, owners: [dana] }   # a team sits under a department or a company
---
kind: Service
metadata: { name: billing, workspace: acme }
spec:
  team: payments
  repos:                                     # docs/ of each is imported (Markdown only)
    - { host: gitea, credential: gitea-docs, repo: acme/billing }          # docsPath: docs/ by default
  environments: [staging, prod]
  dependsOn: [ledger]                        # its best hits also reach billing's tasks
  aliases: [billing api, payments]           # other names people use; a task whose words name one is suggested it
  match:                                     # how a task is found to be about it
    projects: [PAY]                          # Jira or Linear project
    repos: ["acme/billing*"]                 # the ticket's repository (globs)
    labels: [billing]
    alerts: { service: "billing|billing-api" }   # alert label = regular expression
  toolServers: [terraform-cli, aws-cli]      # a step of its tasks gets only these of its agent's tools
  docs: { every: 1h, maxFiles: 300, maxFileKb: 256 }
```

- The credential of a repository must fit its host (`gitea-token`, `github-token`, `bitbucket-token`); a Gitea
  repository must be in the credential's `repositories`.
- `toolServers` only narrows: a server the agent does not have is never added.
- An empty tree can start from a template, and a team gets more services from one (see *Knowledge from a template*
  below); their starter facts wait to be filled in.
- The page opens on **Overview**, the map of the tree (`#knowledge/map` is the same page), then
  the tabs **Tree** and **To review** (Patterns is Inbox → Findings since 2026-12-22). While there is no tree yet, Overview offers the templates.
- People add facts on the page or with `remember: …` (`запомни: …`) in any chat, or **＋ Remember** under their own
  message; they count at once (a person wrote it, so no second person is asked). The chat puts it on the node the text
  names (a service, a host…), else on what the conversation is about, and asks in one line when it cannot tell; the card
  says "Remembered on <node>" with **Undo** and **Move**. Only a person signed in does this, never a token or a seat. Agents only propose; their proposals wait under **To review** with possible duplicates beside
  them. Facts never hold secrets: one that looks like it holds one is refused.
- **Quick add**: one line on Tree, a service page, To review and **+ Add → A fact** (not at the bottom of the Overview since 2026-12-22): the fact, *where it applies* (the node in
  view, else the company) and, optionally, what it is about (*Rule*, *Where things live*, *Contact*, *How-to*); Enter
  adds it. **+ Fact** on a map card and on each tree node opens it for that node. A fact with a `[to fill: …]` part is
  refused there: that is a placeholder, not a fact.
- **Starter facts** of a template have blanks (`[to fill: …]`). Under To review each blank is an input right in the
  sentence, with its hint as the placeholder; **Save and confirm** (or Enter in the last blank) saves the text and
  confirms it in one action, recorded as an edit and a confirmation by the same person. **Not needed** sets it aside.
  **Fill all** lists every fact with blanks as sentences: Tab moves from blank to blank, "7 of 10 filled" counts, and
  **Save and confirm all filled** skips the facts left empty. Where dop already knows names that may fit a blank, they
  are offered as chips and in the input's list: the Policy's approvers, the channels and user groups of the profile's
  Slack intake, its Jira projects, Linear teams and Gitea issue repository, and its tool servers. Nothing is guessed.
- **Suggest with AI** (on Fill all for every fact with an empty blank, and ✨ on each fact): the profile's model (the
  chat agent's ModelConfig, else the Workspace's) proposes a value for each blank from what dop can read for this
  profile only: its resources (the Policy's approvers, its intakes with their channels, projects and teams, its tool
  servers with their ssh hosts, the names of its credentials, its agents, OrgUnits and Services with their
  repositories), the imported docs chunks of the services the fact is about, a few files of their repositories read
  through the docs import's read-only path with the profile's credentials (`.gitea/workflows`, `.github/workflows`
  and other CI files, `Makefile`, `CODEOWNERS`, `README`, `RUNBOOK`, deploy manifests; at most 12 files of 48 KiB a
  repository, secret-looking files never, every text redacted, read once in ten minutes), its tasks of the last 30
  days with their reports, and the asking person's own chat titles.
  - Every value comes with its evidence (a repository file and line, a docs page, "Policy default approvers", a task)
    and a confidence. **High** and **medium** values go into the empty inputs (never over what the person typed), marked
    until the person changes them; **low** ones are shown greyed with **Use** and are not filled in; with no evidence
    the blank stays empty and says "not found". Core checks each answer: a value that cites nothing it was given is
    dropped, one none of whose words are in its evidence becomes low, one that looks like a secret is dropped.
  - Nothing is saved or confirmed: **Save and confirm** stays the person's action, recorded under their name.
  - Cost: one model call a fact, at most $0.10 a fact and $1 a Fill-all run (the run stops before it passes it); it
    counts toward `budgets.usdPerDay`. Off while the kill switch is on, the daily budget is spent, or no model
    is set up; it only reads, so dry-run autonomy does not stop it. A person may ask about 60 facts and start 6 runs in ten minutes.
  - Audit: `knowledge.suggest` per fact (who, the fact, the run, the model, the cost, the labels of the evidence it
    cited; never the text read) and when a run is cancelled.
- API: `POST /api/knowledge/facts {"node", "text", "topic": "rule|where|contact|howto"}`;
  `POST /api/knowledge/facts/<id> {"action": "fill", "answers": ["…"]}` (one answer per blank, in order, or `text`);
  `POST /api/knowledge/facts/fill {"items": [{"id", "answers"}]}` answers `{confirmed, skipped: [{id, why}]}`;
  `GET /api/knowledge/suggestions`; Suggest with AI: `GET /api/knowledge/suggest` (on, why not, model, caps),
  `POST /api/knowledge/suggest {"ids": [...]}` (a run: `{run, ids, capUsd, perFactUsd}`),
  `POST /api/knowledge/facts/<id>/suggest {"run"}` (`{blanks: [{index, hint, status, value, confidence, evidence, why}],
  costUsd, run}`), `POST /api/knowledge/suggest/<run>/cancel`.
- The task page shows which service the task is about and why, a person can change it, and what each model call was
  given in tokens (ticket, knowledge, tools, history). The **Context** view of the task (Inbox → Tasks → a task →
  Context) shows the same before a call, grouped by where each item came from, with links into Knowledge.
- The budget: `spec.context.knowledgeTokens` on the Workspace (or the Policy, which wins), 2000 by default.
  Settings → Tokens shows what calls were given, by part, and links here.
- An Agent's `memory.read` limits what it reads: `service`, `ancestors`, `dependencies`, or a named unit
  (`team:payments`). The examples use `[service, ancestors, dependencies]`.
- **Learning from finished work** (SPEC §5.6.5). When a task ends (Done, Blocked or Failed), a chat that used tools has
  been quiet for 30 minutes, or a work-board item ends, a small model reads a short, redacted digest of it (no tools, no
  raw logs) and proposes nodes (services, hosts, clusters, CI runners, teams), links ("calls", "runs-on", "cert-on",
  "ci-runner", …) and facts (how it was done, pitfalls, commands that worked, where things live), each with its evidence
  and a confidence. At or above `minConfidence`, with nothing contradicting it, an item goes in at once and shows as
  **learned** with its task; the rest wait in **Review learned knowledge** on the Knowledge page, where any person accepts,
  edits or rejects. New nodes are ringed on the map for a day and listed under **Recently learned**. A learned service
  matches tasks by its repositories; its learned links count as dependencies (one hop) for what a step gets.
  Settings: `spec.context.learning` on the Workspace or the Policy (the Policy's wins):
  `enabled` (true), `usdPerDay` (0.5), `usdPerItem` (0.1, the cap of one call), `minConfidence` (0.8), `model`
  (`claude-opus-5-6`). Spend shows as the stage **learn** on Settings → Tokens and counts in the daily budget.
  Work that ended before learning began is read only by a backfill: `POST /api/knowledge/learn {"since", "limit", "dry"}`.
  API: `GET /api/knowledge/learn` (on, why not, spend today, cost per run), `GET /api/knowledge/learned?days=7`
  (`recent`, `review`), `POST /api/knowledge/learned/<id> {"action": "accept|reject|edit", "title", "parent"}`,
  `GET /api/knowledge/learned/<id>/history`; learned facts use the facts' own actions.
- **Why a task failed** (SPEC §5.10.21). Every failed or blocked task gets its cause from its own record, by rules
  (no model): missing tool, missing permission, missing context, wrong plan or model mistake, infrastructure error,
  budget or time limit, stopped by a person, dop bug; with the evidence and a fix that links to the page where it is
  made. Only when the rules are not sure, a small model writes the why and the fix in a sentence or two. Settings:
  `spec.context.failures` on the Workspace or the Policy (the Policy's wins): `enabled` (true), `explain` (true: the
  model call), `usdPerDay` (0.05), `usdPerItem` (0.05), `model` (`claude-opus-5-6`). Spend shows as the stage **failure**.
- **Fixing failures by itself** (SPEC §5.10.22). For each new failure dop prepares a fix: safe ones it applies itself,
  once per task and cause (plan again with the base ref the ticket names, one retry after an infrastructure error,
  plan again with the verifier's notes); a change that grants rights or edits config (a missing tool, a refused
  command, a playbook) is a W1 proposal, a row of **Inbox → Needs you** (Approve fix, Edit, Dismiss; approved, the
  task runs again); a question or a budget is a suggestion. The list is **Inbox → Tasks → Why tasks fail**
  (`#tasks/failures`): its **Top reasons** say why tasks fail (each cause with its count, the one action that fixes
  it and the newest tasks it hit), and a recipe or an agent of **Fail most** opens that one's failures with their
  reasons (`#tasks/failures?recipe=<name>`). The kill switch and dry-run stop every automatic fix. Settings: `spec.context.autofix` on the
  Workspace or the Policy (the Policy's wins): `on` (true), `retry` (true; false: drafts and proposals only),
  `usdPerDay` (3), `usdPerFix` (0.15), `model` (`claude-opus-5-6`), `weekly` (`monday`: the day the daily brief says "Last
  week: N failures, M fixed by dop, top cause: …"; another day, or `off`). Spend shows as the stage **autofix**.
  ```yaml
  spec:
    context:
      autofix: { on: true, retry: true, usdPerDay: 3, usdPerFix: 0.15, weekly: monday }
  ```
- **Knowledge after a task** (SPEC §5.6.21). When a task that changed something ends (a W0/W1 step or command ran, a
  file was written, a pull request was opened, a config change was applied), when a read-only task saw something that
  contradicts a fact it used, and again when the task's pull request is merged, one small model call checks the facts
  the task cited and the facts of what it touched (at most 40) against what it did: still true (a stamp "checked
  <date>, by task OPS-7"), outdated (a proposal that replaces the fact), unsure (one read-only look with an allow-listed
  read tool, then a second small call), and new facts. Knowledge → To review shows one card per task with Accept all and
  Undo; the task page shows "Knowledge after this task" with Check now. The proposals follow the auto-apply policy
  like any learned fact. A fact neither changed nor found still true for `staleDays` is marked "not checked for a
  while" (a filter on the Knowledge pages). The kill switch, the budgets and dry-run (the card says what it would do,
  nothing is written) stop it. Settings: `spec.context.recheck` on the Workspace or the Policy (the Policy's wins):
  `on` (true), `model` (`claude-opus-5-6`), `usdPerCheck` (0.35, both calls of a check), `usdPerDay` (1), `staleDays` (90).
  Spend shows as the stage **recheck**.
  ```yaml
  spec:
    context:
      recheck: { on: true, usdPerCheck: 0.35, usdPerDay: 1, staleDays: 90 }
  ```
- **Review help** (SPEC §5.6.6): each item under To review gets dop's draft (fields pre-filled with their sources, or
  "needs you" with a hint), possible duplicates are grouped side by side with a merged text (Merge, Keep both, Keep one,
  Edit; every merge can be undone), and items are accepted or rejected many at once (`j`/`k`/`x`/`a`/`r`). Fill all and
  the drafts use the learning model and budget.
- **Knowledge vacuum** (SPEC §5.6.7): `spec.context.vacuum` on the Workspace or the Policy: `enabled` (true), `dryRun`
  (true: it only reports), `at` ("03:00" UTC), `quiet` (a UTC window it never runs in, "21:30-00:30"), `newLearned` (25),
  `dupRatio` (0.1), `autoMerge` (0.9), `staleDays` (60), `usdPerDay` (0.1). The Vacuum panel on the Knowledge page shows
  the last run, runs it now, undoes it, and saves these settings in the Policy.

## Templates and starter packs

*Settings → New resource* (`#config/new`) asks three things, in this order:

1. **What do you want to add?** One card per purpose: *Connect a system* (tools, credentials, operators and alerts),
   *Teach dop a task* (a playbook), *Add a skill* (an agent), *Tickets source*, *Knowledge and org*, *Model* and
   *Rules*. Above them a banner leads to the starter packs, and a search box finds any template by its words or tags
   (`kubernetes`, `terraform`, `W1`, `read-only`, …).
2. **A template.** The templates of that purpose, each with one line on what it does, what it needs and, for a
   playbook, the tier of each step. *Blank* is always last; it opens the full form of the kind.
3. **A short form** with the template's inputs only: the name is filled in and unique, the rest has defaults and a hint,
   and a wrong value is said under its field before anything is sent. *What will be created* lists, live, every resource
   it makes and what happens to it: *Saved now*, *Needs a second person* (a W1 change becomes a proposal), *Made after
   approval* (it uses something that is only proposed), *Already there: skipped*. The button says which: *Save*,
   *Propose*, or *Save two, propose one*. The YAML is under *Advanced: edit YAML*; once edited, only that resource is
   saved, through the normal save. After saving, the page lists the next steps (store the secret of a new credential,
   give a new tool server to an agent, approve the proposals in the Inbox).

`#config/new/<Kind>` opens step 2 for that kind; `#config/new/t/<template>` opens a template and
`#config/new/pack/<pack>` a starter pack.

A template brings what it needs: the Kubernetes debugger needs the `cluster` tool server, a playbook needs its agent,
a code host's tools need their credential. When the workspace has nothing of that name, it is added from its own
template, before the resource that uses it. Nothing goes around the usual rules: every item is checked and saved like
any other change, W1 items are proposed, never applied, and items that use a proposed one wait. When the proposal is
approved they are made, as the person who asked, in order (audit `config.waited`); when it is rejected, they are
dropped (`config.dropped`).

**Starter packs** add a set that fits together, and list exactly what they make before you press the button: names
that exist are skipped and left as they are.

| Pack | What it makes |
|---|---|
| Kubernetes + Terraform on AWS | cluster read and approved-changes tools, aws and terraform tools, the AWS and code host credentials, the Kubernetes debugger, Terraform specialist, incident commander, cost and security reviewers, playbooks for crashloops, scaling, rollback, Terraform changes, disks filling up and post-incident drafts |
| Kubernetes on GCP | cluster read and approved-changes tools, gcloud tools, a service account to impersonate and the code host credential, the Kubernetes debugger, incident commander, cost and security reviewers, playbooks for crashloops, scaling, rollback, disks filling up and post-incident drafts |
| GitHub + GitHub Actions | the GitHub credential and tools, the CI fixer and release manager, playbooks for red CI, dependency bumps and new repositories |
| Self-hosted Gitea or GitLab | the same for a self-hosted forge (choose Gitea or GitLab) |
| Linux servers over SSH | the ssh-key credential, an ssh ToolServer with the first host (its key pinned in the form), a Linux administrator for tickets and, when the profile has no chat agent, one for the chat, playbooks for a service that is down and a full disk |
| Company with one platform team and two services | the knowledge tree: a company, a platform team and two services, one depending on the other |

The catalogue: tools (this cluster read-only and with approved changes, kubectl read and write split, Helm, Argo CD,
Terraform, aws, gcloud, az, GitHub CLI and MCP, Gitea, GitLab, Bitbucket, Prometheus and Alertmanager read),
credentials (GitHub token and App, Gitea, Git over HTTPS, Bitbucket, AWS STS, GCP impersonation, Azure service
principal, EKS and GKE kubeconfigs, Alertmanager, Atlassian, Linear, Slack), agents (Kubernetes debugger, Terraform
specialist, CI fixer for GitHub and for Gitea, incident commander, cost reviewer, security reviewer, release manager,
Helm and Argo CD operator, coordinator), playbooks (pod crashloop, scale a deployment, roll back a deployment, rotate
a secret, certificate renewal, disk filling up, red CI, Terraform change, access request, new repository,
post-incident draft, dependency or CVE bump), tickets (Gitea, Jira, Linear, Slack), operators and alerts, models,
starter rules and the org tree. Helm, Argo CD, az and glab are not in the default toolbox image: their templates ask
for an image that has them.

The same from the API (read-only catalogue; plan and apply use the normal checks and tiers):

```sh
GET  /api/templates                               # templates, packs, what waits for an approval
GET  /api/templates/pb-crashloop?namespace=shop   # one template rendered with inputs: YAML, problems, needs
POST /api/templates/plan  {"pack": "pack-github", "inputs": {"repositories": ["acme/*"]}}
POST /api/templates/apply {"template": "agent-k8s-debugger", "inputs": {"name": "pod-doctor"}, "why": "…"}
```

`apply` answers 202 when anything was proposed or waits, and 422 when an input is wrong (nothing is saved then).

An agent's `instructions` may be the text itself (several lines) instead of a file of the resource folder; the agent
templates carry theirs inline, so a saved agent needs no file.

### A profile from a template

Settings → Profiles → **+ New profile** offers *Start empty*, *Copy from* and **Start from a template**. A profile
template is a whole setup for one kind of team:

| Profile template | Rules at first | Starter pack | Org starter at first |
|---|---|---|---|
| AWS: Kubernetes + Terraform | Careful | Kubernetes + Terraform on AWS | yes |
| Google Cloud: Kubernetes | Careful | Kubernetes on GCP | yes |
| GitHub: CI and releases | Sandbox | GitHub + GitHub Actions | no |
| Self-hosted Gitea or GitLab | Sandbox | Self-hosted Gitea or GitLab | no |
| Rules and a model only | Read-only | none | no |

After the template you choose:

- **Rules**: *Careful* (every write waits for a person, W0 too; production needs two people), *Sandbox* (W0 runs on
  its own everywhere, every W1 change waits for a person; for a lab) or *Read-only* (dry run: plans only). The
  approvers of W1 are those of the profile where you ask.
- **Model**: Claude through the subscription, Claude through an API key (with the model to use), or none for now.
- The inputs of the starter pack (connection names, repositories, region…), and whether to **also start the
  knowledge tree** with the org starter (company, team, two services).

*What will be created* lists, as you type, the resources that come with the profile (its Workspace, the rules as its
Policy `default`, the model) and then every item of the packs as it will go in the new profile: *Saved now*, *Needs a
second person*, *Made after approval*, *Already there: skipped*. Below it, **Next steps**: the connections the
credentials name, each with a link to the connection form of the new profile with the name filled in, and Claude for
the model. Nothing is saved before *Propose*.

The rules of making a profile stay as they are: it is W1, a second person who may approve W1 approves it (never its
author). Once approved, the profile starts with the Workspace, the rules and the model (that approval covers them), and
then its packs are added **in the new profile, in the name of the person who asked**, by the same checks as anywhere
else: W1 items (a new credential, an agent's grants, where core may change the cluster) become proposals there for a
second person, items that use them wait and are made when they are approved, and names that exist are skipped. The
profile's card says what the template did (*From the template: … 6 saved, 1 proposed, 6 waiting*) with a link to
approve the proposals there. In solo owner mode the owner approves those proposals in the new profile with the solo
button **Approve my own change** (one click, nothing typed), as any other.

The API: `GET /api/profiles/templates` (the profile templates and their choices), `POST /api/profiles/plan` (what it
would make, nothing saved; wrong inputs come back per input) and `POST /api/profiles` with `template`:

```json
{ "name": "gh", "title": "GitHub work",
  "template": { "id": "profile-github", "rules": "rules-careful", "model": "model-subscription", "org": true,
                "inputs": { "codeConnection": "gh-bot", "repositories": ["acme/app"] },
                "orgInputs": { "company": "acme" } } }
```

A template never holds a secret: credentials only name the stored connection, which you add after the profile runs.

### Knowledge from a template

When the knowledge tree is empty, the Knowledge page offers **Start from a template**:

| Knowledge template | What it makes |
|---|---|
| Small company: one platform team, two services | a company, its platform team, two services (the second depends on the first) |
| Product company: platform + two product teams, five services | a platform team with a shared service, two product teams with two services each |
| Agency: one team per client | a team and a service for each client (two, a third if you name it), so that one client's knowledge never reaches another's tasks |

Only the company name is needed (its short name in the tree is made from it, or given under the fold), and **Create
company** makes just the company node. Everything else is optional and folded under **Add more now (optional)**, part
by part: team names, service names, each service's repository (`owner/name`) and the starter facts. A part left empty
makes nothing, and a service filled in without its team is marked on the field. A repository becomes the
service's `match.repos`, so that tickets of that repository are about the service. (Docs are imported once the
repository is added with a credential under `spec.repos`.) On a team of the tree, **+ Service** (a service from a template) adds one
service with the team filled in: *Web service or API* or *Background worker*.

Each template can also bring a few **starter facts** (ticked under the fold: off for the company templates, on for
the service templates): placeholders, never invented facts, such as "Production changes
need approval from [to fill: who approves them] before they start" or "The on-call rotation lives in [to fill: …]".
They come as proposals under **To review**, marked *to fill*; *Confirm* stays off until a person has replaced the
`[to fill: …]` part with Edit (core refuses to confirm one that still has it), so no step is given a placeholder. The
tree itself is in force at once, as any OrgUnit or Service a person saves.

The API: `POST /api/templates/knowledge/plan {"id": "knowledge-small-company", "inputs": {…}}` and
`POST /api/templates/knowledge/apply` (the resources' results and each starter fact's id); `GET /api/templates` lists
them under `knowledge`.

### Adding a template

Templates live in `packages/resources/templates/`: one resource file per template and `index.yaml`.

1. Write the resource as you would by hand, with `${{ input }}` where the person fills something in. A value that is
   exactly `${{ x }}` takes the input's type (a list stays a list, and a list put as one item of a list joins it); an
   optional input left empty drops its field; `_if: "${{ x }}"` in a mapping keeps the mapping only when `x` is given.
   (`{{input}}` without the `$` is the playbook's own runtime input and is left as it is.)
2. Add it to `index.yaml`: `id`, `kind`, `file`, `title`, a one-line `description`, `tags`, and `inputs` (`name`,
   `label`, `type`: text, name, list, number, select, ref or bool; `default`, `hint`, `optional`, `options` for a
   select, `ref` for the kind a ref names, `pattern` with `patternHint`). Every template has a `name` input. `needs` lists
   the resources it uses with the template that makes each (`inputs` to pass, `when` to need it only for one choice).
3. Never a secret: a Credential names the stored connection that holds one. No real host names: use `example.com`.
4. `npm test`: the catalogue test renders every template and every pack with its defaults (and every choice of a
   select) and loads the result with the loader, the schema and the reference checks; the index and the files must
   match one to one.

A pack is an entry under `packs:` with its own inputs and `items` (`template`, `inputs` with `${{ … }}` of the pack's
inputs, `when`). `when` is `{ input, is: <value> }`, or `{ input, set: true }` for "when it is filled in".

A profile template is an entry under `profiles:` (`id`, `title`, `description`, `tags`, `pack` or none, and the
`rules`, `model` and `org` chosen at first); what every profile template may choose is under `profileChoices:` (Policy
templates as `rules`, ModelConfig templates as `models`, the org starter pack as `org`). A knowledge template is an
entry under `knowledge:` with `scope` (`company`: offered while the tree is empty; `team`: on a team), `inputs`, `items`
of OrgUnit and Service templates only, and `facts` (`node`: `org:<name>` or `service:<name>`, `text` with at least one
`[to fill: …]` part, `always`, `when`). The catalogue test checks all of them: every node is one the template makes.
Only the inputs of the first item (the top node) may be required; every other input is `optional`, and an input with a
`section` is folded under that heading. `from: <input>` makes an empty input from another (a `name` input as its short
name), `requires: <input>` marks a filled one whose part is missing, `example` shows in the empty field, and a bool input
named `facts` turns the starter facts on. An item whose name is left empty is not made, nor a fact on its node.

## Fewer fields: what may be left out

A resource only needs what cannot be guessed safely. Everything else is filled in by default in one place
(`packages/resources/src/defaults.ts`), when the resource is loaded, so the dashboard, the API and `config apply`
always see the same effective resource. `config show` and the dashboard list what was filled in
(`# filled in by default: …`); `config apply --dry-run` prints it as `default …` lines.

Rules for defaults:

- A default never gives anything more. A missing tool tier is `R` only for tools that only read (the read tools of a
  `kubernetes` or `gitea` server); any other tool must say its tier, the save is refused otherwise. A missing step
  tier is `R`, and a step with a `change` or an `output` at `R` is refused, so nothing writes by default. A missing
  `autonomy` is `dry-run`. A new `Policy` gets the sandbox rules, and a `Policy` change is always W1.
- A value that is written always wins.
- The saved version keeps what was written; the defaults are filled when it loads. A resource that was valid before
  has every field these defaults fill, so it loads to the same object and the same hash as before (a test checks this
  for every resource in `examples/`).
- `metadata.workspace`: a new resource saved in Settings, through the API or with `config apply -f <file>` belongs to
  the current profile. To share it with every profile, say so: *Shared with every profile* in the form,
  `"shared": true` in the API, `--shared` on the command line. A folder keeps its meaning: no workspace = shared.
  An existing shared resource stays shared when it is edited.
- `apiVersion` may be left out in Settings, the API and `config apply`; the current one is filled in.

### Per kind

"Before" is whether the field was required until now.

| Kind | Field | Before | Now | Default |
|---|---|---|---|---|
| all | `metadata.workspace` (new resources, Settings / API / `config apply -f <file>`) | optional, meant *shared* | optional | the current profile |
| Workspace | `spec.title` | required | optional | the name |
| Workspace | `spec.keychainPrefix` | required | optional | `devops-operator/<name>/` (the only allowed value) |
| Workspace | `spec.policy` | required | optional | `default` |
| ModelConfig | `spec.model` | required | optional | `claude-opus-5-6` |
| ModelConfig | `spec.route` | required | optional | `subscription` (no API key is spent) |
| ToolServer | `spec.tools` | required | optional for `kubernetes` and `gitea` | all their read tools at tier `R`; other types still list their tools |
| ToolServer | `spec.tools[].tier` | required | optional for the tools of `kubernetes` and `gitea` | `R` for a read tool; a gitea write its lowest tier (`comment`, `labels` W0, `issue_state` W1); any other tool must say its tier |
| ToolServer | `spec.type` | required | required | |
| Credential | `spec.source` | required by most types | optional | `{ store: <name> }`: the stored connection of the same name |
| Credential | `spec.type`, and per type `roleArn`, `serviceAccount`, `appId`, `hosts`, `knownHosts`, `cluster`, `kubeServiceAccount` (in-cluster), `repositories` (gitea) | required | required | they say what the credential may reach |
| Agent | `spec.role` | required | optional | `task` |
| Agent | `spec.model` | required | optional | the workspace's default model (`Workspace spec.model`); for a shared agent, the model every workspace agrees on |
| Agent | `spec.instructions` | required | required | |
| Playbook | `spec.title` | required | optional | the name |
| Playbook | `spec.agent` | required | optional | `task-default` |
| Playbook | `spec.steps[].tier` | required | optional | `R` (a step with a `change` or `output` must say `W0` or `W1`) |
| Playbook | `spec.steps`, `steps[].id`, `steps[].do` | required | required | |
| Policy | `spec` / `spec.environments` | required | optional | the sandbox rules: `sandbox: { W0: auto, W1: approve }`, and when also left out: the sandbox `never` list, `budgets: { usdPerTask: 3, usdPerDay: 10 }`, `wip: 1` |
| Intake | `spec.coordinator` | required | optional | `coordinator` |
| Intake | `spec.type`, and per type `site` + `jql` (jira), `repository` + `labels` (gitea), `channels` (slack), `teams`/`labels`/`assignee` (linear) | required | required | they bound what is read |
| Source | `spec.type`, and where it is read from | required | required | |
| OrgUnit | `spec.title` | new kind | optional | the name |
| OrgUnit | `spec.level` | new kind | required | `company`, `department` or `team` |
| Service | `spec.title` | new kind | optional | the name |
| Service | `spec.repos[].docsPath` | new kind | optional | `docs/` (`""` = the whole repository) |

Optional fields keep the defaults the code always had (not written into the resource):

| Kind | Field | Default |
|---|---|---|
| Policy | `autonomy` | `dry-run`: plans only, nothing is written |
| Policy | `approvers` | no list: any signed-in person may approve |
| Policy | `questions` | reminders at `1h`, `8h`, `24h` after a question nobody answers; no second person; the task pauses in Waiting after `72h` (SPEC §7.4). `remind: [..]` (up to 6, `[]` for none), `escalate: { after: 24h, to: [<person or role>] }`, `expire: <wait> \| never` |
| Intake | `pollEvery` | every round of the daemon (`serve --every`) |
| Intake | `enabled` | `true` |
| Intake | `reply` (slack) | `suggest` |
| Intake | `autoConfidence` (slack) | `0.85` |
| Intake | `issueType` (jira) | `Task` |
| Source | `enabled` | `true` |
| ToolServer | `image` (cli) | `dop-toolbox` |
| ToolServer | `shell` | `false` |
| Agent | `limits.maxTurns`, `limits.budgetUsd` | 20 turns in the chat; a chat reply's cost is the Policy's `chat.usdPerReply` |
| Policy | `chat.usdPerReply` | 2 USD: the most one chat reply may cost |
| Policy | `chat.suggestAnswers` | true: dop drafts answers on the question cards of tasks by itself (each person may switch it off; false: off for the whole profile, the button stays) |
| Policy | `chat.shipping` | pull request → CI and tests → merge → the release pipeline builds and deploys |
| Agent | `tools`, `credentials` | none |
| Playbook | `manualMinutes` | unknown: Inbox → Findings counts no hours for it |
| Playbook | `estimateMinutes` | none: the estimate comes from its runs (all tasks until it has 3) |
| Playbook | `steps[].runBy` | `agent` |
| Playbook | `steps[].run.timeout`, `steps[].run.dir` | the worker's command timeout (10m); the ToolServer's `workdir` |
| Workspace | `dashboardUrl` | none: no link back in tickets and comments |
| Intake | `environment` | none: a ticket that names no environment gets the strictest rule |
| Intake | `playbooks` | none: every playbook that fits the intake's provider |
| Playbook | `providers` | derived from the agent's ToolServers and Credentials and the steps' hosts; `[]` = provider-neutral |
| Playbook | `steps[].expects` | none: an agent step ends done on its own `step_result` (and when not every tool call failed) |
| Credential | `mintTier` | none: minting needs no approval |
| Workspace, Policy | `context.knowledgeTokens` | 2000 knowledge tokens per model call (the Policy's wins) |
| Workspace, Policy | `context.learning` | on; $0.50 a day, $0.10 a call, accepted at confidence 0.8, `claude-opus-5-6` (the Policy's wins) |
| Workspace, Policy | `context.failures` | on; rules always, `claude-opus-5-6` only when they are not sure: $0.05 a day, $0.05 a call (the Policy's wins) |
| Workspace, Policy | `context.recheck` | on; `claude-opus-5-6`, $0.35 a check, $1 a day, "not checked for a while" after 90 days (the Policy's wins) |
| Workspace, Policy | `context.vacuum` | on, dry run (reports only), nightly 03:00 UTC, early after 25 learned items or 10 % duplicates, merges alone from 0.9, stale after 60 days, $0.10 a day |
| Service | `docs.every`, `docs.maxFiles`, `docs.maxFileKb` | 1h, 300 files, 256 KiB a file |
| Service | `team`, `dependsOn`, `toolServers`, `match` | none: no team above it, no dependency, all of the agent's tools, matched only by its repositories |

`dop admin schema <Kind>` prints the JSON Schema with these fields no longer required and their default in the
description, for editors.

The smallest Gitea intake:

```yaml
kind: Intake
metadata: { name: gitea-issues }
spec:
  type: gitea
  repository: platform/infra
  labels: [devops]
```

### Gitea: read many repositories, write in one

A `gitea` ToolServer only reads, unless its Credential names `writeRepositories` and the server lists the write tools.
Then the agent may comment, close or reopen, and label issues and pull requests there, and nowhere else:

```yaml
kind: Credential
metadata: { name: gitea }
spec:
  type: gitea-token
  repositories: [platform/*]
  writeRepositories: [platform/sandbox]   # owner/name or owner/*; each must be in repositories
---
kind: ToolServer
metadata: { name: gitea }
spec:
  type: gitea
  credential: gitea
  tools:
    - { name: issues, tier: R }
    - { name: issue, tier: R }
    - { name: comment }        # W0: comment on an issue or pull request
    - { name: labels }         # W0: add or remove labels the repository has; a label is never created
    - { name: issue_state }    # W1: close or reopen, with a comment first
```

- Without `writeRepositories` nothing is written anywhere; a write elsewhere is refused before any call to Gitea.
- A write tool is never `R`; a lower tier than the one above is refused. The Agent's `allow` must name the tools too.
- In the chat every write is an approval card, like an SSH command; in a task the Policy decides by the tier.
- The token then needs `write:issue`, and its Gitea user write access only to the repositories in `writeRepositories`.

## From dry-run to assisted

Every install starts in dry-run: plans, reads, no writes outside. When the plans look right, give the workspace's
`Policy` an autonomy:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec:
  autonomy: assisted          # dry-run (default) | assisted | auto
  environments:
    dev:     { W0: auto, W1: approve }
    prod:    { W0: approve, W1: approve, fourEyes: true }
  approvers: { W1: ["platform-lead"] }
```

```sh
dop admin config apply -f policy.yaml --by anna --why "plans were right for two weeks"
dop admin config approve <id> --by ben               # a second person
```

| Autonomy | Reads (R) | Writes to non-production (W0) | Production and access (W1) | Never list (X) |
|---|---|---|---|---|
| `dry-run` | run | skipped, shown in the plan | skipped | refused |
| `assisted` | run | each one waits for approval | waits for an approver | refused |
| `auto` | run | as the environment says (`W0: auto` or `approve`) | waits for an approver | refused |

`doctor` shows the autonomy in force. The kill switch (in the Inbox) stops every running task of the workspace and
revokes their credentials, whatever the autonomy.

## Why a task is not moving: stalls and the notice

Every task that has not ended says why it is not moving (the banner of its page, its Inbox row, MCP `get_task` and
`task_status`). Two things are set in the Policy:

```yaml
spec:
  hours: { tz: Europe/Amsterdam }
  stalls:
    after: 15m              # a working task with no progress this long is Stalled (default 15m)
    notify:
      slack: C0123456789    # a channel or user id the connected Slack bot writes the notice to, once per wait
      quiet: "22:00-08:00"  # no Slack notice then (hours.tz, UTC without it); sent once the quiet time ends
      # off: true           # no notice at all; Needs you still lists the task
```

Without `notify.slack` the notice is the dashboard's only: one row of Needs you per task and an audit row
`task.why.notice`. dop's own waits (a free slot, a lock, the model's quota window) and checks outside are never
noticed: the banner says them.

## Messages core writes: To send

Nothing core writes in a ticket or a Slack thread goes out by itself: questions, notes, the cause of a block, the
summary of a finished task and tickets the auto-filing rule files wait in Inbox → **To send** (and on the task's page).
Each is one card: where it goes (**Jira · comment on PLAT-12**, **Slack · thread of PLAT-12**), exactly the text that
will go, shown as it will look there, and three buttons:

- **Send** posts that text.
- **Regenerate** has dop write it again with the task as it is now: new comments on the ticket, messages in its Slack
  thread and what was sent since are taken into account. Type in **What to change** first for a different one
  ("shorter", "say when", "in English"). The card says **Writing…** meanwhile; **Undo** in the message that follows
  brings the text before back.
- **Cancel** drops it: nothing is sent. **Undo** in the message that follows puts it back.

Your own replies (the **Reply** box below) have **Edit** instead of Regenerate: dop does not rewrite your words. The
model writes in the ticket's language, in plain words, one capped call per draft; without a model, over the daily
budget or with the kill switch on, a plain template does. The Slack asks in Needs you have the same card, with **Not
ours** (close the ask) as their third button.

```yaml
kind: Policy            # or the Workspace: its fields win
spec:
  outbox:
    auto: [status-note]           # kinds that go out without Send: question, approval, status-note,
                                  #   root-cause, summary, new-ticket; default none
    notifyApprovals: false        # a comment when a step waits for approval: false (default), draft, auto
    style:
      tone: friendly and calm     # default
      formality: neutral          # casual | neutral | formal
      signature: The platform team   # a last line; default none
    issueTier: W0                 # an issue created from the chat: W0 (default) the click files it,
                                  #   W1 an approver other than the person files it
```

- `auto` sends are audited like the others (`outbox.sent` with `auto: true`); in dry-run nothing goes to the trackers.
- The Slack approval card with its buttons is not changed by `notifyApprovals`.
- The audit has the model's text next to the text sent, and who sent it. The details: SPEC §7.2.

### Reply on a task

A task's page has a **Reply** box at the end of its timeline (Steps tab), where the next message goes. Pick where it
goes (**Jira comment on PLAT-12**, a Gitea or Linear comment on its issue, or **the Slack thread of PLAT-12**), write
the message and press **Add to To send** (Ctrl+Enter). It waits as a draft under To send, just above, with you as its
author (**Edit** changes it there); **Send** there posts it, and it joins the timeline as *sent to Jira* (or Slack) with who sent it. When Jira
gives the comment back, it is not shown a second time. It works in any state of the task, Done included. Only a person signed in
writes and sends it, never an API token or an agent.

### Send as yourself: My sign-ins

What you send from dop (your reply, or Send on one of dop's drafts) goes out as **you** in Jira and Slack once you have
connected your own sign-in in **Connections → My sign-ins** (also in your menu, top right). Each card says before
Send who it goes out as: **as you** ("Sends as Ann Smith in Jira") or **as dop** with a link to connect yours. Without
your own sign-in it still goes, as dop, and says so. Messages dop sends by itself always come from dop, and no agent,
token or automation can use your sign-in.

- **Connect my Jira** opens Atlassian's consent page (scopes `write:jira-work`, `read:jira-user`, `offline_access`);
  **Connect my Slack** opens Slack's (user scopes `chat:write`, `users:read`). After you allow it you are back on My
  sign-ins. The tokens are stored encrypted with the profile's other connections, never shown, refreshed by themselves.
- **Reconnect** when the card says your sign-in needs it; **Remove** deletes it (Slack's token is revoked at Slack;
  for Atlassian also remove the app under your Atlassian account → Connected apps).
- When your sign-in no longer works, Send says it once on the card with **Reconnect** and **Send as dop instead**;
  nothing goes out until you choose.

**The workspace admin sets the two apps up once** (Connections → Add → *Jira sign-in app (OAuth 2.0)* and *Slack
sign-in app (user tokens)*; My sign-ins shows the same steps with the exact addresses):

1. Jira: in the Atlassian developer console (developer.atlassian.com → Console → My apps) create an **OAuth 2.0
   integration**. *Permissions* → Jira API → add `write:jira-work` and `read:jira-user` (classic scopes).
   *Authorization* → OAuth 2.0 (3LO) → Callback URL `<your dashboard address>/signin-callback/jira`. *Settings*: copy the
   Client ID and the Secret into the *Jira sign-in app* connection. To let people outside your Atlassian organisation
   connect, set the app's *Distribution* to sharing.
2. Slack: in the Slack app dop's bot already uses (api.slack.com/apps): *OAuth & Permissions* → **User Token Scopes**:
   add `chat:write` and `users:read`; *Redirect URLs*: add `<your dashboard address>/signin-callback/slack`; save, then
   reinstall the app if Slack asks. *Basic Information* → App Credentials: copy the Client ID and the Client Secret
   into the *Slack sign-in app* connection.

`<your dashboard address>` is the public address of the dashboard (`DOP_OAUTH_ISSUER` when set, e.g.
`https://dop.example.com`), the same one people open.

### A task's timeline

A task's page (Steps tab, under the plan) tells what happened on the task in one list, in time order: the ticket's
description on top, then the ticket's creation, every comment on it (an edit is an item of its own and the earlier
version says *edited*; one deleted in the tracker is struck through and the deletion is an item), the Slack thread,
the files of the ticket and of the thread, dop's plan and steps, approvals asked and given, questions and their
answers, what dop assumed, every change of state, each message sent (by whom, or by dop itself) and the findings that
joined the task. Each item has its source on the left: **Jira**, **Slack**, **Gitea**, **Linear**, **GitHub**, **dop**
or **person**.

- **Filter** with the chips above it (one line, as on Connections): **All**, a source, a kind (Comments, Messages
  (the Slack thread), Files, Steps, Approvals, Questions, Status, Sent, Alerts, Ticket). Pick several; each says how many the
  task has. **Files** is the list of the ticket's and the thread's files.
- **Order**: **Oldest first** (the newest at the end, as a chat) or **Newest first**; this browser remembers it.
- **Long threads** show 50 items; **Show earlier (N)** adds the ones before.
- **Live**: a new comment, Slack message or step comes in by itself.
- **Where the next message goes**: what waits under **To send** for this task and the **Reply** box, at the end
  (newest first: at the top).
- API: `GET /api/tasks/<key>/timeline?order=desc&limit=50&before=<cursor>&source=jira&kind=comment` (SPEC §5.6.23).

### A task's Slack thread

A task gets Slack messages only when it has a thread: the thread where someone named it first (its key, in a channel
the bot is in), or, with `taskThreads` on the Slack Intake, its own card in that channel.

```yaml
kind: Intake
spec:
  type: slack
  channels: auto
  taskThreads: "#ops-tasks"     # optional: every task gets its card and thread here
```

- Replies in the thread reach the task without its key, also after a restart; `stop` typed there stops it.
- The approval card's **Approve**, **Reject** and **Stop task** act as the person who clicks, with their Slack user
  groups as roles. Turn on **Interactivity** in the Slack app (Socket Mode delivers the clicks).

#### Files in the thread

A file posted in the task's thread, in the message that started it, or in a message that names the task becomes a file
of the task, as a ticket's attachments do. Each is an item of the task's timeline with **Slack** beside it (the
ticket's carry **Jira**); the **Files** chip lists them all:

- pictures (PNG, JPEG, GIF, WebP) are shown; every other file is a download (never opened as a page);
- a snippet or a text file (a log, YAML, JSON, a script) shows its text in place, cut after 16 KB;
- one cache and one limit for both: 10 MB a file, 50 MB a task; a larger file is listed with the reason and a link to
  it in Slack;
- a file deleted in Slack says *deleted in Slack* and its copy is removed; a file is written down once, also after a
  restart (dop reads the threads of open tasks again when it connects, for files posted or deleted while it was away).

dop reads the files with its own bot token. **The Slack app needs the bot scope `files:read`** (OAuth & Permissions →
Bot Token Scopes, then reinstall the app). Without it each file is listed as *no access (needs files:read)* and is read
by itself once the scope is there. For deletions to show at once, also subscribe the bot to the event `file_deleted`
(Event Subscriptions); without it a deletion shows when the thread is read again. Each file is an audit row
`slack.file` (`id`, `name`, `mime`, `size`, `stored`, `why`, `author`, `created`, `channel`, `ts`, `thread`, `link`,
`text`, `deleted`).

### An issue from the chat

In any conversation (Inbox, a task, a finding) **+ Issue** in the chat header, or `/issue` in the box (optionally with
an instruction: `/issue only the disk part`), opens a draft card. The chat model writes the title and the body (What,
Why, Acceptance, then links back to the conversation and its task or finding when the Workspace has `dashboardUrl`).
Edit it, pick where it goes and the labels, and press **Create** (Ctrl+Enter in the description) or **Create — dop
takes it**.

- **Where**: the repository of each gitea Intake, and the repositories the workspace's `gitea-token` Credentials list
  (`owner/*`: type the repository); Jira and Linear intakes that can file. The default is the repository or tracker of
  the conversation's task or finding, else the one you used last.
- **Create — dop takes it** adds the label the gitea intake of that repository takes (its first `labels`, else `dop`):
  the intake picks the issue up and dop works on it as a task. A free question you made it from then becomes that task's
  conversation; the task's own chat is told what was said.
  Where no intake of this profile reads the place, the button is off and says why (dop would not see the label).
- **By voice** (the Claude connector, `create_issue`, docs/mcp.md): the same form from your latest conversation;
  `take: true` is **Create — dop takes it** (Claude reads back "…, and dop takes it now (label …, intake …)" before you
  confirm). Where no intake reads the place it is refused with the button's reason ("No intake of this profile reads
  …"), and nothing is created. Without `take` (the default) it is plain **Create**.
- **Assignee** (Gitea): picked from the people Gitea lists as assignable in that repository (type to filter by login or
  full name; **No one** by default). **Regenerate** drafts again, with the instruction typed next to it.
- While dop restarts (a deploy) the form's reads (where, labels, the draft) try again by themselves for about 15 s, then
  say "dop is restarting or unreachable" and load what they missed once dop is back. Create is never sent twice.
- It goes through the outbox like every write (`outbox.sent`, `chat.issue.created` with who, where, the issue number
  and the conversation). With `outbox.issueTier: W1` it becomes an approval card for the Policy's W1 approvers (in the
  chat and in their Inbox); the person who asked cannot approve it, except the solo owner, with the button **Approve my own change**.
  Dry-run and the kill switch file nothing. Creating needs the Policy's W0 approvers (else W1) when they are listed.
- The chat agent may suggest one: a card "Create an issue?". It creates one itself only when you ask for it in your
  own words (below).

### Archived conversations

The chat's list in the Inbox keeps what is current. A task's conversation leaves it by itself once the task is
finished (Done, Failed or stopped, or gone), nothing in it is unread, waiting for you or running, and nothing happened
in it for 3 days. Anything new said in it, or the task starting again, brings it back. Per profile:

```yaml
kind: Workspace
spec:
  chat:
    keepDoneDays: 7     # 0 to 3650; 0: at once; default 3
```

**Archive** in a conversation's header (beside **+ Issue**) takes any conversation out of your list, with **Undo** in
the message at the bottom; something new said in it brings it back. Under each group, **N older · Show** lists the
archived ones (also on the rail of the full-width chat); open one and **Unarchive** keeps it in the list. The group
counts are of the rows shown; the history search finds archived conversations too. Nothing is deleted. API:
`GET /api/chat?archived=1`, `POST /api/chat/<id>/archive` and `/unarchive` (a person signed in with a code; an API
token, MCP or an agent gets 403); audit `chat.archived`, `chat.unarchived`. The details: SPEC §5.10.8.

### The chat creates when you ask

Write it in the chat ("create it", "open a ticket in acme/infra", «создай задачу», "create a dop task to rotate the
certs", "open a separate chat about the backups") and the chat creates the issue, the dop task or the new conversation
at once. The answer shows its link, **Created at your request in this chat** and **Undo**: Undo closes the issue (Gitea;
Jira and Linear move it to the intake's done status), stops the task, or archives the new chat.

It does so only when all of this holds; otherwise you get a card and create it with one click:

- the message is yours, the latest one in the conversation, and you are signed in with your one-time code (the
  dashboard) or in your terminal. An API token, an MCP token, the Claude connector or an agent never gets a direct
  create; neither does anything the chat read (a ticket, a log, a page), even when it says "create an issue";
- your message itself asks for it: quoted lines (`> …`) and code blocks do not count, "don't create" does not count;
- the place is allowed and clear: you named the repository or tracker, it is the only place allowed, or it is the one of
  the conversation's task or finding; you may create there (the Policy's W0 approvers, else W1); issues only while
  `outbox.issueTier` is W0;
- at most 5 per conversation (then cards again) and 3 per message;
- your switch **Chat creates issues when I ask** (Settings → Access → **Rules & approvals**) is on. It is on by default
  in a solo owner profile and off in a team profile; each person switches it for themselves.

The places and the limit are the Policy's (a Policy change, so W1):

```yaml
kind: Policy
spec:
  chat:
    directCreate:
      on: true                    # false: off for everyone, whatever they switch (cards only)
      targets: ["gitea:acme/infra", "gitea:tools/*", "tracker:jira:platform-jira", "dop:task", "dop:chat"]
                                  # or ["*"]: every place this profile can file in; unset: * for a solo
                                  #   owner profile, none for a team
      limit: 5                    # per conversation; 0: never directly
```

Every direct create is audited `chat.direct.created` ("created at anna's request in chat <id>, message <id>"), every
card instead `chat.direct.carded` with the reason, every Undo `chat.direct.undone`, every switch `chat.direct.setting`.
It approves nothing: a W1 issue, a command or a change still waits for its approvers.

**Switching it off:** your own switch in Rules & approvals; for the whole profile `chat.directCreate.on: false` (or
`limit: 0`, or `targets: []`) in the Policy.

### The chat asks for the right it misses

When the chat is blocked by a missing right — sudo is not allowed for a command on that server (`spec.ssh.sudo`), a
folder is outside the server's `spec.ssh.paths`, a read command asks every time — it does not explain: it shows the
exact minimal change as a card in the conversation.

- **Items** (at most 5, all for one resource), each with its reason: `sudo` — a command pattern that may run as
  `sudo -n` on one ToolServer (`du -xh --max-depth=<n> <path>`, `docker system df`); `path` — a folder read commands
  may name (`/var/lib/docker`); `allow` — one exact read command that runs at once on one host (a Policy permission
  rule with an expiry). Never a shell, an interpreter, an editor, `program ...`, `docker run|exec`, `kubectl exec`,
  `find -exec`, a folder like `/`, `/etc` or `/root/.ssh`.
- **The card**: the items, why, the command that was blocked, the diff of the ToolServer or Policy, the tier (W1) and
  how long it holds (8 h unless the chat asks for less or more; at most `chat.access.maxHours`, default 72).
  **Approve**, **Approve for this task only**, **Reject**.
- **Only your click applies it**, signed in with your one-time code (the dashboard) or in your terminal (a fresh code
  then). An API token, MCP, the Claude connector, an agent or a Hyperhands seat never applies one; neither does any
  text the chat read (a ticket, a log, a page) or a "yes" in the chat. The click saves the change as a normal new
  version: W1, so a proposal, approved by the same rules as any other change — as the solo owner your own approval,
  with the two-person rule off anyone signed in with a code, otherwise a second person approves it in the Inbox (the
  card then says it waits there).
- **After it is in force** the chat goes on by itself: it is told what was granted and runs the blocked check again.
- **It is taken back by itself** when its time is up; **for this task only** also when the conversation's task ends
  (Done or Failed), or a free conversation has been quiet for two hours. Exactly the added items are removed, as a new
  version in force at once (narrowing needs nobody); other edits of the resource stay.

Your switch **The chat may ask me for rights** (Settings → Access → **Rules & approvals**): on by default in a solo
owner profile, off in a team profile; each person switches it for themselves. For the whole profile:

```yaml
kind: Policy
spec:
  chat:
    access:
      on: false        # off for everyone, whatever they switch
      maxHours: 24     # the longest a right from the chat holds (default 72)
```

Audit: `chat.access.requested`, `.refused` (a request the rules do not allow, with the reason), `.proposed`,
`.applied`, `.rejected`, `.reverted`, `.setting`.

### What the chat knows about itself, the cost of a reply, budgets

**What it can do here.** Each answer's system prompt has a section generated from what the chat is really given at
that moment, so it stays true without a hand-kept list: its tools (from the tool registry, with the first sentence of
each description), the chat's tools that are not offered in this answer and why (for example `answer_task_question`
only while a task waits for an answer, `ssh_run` only with an ssh server granted to the chat agent), what only a
person presses (Approve, Send answer, Apply, Retry, Stop, Continue, settings) and how code ships here. The default
shipping rule: a pull request, its CI and tests, merge, then the release pipeline builds the image and deploys it;
never build, compile or test on a production host, and never propose it. A profile says it in its own words:

```yaml
kind: Policy
spec:
  chat:
    usdPerReply: 2       # the most one chat reply may cost, in USD (0.05–50, default 2)
    shipping: "PR → CI → merge to main; the release train builds, tests and deploys."   # up to 1000 characters
```

**Facts of now.** The prompt tells the chat to read images, pod readiness, disk, a task's and a pull request's state
again before it states them; step results in the context and each earlier message carry their time ("as of 14:02
UTC", in the Policy's `hours.tz`), and a reading of now wins over an old one.

**The cost of a reply.** One reply may cost `chat.usdPerReply` (default 2 USD; the chat agent's `limits.budgetUsd`
no longer applies to chat replies). A reply that reaches it ends with a card that says what happened (the limit,
what it spent, how much it had looked at) and **Continue (+$N)**: the person whose conversation it is gives the same
question one more reply of `usdPerReply`, told it stopped and what it had looked at. Once, and only while it is the
last message; never an API token, MCP or an agent. Audit: `chat.continued`.

**Budgets from the chat.** Asked to raise (or lower) a budget, the chat drafts it with `propose_budget` as a card:
the scope — **all tasks** (the Policy's `budgets.usdPerTask`, `budgets.usdPerDay`, `chat.usdPerReply`) or **this task
only** — each value before → after, the tier and the diff, **Apply** and **Reject**. The chat never applies it.
Apply on an all-tasks card saves a new Policy version the normal way (W1: a proposal, approved as you may, else it
waits for a second person in the Inbox); on a one-task card it raises that task's budget. Only the person whose
conversation it is, signed in with a code or their terminal. Audit: `chat.budget.drafted`, `.refused`, `.proposed`,
`.applied`, `.rejected`.

**Raise this task's budget by $N.** A task its own budget stopped has the button on its page (the fix of *Why it is
blocked*), and the chat's one-task card does the same: the task may spend N more (N is one more task budget, at most
$20 a time and $100 in all); every other task keeps the Policy's. A person signed in only (`POST
/api/tasks/<key>/budget` `{ usd }`), audited `task.budget.raised` (who, how much, before → after). The task's Retry
then goes on from where its budget stopped it.

### Commands with a person

A read the rules allow runs at once. Any other command on a server is a card with the host, the account, the exact
command, its tier, why, and the chat's **risk** and **estimate**: **Run** or **Reject** (a production host: the red
button that names it). One command per card. While it runs, its output streams into the conversation; then the chat
checks the result. Audit: `chat.command.proposed`, `.ran`, `.rejected` (next to `ssh.asked`, `ssh.decided`, `ssh.ran`).
The W1 rules are unchanged.

## Worker screens: what each worker did

Settings → Infrastructure → **Workers** (`#settings/infrastructure/workers`; Fleet → Workers until 2026-12-26) shows every worker running now; each opens its **screen**: the model's text, its tool calls,
every command with its output as it comes, checkouts, file writes and pull requests, step by step (also on the task's
page, block **Session**). Everything is redacted before it is stored; nothing can be typed into a worker from there.
Screens of finished work are kept 30 days; per profile:

```yaml
kind: Workspace
spec:
  sessions:
    keepDays: 14        # 1 to 3650; default 30
```

A session keeps at most 5 MiB of text: past it the oldest output is dropped (the commands and their exit codes stay).
The details: SPEC §5.13.

## Patterns: findings as tickets by a rule

Inbox → **Findings** (`#inbox/findings`; Fleet → Findings until 2026-12-26, Knowledge → Patterns until 2026-12-22, their old addresses land here) is what keeps coming back: the findings by problem, the proposals with Scan
now, and playbooks and tags by people's hours a month. It was the top-level Improve page until 2026-12-20; old
`#improve` links open it. "Create ticket" there files one finding after a person confirms the draft. To have findings filed by themselves,
give the workspace's `Policy` a rule (a Policy change is W1: a second person approves it):

```yaml
spec:
  improve:
    autoFile:
      tracker: gitea-sandbox        # an Intake of this workspace that can file: jira, linear or gitea
      kinds: [bottleneck, theme, source]   # or one operator type: source:skt, source:subnet, source:alert
      minSeverity: medium           # low | medium | high (default medium)
      perDay: 5                     # at most this many a day (default 5)
      labels: [improve]             # Jira labels; Gitea labels by name (they must exist); Linear labels by name (created when the key may, else filed without, and the audit says why)
      # project: OPS                # jira project / linear team, instead of the Intake's
      # issueType: Improvement      # jira only
```

- It runs after each flow scan and each operator read that adds findings, most severe first. Each finding is filed
  once, also when someone clicks "Create ticket" at the same moment or core restarts in between.
- Dismissed findings are never filed. A label the intake reads by is refused when saved.
- Each ticket waits in Inbox → To send until a person sends it (`spec.outbox.auto: [new-ticket]` files them alone);
  drafts count towards `perDay`, and a discarded one is not drafted again.
- In dry-run, with the kill switch on, or with the intake off, it files nothing: Patterns and the audit
  (`finding.autofile.dry-run`) say what it would file.
- Patterns shows "Auto-filing: on → where, N of 5 today"; a card it filed says "filed automatically". Settings shows the
  rule. Audited as `finding.ticket` with `by: auto`; over the cap as `finding.autofile.skipped`.

The details: SPEC §5.11.3.

### Links back to the dashboard

Give the workspace the dashboard's public address and the tickets and comments core writes link back to it:

```yaml
kind: Workspace
metadata: { name: acme }
spec:
  dashboardUrl: https://devops.example.com     # https only; optional
```

- A ticket filed from a finding ("Create ticket" and auto-filing) ends with `Findings: https://devops.example.com/w/acme/#inbox/findings/<finding>`;
  the link opens Inbox → Findings at that finding (older tickets' `#improve/<finding>` and `#knowledge/patterns/<finding>` links still land there).
- A message core writes on a task's ticket (questions, notes, the report) ends with
  `Details: https://devops.example.com/w/acme/#task/<key>` (in a Russian one `Подробности:`).
- Without `dashboardUrl` there is no link: core never guesses an address. The details: SPEC §5.11.4.

## SSH hosts: commands on your servers

A ToolServer of type **ssh** lets an agent run commands on Linux servers while you talk with it in the chat of a task
or a question. Core connects, never the agent; read-only commands run at once, and a change waits for a person who
sees the host, the account, the exact command and why. Details and the full rule lists: SPEC §5.10.12. The quickest
start is the starter pack **Linux servers over SSH** (`#config/new`).

1. **The key.** Settings → Credentials → the `ssh-key` Credential (or a new one): **Generate a key pair in
   devops-operator**. The private key goes into the encrypted store and is never shown; you get the public key and the
   line for the server. Or paste an existing private key (without a passphrase). Set `DOP_EGRESS_IP` to the address
   devops-operator connects from, so the line carries `from="…"`.
2. **On each server** (as root, once):
   ```sh
   useradd -m -s /bin/bash dop                       # an account of its own, no password
   install -d -m 700 -o dop -g dop ~dop/.ssh
   echo 'from="192.0.2.10",no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 AAAA… devops-operator' >> ~dop/.ssh/authorized_keys
   chown dop:dop ~dop/.ssh/authorized_keys && chmod 600 ~dop/.ssh/authorized_keys
   usermod -aG systemd-journal,adm dop               # to read the journal and /var/log without sudo
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub  # the fingerprint you compare in step 3
   ```
   Changes that need root (restarting a service, installing a package) run as `sudo -n`, so give the account exactly
   those, e.g. in `/etc/sudoers.d/dop` (check with `visudo -cf`):
   `dop ALL=(root) NOPASSWD: /usr/bin/systemctl restart *, /usr/bin/systemctl reload *, /usr/bin/journalctl *`.
   Do not give it `ALL`; devops-operator's own rules are a second fence, not the only one.
3. **The hosts.** Open the ssh ToolServer → **Add host**: a short name (the agent uses it), the address, the port, the
   account, the environment, *production* when it is. **Scan its key**: core runs `ssh-keyscan` and shows the SHA256
   fingerprint; compare it with what step 2 printed on the server, tick the box, **Pin this key**. Save. A host
   without a pinned key runs nothing. **Check the host key** scans again later; a different key is never taken by itself.
4. **Grant it.** The agent that should use it gets `tools: [{ server: servers, allow: [run] }]` (the chat agent of the
   profile for the chat; `agent-linux-admin` for tickets).
5. **Use it.** Ask in the chat ("nginx on web-1 answers 502, look?"). Read-only commands run; a change is a card with
   **Run** / **Reject** in the chat, and in the Inbox under "Commands on servers" for the other approvers.
   On a production host the card needs a second person (the solo owner approves their own with one button,
   **Approve my own change and run**, nothing typed; the audit records a self-approval). With the two-person rule
   off, one person approves a production command with one red button that names the host, **Run on db-1
   (production)** (the host and environment are on the card and in the button's tooltip); nothing is typed, and the
   audit records `confirmed: db-1, via: click`. From the terminal or with an API token the host name is still typed.

   Typed names that stay: deleting a profile (Settings → Profiles: type its name), because it removes the profile's
   data, not an approval; the kill switch asks for a reason, not a name. No other approval in the dashboard asks for a
   typed name.

If a server's host key changes, nothing more runs on it: the Inbox shows a critical alert. Check the server (a
reinstall? someone in between?), then pin the new key with **Check the host key** to lift the stop.

**What runs without asking** (R, built in): uptime, df, free, uname, systemctl status/is-active/list-units/show/cat,
journalctl -u/--since/-n/-p/-k, ps, ss -tlnp, ip addr/route/link, cat/head/tail/ls/du/stat/wc/grep/find under
/var/log, /etc, /proc, /srv, /opt, /tmp, /home, /var/lib, /var/www, /run (secret files excepted), docker ps/logs/inspect/stats,
kubectl get/describe/logs/top/events, nginx -t, apt list --upgradable, dpkg -l, curl to localhost.
**W0**: systemctl reload, nginx -s reload, apt-get update. **W1** (a person approves): everything else, among them
systemctl restart/start/stop, docker restart/rm/prune, apt-get install/upgrade/remove, rm, truncate, kill,
find -delete, journalctl --vacuum. **Never**: rm -rf of / or a system folder, mkfs/fdisk/wipefs, dd to a device,
reboot/shutdown (unless the server lifts `power`), sshd/authorized_keys/sudoers/accounts, firewall flush, kill 1.
Pipes, `;`, `&&`, redirections and `$(…)` are refused: one command at a time. Add your own patterns under **More
options** (also R, W0, W1, never, sudo, readable folders, time limit, commands per task).
## Databases: PostgreSQL, MySQL

An agent may read a database and propose changes; a person approves each change in the chat (SPEC §5.10.13).

0. **The db-runner image** (the operator, once): core has no database client. Each PostgreSQL or MySQL call runs in
   a short-lived container or pod of the db-runner image, so set `DOP_DB_RUNNER` in core's environment, pinned by
   digest (`…/dop-db-runner@sha256:…`; build it with
   `docker build -f images/db-runner/Dockerfile -t dop-db-runner .`).
   - compose (`compose.workers.yaml`): `DOP_DB_RUNNER` in `.env`; the file passes it to core and to the
     docker-proxy (`--db-image`), and runners join Docker's `bridge` network (`DOP_DB_NETWORK`). On a laptop, a
     database on the laptop itself is `host.docker.internal`.
   - Kubernetes (`DOP_WORKERS=kubernetes`): the `DOP_DB_RUNNER` line in `kubernetes/base/core.yaml`, and the workers
     Role of `workers.yaml` (it lets core create and delete the NetworkPolicy of each run in the workers namespace).
     The cluster's network plugin must enforce NetworkPolicies.
   - `dop admin doctor` says whether it is set, pinned and allowed. Without it, sql_query answers that
     PostgreSQL and MySQL cannot be reached here.
1. **Connections → Database login** (`db-login`): the user and password (or a client certificate, key and CA), and
   if you can a second, read-only login (`readUser`, `readPassword`): reads then run as that login. The values stay in
   core's encrypted store; for one call core hands them to that call's runner on its stdin. Workers and the model
   never see them.
2. **A ToolServer**: template *PostgreSQL* or *MySQL or MariaDB* (`tools-postgres`, `tools-mysql`), or
   the starter pack *Postgres/MySQL operations* (server, login, a DBA agent and three playbooks: slow query, database
   disk, data fix). Fill in the host, the database, the environment (`prod` is production) and whether changes may be
   proposed. The host goes into the server's `egress`; it must also be allowed by the workspace.
3. **Grant** the server to an agent: `tools: [{ server: orders-db, allow: [read] }]`, or `["(read|write)"]` to let it
   propose changes. Changes need a Policy with `autonomy: assisted` or `auto`; in dry-run they are refused.

Then ask in a task's chat ("which orders are stuck?"). Reads run at once. A change shows as a card: the SQL, server,
database, user, the dry run's row count and the bound; **Approve** runs it once, **Reject** needs a comment. Production
needs a second person (or the solo owner, with the button **Approve my own change**). Pending changes are also in the Inbox.

Read-only logins:

```sql
-- PostgreSQL 14+
CREATE ROLE dop_ro LOGIN PASSWORD 'choose-one';
GRANT pg_read_all_data TO dop_ro;
-- MySQL / MariaDB
CREATE USER 'dop_ro'@'%' IDENTIFIED BY 'choose-one';
GRANT SELECT, SHOW VIEW ON app.* TO 'dop_ro'@'%';
```

The writing login needs the rights of the changes you allow, and in MySQL `CREATE TEMPORARY TABLES` (the row bound).
Columns that look like secrets or personal data are masked in answers; list the ones to show in `db.visible`.

## Steps core runs itself (`runBy: core`)

A playbook step with `runBy: core` and `run` is carried out by core, not by the model: core runs the step's fixed
commands in the task's worker, with the step's `credential` minted for each command alone and revoked after it, the
egress of `run.server`, and `run.timeout`. A plan step saves `planFile` and its sha256; the W1 step that names it in
`run.plan` applies exactly the approved file and commit, or refuses. When it refuses because the plan file is gone
(core restarted between the approval and the apply) or changed (another hash or commit), the task is Blocked with that
reason and **Plan again** (Inbox → Blocked, and the task page): core plans again and the apply waits for a new
approval of the new plan; the old approval never counts. Its `verify` commands must exit 0 afterwards.
In dry-run a W0/W1 step shows what it would run. Example: `examples/gitea/agents/p6-terraform-change-gitea.yaml`;
the details: SPEC §8.2.

## The model

A `ModelConfig` chooses the Claude route of a workspace: `subscription` (your Claude login, `claude setup-token`),
`api` (an Anthropic API key), `bedrock` or `vertex`. The key comes from Connections → Every sign-in (Claude) or the
environment. `doctor` checks that the route has what it needs; `doctor --online` that the Claude API answers.

### Your own model

A `ModelProvider` adds a model you host (vLLM, Ollama, llama.cpp, LM Studio, TGI, LiteLLM or another
OpenAI-compatible server); `spec.models` of the Workspace or Policy says which model does what, in fallback order, and
`localOnly: true` keeps every prompt inside your network. Settings → AI → Models lists the servers with a Check
button and the routes in force, and under them Estimates: how long tasks take per playbook, the failed runs beside
the done ones, and how right the estimates were (the old `#settings/ai/estimates` leads there). How to run one and which models suit which jobs: [own-model.md](own-model.md).
