# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/). Changes not yet folded in wait in [changelog.d/](changelog.d/README.md),
one file per pull request; `hack/changelog-fold.mjs` moves them here at release time.

## [Unreleased]

## [1.10.0] - 2026-12-31

**Security:** each profile has a key of its own, and a profile's store or the store key no longer opens another
profile; people, roles and every kind of token are sealed, so editing the store cannot add a person or raise a role;
one store-cluster namespace per profile; the store's page shows only its own profile; shared connections are changed by
approvers only; an export with secrets needs a second person. **dop link:** your credentials stay on your laptop, and a
task's or the chat's commands run there with your yes (ssh, short-lived copies, Move to my laptop, delegation).
**Knowledge:** an import of your own documents finds the services and teams it is about; a node's **⋯** menu,
**Delete** and **Undo**; templates ask only for the top node; confirm a whole import at once. **Chat:** softer colours,
no blink on every event, **Allow all for this task** on W1 command cards, and finished task conversations leave the list
by themselves (state schema 31). **Fixes:** one driver per task, the step journal (state schema 30), core no longer runs
out of memory when model calls overlap, a new profile signs in to Claude with its own connection, the intake counts.
**Some items need a step from you** (they are marked below): the first start gives every profile its key, and a
version before 1.10.0 cannot read it (restore the backup or run `dop admin api key to-master` before a rollback); adding
people and tokens needs the store key; tokens that change connections need the role; the core memory limits; the proxy
body sizes for knowledge import; a scripted `dop profile export --encrypt` waits for its approval.

The store engine is KurwaDB 0.3.0: the store module `node-v0.3.0` (pinned by SHA-256 in `hack/store-module.json`) in the
core image and the full packages.

### Added

- **Finished task conversations leave the Inbox list (state schema 31).** A task's conversation leaves the chat's list
  by itself once the task is finished (Done, Failed or stopped, or gone), nothing in it is unread, waiting for you or
  running, and nothing happened for 3 days (the Workspace's `spec.chat.keepDoneDays`; 0: at once). Anything new said
  in it, or the task starting again, brings it back. **Archive** in a conversation's header takes any conversation out
  of your list by hand, with **Undo**; **Unarchive** keeps one in the list. Under each group, **N older · Show** lists
  them (in the full-width chat's rail too); the group counts are of the rows shown, and the search still finds them.
  API: `GET /api/chat?archived=1`, `POST /api/chat/<id>/archive` and `/unarchive` (a person signed in with a code; an
  API token, MCP or an agent gets 403), audited as `chat.archived` and `chat.unarchived`. The store adds two empty
  columns (an additions-only step); a build before refuses a record of schema 31: to go back, restore the backup taken
  before the upgrade.
- **Known already in other words.** An agent that proposes a fact is shown up to three confirmed facts that share the
  most words with it, and says whether it is the same, corrects one or is new; until now only the same text was caught.
  "Remember this" in the chat shows them on its card too, with Undo beside it.
- **dop link: ssh_run on your laptop.** An ssh tool server whose credential is kept on the laptops (`heldBy: link`,
  tool `ssh`) runs a task's commands with your own account and key or agent of your `~/.ssh/config` Host of that
  name, only to the address that Host points to, trusting only the host keys pinned in dop. Core reads no key.
- **dop link: you say yes to W1 commands.** A command of tier W1 or higher that runs through your link asks you in the
  terminal first; no answer in 2 minutes is no. It is an extra check by you, after dop's policy and approvers.
  Audited as `link.approved` or `link.refused`.
- **dop link survives a restart of dop.** The list of links (names only, never a key) is kept in the profile's store.
  After a restart a link shows "reconnecting" until its laptop links again by itself, and a task waits for it instead
  of failing.
- **dop link: another name on your laptop.** `dop link --alias kubectl:my-prod=prod` offers your context `my-prod` as
  dop's `kubectl:prod`.
- **Links in Settings → People.** Each person's line: "linked: <laptop>, N credentials, online/offline/reconnecting,
  last seen", with the count only. An admin, or the person, ends a link with End link; the laptop stops (audited as
  `link.ended`). Removing a person ends their link too.
- **dop link in the chat.** When your chat's answer needs a command on a tool server whose credential is kept on the
  laptops, it runs on your own laptop through your link (`run` of a cli server, `ssh_run` of an ssh server): a read at
  once, a change after its approval card and, for W1 and higher, your yes in the terminal. The answer says "ran on your
  laptop <name>"; when your link is not up, the chat tells you to start `dop link`.
- **A short-lived copy for one step.** A credential marked `linkCopy` is minted by your laptop for one step of a
  worker, after your yes: AWS STS of 15 minutes, a kube token of the context's exec plugin or a TokenRequest, or an SSH
  certificate of your own CA (`dop link --ssh-ca`). Never a long-lived secret, never kept, dropped when the step ends;
  audited as `link.copied` and `link.dropped`.
- **Move to my laptop.** My sign-ins lists your personal sign-ins stored in dop that your link can hold. Move, with
  the name typed to confirm, makes the credential use your link and deletes a stored copy from dop. Shared credentials
  are not moved. Audited as `link.moved`.
- **Delegation of a link credential.** With the Policy's `links.delegation` on (off by default), you let named
  colleagues' tasks use one of your link credentials for up to 24 hours; every use asks you in the terminal. Revoke
  ends it at once. Audited as `link.delegated` and `link.revoked`.
- **Tray app specified.** SPEC §9.1.9 describes a desktop tray app for dop link (status icon, approve and deny popups,
  start at login); not built yet.
- **dop link: your credentials stay on your laptop.** `dop link` in a terminal signs in as you (the device code of
  `dop login`), lists what the laptop is signed in to by name only (kube contexts, AWS profiles, gcloud
  configurations, gh and glab hosts, ssh Hosts) and offers the ones you select. While it runs, a command of your tasks
  whose tool server uses a credential with `heldBy: link` runs on your laptop with kubectl, helm, aws, terraform,
  gcloud, gh, glab or ssh only, in an empty folder, with your selection pinned there; only the result (capped and
  redacted) goes back to dop. The link is one outbound connection with signed calls; no port opens on the laptop.
  Ctrl+C or closing the terminal ends it, and dop then refuses those credentials. Nobody else's task can use your link.
  The audit has who, which credential, which task and step, the command and the size of the result, never a value.
  Connections → My sign-ins shows "linked: <laptop>, N credentials, online/offline". See docs/link.md.
- **Your own documents find their services and teams.** A knowledge import of your own Markdown, text or a zip of them
  now puts each fact on the node it is about, not only on its file's node: the read is given the nodes of the tree
  (names, kinds, aliases; capped, one call per part as before, the same estimate), and a fact that names a service,
  team, department, host or cluster here goes on it. Parts the text names that are not on the tree are listed in the
  plan as **New parts found (N)**, with their facts and where they come from: rename, merge into a node here, change
  the kind or where it hangs, or leave them out. On importing they come in as learned nodes to review (never accepted
  by an import), with their facts proposed; **Undo** takes them back unless they have facts of their own since. The
  switch **Find services and teams in the text** (on by default) turned off keeps the import as it was.
- **Delete** for a company, department, team or service of the knowledge tree, also one a knowledge template made.
  A short dialog says how many facts go with it; a node with nodes under it is refused until those are deleted.
  A node of a Service or OrgUnit resource goes through the config Delete (Settings → Recently deleted keeps it), a node
  only the learn step knows is rejected; its facts are retired with it, so it is gone from the Tree, search and what
  steps get. **Undo** in the toast; **Restore** in Recently deleted brings back the node and its facts as they were.
  Audited as `knowledge.node.archived` and `knowledge.node.restored`. API: `GET /api/knowledge/nodes/archive?node=`
  (what goes with it), `POST /api/knowledge/nodes/archive` and `/restore`, `GET /api/knowledge/nodes/archived`.
- **Undo for Archive on a fact.** The toast has **Undo**: the fact goes back to the status it had, audited as
  `knowledge.fact.restored` with the archive it undoes. Later, the node's new **Archived** filter lists its archived
  facts with **Restore** (`POST /api/knowledge/facts/:id` with `action: restore`).
- **Confirm a whole import at once.** Knowledge → To review groups the facts a knowledge import proposed by import (its file, date and count), each group with one **Confirm all N from <file>**; the bar has **Confirm all on this page** (or **matching the filter**). One dialog gives the count, how many look risky, and what is held back: a fact that looks like it held a secret or conflicts with another stays in the list for a person. The server confirms them in one request (hundreds at once), with Undo for 7 days. A person signed in only; API and MCP tokens get 403.
- **Connect Claude, per profile.** If a profile has no Claude sign-in, or Claude refused it, Inbox → Needs you shows
  a "Connect Claude in this profile" row (in the Approve group). Knowledge → Import, the Chat and Settings → AI →
  Models show the same line, with a link to Connections → Add → Claude. Until then the document import offers
  "Store as documents only" and says why it cannot read the files. `GET /api/claude` gives the state (connected, none
  or refused, and where the sign-in comes from). A new profile made without a model template lists "Connect Claude" in
  its next steps.
- **The step journal: a step started again after core stopped neither repeats a change nor forgets it.** Every call of
  an agent step that changes something (`run` and `ssh_run` above tier R, MCP and Gitea write tools) is written to the
  store before it runs and its result after it, fenced by the step's claim (state schema 30, a new table, nothing of
  before changes). When the step starts again after a deploy, a crash or a claim taken over: a call that has no result
  blocks the step for a person, with a Needs-you item that names the call (it may have run, or half ran; nothing runs
  again by itself); otherwise the new session is told what already ran, and an identical call gets its recorded result
  instead of running a second time (`journal.replayed`). A re-run of an approved step never sends an approved SSH
  command twice. Arguments and results in the journal are redacted. SPEC §5.7.5.
- **The step journal no longer hides a needed re-run.** A command whose effect depends on the work folder carries that
  state in its identity: `git push` the local HEAD and remote refs, other git writes the worker and its status, and
  `kubectl apply -f`, `helm install/upgrade -f` and `terraform apply <plan>` the hash of their files. A push after new
  commits, or an apply of an edited manifest, is a new call and runs. The agent can also run a call the recap lists
  again on purpose, with `rerun` and a reason, on `run`, `ssh_run` and MCP write tools: only after a recap, audited as
  `journal.rerun`, and through the same rules and approvals as any call.
- **Charts on the store's page.** Settings → Operators → the store's card → Dashboard now shows, per hour for the last
  24 hours or 7 days, the changes written, the time of a write, the knowledge searches and how many records are kept,
  with the exact numbers under the pointer or the arrow keys. Beside them: what the engine reports of itself (records,
  vectors, write log, audit chain) and the records of every table, the largest first. The history starts with this
  version and survives a restart; it holds counts only.
- **Allow all for this task.** A W1 command card in the chat, the task or the Inbox has a button "Allow all for this task" next to Run (a production host is named on it). It runs the command, and the next W1 commands of the same task on the same hosts run without a card: never deletes, stops, secrets, other hosts or anything above W1, and only while the two-person rule is off (with it on the button is not shown). It ends with the task, after Policy `approvals.taskGrantHours` (default 4, at most 24), or with End on the card or the task header ("Allowance on: W1 on db-1 until 21:00 · End"). Only a person signed in with a one-time code can make one; each command run under it is audited as `approval.granted_by_task` and shown in the conversation.

### Changed

- **Quieter colours in the Inbox chat.** The topic chips are now lightly tinted from the page's own colour instead of white (Haze) or dark (Dusk) pills. The active filter shows as a stronger fill and bold text instead of a ring. The CRITICAL, HIGH and "waits for you" badges are muted, and the level edges, unread dots and the selected conversation's edge are softer. All text stays at 4.5:1 or more, and edges and dots at 3:1 or more, in every theme.
- **Needs a step from you:** the Kubernetes manifest gives core 512Mi requested and a 2Gi limit (was 128Mi / 768Mi),
  and its probes wait 5 s instead of 1 s. An install with its own copy of `kubernetes/base/core.yaml` should take the
  same values.
- **Merging a learned node moves its facts.** Merging a learned node into another one (Review learned knowledge) now
  moves its proposed and confirmed facts to the node that stays (one with the same text there is retired); undoing the
  merge moves them back.
- **The settings page of a Service or an OrgUnit leads back to its Knowledge Tree node.** The breadcrumb on `#config/Service/<name>` and `#config/OrgUnit/<name>` reads Knowledge › Knowledge Tree and opens that node in the Tree, instead of plain Settings.
- **A knowledge node's row is shorter.** On a node's page and in the Tree's drawer the row shows **+ Fact**, **Ask
  about this**, **Add a source**, and **Confirm all (N)** only when something waits. **Upload files (Markdown,
  zip)…**, **Docs from its repositories…** (was Docs import), **Move knowledge to another profile or file…** (was
  Export / Import), **Settings of this node…** (its Service or OrgUnit) are in a **⋯** menu at its end (keyboard: Enter, ↓/↑, Esc;
  a click outside closes it). A quiet **Delete** sits before ⋯ (in ⋯ on a phone). Every + Add and Export / Import menu now closes on Esc and on a click outside too.
- **Knowledge templates ask only for the top node.** A company template needs one field, the company name (its short
  name in the tree is made from it), and **Create company** makes just the company node. Teams, services, repositories
  and the starter facts are folded under **Add more now (optional)**, part by part, and a part left empty makes nothing:
  no placeholder teams or services. The service templates need only the service name. The plan and apply API take the
  same minimal input (`{"companyTitle": "ACME"}`); a service filled in without its team is marked on the field.
- **Store module 0.3.0.** Search by meaning is as exact as the vectors it was given: a store keeps finer copies of new
  vectors on disk and scores the best results again with them. Records written before keep working and get
  theirs when they are written again. The store's format does not change, so an image from before opens it.

### Fixed

- **The open chat and the "Just approved" card no longer blink on every event.** With a task chat open in the Inbox,
  each event redrew the conversation and the card from scratch: the card's lines faded in again one by one and its
  steps were read again after it was on screen, so the page flashed every few seconds. Now an event that changes
  nothing on screen leaves the conversation, the chat list and the full-width rail as they are (only the "12s ago"
  times move on), and the card stays the same for its 90 seconds: a step that changed is updated in its own line.
- **Connections: a system's reader lines no longer overlap.** Under "What dop takes from it" (for example on Code & repositories), the name, its state, today's count, the last look and Turn off ran over each other since the systems became rows. Each now has its own column: a long name ends in an ellipsis with the full name on hover, the counts stay whole, and Turn off and the fold arrow sit at the same place on every line (a line without a switch keeps its place empty). On a phone the state and the numbers wrap under the name.
- **Core no longer runs out of memory when several model calls overlap.** Every Claude call is a Claude Code process of
  150-250 MiB next to core. Calls of tasks, chat, knowledge and suggestions could all run at once, and at the old 768Mi
  limit two of them were enough for the kernel to kill core, which then re-ran the same step and was killed again. Core
  now runs at most `DOP_MODEL_PROCESSES` (default 4, all profiles together; 0 = no limit) of them at once; the others
  wait their turn, and a step stopped while it waits ends without starting one.
- **Profiles: every profile card has the same width.** With a second profile the card of the profile you are in spanned
  the whole page in Settings → Workspace → Profiles. All cards now share one even grid; the one you are in keeps its
  "this one" mark, and its settings are a card of their own under the grid.
- **Knowledge import takes files up to 25 MB, and says so.** The page states the limit beside the file picker and
  refuses a larger file before sending it. Core reads an import body of up to about 34.4 MB (the file in base64), as it
  comes, and answers `413` with the limit for a larger one; the zip limits (64 MB unpacked, 5000 entries, 8 MB of text)
  are unchanged. A `413` from a proxy in front of dop (an HTML answer, not core's) is now shown as "the server in front
  of dop refused it as too large", not as a bare HTTP status. `GET /api/knowledge/imports` gives `maxBytes`.
- **Needs a step from you:** if a reverse proxy in front of dop limits body sizes, allow `35m` on
  `/api/knowledge/import` and `/api/knowledge/import/plan` (nginx: `client_max_body_size 35m;` in a location for
  those paths), `12m` on `/api/profile/import(/plan)` and `1m` on `/api/knowledge/sources`. See
  docs/knowledge-export.md, "Upload size".
- **An intake's row says its tickets as a person counts them.** Connections → Connected showed "1924 tickets today"
  for an intake with two open tickets: the number added up every open ticket of every look, about once a minute. The
  reader rows, their details, a poller's row and page and the terminal UI now say "2 open · 0 new today": the open
  tickets of the last good look and the tickets seen for the first time today. The pollers keep their own read counters
  (`GET /api/pollers` adds `tickets: { open, newToday }` to every intake).
- **A fact without a claim no longer shows "null"** under its text on a node's page.
- **A toast's Undo stays clickable over a drawer** (the Tree's, the chat's): the toast is drawn above it.
- **A new profile signs in to Claude with its own connection.** A profile with no ModelConfig (an empty new profile)
  ignored the Claude connection stored in it, so every model call failed with "Not logged in". It now uses its one
  Claude connection, of either kind (subscription token or API key). With two Claude connections and no ModelConfig to
  pick one, it uses neither. Profiles that have a ModelConfig behave as before. One profile never uses another
  profile's Claude.
- **"Claude is not connected in this profile" instead of "internal error".** When Claude Code says it has no sign-in,
  or refuses the one it got (an expired or revoked token, a wrong key), the API answers 409 with
  `code: claude-not-connected` and the link to connect it. Before, that was a bare "internal error" (Knowledge → Import
  → Extract facts, the Chat, background jobs). A model route with an own model falls back to it in that case.
- **One driver per task.** Two runs of the same task could go at once: an automatic replan called the operator directly
  while the loop's next pass started its own run of the task, now back in Triaged. Both wrote a plan (two versions
  seconds apart), both ran the steps of their own version, and each asked for the same approval. A task now has one
  driver at a time: in one core a second run waits for the first and goes on from where it left the task; across cores
  a driver lease in the store (renewed while the run goes, given back when it ends, running out after 60 s if its core
  died) parks the task in the other core until the loop comes back to it. A plan that comes back after its task moved
  on is no longer kept, and an approval is asked once per task, step and plan version, fenced in the store.
- **A card no longer says a permission rule "runs it at once" while it asks.** An allow rule for a write never runs it by itself on production or in dry-run; the card now says that instead.

### Security

- **One store-cluster namespace per profile.** In cluster mode (`DOP_STORE=kurwa`) a profile name longer than 40
  characters no longer loses its end: two profiles that shared their first 40 characters shared all their state. Such a
  name is now its first 31 characters, a dash and 8 hex characters of its SHA-256. Names of 40 characters or fewer keep
  exactly the namespace they had, so nothing moves for them. `dop serve` now refuses at the start two profiles in one
  namespace, and `DOP_STORE_CLUSTER_NS=none` with more than one profile; a new profile that would land in an existing
  profile's namespace is refused. The pollers use the same names.
- **Needs a step from you:** only in cluster mode, and only for a profile whose folder name is longer than 40
  characters: it opens empty after the update, because its namespace is the new form. Its data is not deleted; it
  stays under the old, cut-off prefix. Profiles with names of 40 characters or fewer are not affected.
- **Shared connections are changed by approvers only.** Without `approvers.connections` in the Policy, anyone signed
  in, API tokens included, could save, replace or delete a shared connection. Now the W1 approvers do when the Policy
  has no `approvers.connections`; anyone only when it names neither list. Test stays open to every person of the
  profile. An API token needs the role on the token itself (its name is not enough) and is refused when the Policy
  names nobody. **Needs a step from you:** a script that saves or deletes connections with an API token needs a token
  made with the role, e.g. `dop admin api token add ci --roles platform-lead`.
- **A person's own sign-in never becomes a Credential.** Handing out a connection's secret now refuses the person-owned
  kinds (`jira-user`, `slack-user`, and staged import rows) by name, before anything is decrypted, and audits
  `connection.refused`; before, only the provider table happened to keep them out.
- **An export with secrets needs the connections approver role and a second person.** Settings → Profiles → Export
  encrypted (and `dop profile export --encrypt`) used to need only a person and a fresh one-time code, and the file
  holds every secret of the profile. Now the person must hold the connections approver role (`approvers.connections`,
  else the W1 approvers), and the first click opens an export request that another approver approves in Settings →
  Profiles; the author then exports once, within an hour, to the same target. The solo owner approves their own with
  the explicit button; with the two-person rule off the author's own request is approved at once. Every export with
  secrets raises a high-urgency decision in Inbox → Needs you for the approvers (who, who approved, the connections,
  the file's sha256). An export without secrets is unchanged. **Needs a step from you:** scripts that run
  `dop profile export --encrypt` now get exit 3 and a note on the first run; run it again after the approval.
- **Only a person archives, rejects, edits or restores facts.** `POST /api/knowledge/facts/:id` with `retire`,
  `reject`, `edit` or `restore`, and the node archive routes, answer 403 to API tokens, MCP tokens, seats and agents,
  as the review questions do. dop's own parts (the knowledge worker, auto-discard, recheck, vacuum, the chat's fact
  cards, MCP `reject_fact` after the person's confirmation) change facts in process and are not affected.
- **The store's page shows only its own profile.** The page `#op/kurwadb/<profile>` listed every profile the browser
  was signed in to as a picker, and opened another profile's page from its address. It now shows only the profile it is
  opened in: no picker, another profile's name in the address opens this profile's page, and it never asks another
  profile's API. On a store cluster, `GET /api/store/metrics` no longer answers numbers that count the whole cluster,
  every profile's writes together: the engine's totals (records, vectors, write log, audit chain) and the cluster's
  full view (log and snapshot indexes, term, learners). The cluster stays as its health: replicas answering, leader,
  voters, each replica in step or behind, placement and connection. The endpoint takes no profile: its namespace is the
  profile of the request's address.
- **Removing a person removes their own sign-ins.** Settings → Access → People → Remove left the person's own Jira
  and Slack sign-ins (My sign-ins) in the store, and a new person added with the same name took them over. Now
  removal deletes them and revokes the Slack token at Slack (Atlassian has no revoke call: the row is deleted and the
  answer says so). Each sign-in is bound to the person's immutable id, not the name, so a new person of the same name
  inherits nothing; the sign-ins stored before are bound at the first start when they are younger than their person.
  An admin can also revoke a person's sign-in from People, without the token being shown.
- **A new invite link for a person who signs in already needs a second admin.** It gives a new seed, so the admin who
  opens the link could sign in as that person. With the two-person rule on it now waits for a second admin's
  approval in People; once made, every session and terminal of that person ends, and they are told (the audit, a
  Needs you item at their next sign-in, and a mail where the install sends mail). The link still shows the seed once.
- **Each profile has a key of its own.** The secrets and seals of a profile (its connections and the person's own
  sign-ins, the people's codes and the seal of their roles, every token file, the older people file) used keys made
  straight from the one store key. They now derive from a random key of that profile, kept wrapped under the store key
  in the profile's own store and bound to the profile's id. The store key and one profile's store no longer open
  another profile, and a connection, person or token copied from one profile into another no longer works there.
- The first start of this version with the store key gives every profile its key and encrypts and seals its data
  again, in one write per profile; a stop on the way is finished at the next start. `dop admin api key rotate` gives
  one profile a new key and touches only that profile.
- **Rollback:** a version before this one cannot read a profile once it has its key. Either restore the store taken
  before the update (the release train does this by itself when a rollout fails), or run
  `dop admin api key to-master --ws <profile>` for each profile with this version and roll back before it starts
  again (its next start gives the profiles their keys again).
- **Roles can no longer be raised by editing the store.** A person's roles and an API token's roles sat outside what
  the store key authenticates, so someone who could write the store (but had no key) could make anyone an approver.
  Both are now sealed with an HMAC under a key derived from the store key: a role changed outside dop fails closed (the
  token is refused; the person signs in with no roles, and Settings → Access → People says so until an admin sets
  them again). The first start of this version seals the people and tokens already there; nothing else changes in
  the rows, so an older version still reads them. **Needs a step from you:** after a rollback to an older version,
  a person or token whose roles were changed or added by that older version has no roles (or no token) again once
  you update: set those roles again in People, and make those tokens again (`dop admin api token add`, with
  `--store-key` or `DOP_STORE_KEY_FILE` so the new token is sealed).
- **A person can no longer be added by writing the store.** The older people file (`api-users.json`, what
  `dop admin api user add` writes) was taken in with its seed and roles as they were, so someone who could write the
  store, without the key, could add a person with a seed they know and any roles. Its entries are now sealed with the
  store key like the tokens: the first start of this version seals the people there, and after that an entry without
  a seal that holds is refused and audited (`people.legacy.refused`).
- **Every kind of token is sealed.** MCP, poller, machine and source tokens now carry the same seal as API tokens: one
  edited in the store stops working.
- **A token's name no longer counts as its role** for joining clusters, linking the team service, making MCP and
  source tokens and disconnecting someone else's Claude connector, as for connections since the last release. With
  no `approvers.connections` in the Policy its W1 approvers decide (before: anyone). API tokens made before with no
  roles get their name as their role once at the first start, so they keep working.
- **Needs a step from you:** once this version has started, `dop admin api user add`, `dop admin api token add`
  (and `add-mcp`, `add-poller`), `dop admin api machine add` and `dop source token` need the store key
  (`--store-key` or `DOP_STORE_KEY_FILE`, as `dop serve` has it). After a rollback to an older version, a person or
  token added by that version has no seal and is refused once you update again: add it again with the key.

## [1.9.0] - 2026-12-31

The dashboard loads in parts (faster reloads) and keeps everything in its own store, with the clusters of the DOP
Cluster Agent in it too (state schema 29); the chat goes full width; you can join a running task: write to the agent,
**Pause** and **Resume** it, and only a person stops it; quick answers on findings and a **Muted** list; Why tasks fail
filters by cause and closes one task or many; a knowledge worker scores new knowledge and discards stale drafts by
itself; Knowledge tiles of one size; Settings without boxes and a quiet animation behind them; the explainer sentences
moved to the Help; the Appearance sheet on a grid; replies sent to Jira and Slack as yourself (**My sign-ins**);
`claude-opus-5-6` is the default model everywhere, with a cap per call, and the cost guard books at least the list
price; the on-call escalation list suggests the people of the profile; the toolbox and db-runner images without
`sqlite3`; DOP Cluster Agent 0.1.2. **Some items need a step from you** (they are marked below): an install that kept
its data in SQLite starts empty in 1.9.0, SQLite tool servers are gone, `add-poller` needs `--groups`, sending as
yourself and Slack files need new scopes, and a joined cluster takes the agent 0.1.2 image by hand. Then, from 1.8.0,
`dop local update`.

The store engine is KurwaDB 0.2.0: the store module `node-v0.2.0` (pinned by SHA-256 in `hack/store-module.json`) in the
core image and the full packages; the store cluster (`DOP_STORE=kurwa`) is tested against kurwadb `27e9efe`.

- **Connections is calmer.** One way in to adding a system: the **Add** tab (the **+ Add a system** button in the
  title row and the link under the list are gone; an empty Connected links to Add). The Connected tab looks like the
  Inbox's tabs: its count of systems, and beside it a small amber count of those that need a look (the words in its
  tooltip) instead of a big pill. Under the tabs there is one line instead of three: the filters with how many systems
  each shows on the left (the readers flowing and the repositories in their tooltips), the view switch **By system |
  Every sign-in** (with the number of sign-ins) and **Pollers →** on the right. The long explanation under the list
  moved to the Help. Every address stays as it was.
- **Knowledge → To review: the buttons come right after the chart.** On the List the "Knowledge after tasks (N)"
  block stood between the week's chart and the items you accept or reject; it now comes under them, folded when it
  holds more than two tasks (its count and what waits stay in its title). Details is as before.

- **An answered question leaves Needs you at once; knowledge left to check is one line, not rows.** A done or failed
  task whose only open thing was what it taught dop stayed in Inbox → Needs you as a row ("Knowledge · MCP-22 · Failed
  · only knowledge left: 4 items to check"), counted like a question, until a person checked every item; nothing timed
  it out. Now knowledge alone is never a row of Needs you and never counted: those tasks and what has no task are one
  line under the list ("5 finished tasks left 11 items to check · 75 more not from a task → Knowledge review"), which
  opens To review with just those tasks (`#knowledge/review?tasks=…`, **Show all N**). Each task's group there has
  **Accept all from this task (N)** next to **Accept N** recommended and Yes / Drop per item; a person only, as before.
  A task that also has an approval or a question keeps its knowledge on that card. Nothing expires on its own.
  `POST /api/knowledge/quick/accept-all` takes an optional `answer` per item (the person's own pick).
- **Buttons have room around them.** One spacing rule for every group of buttons, chips and button-like links: 6 px
  between two on a line, 8 px between the lines of a group that wraps and under a page head's buttons. The page heads
  (+ Add, Export / Import) no longer touch the tabs under them, the Connected filters no longer touch each other or the
  list, and the chips of Knowledge, Tasks, Failures, Review, the map's zoom buttons, form errors under + Add and pickers
  inside a line of text have their gap. A browser test walks the main pages in Haze and Dusk at 1440 and 390 px and
  fails when a button touches the block under it or the button beside it. Connected's filter **Brings work in** is now
  **Tickets & alerts** (its address `?f=reads` is unchanged).
- **A profile can be renamed with the embedded store.** The same way as before: the new name in the Workspace, the old
  one in `spec.aliases`, start core again. Everything that names the profile moves, with stored connections and the
  sign-in codes of people encrypted again under the new name; a copy of the store from before is kept. On the store
  cluster a rename is still refused. Docs: laptop.md, The store.
- **Jobs are called Tasks in the dashboard.** The Inbox tab is **Tasks** now, at `#inbox/tasks` (a task's session
  `#inbox/tasks/<id>`, its Context `#inbox/tasks/<id>/context`); every old `#inbox/jobs…` address, a bookmark or a link
  in a message, lands on the same place with its query kept. The words follow: the task page's crumb (Inbox › Tasks ›
  key), **Task chat**, the Tasks tile and its counts, **Running tasks**, the empty states, the Help, and the agent
  page's **Tasks** block (its playbooks, **+ New task**, **Route to task…**). `#tasks` and `#tasks/failures` were
  already this same list (its filter All, and its view Why tasks fail), so there is one thing called Tasks. API paths,
  config kinds, CLI commands and audit names stay as they were; the terminal UI keeps its words for now.
- **Fixed: the Inbox was slow to open, and small reads waited behind it.** On a live profile `GET /api/tasks` (490 KB)
  and `GET /api/inbox` took 0.6-1.9 s each, and the chat list waited behind them. The cause: for every task that had
  not ended (a stopped task above all) the reasons it is not moving were read from the audit one row at a time, up to
  80 rows a task, and on the store cluster each read is a round trip that holds the event loop: about 500 round trips
  per call. The task index of the audit now keeps the rows it has read (they never change) and reads the missing ones
  in one call (`auditAt`, no schema change); the failures, the Inbox's Blocked rows, a task waiting on a source, the
  questions dop asked and the auto-fixes read from it or from the kind cache instead of once per task; the index is
  read ahead in small steps as core starts. `GET /api/tasks?view=list` is the list without the versions each task
  pinned (`pins`, most of the answer); the Inbox, Jobs, the agents page and the TUI read it, the full form stays the
  default. At live size (77 tasks, measured on a three-replica store cluster) the Inbox went from 703 round trips and
  153 ms to none and 4 ms, the task list from 678 round trips, 140 ms and 331 KB to none, 14 ms and 63 KB, and the
  Inbox's reads together from 299 ms (the event loop held 318 ms) to 15 ms (18 ms). `packages/cli/scripts/inbox-bench.mjs`
  measures them; a test on the store cluster pins the round trips, the time, the size and the longest hold.

- **`dop admin config`, `dop connection`, `dop operators`, `dop findings` and `dop task new` work beside a core with the
  embedded store.** Core runs them on the profile it has open, so what they save is in force at once; before, a change
  was refused until core was stopped. The files of `config apply` and typed secrets are read at your terminal.
- **A new local dop keeps everything in the embedded store.** Tasks, audit, knowledge, resources, people and stored
  connections live in it and no SQLite file is opened: `dop local up`, with containers and with `--native`. **A local
  dop from before starts empty**: tasks, knowledge, settings, people and connections are not carried over. Its old
  files stay untouched, and `dop local up --store sqlite` goes on with them for now; SQLite is removed in a later
  release. The store module now comes with the full package (Linux and macOS, x64 and arm64) and the core image. Docs:
  laptop.md, The store.
- **That store is backed up every day by itself**: a checked copy of one moment, the newest seven kept, Health and the
  bell when it is late. `dop admin backup` and `restore` know the store too: before, its files were copied one by one
  while core wrote them. A backup now also says to keep a copy of the key of the stored connections elsewhere.
- **`dop admin api …`, `dop source token …` and `dop admin doctor` work beside a core with the embedded store** (core
  runs them); before, they were refused until core was stopped.
- **Connections has two tabs: Connected and Add.** Five views (All systems, All sign-ins, What dop reads,
  Repositories, Found on this machine) and a system's page in tabs become two tabs. **Connected** is one list, one row
  per system, problems first: its state, its sign-ins with their last check, what dop takes from it as tags (Tickets,
  Alerts, Findings, Docs, Knowledge base, Skills, Tools) and, for a code host, how many repositories it has. A row opens
  in place with all of the system: its sign-ins (Test, Rotate, Edit, Remove; a failing one shows its fix first), what
  dop takes from it (each reader with Run now and Turn off), its tools for agents, its repositories (roles, Edit,
  Remove, + Add repositories, a knowledge base's sync card with Read now), its check history and Advanced (YAML).
  Filters: Needs a look, Tickets & alerts, Code & repositories, Tools for agents. **Every sign-in (audit)** is All
  sign-ins with its Checks, and each token now shows its last check; **How each is read (pollers) →** keeps the
  Pollers page. **Add** (and **+ Add a system**) puts **Suggested from this machine** on top, then every system with
  **Find a system**; both open the same Connect form. A dop on a server no longer shows the scan block (the
  `dop discover --send` command, Copy, the scan.json drop zone): until a scan is sent it has nothing to suggest, and Add
  starts with the catalogue; `dop discover --send` and its API are unchanged. Every old address lands on its place with its query
  (`#connections/systems`, `/sign-ins[/…]`, `/reads[/…]`, `/repositories[?host=]`, `/found`, `/<system>[/<tab>]`,
  `#connect[/…]`). The actions, their API and the approvals are unchanged.
- **Fixed: a code change started from an old `master` while the repository works on `main`.** The base branch is now
  always the repository's default branch as Gitea or GitHub reports it, never a name core assumes: a checkout or a
  pull request that says `main` or `master` (or nothing) takes the default branch, also when an old branch of that name
  is still there, and the step's prompt names the default branch. Any other branch a plan names must exist: core checks
  it when the plan is made and again when the step runs, reads once more when it is not found (a branch pushed a moment
  ago, a default branch renamed), and otherwise stops with an error that names the default branch, instead of a
  checkout of the wrong tree. The learned-facts pull request no longer falls back to `main`.
- **The built-in investigate reads the repository it is about.** It failed five times because its agent could not read
  the issue or the code. When the ticket names a repository (`owner/name#n`, a `repo` input, or the task it follows
  up) and the agent signs in to its host, core checks the repository out read-only into `repo/` for the first step, at
  the default branch; the step also says to read files with the gitea or github file tool. `answer` does the same.
- **The store upgrades its own schema.** A dop whose record is the store (`DOP_STORE=kurwa`, `kurwa-embedded`) refused to
  start after an update with a new schema, and asked for a run through SQLite. Now it upgrades the record at its start;
  the embedded store is copied before. An older dop still refuses a newer record.
- **The "dop asked" card fills itself in too.** The questions dop asks the requester of a Clarifying task now get their
  answers drafted when the card shows, as the question card of a step does: the chat's model (at most $0.25 a draft and
  never more than one chat reply; before, the small model and $0.05 on a press), marked "suggested by dop · why: …"
  with the sources, **Use** / **Clear** per question and **Use all suggestions**; only empty fields are filled, the
  open ones stay empty and highlighted, and nothing is sent until you press Send. A draft is made once per round of
  questions and kept for redraws; **✦ Suggest answers** drafts again and is the way when your switch **Suggest answers
  in question cards** (or the Policy's `chat.suggestAnswers: false`) has it off.
- **Fixed: switching tabs was slow and jumped to the top of the page.** Every switch between the sub-tabs of Inbox →
  Findings (Proposals, Filed, Resolved alerts, Recipes and tags) drew the whole Inbox again: twelve reads, the Inbox's
  own lists first (about 1.7 s on a busy profile) and then every findings list (about 1.7 MB with 2,000 findings),
  whichever tab was picked. Now each sub-tab reads only its own list, the counts on the tabs come from the new
  `GET /api/findings/counts`, and a switch between tabs (the sub-tabs and the Inbox's own tabs) draws from what the
  page read a moment ago: a tab seen in the last 15 s reads nothing, an older copy is drawn at once and read again in
  the background. After any change (an action, a mute) everything is read anew. With 2,000 findings a switch back to
  a tab seen before reads 0 KB instead of 1.7 MB. A switch no longer scrolls to the top: on every tabbed page (the
  Inbox, Findings, Knowledge, Settings, Connections) the tab picked gets its own scroll of this session back, else the
  tab bar stays where it was on the screen (one scrolled off comes to the top, under the bar); going to another page
  starts at the top and forgets the tabs' scrolls. `packages/cli/scripts/findings-bench.mjs` measures the endpoints
  at 2,000 findings (ms, KB, store round trips); a test on the store cluster pins them at 2 round trips at most.
- **Fixed: Why tasks fail said only a category, and two of its links were dead ends.** The page now explains the
  reasons itself: **Top reasons** names each cause in plain words, how many tasks it failed (and blocks now), the one
  action that fixes it (Grant the tool, Allow it in Permissions, Raise the budget, Name the right branch, Check the
  workers then retry, **Investigate** as a button) and the newest tasks it hit with what they said and how they ended.
  A recipe or an agent in **Fail most** opens that one's failures with their reasons and its tasks
  (`#tasks/failures?recipe=<name>`, `GET /api/failures?playbook=<name>` or `?agent=<name>`), with a small "agent
  settings →" link beside it, instead of jumping to the agent's settings. The built-in **investigate** recipe (and
  answer and the ops runbooks) has no editor: its row opened "no Playbook "investigate" in workspace …"; it opens its
  failures now, its fix links go to the task, and the old address is a short page of its own.
- **Suggested answers right in the question card.** When a task's agent asks you something (Inbox → Needs you, the
  task page), dop now drafts an answer to each question by itself, with the chat's model and the task's context (the
  task, its step, its recent log, the knowledge, the Policy's limits), and puts it into the answer field, marked
  "suggested by dop · why: …" with its sources. **Use** and **Clear** per question and **Use all suggestions** on the
  card; one dop cannot tell stays empty with the reason; a yes/no question gets Yes or No and why, and follow-ups are
  drafted consistently. Nothing is sent by itself: only your **Send answers** sends, and an API token or an agent can
  no longer send answers to a task's questions. A draft is made once per card and kept for its redraws (never billed
  again), at most $0.25 and never more than one chat reply (`chat.usdPerReply`); **✦ Suggest answers** drafts again.
  Your switch **Suggest answers in question cards** (Settings → Access → Rules & approvals → Chat, on by default) and
  the Policy's `chat.suggestAnswers: false` for the whole profile. The audit says when a sent answer came from a
  suggestion (unchanged or edited); MCP `answer_question`'s summary shows the suggestion.
- **Datadog as an alerts source.** Datadog monitors in Alert, Warn or No Data now become alerts in Inbox → Findings,
  through the same path as Alertmanager alerts. That gives one finding per monitor and group, no duplicates,
  recovered monitors resolved and reopened when they trigger again, Create ticket and auto-filing (kind
  `source:datadog`), and Fleet points per host. Each finding links back to its monitor. There are two ways in:
  **polling** (`GET /api/v1/monitor`) with a new connection kind **Datadog** (site, API key, and an application key
  that needs only `monitors_read`; **Test** checks the key and then reads the monitors), which respects ETag,
  `X-RateLimit-*` and 429 and backs off after failures; or the **Webhooks integration** (`POST
  /api/sources/<name>/datadog` with the source's token as a custom `Authorization: Bearer` header, payload in
  docs/datadog.md, Triggered/Warn/No Data open and Recovered resolves). It is read-only: dop never mutes or edits a
  monitor. Datadog has a card under Monitoring in Connections → Add, and its row in Connected says it "reads alerts".
  The claude.ai Datadog connector in discover now links to Connections → Add → Datadog, and Propose all lists it as skipped
  with that action. `dop source token` and `dop server receiver` handle Datadog sources too.
- **Fixed: Run on a command card did nothing while the agent was still answering.** The agent may go on looking
  after it asks for a command, and a press of **Run** (or **Run on <host> (production)**) in that time was refused
  with "the agent is still answering" in a toast that went by in seconds: the card and its Needs you row stayed as if
  nobody had pressed it. The press counts now: the card says "approved by <you> · runs when the agent's answer is
  done", it leaves Needs you at once, and the command runs (decided again then) as soon as that answer ends. A
  rejection is taken at once as well. Any refusal of Run or Reject is shown on the card itself, on every copy of it
  (the chat and the Inbox row) and after redraws, until the next press goes through. A run that fails unexpectedly
  says "Not run" on its card instead of leaving it waiting. The chat no longer redraws under a pressed button (a
  redraw between press and release lost the click).
- **Connections → Add → Suggested from this machine: Propose all (N).** One button at the top of the found list proposes every
- **Knowledge bases from GitHub.** A GitHub repository can be a knowledge base now, as a Gitea one is: a `github`
  Intake lists it with the role `knowledge-base`, read with a fine-grained token or a GitHub App that needs only
  **Contents: read** (an App token is made for that one repository with `contents: read` and `metadata: read`, and a
  token that comes back with more is refused). The same sync as Gitea (placement, links, secret scan, internal files,
  stable chunk refs, change events): the branch head is looked at with an ETag (a 304 does not count against the
  rate limit), a moved branch is read through the compare API (renames and deletes included, also a rename with an
  edit), else the tree; a rate limit stops the reads of that sign-in until the time GitHub names. **Connect a
  repository** lists the repositories of every Gitea and GitHub sign-in, grouped by host with its icon; with no
  GitHub sign-in it links **Connect GitHub**. Sync cards show the host; **Edit** on a GitHub repository (Connections →
  Code & repositories) offers **Knowledge base**. The push webhook (`POST /api/hooks/knowledge/<name>`) may be
  signed: with `knowledge.webhookSecret` (a stored connection of kind **Webhook secret**) only a webhook with a
  matching `X-Hub-Signature-256` (GitHub) or `X-Gitea-Signature` (Gitea) is taken, anything else is 401.
- **Discover finds claude.ai connectors.** The MCP servers connected in claude.ai (Slack, Atlassian, Datadog…) that
  Claude Code shows as `claude.ai <name>` are in no config file, so discover missed them. dop on your machine and
  `dop discover` now ask `claude mcp list` as you (45 s limit, cached 10 minutes, in an empty untrusted folder so no
  stdio server starts; names, transports and hosts only, never a command line or a token). Each connector is a
  **claude.ai connector** item under Claude Code: its sign-in stays in claude.ai, dop cannot reuse it, and the action
  is dop's own connection (Slack → Connect Slack, Atlassian → Connect Jira; Datadog and others: "not supported yet").
  Propose all lists them as skipped with that action. Plugin MCP servers and servers of other scopes from the same
  list are found too, and the `.mcp.json` of the folder `dop discover` runs in. In the host helper container, the
  connector names come from `~/.claude.json`. `DOP_CLAUDE_MCP_LIST=off` turns the ask off.
- **Inbox → Findings has no summary tiles on top.** The four tiles (Open, Filed, Recurring themes, People's hours)
  told nothing the page below does not; the sub-tabs with their counts come first now, then By problem. The API is
  unchanged.
- **Settings → AI → Findings → tickets is simpler.** One line on top ("Turn findings into tickets an agent then works
  on.") and the switch with one status line of what is in force ("On · up to 5 a day · Medium and worse · to the
  owner's repo, else acme/ops"). Then the three things people change: **How serious**, **At most per day** and
  **From** (one chip per operator, and repeating ticket themes), with "Last 7 days: 15 tickets · now: 1 · Show them"
  right under them. Where the tickets go (by owner or one place, the default, the rules) and the label are folded
  under **Where tickets go**, closed on each visit. The saved rule, Save (a proposal where a second person is asked
  for) and the API are unchanged.
- **Knowledge → From git is simpler.** One line on top ("Your team's notes in git — a handbook, runbooks, a wiki —
  read into dop's knowledge"); Docs vs Knowledge base, front matter, folder rules and Needs a place are under a folded
  **How it works**. With no knowledge base yet the page has one action, **Connect a repository**: pick one of the
  repositories dop can already read, optionally a folder, **Save**. It goes through the same config save as
  Connections → Repositories → Edit (a proposal where the Policy wants a second person; the page then says it waits
  for approval). With knowledge bases: a small card for each (last read, files taken and flagged, **Read now**), then
  **Needs a place (N)** only when a file waits, then the files with the source filter.
- **The whole Jira ticket on its task page, and a Jira webhook.** A task from Jira shows **The ticket** (its
  description) and **Comments on the ticket** as written there, in Markdown: headings, lists, code with its language,
  tables, links, mentions; the pictures of the ticket in place, and **Files of the ticket** (pictures as thumbnails,
  other files as downloads). Core reads every comment page, not only the newest 50, and keeps a comment up to 64 KB
  (was 4,000 characters) with a *truncated* marker; one deleted in Jira leaves the page. Files are kept up to 10 MB each
  and 50 MB a task, in a cache beside the profile; a larger one is listed with the reason and the ticket's link. A Jira
  intake with `spec.webhookSecret` takes Jira's webhook at `POST /api/sources/<intake>/jira` (also through the
  receiver), signed with `X-Hub-Signature` (or the secret as a Bearer token for an Automation rule): a comment created,
  updated or deleted, or an issue updated, makes core read that ticket at once. Polling stays the fallback, every 15
  minutes while webhooks come. No change to the state's tables. Docs: jira.md.
- **Needs a step from you: dop keeps its data only in its own store; SQLite is gone.** Every install, also a checkout's `compose.yaml`, the
  Kubernetes manifests and `dop server serve` from source, now has its whole state in the embedded store (or on the store
  cluster with `DOP_STORE=kurwa`). What to know before the update:
  - **An install that kept its data in SQLite starts empty.** Nothing is moved. The old `state.db` and `config.db` stay
    where they are and are not read; a backup leaves them out and names them. To keep the old data, stay on 1.8.0.
  - `DOP_STORE` is unset or `kurwa-embedded` (embedded) or `kurwa` (the cluster). Any other value, such as
    `kurwa-dual`, is refused at the start.
  - Gone: `dop local up --store`, `dop admin migrate-store`, `dop admin store export-sqlite`, `verify-rows` and
    `cluster-seed`, and the store page's comparison with SQLite.
  - `dop admin audit verify|export` takes the profile's folder (`data/<profile>`); the old path of its `state.db` still
    names it. `dop admin restore` refuses a backup whose data is only in SQLite.
  - `compose.yaml` and `kubernetes/base` have a new volume for the daily backups (`backups`; the claim `dop-backups`).
  - Databases as tools of the agents (PostgreSQL, MySQL) are not touched by this.
- **A task's Slack thread works, and a task page has a Reply box.** The per-task Slack thread was built but never
  switched on: the outbox's Slack replies waited for ever with "Slack is not connected". Now a task gets a thread where
  someone first names it in Slack (or, with the Slack Intake's new `taskThreads: "#channel"`, its own card there);
  replies in that thread reach the task without its key, also after a restart (the binding is a `slack.thread` audit
  row, no new table); the outbox drafts Slack replies only for tasks that have a thread; **Approve**, **Reject**,
  **Stop task** in the thread and `stop` typed there act as the person (their Slack groups as roles), who alone sees
  the outcome. The Slack app needs **Interactivity** on. The task page's **Reply** box (Steps tab, under To send) writes
  a person's own message to the task's ticket (Jira, Gitea or Linear comment) or its Slack thread, in any state: a draft
  under To send with the person as author, sent by a person only (an API token, MCP or an agent gets 403), listed under
  Messages sent. `POST /api/tasks/<key>/reply`. Docs: settings.md (Reply on a task, A task's Slack thread), SPEC §7.1,
  §7.2.
- **One timeline per task.** A task's page (Steps tab, under the plan) tells what happened on it in one list, in
  time order, each item with its source (Jira, Slack, Gitea, Linear, GitHub, dop, a person): the ticket's creation and
  later changes, every comment with its edits and deletions, the Slack thread, files of the ticket and the thread,
  dop's plan and steps, approvals, questions and answers, changes of state, messages sent (by whom, or by dop itself,
  or dropped) and the findings that joined the task. The ticket's description stays on top. One line of chips filters
  by source and kind; **Oldest first** or **Newest first** is remembered in the browser; 50 items at a time with
  **Show earlier**; new items come in live. To send and the Reply box sit where the next message goes. A reply that
  Jira gives back is shown once. It replaces the lists Comments on the ticket, Files of the ticket, Said in Slack and
  Messages sent. API: `GET /api/tasks/<key>/timeline` (paged, filtered). No change to the state's tables.

### Added

- **Task agents read the other dop tasks of their profile.** A follow-up about MCP-8 or FIX-13 can now look it up: `get_task` gives the ticket, the steps and how each ended, why it blocked, failed, was stopped or closed, its comments and pull requests; `list_tasks` lists them by state or words. Read-only, the same profile only, secrets redacted as in the API, at most 40 reads a task, counted apart from the knowledge searches.
- **The chat full width.** The chat beside the Inbox and a task has a third state next to folded and docked: **Full
  width** (the arrows beside Hide, `f` with the focus in the chat, or Shift+C from any page) gives it the whole page under
  the header, as a place to work all day. The messages read in a centred column of 860 px, code blocks and tables may go
  wider and scroll inside, the input at the bottom grows with what you write (Enter sends, Shift+Enter a new line, a
  draft stays). Your conversations are on a rail to the left with a search over their titles and what they are about;
  the rail folds to icons. What the conversation is about (a task, a finding, a knowledge node, a free question) is a
  chip in its header with a link back. Esc or the same button returns it to the column. This browser remembers the
  choice, and the address `#chat` (or `?chat=full`) opens the chat full width, as a bookmark or a start page. On a phone
  the chat is a full-screen sheet as before.
- **The task chat knows what the team knows.** A task's chat is given the facts and docs of the task's service, the teams above it and its dependencies (as a step of that task is), any other chat the company's facts; both may `search_knowledge` and `read_doc` and cite `[F12]` / `[D7]`. Drafted answers (`answer_task_question`) and Suggest answers use the same knowledge. The knowledge counts toward the reply's cost limit, which is unchanged.
- **Live values only by a fresh read.** After each chat answer dop checks image and commit tags, disk and memory percentages, pod counts and pod statuses: one no read of this answer returned is read again by dop (the same earlier read, no model call) or marked *(as of <time>, not re-read)* beside it.
- **What the knowledge was used for.** Each agent step and chat answer records the cited facts and docs that were really given or found (`knowledge.used`); those cited by tasks that ended Done rank a little higher in the next searches (bounded).
- **Every component answers the contract of SPEC §5.22.7.** The core, the three poller groups, the receiver, the workers,
  the remote pool, the DOP Cluster Agent and the store are registered with an answer for each row of the contract
  (identity, reads, writes, fail safe, scaling, limits, health, stop) and where it lives in the code. A contract test
  fails when a component skips a row, when its evidence is not in the code, or when the internal API gets a route or a
  token role that no registered component declares.
- **Health shows the components.** `GET /api/health` has `components` (one line each: live, silent, inline, off,
  waiting) with the heartbeats of the poller pods and of each receiver replica, and `killSwitch`.
- **Why tasks fail: the causes filter the list.** Click a cause (Missing tool, Missing context…) to see only its failures, several for either, again to clear it; **Open only** hides the resolved and older ones. The address keeps the filter (`?cause=tool&open=1`), so a reload or a link shows the same. A line under the chips says whether the counts are all failures of the period or the open ones. Select all and the bulk Close / Dismiss then act on what is shown ("Select all 10 Missing tool").
- **Quick answers on every finding: Not current, Expected, Not needed.** Next to Mute, Ticket and Fix, on each finding
  card and list row and in the bulk bar, with a toast with **Undo** and an audit row with who and why. **Not current**
  resolves it now; the same condition reported again reopens it as the same finding. **Expected** mutes exactly that
  finding for good with a short reason (required, shown on hover). **Not needed** stops its source raising it: its rule
  (alert name, Ward check, FinOps saving kind) on that target, or **Everywhere**, one mute that holds new findings too;
  for a URL probe it says the fix is to remove the probe in the monitoring configuration, with the file when the
  knowledge names it, and offers **Create ticket**. Several at once: the same three in the bulk bar, with the count to
  confirm and one Undo. Every mute is listed under the new **Inbox → Findings → Muted** tab with who, why and
  **Unmute**. Only a person signed in: API and MCP tokens and agents get 403 (`POST /api/findings/quick`,
  `/api/findings/quick/undo`). Docs: SPEC §5.11.6, Help → Inbox.
- **Suggest on findings.** A small button per finding and in the bulk bar marks which quick answer fits, with one line
  of why: by code from the live state (resolved, not reported for 48 h) and the knowledge's facts (decommissioned,
  expected), at $0, else one capped model call ($0.10 a finding, 10 a press, 30 in ten minutes a person).
  It never applies anything (`POST /api/findings/suggest`).
- **Auto-discard of learned drafts.** A learned fact that waits under To review is dropped by itself when it repeats
  an accepted fact on the same node, a live read contradicts it (the code host, the running build, a setting), its
  score is under the low-score line (default 20) and dop's review says drop too, or it is a one-off event or talk
  about the team's own development (a pull request merged, an item marked done, tests run once). English and Russian
  patterns decide first; the model is asked only about the rest, within a small daily budget. Each one is under
  **To review → Discarded automatically** with its reason, the fact it repeats, and **Bring back** for 7 days. What a
  person wrote, an agent's proposal, an import and a fact a person decides are never dropped. On by default; the
  switch and the low-score line are in Settings → Knowledge, beside the score line.
- **Second-opinion disagreements settled by themselves.** When the arbiter took a side and a fresh live read says
  the same, dop keeps the decision or applies the correction, and lists it beside the discarded drafts with Undo.
  Everything else still waits for a person.
- **The knowledge worker scores new knowledge items.** Every proposed fact gets a score from 0 to 100, shown with its
  grounds under To review (Details). The score weighs who said it (a person, a repository document it quotes, an
  agent, the learn step), confirmation only from independent sources (a task, its retries and the chat that made it
  count once), conflicts with accepted knowledge, its use in other tasks that ended Done, and read-only looks at the code host: the pull request is merged or
  open as the text says, the commit, tag or file is there, and a "not deployed" merge is not in the running build yet.
  A claim about a setting is compared with what dop runs. The model's own confidence counts for little, and text
  similarity is never used as confidence. It runs inside dop by default (`DOP_KNOWLEDGE_WORKER=inline`), or in a
  process of its own (`dop server knowledge-worker`, `compose.knowledge-worker.yaml`, `kubernetes/knowledge-worker/`)
  with its own token (`api token add-poller <name> --knowledge`). Its heartbeat shows in Health and `dop doctor`. It
  is capped at 300 scores a day and stops with the kill switch or its own switch in Settings → Knowledge.
- **Facts by dop's score.** A new scope of the standing policy (Settings → Knowledge, off by default) adds a fact
  scored at or above the line (default 50), with Undo for 7 days. A fact that grants a right, sets an approval or
  budget rule, is always-on, sits on a company, department or team, or corrects another fact always waits for a
  person, whatever its score. Code decides this from the fact (English and Russian), never the model.
- **Check all N** under To review looks again at every waiting fact and adds what passes as your answer, with one
  Undo. Only the rest is left for you.
- **Added automatically this week** (it was "Accepted by dop this week") says who added each fact (your standing
  policy with its score, the auto mode, or the AI) and marks it "not yet seen". **Seen and fine (N)** clears the mark
  for all of them at once, and each item keeps its own Undo.
- **The Pollers page lists the receiver replicas.** Connections → What dop reads → Pollers shows *Receiver replicas*
  below the poller pods: each replica of `dop server receiver` with its version, last heartbeat and live or silent,
  from the receiver line of `GET /api/health`.
- **Send as yourself: My sign-ins.** What a person sends from dop (their reply in the Reply box, Send on one of dop's
  drafts) now goes out under their own name in Jira and Slack once they connect their own sign-in in **Connections →
  My sign-ins** (also in the person's menu): Jira Cloud through OAuth 2.0 (3LO, scopes `write:jira-work`,
  `read:jira-user`, `offline_access`), Slack through the workspace's Slack app with user scopes `chat:write` and
  `users:read`. Each card says before Send **as you** or **as dop** (with *Connect your Jira/Slack to send as you*);
  the timeline says *sent by ann as Ann Smith* or *as dop*. Without a sign-in a message goes as dop and says so;
  messages dop sends by itself always come from dop. An expired or revoked token is one error on the card with
  **Reconnect** and **Send as dop instead**: nothing goes out until the person chooses. Tokens are stored encrypted in
  the profile's connections store (no schema change), refreshed by themselves, never shown, out of every connections
  list, test and Credential, and only a person's own session uses them (403 for API tokens, MCP and agents); Remove
  revokes the Slack token at Slack. A comment posted with a person's token is still known as dop's own (its property
  and its kept id), so it is never heard back as their new input. API `/api/me/signins`, `/signin-callback/<service>`,
  `POST /api/outbox/<id>/send {as: me | dop}`. Docs: settings.md (Send as yourself), jira.md, SPEC §7.2.4.
- **Needs a step from you:** to let people send as themselves, store the two sign-in apps once (Connections → Add):
  (1) Jira: in the Atlassian developer console create an OAuth 2.0 integration; Permissions → Jira API: add
  `write:jira-work` and `read:jira-user`; Authorization → OAuth 2.0 (3LO) callback URL
  `<your dashboard address>/signin-callback/jira`; copy its Client ID and Secret into a *Jira sign-in app (OAuth 2.0)*
  connection. (2) Slack: in the Slack app dop's bot uses, OAuth & Permissions → User Token Scopes: add `chat:write` and
  `users:read`; Redirect URLs: add `<your dashboard address>/signin-callback/slack`; reinstall the app if Slack asks; copy
  Basic Information → Client ID and Client Secret into a *Slack sign-in app (user tokens)* connection. Set
  `DOP_OAUTH_ISSUER` to the public dashboard address if it is not set, so the callback addresses stay the same. Then
  each person presses **Connect my Jira** / **Connect my Slack** in My sign-ins.
- **Write to the agent while it works.** Under a running task's session screen, **Write to the agent…** sends the
  step's agent a message (`POST /api/tasks/<key>/message`, a person only). The agent reads it between two of its turns
  (Claude through the Agent SDK's PostToolBatch hook, an own model with its next request), framed as a person's
  guidance that cannot widen the step; one it did not read before the step ended goes with the next model call. The
  screen shows "You → agent: …" and then "delivered at <time>"; both are kept in the audit (`step.message`,
  `step.message.delivered`), redacted.
- **Pause and Resume a running task.** **Pause** on the task page and under its session screen (a person only) makes
  the agent end its turn at its next tool call; the step then waits on a watch of kind `pause`, with no tokens and its
  work kept, and a step not started yet waits before it starts. **Resume** goes on where it stopped: Claude resumes
  its session, another model gets the step again with a recap of its last tool calls. The page shows "Paused by <who>
  at <time>"; a paused task is under Needs you and never counts as stalled or failed. Audit rows `task.paused`,
  `task.resumed`; `POST /api/tasks/<key>/pause|resume`.
- **Files from a task's Slack thread.** A file posted in a task's Slack thread, in the message that started it, or in a message that names the task becomes a file of the task, like a ticket's attachments: the task page lists both under **Files**, with **Jira** or **Slack** beside each. Pictures show in place, other files are downloads; a snippet or text file shows its text (up to 16 KB). One cache and one limit for both (10 MB a file, 50 MB a task). A file deleted in Slack says so and its copy is removed; nothing is written down twice, also after a restart (the threads of open tasks are read again on connect). Each file is an audit row `slack.file`.
- **Needs a step from you:** to read Slack files, add the bot scope `files:read` to your Slack app (OAuth & Permissions) and reinstall it; optionally subscribe the bot to the `file_deleted` event. Without the scope each file is listed as "no access (needs files:read)" and read once the scope is there.
- **SPEC §5.22: the base components.** The system described as one core and the parts that attach to it: the core
  and its writer lease, the pollers, the receiver, the workers and the remote pool, the toolbox, the store (what the
  engine owns and what dop owns) and the operators dop reads, with the contract every component follows (identity and
  token, reads and writes, failing safe, scaling, budget, health, stopping it). The knowledge worker is described as
  planned, not built. Docs only.
- **Close a failed or blocked task, one or many at once.** A task that needs nothing more gets **Close…** on its page with a reason: obsolete, done another way, a duplicate of another task, or won't do. It leaves the counts, the lists and Why tasks fail; **Tasks → Closed** keeps it with who closed it and why, and **Undo**. A blocked task is stopped first. **Select** on Tasks and the boxes of Why tasks fail (with **Select all**, all of a theme, all of a cause) close several at once or dismiss their fixes, after one confirmation with the count. Only a person can do it, never an API token, MCP or an agent, and every task gets its own row in the history.
- **Close a work item yourself, at any status.** An item of our own development that has not ended (running, waiting
  for CI, waiting for you, blocked) now has **Mark done** and **Not needed** beside its status on its page and on its
  row in Inbox → Tasks (on hover; always shown on a phone). Not needed takes an optional one-line reason; the toast's
  **Undo** puts the item back as it was. Only a person signed in can do it (API and MCP tokens get 403); the history
  and the audit (`work.closed`, `work.reopened`) say who closed it and why. Agents still end their own items with
  `work_done`.

### Changed

- **A refused identity ends the DOP Cluster Agent.** dop now answers `403` with `code: refused` when an agent calls with
  a cluster id it does not know, or with an identity key that does not verify on hello (before: `401`, the same as a
  clock that is off). Agent 0.1.2 ends with exit 1 on that answer instead of retrying for ever; a clock off by more than
  5 minutes, a nonce twice or a forgotten session key are still `401` and retried with backoff. Older agents read the
  403 as any other error and keep retrying, as before.
- **Needs a step from you:** to get the new behaviour in a cluster that is already joined, set the agent image
  `registry.hypersurgery.dev/public/dop-cluster-agent:0.1.2`
  (`@sha256:7984f50d85b0752269a2109a98817219a0c70753a2019305ba012cf1e3bfdcf2`) in the agent's Deployment there, for
  example `kubectl -n dop-cluster-agent set image deployment/dop-cluster-agent agent=<image>` (or join the cluster again with
  `dop cluster add`).
- **Changelog entries are fragments.** A pull request adds `changelog.d/<short-name>.md` instead of editing
  `CHANGELOG.md`, so parallel pull requests no longer conflict on it; `hack/changelog-fold.mjs` folds the fragments
  into `Unreleased` (and, with `--release <version>`, cuts the version) at release time. `changelog.d/README.md` has
  the format; a test checks every fragment.
- **The core image builds faster after a change of the sources.** `images/core/Dockerfile` installs the packages from
  the manifests and the lockfile alone, in their own stages (the npm cache is a BuildKit cache mount), and fetches the
  store module in a stage of its own, cached until `hack/store-module.json` or `DOP_STORE_MODULE_URL` changes; only
  the TypeScript build runs again. The image holds the same files. It needs BuildKit (Docker 23+ or buildx);
  `hack/publish-images.sh` builds the core image with it, for the `ARCH` it is given.
- **DOP Cluster Agent 0.1.2 is published and is the default.** The image
  `registry.hypersurgery.dev/public/dop-cluster-agent:0.1.2` is on the public registry, signed with the dop key and
  with an SPDX SBOM attestation. `dop cluster add` and the join manifest now name it (before: 0.1.1);
  `DOP_CLUSTER_AGENT_IMAGE` still overrides it.
- **The clusters of the DOP Cluster Agent are in the store (state schema 29).** The registered clusters and the last
  inventory and events of each were files beside the profile (`clusters.json`, `clusters/<name>.json`), outside the
  store's backups, history and writer lease. They are now two tables of the profile's store; every change of a
  cluster (a code, the install, a session key, a removal) is one store write with its audit row. At its first start
  the writer takes the files in once, in one transaction (audit `cluster.imported`), and keeps them, renamed
  `clusters.json.imported-<date>` and `clusters.imported-<date>/`; a reader never does. Installed agents keep working
  with the image they have. An image from before refuses the newer schema and does not start: to go back, restore the
  store backup taken before the upgrade and rename the kept files back.
- **The receiver says it is there, and ends on a refused token.** `dop server receiver` sends a heartbeat every 15 s
  (`--pod`, default the pod's name) to the new `POST /api/internal/receiver/beat`; core shows each replica on Health.
  When core refuses the receiver's own token it no longer answers 502 for ever while looking ready: its readiness
  fails and the process ends with exit 1. An older core without the heartbeat is left alone.
- **The DOP Cluster Agent's install manifest lets nothing in.** A NetworkPolicy `dop-cluster-agent-no-ingress` (no
  ingress rule) comes with a new install; installed agents are unchanged.
- **dop doctor warns about a shared poller token.** With `DOP_POLLER_TOKEN_FILE` one token opens every group and the
  receiver; doctor and Health now say so and point to `DOP_POLLER_TOKENS_DIR`.
- **Connections → Every sign-in is one quiet list.** The long explanations are gone from the page (they are in Help →
  Connections): All shows every stored connection, token or key and keyless cloud account as one row, grouped by kind,
  problems first, with its system, kind, scope, last check (a dot and how long ago), when its value was set (amber
  after 90 days) and Check now, Rotate and Open on hover. The header sorts by name, state or the oldest value and stays
  in sight while scrolling; on a phone each row is a small card. The filters are one line with quiet counts, as on
  Connected, and each filter shows that kind alone with its whole table. The hint about your own CLI sign-ins (run
  `dop connect` in your terminal) shows only when dop cannot read them here and none is shared yet, and can be hidden.
- **Inbox and Tasks without explainer sentences.** Inbox → Findings no longer opens with a paragraph about the daily
  scan: **Scan now** stands alone, and where **Ticket** files (the profile's tracker) is the button's tooltip. The
  sentences above Recipes and tags, the Security group of Needs you, the Decided fold and the Tasks timeline are gone
  too. The explanations are in Help → Inbox.
- **No explainer sentences inside sections either.** The Budget card on Spend & budget shows today's spend and its
  Policy as chips; Devices & sessions says whose devices you see in a chip; the Permissions list names its Policy (a
  warning when it is not in force here); Allowed doc sites show their limits as chips; Every sign-in's groups and the
  cloud accounts lose their paragraphs. Knowledge → Learned shows its model, today's spend and the at-once line as
  chips at the top. The Add and template pages lose their lead lines (a purpose chip's tooltip says what it is for).
  The explanations are in Help.
- **Knowledge and Connections without explainer sentences.** Knowledge → Tree no longer opens with a paragraph about the
  tree: the context budget is a chip, **Budget N tokens**, that opens where it is set. The lead lines of To review
  (details), From git, Pollers and Connections → Add are gone too. The explanations are in Help → Knowledge and
  Help → Connections.
- **Settings pages without intro sentences.** No Settings page opens with a paragraph of explanation any more:
  Operators, Servers & clusters, Workers, Health & build, Hyperhands service, Spend & budget, Agents, Models,
  Knowledge settings, Findings → tickets, Profiles, Recently deleted, People, Rules & approvals and Tokens for dop.
  What a number said is a quiet count by the title (Operators, Workers, Recently deleted); a live state is a small chip
  in the head (**Two-person rule: off** in a warning tone, operators that are off); cross-links are small links in the
  head (Map on Knowledge, Agents, Permissions, Devices & sessions, Every sign-in). The explanations are in Help.
- **The Settings start without boxes, a quiet memory animation behind it.** The items of the Settings start are plain
  lines now (a name and what is in it, under each group's heading), no longer boxes. Behind the page a slow, faint
  animation about memory: **Graph** (facts drift, links form and fade, now and then a recall runs along a few; the
  default), **Recall** (a field of memory cells, a wave of light and a query lighting a short path) or **Settle** (new
  facts drift in and settle into a slow-turning lattice, now and then one fades). Your menu → **Appearance…** →
  **Animation** picks one or **Off**, kept in this browser. It runs only on the Settings start, at most 30 frames a
  second, stops in a hidden tab and shows one still frame with reduced motion; the text keeps at least 4.5:1 contrast
  over it in every theme.
- **A Findings problem page has no intro sentence.** The page of one problem (Inbox → Findings → a problem) opens with its title and numbers; what its actions do is in Help, under Inbox → Findings.
- **The Node poller and the receiver say their version.** `dop server poller` and `dop server receiver` send
  `node-<version>` in their heartbeat, as the Go pollers send `go-<version>`, so Health and the Pollers page show which
  build each pod and replica runs.
- **Knowledge numbers: one tile size on Overview and Tree.** The stats tiles of Knowledge → Overview and Knowledge →
  Tree are now the same row at the same fixed height on both pages: label, number, one line (long words end in an
  ellipsis, so no tile stretches the row). The number opens its view; a tile still turns for its chart and lists. When
  the row is wider than the page (a phone), it scrolls sideways.
- **Knowledge → Tree shows the Overview's numbers on top.** The same tiles as Knowledge → Overview (services and facts,
  learned, to review, recurring themes, gaps) sit in one low row above the tree; each number opens its view, and a tile
  still turns for its details. On a phone the row scrolls sideways.
- **The default model is now `claude-opus-5-6`.** Tasks, the chat and every background job (learning, second opinion,
  re-check, failure explanations, autofix, Slack sorting and replies, wording) use it unless a ModelConfig, a setting or
  a route names another; `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5` stay selectable, and the model
  pick lists put `claude-opus-5-6` first.
- **Background jobs cost more per call.** Their per-call and per-run caps were sized for a small model and now fit one
  `claude-opus-5-6` call: learning `usdPerItem` 0.02 → 0.1, failures `usdPerItem` 0.005 → 0.05, recheck
  `usdPerCheck` 0.02 → 0.35, autofix `usdPerFix` 0.05 → 0.15, and the run caps of second opinion, arbiter, wording,
  re-check, Fill all, Suggest answers, Slack sorting, chat-to-issue and the one-off check of learned drafts (0.02 → 0.05). **Daily budgets are unchanged**, so a day now
  holds fewer background calls; raise a `usdPerDay` in `spec.context` if a job stops early.
- **A poller token is for one part by default.** `dop admin api token add-poller <name>` now needs `--groups
  intakes|sources|checks` (or `--receiver --no-pollers` for the receiver); a token for every group is made only with
  `--all-groups`. Before, a token without `--groups` opened every group.
- **Needs a step from you:** a script that runs `add-poller <name>` without `--groups` now stops with exit 2: add
  `--groups <group>`, or `--all-groups` where one token for everything is meant (a laptop).
- **The shared poller token is warned about, with the way out.** `DOP_POLLER_TOKEN_FILE` keeps working (compose on a
  laptop), but `dop server serve` says at start that it opens every group, and `dop doctor` prints how to move to
  `DOP_POLLER_TOKENS_DIR` (one file per part). A token in `poller-tokens.json` that opens every group gets the exact
  `add-poller … --groups …` and `rm-poller` commands from doctor.
- **To send is one simple card per message: Send, Regenerate, Cancel.** Every prepared message (dop's drafts for a
  task's Slack thread and its Jira, Gitea or Linear comment, on the task page and in Needs you) shows where it goes and
  exactly the text that goes, rendered as it will look there (Slack mrkdwn for a thread), with three buttons. The text
  box, the language and source line, the versions list and the Discard confirmation are gone. **Regenerate** writes a
  new version with the task as it is now: its state and the newest comments, Slack thread messages and messages sent
  are in the prompt, with an optional **What to change**; the card says **Writing…** meanwhile; one capped call, the
  plain template under the kill switch or a spent budget; **Undo** brings the text before back. **Cancel** drops the
  draft and **Undo** puts it back (`POST /api/outbox/<id>/reopen`, audit `outbox.reopened`). A person's own reply has
  **Send**, **Edit**, **Cancel**: dop does not rewrite it (`/regenerate` of a `reply` answers 409). Slack asks in Needs
  you get the same card (**Send**, **Regenerate** with Undo, **Not ours**). Docs: settings.md (To send), SPEC §7.2.
- **Claude Agent SDK 0.3.358.** The bundled SDK now knows `claude-opus-5-6` and prices it ($4 in / $20 out per million tokens), so calls on it are booked at their real cost.
- **Stop is a person's.** `POST /api/tasks/<key>/stop` now answers 403 to API tokens, MCP tokens (`mcp:<name>`),
  Hyperhands and agents. A person still stops from the dashboard, a terminal they signed in, their own Claude connector
  (MCP `stop_task` after they say yes) and Slack (the Stop button, `stop` in the task's thread). The kill switch and a
  ticket closed in its tracker stop tasks as before. **Needs a step from you:** a script that stopped tasks with an API
  token must use a person's sign-in (`dop login`) or the kill switch.
- **The session shows triage, the plan and the report.** Each coordinator call is a line on the task's screen as it
  starts, then a summary of its answer (the playbook picked, the plan's steps and risks, the report's outcome) with
  what it cost; a failed call says why.
- **The dashboard loads in parts.** The page was one 2.1 MB file asked for whole on every load (about 640 KB
  compressed). It now loads as a shell (the menu, sign-in, the router and what every page shares) and each area's
  parts when its address first opens; a part is asked for ahead when the pointer is over a link to it and when the
  browser is idle. The server names every script and style sheet of the page with its content hash and serves those
  names as immutable, so the browser keeps them and asks again only for the page itself. Parts so far: Help, the
  terminal sign-in (#device), the operators' dashboards (#op/…), the resource editor (#config/…), Connections,
  Settings, the Inbox (asked for beside the sign-in check when the page opens on it), Knowledge, the task page, and
  the code areas share; the page itself is now a 1 KB frame, its script (shell.js), style sheet (app.css) and Help's
  text (help.json) files the browser keeps. Nothing on screen changes; a test checks that no part uses another part's
  code before it is loaded (`ui-parts.test.ts`).
- **The dashboard's code moves to TypeScript, one file at a time.** `packages/cli/ui-src/<name>.ts` is built by
  `tsc -b` into the script the page loads (`ui/<name>.js`); the first one is the night sky (`space.ts`). A test
  type-checks every file of the page: the TypeScript strictly, the JavaScript still to convert beside it (its errors
  counted). Nothing on screen changes.

### Removed

- **Dead code.** The old All tasks and Our development tab renderers, which nothing called any more.
- **The "Task scratchpads" line under the tree.** It only listed task keys; a task's scratchpad is on that task's page
  (Context, marked "its scratchpad").
- **Needs a step from you: an agent no longer queries SQLite files.** The ToolServer type `sqlite`, its template
  `tools-sqlite` and the field `spec.db.file` are gone, and `sqlite3` is in neither the toolbox nor the db-runner image.
  If you made such a server, delete it and its line in the agent's `tools` before the update: afterwards its type is not
  known and the settings show an error for it. PostgreSQL and MySQL servers do not change; a change of theirs that waits
  for approval can still be approved.

### Fixed

- **The Appearance sheet lines up.** Each setting's name sits in a fixed column, centred on its options, and the
  description starts under the options. Every row is one segmented control with cells of equal height and width. The
  ten themes are two even lines of five. A chosen option now changes only its colour and fill, so the other options no
  longer move. The Done button is centred on the title. On a phone the name sits above its options and nothing runs
  off the side. The theme switch in your menu also keeps its size when you pick a theme.
- **The folded chat's button sits in one clean spot.** Folded, the chat beside the Inbox and a task's page is now one
  square button with the same chat glyph as the menu, centred, docked to the page's right edge under the header's last
  control and level with the page's first row, at the same place on both pages and while the page scrolls (it sat lower
  on the Inbox than on a task, inset from the edge, with a sideways "Chat" label). Hover or keyboard focus shows "Show
  chat (c)" in a tip to its left; a question dop waits on is still a dot on its corner with "dop asked" under it. On
  narrower screens the floating "Chat" button keeps a standard inset from the corner plus the phone's safe area, and a
  task's page leaves room under its last line so the button never covers it.
- **Knowledge headers and scopes agree with the tools.** Triage and the plan are no longer told to use `search_knowledge` (they have no tools); a step's `search_knowledge` uses the same scopes as the knowledge it was given, so `where: dependencies` works when `memory.read` is unset.
- **The model cost warning no longer floods the log.** When the SDK books a call below list price, dop still books the list price, but now says so once per model per UTC day; the calls after that are counted and reported as one line when the day is over.
- **Model cost is never booked below list price.** dop books, for each model that answered a call, the SDK's figure or
  the list price of its tokens, whichever is higher, and logs a warning when the SDK's figure is below 0.9x list. A
  call is booked under the model that really answered it. Spend booked before this change is not rewritten.
- **A task you stopped no longer stays open in Why tasks fail.** A task that blocked on something else (a missing tool, a refused command) and was then stopped by a person counted as an open failure for good, because only a plain stop resolved it. Any stop by someone now resolves it: the row moves to **Resolved** and says "stopped by" who, and it leaves Needs you.
- **A recheck correction is filed on the task's own node** when the task is not a knowledge node. Before, it was
  attached to the company.
- **A code change that needs no change ends Done instead of Blocked.** When a step concluded that nothing needs to change (for example, the branch is already right), the pull request step still demanded a pull request and blocked the task with "no pull request was drafted". The agent now reports this as a flag of its step result (`noChange`, not read from its words): the steps that would write are skipped, nothing is verified because nothing was written, and the task ends Done with "no change needed". A ticket comment still goes.
- **On call: the escalation list suggests people again.** The schedule editor's "Who it pages" field offered nobody, because `GET /api/oncall` did not say who the people of the profile are. It now lists their names, as the People page shows them: an approver sees everyone, anyone else themselves.
- **Operators grouped by cluster: one tile per operator per cluster.** An operator source that reads two clusters (the one dop runs in and one more through its DOP Cluster Agent) showed the same tile, with the numbers of both clusters, under each cluster, so it looked like a duplicate. Each cluster now shows its own tile: that cluster's objects and controller, and where dop reads it from (in-cluster or DOP Cluster Agent). Two sources of one kind that read the same cluster are merged into one tile there that names both. Ungrouped and by kind a source stays one tile that names its clusters.
- **A retried step keeps the agent's edits.** When a task blocked, failed or was stopped, its worker went, and a retry started from a fresh checkout without the changes the agent had made, so it began again or opened an empty pull request. Core now keeps those changes before the worker goes (changed, new and deleted text files, never one that looks like it holds a secret) and puts them back into the new checkout of the same commit; the step is told which files came back.
- **A call is never booked at $0.** When the SDK reports no cost for a call that used tokens (for example a model newer than the SDK), dop works the cost out from the tokens, pricing unknown models like the dearest known one, so daily budgets and per-call caps still trip.
- **Stop works while a task is checking its result.** Stop during Verifying now aborts the check's model call, and the
  stopped task stays Failed: it no longer moved on to Blocked or Done after the stop.
- **A silent SKT machine is one finding, and a restart of dop is not the machines' silence.** After dop itself was down
  (a restart, the server it runs on off for a few minutes) the first read found every machine's last report minutes
  old and said "<machine> has sent no SKT report since <time>" for all of them, though they were reporting again a
  few seconds later. The finding was deleted when reports came back, so every new silence was a new finding and the
  auto-filing rule drafted a new ticket each time, with the time in its title. Now the silence counts from when dop
  was up to take reports; the finding is "<machine> sends no SKT reports" with the time of the last report as a
  figure; a report resolves it and the next silence reopens the same one, so it keeps one draft or ticket. An
  auto-filed draft whose finding is no longer open leaves Inbox → To send; one whose finding is gone is discarded.
- **Spend booked under list price can be corrected.** `POST /api/usage/correct` books again, append only, the model calls the SDK booked under 0.9x their list price before the cost guard: one `spend.correction` audit row per day and the difference in that day's spend counters, so the Spend page, the spend by day and the totals show it. A dry run is the default and a call is corrected once.
- **More slow spots of the dashboard on the store cluster.** After the Inbox (#475), a pass over every endpoint
  the dashboard reads, on a live-sized profile. Many pages read the audit one kind at a time (one round trip each on
  the cluster, each holding the event loop): a task's page 20-56 round trips, on call and the production bell 9-36,
  the chat 5-13, the knowledge pages 4-69; the pollers read each component's ring of runs by itself (34-46 round trips
  per `/api/pollers`, `/api/services` and `/api/repositories`); and every open dashboard tab cost 4 round trips a
  second with nobody clicking (the event stream asked the store twice a second whether a session or a work log had
  new lines). The writer now keeps the audit rows of each kind asked for and each component's ring of runs in memory
  (filled once, then appended as rows are committed; only while it holds its lease, never in a reader, dropped when a
  table changes by anything else or the record is read again), and knows its newest session and work log lines
  without asking. No schema change. Measured on a three-replica store cluster: those endpoints need 0 round trips once
  loaded (the chat 2-3), and an idle tab none. In the page: a page no longer waits for the production bell's read
  before its own reads (it draws with the copy of the last 30 s and reads it beside the page), and redraws that follow
  the audit are spaced out (the next one no sooner than 1.5 s after the last, or four times as long as that page took
  to draw, at most 10 s; events in between fold into one), so a busy profile no longer reads every list of the open
  page again with each audit row. The knowledge drafts (the batches of Accept all, the model's wordings; ~800 on a live
  profile) are parsed once while they stay the same in the record mode, not several times per request: with 800 drafts
  the Inbox, Accept all's preview and the knowledge desk take 2-4 ms (SQLite, which still parses them each time: 28-45 ms).
  The knowledge badge of the side menu, read on every page, asks `/api/knowledge/desk?count=1` (the number alone)
  instead of the whole To review list (70-350 KB). `packages/cli/scripts/ui-bench.mjs` measures every endpoint and every page;
  `record-pages.test.ts` pins the round trips of every endpoint the dashboard reads.

## [1.8.0] - 2026-12-29

Search in the Inbox; every task that is not moving says why (and a task with no progress is **Stalled**); the Inbox
stays live and a task its budget stopped has **Retry**; a smarter chat (a $2 cap per reply with **Continue**, budget
cards, facts with their time); one list to review knowledge, with an auto mode; knowledge bases read from git; facts
that say who said them, what they rest on and since when they are true; one Agent page and one Gitea connection with
levels; Connect a system on one page; Repositories in Connections, Devices & sessions in People, Fleet findings on
Findings; the chat folds away; the MCP tool `list_pods`; a faster Inbox; the full dop as a release package
(`install.sh --full`) for `dop local up --native` with no checkout and no build, and `--whole-home` with no typed
confirmation (the Policy's `spec.wholeHome.confirm` brings it back). Nothing needs a step from you: from 1.7.0,
`dop local update`.

- **`--whole-home` no longer waits for a typed confirmation.** `dop local up --native --whole-home` does not ask a
  person to type the user's name any more, and sandbox agents start at once, also when the set of sign-ins in that
  home changes. What agents get (GitHub account and scopes, AWS profiles, kube contexts, ssh keys with fingerprints)
  stays visible as information: an Inbox card with **Got it**, and the list with its last change in Settings →
  Health; a change is also a log line. The warnings (a home that looks like a person's, uid 1000/501, sudo, admin or
  wheel) are notes that block nothing. To get the old gate back, set `spec.wholeHome.confirm: true` in the Policy
  (default `false`): agents then wait for the typed confirmation, again after each change. See docs/laptop.md, A
  dedicated dop user.
- **Facts say what they rest on.** A fact can carry who said it, its grounds (a quote from an imported document or a
  source, another fact, a system's answer) and since when it is true. Code checks a quote word for word when it is
  given and again when the document changes; a fact whose grounds are gone is marked **in doubt**, on the node's page
  (filter In doubt: Still true, No longer true, Never true) and in what steps get, and stays found. `propose_fact`
  takes a document and its exact words. `GET /api/knowledge/doubts`, and `GET /api/knowledge/as-of?day=…&q=…` for what
  was held true on a day. Older facts read the same way without a migration. See SPEC §5.6.22.
- **One Gitea connection with levels.** A profile with a read-only Gitea tool server next to one with write tools is
  read as one server: the read-only server's agents are granted the other with the same tools, the writing
  credential lists what both read and each grant is narrowed to what it read before, so no agent gets a tool or a
  repository it did not have. A migration on load, nothing rewritten: old YAML still reads, a save writes the merged
  form. `dop.hypersurgery.dev/merge: "no"` on the read-only server keeps the pair; `GET /api/config/migrations` says
  what was merged and why something was left.
- **Retry for a task the budget stopped; the Inbox stays live.** A task the task or daily budget stopped between two
  steps (nothing failed) had no Retry at all: its card only said the budget was spent. Now it offers **Retry**: off
  while the budget is still spent, with the reason and a link to Settings → Finance → Spend; once the budget allows it
  again, Retry goes on from the step that was cut, with the same plan (`task.resume`). The Inbox no longer stops
  updating: a search typed in Jobs held every live redraw, and the event stream, given up by the browser after a 502
  during a deploy, was never opened again. The stream now has a heartbeat and is opened again when it closes or goes
  quiet, the Inbox is read every 5 s while it is down, a hidden tab waits and is drawn at once when shown again.

- **Agent page: where the tickets come from is part of Jobs.** The separate **Sources (N routed)** block of an
  agent's page is gone: it looked like **Connections** with the same number. Connections are the systems it may use;
  each job of **Jobs** now says where its tickets come from (**Gets tickets from:** the intakes and auto-filing whose
  labels are in its labels, each with **Unroute**), and a line under the jobs lists the **Unrouted sources** that reach
  none of its jobs, each with **Route to job…**. Routing is part of the page's draft and its one **Save** (with Undo),
  no longer a save of its own.
- **Why a task is not moving.** Every task that has not ended says why, from its own record: who it waits on (a
  person, dop itself, something outside, or nothing: it works), the reason in one sentence, since when, and the button
  that moves it on with who may press it. The task page and its job open with a banner ("Stopped: the daily model
  budget of $10 is spent · since 17:54 · **Raise the daily budget** · Retry", "Waiting: queued: 3 tasks run now …",
  "dop is working: step research …, last activity 2 min ago"); its Inbox row has the same in one line. A task that
  should be working with no progress for 15 minutes (Policy `spec.stalls.after`) is **Stalled**, with what it was last
  doing. A task that waits on a person for something no other row lists (a stall, a failed sign-in) is one row of
  Needs you; the first time a task waits on a person, or stalls, core writes one notice (`task.why.notice`) and, with
  `spec.stalls.notify.slack`, one Slack message, held through `notify.quiet`. `GET /api/tasks`, `GET /api/tasks/<key>`
  and MCP `get_task` carry `why`; `task_status` says "stopped because …, press …".
- **One Agent page.** An agent's page (Settings → AI → Agents → <agent>) now shows and changes the role's model, its
  connections and its jobs together, as a draft with one **Save**: the model is a pick with its route; each
  connection is one row with **Off · Read · Write · W1-ask** (R; R + W0; R + W0 + W1 tools of its server) and, for a
  Gitea or GitHub sign-in, the repositories it may read and open pull requests in; **Add a connection** picks from
  what is connected; the jobs (its playbooks) open to their title, the words and labels that pick them and each
  step's tier, and **+ New job** starts one from a template for this agent. One Save is one change set over the Agent,
  its Playbooks and credentials (`POST /api/agents/<name>/save`): in force at once when nothing gives more access or
  you may approve the agent's grants yourself (then **Undo** for 10 s), otherwise one proposal. The raw editors and
  the single-tools form are under **Advanced**.
- **Fleet findings live on the Findings tab; Devices & sessions is part of People; Findings before Jobs.** Inbox →
  Needs you no longer shows the Fleet findings block: its numbers (open, new today, hosts in clusters) head By problem
  on Inbox → Findings, which already lists the same problems, so none is shown twice; the Findings tab keeps its count.
  The Inbox tabs are Needs you · Findings · Jobs (the addresses are the same). Settings → Access → Devices & sessions
  is a section of **People** (`#settings/access/people?devices`): the terminals and browsers with **Revoke** and
  **Sign out my other browsers** as before, a person's **N sessions** link shows only theirs (`?devices=<name>`, with
  **All devices**). The old `#settings/access/devices` lands there with its query; Settings no longer lists the item,
  and its search words (devices, sessions, terminal, login) find People. Help, the person's menu and the terminal
  sign-in page link the new place.
- **Knowledge bases in the dashboard.** Connections → Repositories marks a repository **Knowledge base** (also a role
  under Edit) and shows a sync card per knowledge base: the last commit and when, files taken, chunks, skipped,
  flagged (a secret-looking string: kind and line, never the value), errors, links resolved and open, the relations
  links make between nodes, internal files (only their number for a person who may not read them), the push webhook's
  last ring, and **Read now**. Knowledge has a new tab **From git** (`#knowledge/kb`): a filter by source, **Needs a
  place** (each file nothing placed, with dop's suggestion: **Place there**, or pick a node and **Place**) and, for one
  source, its files with where each sits. `GET /api/knowledge/kb/files?source=`. Markdown around a placeholder
  (`` `password: <your-password>` ``) no longer makes a file look like it holds a secret.
- **The chat knows what it can do here, what things cost and how fresh its facts are.** Each answer's system
  prompt has a section generated from the tools the chat is given then and the profile's settings: its tools, the
  ones not offered now and why, what only a person presses (Approve, Send answer, Apply, Retry, Stop, Continue,
  settings) and how code ships (the Policy's new `chat.shipping`; default: pull request → CI and tests → merge → the
  release pipeline builds and deploys, never a build or test on a production host). It reads images, pod readiness,
  disk, task and pull-request state again before stating them; step results and earlier messages carry their time
  ("as of 14:02 UTC"). One reply may cost the Policy's new `chat.usdPerReply` (default **$2**, was the chat agent's
  0.5); a reply that reaches it shows what happened and **Continue (+$2)** instead of "Claude Code returned an error
  result: Reached maximum budget". Asked to raise a budget, the chat drafts a card — all tasks (the Policy's budgets
  or the reply cost, a normal Policy proposal) or this task only — with each value before → after; only the person's
  **Apply** changes it. A task its budget stopped has **Raise this task's budget by $N** (one task, at most $20 a
  time, audited `task.budget.raised`; `POST /api/tasks/<key>/budget`).
- **Knowledge review as one list.** Knowledge → To review is one list, and its number (tab, menu, tile) is exactly
  what it lists. Items are grouped by where they came from: one group per task (with **Accept N** and **Open task**),
  then the learn step, proposed facts, possible duplicates, the vacuum and the second opinion. Each item is one line
  with dop's answer preselected; **Accept all recommended (N)** takes them all with one Undo. The header has the auto
  mode switch and the learn step's confidence threshold, each choice with "≈ N a week to you" from the last 7 days (a
  change goes through the Policy and may wait for an approval). A chart shows the week per day: decided by dop, by a
  person, still waiting. **Accepted by dop this week** lists what went in by itself, each with Undo. Quick answers' one
  card a screen is gone; **Details** stays. Inbox → Needs you puts a task's knowledge on that task's card (approvals
  first); a task with only knowledge is one row, the rest one dashed row, each counted once. The task page has a
  **Knowledge** tab next to **Steps**: what the task taught dop with inline answers, what was accepted automatically,
  the facts it used (still true or changed) and where it lands. An item answered in one place is gone from all. New:
  `GET /api/knowledge/desk[?task=]`, `GET /api/knowledge/review/stats`, `POST /api/knowledge/quick/undo-auto`,
  `knowledgeDesk` in `/api/inbox`.
- **Search in the Inbox.** One field under the tabs of the Inbox (Needs you, Jobs, Findings, Jobs → Why tasks fail),
  "Search by number or word": a task's key (`OPS-4`, `acme/api#12`, `work-7`, or a bare `15`) or words. It filters the
  tab as you type, marks the words and says **N of M · Clear**; `/` goes to it and `Esc` clears it (Help → Keyboard
  shortcuts). A key that the tab does not show (another tab, ended, any state) offers **Open OPS-4**. The words are the
  address's `?q=`, so a reload, a link and Back keep them. Jobs and Findings use it in place of their own fields.
  `GET /api/tasks?q=` returns the matching tasks of the profile with `match: { in, text }` (the key; the title; the
  plan's steps; the questions asked on it; the signed-in person's own chat about it), `GET /api/work?q=` also finds an
  item by its number; both are plain case-insensitive substring tests (nothing typed becomes a pattern).
- **Claude can say how the pods are.** The MCP read tool `list_pods` (scope `health:read`) answers how many pods of dop's own cluster run, per namespace, and which are not ready; never logs, env or Secrets.
- **Findings: a tag's open findings in Recipes and tags.** A What link or a bar of Inbox → Findings → Recipes and
  tags now stays on that sub-tab (`#inbox/findings?view=recipes&tag=theme:…`) and shows the open findings of the tag
  right under the table, with select and bulk Mute / ticket; its row is marked and "Show all" clears the tag. The list
  (and, for an old Proposals `?tag=` link, its filter note) comes to the top of the window with the focus, once per
  address: Back, Forward and live redraws keep the scroll.
- **Knowledge bases: push webhook.** `POST /api/hooks/knowledge/<name>` (Gitea or GitHub push, no sign-in) makes dop
  look at a knowledge base at once instead of at the next poll. It is only a doorbell: dop compares the branch and the
  commit, then reads the repository itself with its read-only token (at most once in 30 s; bursts get 429; another
  repository's payload or an unknown name is 404). The Pollers page lists **Knowledge bases** with Run now; the card
  shows the last ring. Each read that changed files emits a change event (`KbSync.onChange`: files added, changed,
  removed, renamed, with stable chunk refs `kb:<name>/<path>#<hash>` before and after); a file's page lists each
  chunk's ref. See docs/knowledge-repos.md.
- **Knowledge bases in git.** A repository with the new role `knowledge-base` (a handbook, a wiki in git, an Obsidian
  vault, runbooks, ADRs) is read into the knowledge tree and kept current: one look at its branch every
  `knowledge.repoEvery` of the Policy (15 min), then only the files whose blob changed; deletes and renames are
  followed. Files go on nodes by their front matter (service, team, department, owner), by `knowledge.folders` rules,
  or wait in **Needs a place** with a suggestion until a person picks one. `[[wiki links]]` and relative links are
  kept and resolved. A file with a secret-looking string is not stored (flagged by kind and line); files labelled
  internal are left out of every search and read except for the Policy's `knowledge.internal` readers and agents.
  `GET /api/knowledge/kb`, `/api/knowledge/kb/file`, `POST /api/knowledge/kb/read`, `/api/knowledge/kb/place`; a
  task's context records the commit and content hash of each knowledge-base chunk it got. See
  docs/knowledge-repos.md.
- **Playbook steps sign in with their agent's connection.** A `checkout`, and a pull-request, repository or
  branch-protection `output`, no longer has to name a `credential`: left out, core uses the one Gitea (or GitHub)
  sign-in the playbook's agent holds, and the repository must be in what the agent may read there (a checkout) or
  write in (an output: the credential's `writeRepositories`, narrowed by the agent's grant). A repository outside it
  blocks the step at plan time with the place to add it, and the task's fix has **Add repo to connection**: one
  change through the normal save (the credential's list is saved like any credential change; a grant of the agent
  that narrows the server to some repositories takes it too, and that waits for Approve, or is in force at once for
  an approver as a tool switch). Steps that name their credential work as before.
- **Repositories is in Connections.** The list of every repository dop reads (its roles, owner, access and last
  read) moved from Settings → Infrastructure to **Connections → Repositories** (`#connections/repositories`), a view
  beside All sign-ins and What dop reads. Each row links to the connection that gives the access (**via gitea →**,
  its sign-in on the system's page); the Gitea, GitHub and Bitbucket pages of Connections show **Repositories (N)**,
  which opens the list narrowed to that system (`?host=gitea`, with **Show all**). The old address
  `#settings/infrastructure/repositories` lands on the new one with its query; Settings no longer lists the item, and
  its search still finds it by its words. `GET /api/repositories` rows carry `credential`. The page itself works as
  before.
- **Softer topic tags.** The topic chips of a chat (and the tag cloud) are pastel now: saturation 35% instead of 70%, a
  lighter chip with a subtle border, text 5.7:1 or more on its chip for every topic in both themes.
- **Connect a system: every system on one page, with its own mark.** GitHub, the GitHub App, GitLab, Bitbucket, Gitea,
  Plain Git, Jenkins, AWS, Azure, Google Cloud, Kubernetes, servers over SSH, Jira, Linear, Slack, Alertmanager,
  Prometheus, Loki, Grafana, a database, Claude and your own model server are equal cards under Code & CI, Clouds,
  Clusters & servers, Tickets & chat, Monitoring, Databases and AI models: no **Something else** step any more. Each
  card has a drawn monochrome mark, a line of what dop does with it and its state: **Connected · N** opens its place
  in Connections (**+ Another** adds a sign-in), **Needs a look**, **Not set up** opens its form. **Find a system** on
  top narrows the page (`postgres`, `k8s`, `vllm`…; Enter opens the one match). Two columns on a phone. The old
  `#connect/other` address opens this page; the forms keep their addresses.
- **Fixes from the analysis of why tasks failed.** A plan step and the check now read the ticket as it was filed (as
  data, at most 8 000 characters), not only its comments: a ticket kept in dop has no tracker the agent could read it
  from, so its steps lost the request after the plan. An approved W1 step that names the host and the exact command
  now runs it: the model runtime's gate had refused every ssh command that needs a person before `ssh_run` could
  check the step's approval, so an approved disk cleanup ran none of its commands (and the task-chat card for an
  unnamed command was never offered). The check after the steps gets `ssh_run` for read-only commands, so a runbook
  can measure again (`df -h`) instead of failing "not proven". An agent's "repo/ is missing" in a task that never
  checked a repository out is no longer read as a lost checkout, so autofix no longer retries it "with a fresh
  checkout".
- **The chat beside the page folds away.** The chat column of the Inbox and of a job's page has a **Hide chat**
  button at the top right of its header (and `c` from the keyboard, not while typing). Hidden, it is a slim rail on the
  right edge with the chat icon and the page takes the width; a click on the rail (or `c` again) opens it. While it is
  folded, a question dop waits on puts a dot and "dop asked" on the rail and a new answer a dot, so nothing waits
  unseen; the Inbox item says so too, as before. Asking for the chat on purpose (Job chat, Answer in the chat, Discuss)
  opens it. The choice is one for both pages, kept per person on the server (`chatFolded`, `GET/PUT /api/me/prefs`)
  and after a reload. Narrower screens keep their drawer and the phone its full-screen sheet; their **Chat** button
  carries the same dot. Help → Keyboard shortcuts lists `c`.
- **Why this playbook, on the task page.** Triage now says in one sentence why it picked the playbook (a new `why`
  in its answer, redacted, at most 200 characters, kept in the `triage` audit row). The task page shows
  **Playbook: code-change · agent developer — <why>** under the title, with a fold **Other playbooks offered (N)**: each
  other playbook with its agent and why it was not picked (another fitted better, a built-in fallback, or left out by
  the intake before the model was asked). While no step that changes anything has started, **Change playbook** in the
  fold plans the task again with another one; this now also works for a task that waits for an approval or is blocked
  after its plan, not only one that needs a playbook. `GET /api/tasks/<key>` has `triage: { playbook, agent, why,
  offered, leftOut, fallback?, change }`; MCP `get_task` gets `chose` and `triage`, `task_status` adds "dop chose X
  because …" when a reason was recorded. Tasks triaged before this release show "no reason was recorded".
- **Pollers: Run now.** Every poller that dop asks (an intake and its comments, a Source, a watch kind with a wait,
  a cloud account, the flow scan, the credential checks, the docs import) has a **Run now** button on its row of
  Connections → What dop reads → Pollers, on its page, and on its feed in the Sources tab. It says **Running…**, then
  what came of the look in place (read, new, or the error), and the row's last and next look follow. Core's loop wakes
  at once; a poller pod gets the request with its next heartbeat (within 15 s, `now` in its assignment), the Go pods
  too. `POST /api/pollers/<id>/run`: a person signed in, or a token when the Policy says so
  (`spec.pollers.tokensRunNow: true`); once in 30 s per poller (429 with Retry-After), refused under the kill switch,
  for one that is off, pushed (Slack, a pushed Alertmanager), a clock wait, or has nothing to read now, each with its
  reason; every request is audited (`pollers.run`).
- **Security folds; Select all in every group of findings.** The Security group of Inbox → Needs you is a fold like
  the others: folded from 4 findings on until you open it (your choice is kept), with the first one as its preview;
  **Review →** on its row opens it. Every group of findings with a bulk bar (Security, Inbox → Findings → Proposals,
  a problem's hosts, an operator page's recommendations) has **Select all (N)** on top (half-ticked when some are), so
  **Mute…**, **Mark seen** (Security) and **Ticket each** act on the whole group at once; Mute and Mark seen have one
  **Undo** for the whole batch (`/api/findings/act` takes `seen` and `unseen` for Ward findings).
- **Needs you: Approve above Answer, knowledge in one click.** Inbox → Needs you is sorted in four groups: what
  waits for an **Approve** (steps, settings changes, server commands, SQL, issues, profile changes, sign-ins, fixes dop
  drafted), then what waits for an **answer** (decisions, a task's questions, dop's clarifying questions), then the
  rest, the knowledge questions last; within a group production first, then urgency, then the oldest. The order is
  defined once in core (`needs-order.ts`, `/api/inbox` → `needOrder`) and the voice answer `whats_waiting` uses it too.
  The knowledge group shows its first 8 questions as rows with **Accept** and **Reject** (one click, Undo), and its
  header has **Accept all recommended (N)** (one click, Undo of the batch), **All suggestions…** (the old preview) and
  the switch **Auto-accept recommended**. "Recommended" is defined once (`recommendedWhy`, at least 80 % sure, an
  accept of a learned item, no possible duplicate, nothing a person wrote, no fact replaced, no second opinion against
  it) and each recommended row says why on hover. The auto mode is a field of the standing auto-apply policy
  (`recommended`, `perDay` cap 50 a day by default), a person's switch only; on, the recommended ones are accepted at
  once and listed under **Answered automatically** with Undo; the kill switch, the Policy's dry-run and the daily cap
  stop it. `/api/inbox` has `knowledgeNeeds`.
- **Tool switches are in force at once for an approver.** With the two-person rule off, an agent's Off / Read / Read +
  write switch (the agent's Tools, Connections → <system> → Tools, Connect a system's tools step) no longer makes a
  proposal you then approve yourself: when you may approve it, it is saved and approved in one step (audited as
  `config.saved` + `config.approved`, `direct: true`). The row says **Saved — Undo** for 10 s, Off asks once before it
  takes an agent's last tool of a system, and a proposal that still waits shows on its row with **Approve here** and
  **Withdraw**. A server without write commands says why Read + write is off and where the write commands are; an
  agent has one Gitea tool server, so switching on another one takes its place. `Policy.spec.approvals.toolGrants:
  propose` keeps proposals; with the two-person rule on, a token, MCP or a chat card nothing changes. Only these grants:
  credentials, the Policy and playbooks keep their approval. Messages and hints that named old menu places (Settings →
  Rules, Settings → Operators, Settings → Profiles, Sources → Discover, Fleet → Workers…) name the current ones.

- **The full dop without a checkout: `install.sh --full`.** `dop local up --native` needs the full dop (the single
  binary has no core), which so far meant a checkout and a build. Each release now has the full dop as a package per
  platform, `dop-full-<version>-<os>-<arch>.tar.gz` (Linux x64 and arm64, macOS arm64 and x64: the built packages and
  their production dependencies, no sources or tests), listed in `SHA256SUMS` and signed with it.
  `curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh -s -- --full` (or `DOP_FULL=1`) checks it like
  the binary (and the signature of `SHA256SUMS` with cosign, when cosign is here; the binary's install does that now
  too), unpacks it in `~/.local/share/dop/<version>` (`DOP_FULL_DIR`), points `~/.local/share/dop/current` at it and
  links `~/.local/bin/dop` to its launcher, which runs it with the Node of this machine (22.13 or newer, and says so
  when Node is missing or too old). Without `--full` nothing changes. `dop local update` of a full dop takes the new
  full package first, then updates the native core (or the images) with it, and turns back when that fails; `dop
  update` takes the new full package. The single binary's "needs the full dop" messages name `install.sh --full`.
  See docs/laptop.md §Native and docs/upgrade.md.

## [1.7.0] - 2026-12-29

- **A fresh install starts empty.** The image used to copy the example resources into `/op/agents`, so a new install
  (compose, `dop local up`, Kubernetes without your own folder) showed sample agents, tool servers (`kagent-prod-k8s`,
  `github-mcp`, …), playbooks and sources under Settings as if they were yours. Now the image's folder is the base
  install (`images/core/agents`): one profile, `main`, with the strictest rules (dry-run, every write approved by two
  people) and nothing else. Add agents and tools in Settings with **Add from template**, or mount your own folder. The
  examples stay in `examples/agents` (and read-only in the image at `/app/examples/agents`) as a catalogue to copy
  from; nothing loads them unless `--agents` points there. `compose.yaml` no longer mounts `./examples/agents`, and
  `compose.workers.yaml` defaults `DOP_WS` to `main`. The kagent example (`tools/kagent-cluster.yaml`) is gone; A2A
  tool servers still work as before. The built-in fallback playbooks (`answer`, `investigate`, `ops-*`) are part of dop,
  not resources, and are unchanged. **Needs a step from you** if your install ran on the image's example folder
  (profiles `acme`, `globex`, e.g. `dop local up`): before the upgrade, mount your own folder or point `--agents` at
  `/app/examples/agents`, see [docs/upgrade.md](docs/upgrade.md#the-image-starts-empty). Installs with their own
  folder at `/op/agents` need nothing.
- **From 1.6.0 or older: the installer once, then `dop local update`.** `dop local update` is new in this release,
  so a 1.6.0 binary does not have it. **Needs a step from you:** install the 1.7.0 binary once with the installer
  (`curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh`, it checks the binary against `SHA256SUMS`),
  then run `dop local update`: it brings dop on this machine (its images and compose files) to 1.7.0, with a backup
  first and a health check after. Later releases need only `dop local update`.
- **Menus: one connect flow, Pollers in What dop reads, Recently deleted in Workspace.** Connect a system is the only
  connect form: GitHub, GitLab, Bitbucket, Gitea, SSH, Jira, Linear, Slack and Alertmanager take a new token right in
  their step 1 (**A new sign-in**), and **Something else** (`#connect/other`) stores the sign-in of AWS, Azure, Google
  Cloud, a GitHub App, a database, Claude, an own model, Jenkins, Prometheus, Loki or Grafana. The old **Connect a
  service** form is gone; its addresses (`#connection/new…`) and every link to it land on Connect a system, with the
  provider picked. Settings → Infrastructure → Pollers is now the **Pollers** tab of Connections → What dop reads,
  whose rows also show the next look and today's errors; `#pollers` and the old Settings address land there.
  **Recently deleted** is an item of Settings → Workspace (no link at the foot of the Settings start any more;
  `#settings/deleted` lands there). Inbox → Findings says "Proposals" once: Scan now heads the Proposals tab, the open
  findings are **Every open finding** (folded at first, as before) and the tile is **Open**. Knowledge → Overview
  without a tree is one line, **No tree yet → start one in Tree**; the start templates are on the Tree tab.
- **Menus: each page in one place.** Settings → Access no longer lists Connections (it is in the top bar) and
  Settings → Workspace no longer lists Appearance (it is in your menu); the Settings search still finds both and leads
  there, and `#settings/access/connections` and `#settings/workspace/appearance` keep working. Settings → AI →
  Knowledge is now **Knowledge settings** (the top bar's Knowledge is the knowledge itself). People, Knowledge settings,
  Findings → tickets and Recently deleted lose the generic **+ Add** (it added nothing they are about). What dop reads
  loses its Cards · List · Checks switch: List and Checks are filters of All sign-ins, one chip away. Your menu says
  **Devices & sessions**, as the page does. A new test checks that every address the dashboard takes is in a menu, a
  link from one or an old address that lands on one, that no two menu items lead to the same page, and that every
  menu screen draws with its title, one add at most and nothing wider than the window at 1440 and 390 px.
- **Removed: Canvas.** The Canvas view (one map of the whole profile) and its switch (Profile / On / Off in
  Appearance) are gone; the Inbox is the start page for everyone. An old `#canvas` link opens the Inbox. `DOP_CANVAS`
  is no longer read, `/api/me` has no `ui` field, and `GET /api/usage/services` (the Canvas's Cost layer) is gone.
  Kept `canvas`, `canvasLayer` and `canvasCostDays` preferences are ignored, and an older page that still sends them
  is not refused. SPEC §11.4.
- **Connections: a system that needs no sign-in is connected; model keys are under Models.** An Alertmanager that
  pushes to dop's webhook, tools without a credential (Prometheus over curl) and the cluster by its service account
  read **connected, no sign-in needed** instead of *not set up*, and the page opens on Reads or Tools. A receiver's
  Reads row shows the webhook address to set in the Alertmanager and "last alert received 2 h ago"; with no push for
  longer than `staleAfter` the card needs a look: "nothing received for 3h or more … check the Alertmanager's webhook
  to …". A reader whose sign-in is missing is *not set up* with why; one without a credential that fails is failing.
  A sign-in only models use (the stored connection `claude`) is no system card: it is on Settings → AI → Models
  ("Model sign-in: claude — used by opus-plan, sonnet-exec") and in All sign-ins → **Used by models**, and
  `#connections/claude` lands on Models. A stored connection or model key nothing uses is in All sign-ins → **Unused**
  with Use it and Remove. `GET /api/connect/systems` answers `{ systems, models, unused }`.
- **Failures: what needs you in Needs you, the rest in Jobs → Why tasks fail.** The Inbox's Failures tab is gone
  (its purpose was unclear there). A failure that waits for a person is now an ordinary row of **Needs you**, counted
  on the menu, with the buttons on the row: "OPS-3: fix ready" (**Approve fix**, **Edit**, **Dismiss**), "FIX-2: same
  cause again" (**Re-run with fix**, **Investigate**, **Dismiss**), a failed task with a prepared fix (**Re-run with
  fix**, **Dismiss**) and one nothing fitted (**Investigate**, **Draft a playbook**). What dop fixed by itself folds
  under **Fixed automatically** with what it did. The analysis is a third view of Jobs, **Why tasks fail**
  (`#tasks/failures`): the causes over 7, 30 or 90 days, the playbooks and agents that fail most, **Fixed by dop**
  (what dop ran again, what its model calls cost, whether it helped: the re-run ended done; `GET
  /api/failures/log?days=`), then every task by cause with its fix card, older and resolved folded. `#inbox/failures`,
  `#inbox/failures/<key>` and `#settings/ai/models/failures` land there; the Models line, agent tiles, Estimates,
  `whats_waiting`, the chat's `fix_failure` and the task page link there. On Mondays the daily brief adds "Last week:
  N failures, M fixed by dop, top cause: … → Why tasks fail" (`spec.context.autofix.weekly`: another day, or `off`).
  SPEC §5.10.22.
- **An SRE on call agent, and schedules for any agent.** New → Agent has **SRE on call** (`agent-sre-oncall`, tags
  incident, kubernetes, read-only, on-call; search "sre", "on call", «дежурный»): read-only cluster tools and a
  Schedule section right in its form. Any agent may have `spec.schedule`: a time zone, weekly windows (a night ends
  the next morning; local time across clock changes), holiday calendars of 23 countries bundled offline plus days of
  your own, escalation in order through bell, Slack, e-mail or Telegram where set up, and the round. While on duty a
  code-only round every 15 min reads alerts, Health, failed tasks, backups and certificates: a serious signal opens or
  joins an incident task (the built-in runbooks and investigate, read first), critical pages at once and every 10 min
  until **Acknowledge**, then the next person; high after 30 min; the rest goes into the **night report** in
  `daily_brief`, and unacknowledged pages lead `whats_waiting`. Every fix still waits for a person at night, except
  **pre-approved night actions** in the Policy (`spec.nightActions`, empty by default; adding one is always a
  proposal), each audited and reported at once. The agent page has a **Schedule** tab (week grid to drag, holidays,
  escalation, **Test page now**, pages, night report, night actions), the tile an **On duty** badge, Health a line
  "SRE watch: on duty until 09:00", the chat answers «кто сегодня дежурит». `GET /api/oncall`,
  `GET`/`POST /api/agents/<name>/schedule`, `…/schedule/test`, `POST /api/oncall/pages/<id>/ack`,
  `POST /api/policy/night-actions`. SPEC §5.21, docs/settings.md.
- **Send the answers you know; dop decides the rest.** "Answer myself" (Suggest answers) put one numbered text with
  `[open: your answer]` lines into the answer box, and Send refused it with a toast until each placeholder was found
  and written or deleted. Now the "dop asked" card has one field per question: a suggested answer is marked
  "suggested" with its sources (F…, the task, a file), an open one stays empty and highlighted, and the button counts
  them: **Send 3 answers · 2 open**. Beside it: **Let dop decide the open ones** (the default: dop picks the safest
  choice and states its assumption on the task, under "dop assumed"; a step that changes anything still waits for
  approval) or **Ask again later** (dop goes on with what it has and asks them again with its next round). Nothing
  is blocked with a toast. The chat's answer card works the same, and MCP `answer_question` takes "1. … 3. …" with a
  number left out and `open: decide|later`. A step's question left open goes to its agent as such, never saved as a
  fact.
- **dop asks one thing once.** A task asked "Which repository holds the alert rule?" and, from its playbook's required
  input, "What is the repo?" too. Core now collapses near-duplicate questions before it asks (the one that says more
  stays), the triage is told to ask each thing once, and questions already stored are shown once.
- **Knowledge after a task.** A task that changed something (a W0/W1 step or command ran, a file was written, a pull
  request was opened, a config change was applied) may have made facts false. Now dop checks, once the task ends Done
  or Failed and again when its pull request is merged, the facts the task cited and the facts of what it touched (at
  most 40) against what it did, in one small model call: **still true** gets a stamp "checked <date>, by task OPS-7";
  **outdated** becomes a proposal that replaces the fact (the old one is retired when it is accepted, its history
  kept); **unsure** gets one read-only look (Kubernetes list/get/describe/events or the docs search, never a write) and
  a second small call; **new** facts are proposals. A read-only task is checked only when what it saw contradicts a
  fact it used. Knowledge → To review shows one card per task, "Knowledge after OPS-7: 2 outdated, 1 new, 5 verified",
  with **Accept all** and **Undo**; the task page has **Knowledge after this task** with **Check now**; the daily brief
  says it. The proposals follow the auto-apply policy like other learned facts. A fact neither changed nor found still
  true for 90 days is now **not checked for a while** (the filter of that name replaces "Stale (90 d+)"). Everything
  passes the redactor; the kill switch, the budgets and dry-run (the card says what it would do, nothing is written)
  stop it. `spec.context.recheck { on, model, usdPerCheck: 0.02, usdPerDay: 1, staleDays: 90 }`, stage **recheck** in
  Spend, `GET /api/knowledge/after`, `POST /api/knowledge/after/check`, `…/after/<run>/accept|undo`. SPEC §5.6.21,
  docs/settings.md.
- **Import your own Markdown into the knowledge.** Knowledge → Export / Import took only dop's own exports: a
  hand-written Markdown showed an empty plan "From ? into …, exported by ?, the file was edited after export", and a zip
  of plain files did nothing. Now any `.md`, `.markdown` or `.txt` file, or a zip of them (folders, one top folder,
  UTF-16 / Windows code pages, Windows line ends), plans as **Your own Markdown (not a dop export)**: folders become
  nodes (an existing one by its name, else a new one) or everything goes on one node; the cost of reading it is shown
  first; **Extract facts** reads it with the learn step's model inside its budget and a cap of $0.50 / 25 parts an
  import, and previews each fact as new, the same or a duplicate, with `file#heading` as its source. One batch: the
  facts to review, every file kept as a document on its node (searchable, in the node's Docs), new nodes; Undo takes
  it all back. Without a model or budget: **Store as documents only**. Secrets are masked everywhere. A file that
  yields nothing says why, and an export with nothing new says so with Import off. `dop knowledge import` takes them
  too (`--extract`, `--one --node`). docs/knowledge-export.md.
- **Connect a system: one form, one save.** Connecting GitHub, GitLab, Bitbucket, Gitea, Kubernetes, servers over SSH,
  AWS, Jira, Linear, Slack, Alertmanager or Prometheus took a Credential, a Source, a ToolServer and Agent grants in
  four editors. **Connect a system** (`#connect`, from Settings → AI → Connections, Sources → + Add, an agent's
  Tools, or the chat: "connect GitHub" / «подключи github») asks for the system, its sign-in (found on this machine
  by reference, a stored token, an app) and what dop does with it (read its tickets or alerts; its tools at Read or
  Read + write for the agents ticked), shows what one save makes, and saves it all together: when a part gives more
  access, the whole bundle is ONE proposal, approved or rejected as one. **Settings → AI → Connections** groups what
  exists into one card per sign-in (sign-in ✓/✗, reads, tools with the agents and their level; Edit, Test, Remove…
  that asks what and keeps a credential still used elsewhere; the raw editors under Advanced). **Tools** moved to
  Settings → AI (the old address leads there); each credential links to its card. `GET/POST /api/connect`,
  `GET /api/connect/cards`, `POST /api/connect/remove`. docs/settings.md.
- **dop as yourself, and your sign-ins as a locked file.** `dop local up --native` runs core and the dashboard as a
  process of your own user, with no core container: your gh, glab, git and netrc sign-ins are read straight from your
  home folder, so a rotated token is followed. Agents' commands still run only in toolbox containers of your own
  engine (rootless Podman first, else Docker; never on the machine itself; with no engine sandbox agents are off and
  Health says why). `status`, `logs`, `down`, `update` (back by itself to the copy of before) and `--install` (a
  systemd `--user` unit or a launchd agent) work for it; it needs the full dop. `--workspace-dir <path>[:rw]` puts
  folders of yours into the workers, read-only unless ticked; `--whole-home` gives a dedicated dop user's whole home
  to the workers, read-only, after a person confirms in the Inbox what agents get (sign-ins, profiles, contexts, ssh
  key fingerprints), again when it changes; startup files stay read-only. `dop connect --export <file>` writes the
  sign-ins you pick into a file encrypted with your password (scrypt, AES-256-GCM; only the count and the date are
  readable without it); `dop local up --creds-file <file>` mounts it read-only into core, which starts locked until a
  person signed in with a code enters the password in the Inbox (5 tries, then 15 minutes locked). The values stay in
  memory only: **Lock now**, an optional idle lock and a restart forget them. A sign-in that returns 401/403 or passes
  its end date asks to export again (`--update` keeps the ids). A plain `dop local up` prints the one way that suits
  the machine. docs/laptop.md, docs/cli-credentials.md.
- **An agent's tools are one click.** On an agent's page, "+ Connect" opened a form with a free-text target and tool
  names to type. Now **Tools and access** lists every tool server of the profile, and dop's built-in GitHub CLI and
  cluster reads while the profile has none, each as a row with one plain line of what it gives and a switch
  **Off · Read · Read + write**: Read is the server's R tools, Read + write adds its W0/W1 tools, which still wait for
  approval when they run. The switch is a normal Agent save (more access is a proposal: "Proposed — waits for
  approval" in the row), brings the worker's credential along, asks for a missing sign-in (**Use the gh sign-in on
  this machine**, **Add a token**), and has **Only these repositories** chips when the credential lists repositories
  (`spec.tools[].repositories`: core narrows the gitea tools and the GitHub App token to them). **Advanced** keeps the
  old form. The Agents tiles say `Tools: github-cli (read), …`. In a chat, "give ci-fixer GitHub access" /
  «дай агенту ci-fixer доступ к github» is a card whose **Apply** (the conversation's person only) makes the same
  change. `GET`/`POST /api/agents/<name>/tools`. docs/agents.md.
- **Credentials from your local CLIs, with consent, by reference.** At start on your machine dop asks gh, glab, git's
  credential helper (bitbucket.org and your checkouts' hosts) and `~/.netrc` who you are signed in as: metadata only,
  10 s limits, never a prompt, a keychain that said no is not asked again. One card in Inbox → Needs you and on
  Sources → Found on this machine: **Connect selected**, **Not now**, **Never for this one**; a later finding makes a
  new card, never a connection; only a person signed in with a code connects. A connected credential refers to the
  sign-in (`source: { cli: gh, host, account }`, `{ git-credential: host }`, `{ netrc: host }`) and is asked at use
  time, so a rotated token is followed; signed out shows "source gone" on the credential and in Credential checks.
  **Store a copy** is explicit, per credential. The form lists what the sign-in reaches (GET calls only); git is
  read-only until you tick the repositories it may push to (`writeRepositories`). dop under another user than you (a
  service account, rootless Podman): dop never reads another user's home folder, even as root, and says so on the
  card; `dop connect` in your own terminal shares your sign-ins by reference through your own `dop helper` (a unix
  socket in a shared folder, `dop local up --helper-socket`, each request audited; "helper offline" on Health), or as
  a stored copy that dop checks (401 → "sign-in no longer works: run dop connect again"). `dop discover --cli`.
  docs/cli-credentials.md, SPEC §5.19.6.
- **Update with one command: `dop local update`.** dop on your machine goes to the newest release in one step: what
  changes (the release notes of every version in between, what needs a step from you first), a question (`--yes` for
  scripts), then the release's `SHA256SUMS` with the new binary and `images.digests` checked against it (and their
  signatures with cosign when it is installed), the images pulled by digest, dop stopped and its data backed up, the
  new binary and compose files in place, a start and a health check (it answers, runs the new build, doctor passes if
  it did before). If the check fails it goes back by itself to the old binary, images and data: the backup is
  restored with the old version, since the new one migrated the data. `--check` only says what would change;
  `--version`, `--channel stable|edge`. `dop update` updates the binary alone. The dashboard shows one quiet line when
  a newer dop is out, with What's new and the command (the guide for Kubernetes): the server asks at most once a day,
  **Dismiss** hides it until the next version, your menu → Appearance → **New versions** turns it off,
  `DOP_UPDATE_CHECK=off` for the server, `DOP_AIR_GAPPED=1` never calls out. Releases now list `images.digests` and
  `CHANGELOG.md` in `SHA256SUMS` and sign it (`SHA256SUMS.sigstore.json`). `GET /api/release`. docs/upgrade.md.
- **Where the connections of a profile are.** Settings → Profiles said "Connections: 3 set" as plain text. Now the
  count is a link to that profile's **Settings → Access → Credentials → Stored by dop** (another profile opens at its
  own address), and each name "to enter again" opens its connection form (provider known from the copy) or the
  Credential that names it. Credentials has chips **All · Stored by dop (N) · Tokens & keys (N) · Keyless / cloud (N)**
  and a new first group, **Stored by dop**, whose "N set" matches the card. The settings search finds it by
  "connections", "connection" and "stored secrets".
- **No task dies on "no playbook fits"; no question fails a task.** A read-only question, a failed systemd unit and
  a disk alert all ended Failed or Blocked with "no playbook fits", and a disk alert whose question nobody answered was
  stopped as failed. Now triage has built-in fallback playbooks after the profile's own: `investigate` (read-only:
  diagnose, findings, the proposed fix), `answer` (read-only, cites its sources) and the ops runbooks `ops-disk-space`,
  `ops-unit-failed`, `ops-pod-crashloop` (read first; the fix is a W1 step a person approves). When the model picks
  none, code picks the fallback. Only when none can run the task goes to the new state **Needs a playbook** (not
  Failed), with a card: Investigate read-only, Pick a playbook, Draft a new playbook. Questions nobody answers get
  reminders at 1 h, 8 h, 24 h (ticket, Slack thread, the bell for production), optionally a second person, and after
  72 h the task pauses in the new state **Waiting**; an answer resumes it (`Policy.spec.questions`). Needs you shows the
  question's age and reminders. Inbox → Failures and "Why it failed" have **Investigate** for old failures: a
  read-first follow-up task, the old task stays as it ended. `POST /api/tasks/:key/investigate`, `POST
  /api/tasks/:key/playbook`. SPEC §7.3, §7.4.
- **Failures in the Inbox, fixed by dop where it is safe.** The Failures block left Settings → AI → Models for its
  own tab, **Inbox → Failures**: every failed or blocked task by cause, with the fix dop prepared and where it stands;
  the tab counts the open ones, the older and resolved ones fold. Models keeps one line; the old address lands on the
  tab. dop applies a safe fix itself, once per task and cause: a checkout of the wrong branch is planned again with the
  base ref the ticket names (rules, else one small model call), an infrastructure error gets one retry with a fresh
  checkout, a wrong plan is planned again with the verifier's notes; the same cause again stops and asks. A fix that
  grants rights or changes config (a missing tool, a refused command, a playbook) is drafted as an exact change and
  proposed as W1: **Approve fix** runs the task again, **Edit**, **Dismiss**. Failures from before get a draft and
  **Re-run with fix** (a failed task runs again as `<key>-r1`). The kill switch and dry-run stop every automatic fix;
  `spec.context.autofix` (`on`, `retry`, `usdPerDay` 3, `usdPerFix` 0.05). The task page's Why it failed card shows the
  fix; `GET /api/failures/inbox`, `POST /api/failures/<key>/fix`; `whats_waiting` and `daily_brief` count the open
  failures and fixes to approve; the chat's `fix_failure` ("fix MCP-8") shows the fix card.
- **Inbox: what is done folds away.** Needs you → **Answered questions** and **Answered automatically**, and Findings →
  **Proposals**, start folded: one row with a chevron and the newest item ("Raise the billing worker memory · 2h ago").
  A click, Enter or Space opens it; the choice is kept per section (with the other folds, per profile). A link to a
  proposal, a filter that narrows them, or an answer just sent on the page opens it for that address only. What waits
  for you (the rows of Needs you) never folds.
- **Why a task failed.** A failed task said only "failed" (a playbook that ran 13 times showed "1 +12 failed" and no
  reason). Now every task that fails or blocks gets its cause from its own record: missing tool, missing permission,
  missing context, wrong plan or model mistake, infrastructure error, budget or time limit, stopped by a person, or a
  dop bug, with a finer code, the evidence (steps, refused tool calls, audit rows) and a fix that links to the page where
  it is made. A task stopped after it blocked failed for why it blocked; the stop is said beside it. Rules first, no
  model; only when they are not sure, one short call of a small model writes the why and the fix (`spec.context.failures`,
  $0.05 a day at most by default). The task page shows **Why it failed** above the plan; Settings → AI → Models has a
  **Failures** block (per playbook and agent, the causes, the top fixes; "+N failed" of Estimates leads there); a
  failing agent's tile says "fails: mostly <cause>". `GET /api/failures`, `failure` on `GET /api/tasks/:key`; MCP
  `explain` and `task_status` and the chat's new `why_failed` answer "why did MCP-14 fail". Tasks that failed before
  are classified once at start, by the rules only.
- **Pick, suggest and pass the service of a task.** A task from the chat or MCP has no repository, project or labels,
  so no rule found its service and its steps got no service knowledge. The task page's **Service** line is now a picker
  (the Services by team, searchable, and **no service**); a pick says "set by <person> <when>" and is audited with how
  and the one before. When no rule matches, dop suggests one from the task's title, description and comments (names,
  `aliases`, repositories, rare words of the Services, and the knowledge index), with why ("mentions mcp, server, dop")
  and how sure, and **Use dop** / **Pick another**; it is never applied by itself. After a step ran, a change applies
  to the next steps. A task the chat creates carries its conversation's service (the page it was opened from, or the
  service the person named); MCP `open_task` and `create_issue` (with `take`) and the new `POST /api/tasks` take an
  optional `service`, checked against the Services and read back. A token or MCP never changes it afterwards, and the
  ticket's text never sets it. New in a Service: `aliases`.
- **Team memory and skills come from the team's repository.** A repository with the role Knowledge may hold
  `.dop/memory/*.md` (each top-level list item one fact, `## service:<name>` / `## org:<unit>` put items on that node),
  one with Skills `.dop/skills/*.md` (front matter `title`, `when`, then the instructions). The docs import reads them
  with the docs; a task gets its owners' memory like documentation and their skills in their own block, cited `[S<id>]`,
  under `spec.context.skillTokens` (default 1500). The Knowledge tree shows the files on their nodes with their origin.
  Learned facts about a team whose knowledge repository core may write become one pull request a day there
  (`.dop/memory/learned.md` on `dop/memory/<date>`), shown on the fact as "proposed in <repo>#<n>".
- **"Answer yourself": the chat drafts the answers a task waits for, you send them with one click.** When a task
  waits for an answer — it is Clarifying, or a plan step waits for its requester — and you tell the chat "answer
  yourself" («ответь сам»), it no longer says it has no tool and asks you to paste the text on the task page:
  `answer_task_question` drafts one answer per question as a card in the conversation, with the task, the questions,
  the answers (editable), **Send answer**, **Edit**, **Discard** and **Open in task**. Only your click sends it (signed
  in with a code, or your own terminal; never a token, MCP, an agent or a seat; words in the chat and text in tickets or
  logs never send it), through the same answer path as the task page; the chat then says when the step moved. The task
  page fills its answer box with the chat's newest draft for that question, marked "drafted by the chat — check before
  sending", shows the questions a waiting step asks under "Waiting for your answer", and its chat offers **✦ Draft
  answers**. MCP `answer_question` now answers a waiting step too (it was refused: "it asks nothing now"), with the read-
  back and the confirmation as before; `task_status`, `explain` and `whats_waiting` say when a step waits for an answer.
- **The budget has a form, and a shared resource opens from any address.** Settings → Finance → Spend & budget starts
  with a Budget card: the budget per day and per task of the Policy the profile follows, two fields and Save. A Policy
  change waits for approval, so the card then names the proposal that waits (with the way to the Inbox) and holds the
  fields until it is decided. The Settings search finds it by "budget", "limit" and "spend"; Rules & approvals shows the
  budget with a link to it. `#config/Workspace/<name>` used to say `no Workspace "<name>" in workspace <name>` because the
  Workspace is kept shared: a resource asked in the profile but kept shared now opens as the shared one, and its address
  says `/shared`.
- **Findings become tickets in the owner's repository.** Settings → AI → Findings → tickets has a new **Where**: **By
  owner (from the knowledge tree)** sends each finding to the Tickets repository of its service's owner, the nearest
  one up the tree, else to the default; rules (a kind of finding and/or words → a repository) come first. Each ticket
  it would file shows where it goes and why; the ticket and the audit carry the same line. In the Policy:
  `improve.autoFile.route: owner` and `rules`; a repository's `owner` in a Gitea intake's list is checked against the
  tree. Without `route` nothing changes.
- **One Gitea intake reads every repository of its server.** A Gitea intake can list its repositories
  (`repositories`, each with its own labels, credential, playbooks, environment or coordinator when it needs them)
  instead of one intake per repository; each is still read as an intake of its own, named by `as`, so tickets, Pollers
  rows, comments and the auto-filing rule keep working. Old one-repository intakes are read as before. New page
  **Settings → Infrastructure → Repositories**: every repository dop reads with its roles, owner, access and last
  read; add repositories ticked from the list the server's token sees, or remove one.
- **Findings → tickets moved to Settings → AI.** The old addresses lead there. Its *Where* now shows each repository
  (the intake and its `owner/name`); it showed only the intake's name for a Gitea intake. The auto-filing line on the
  findings page links to it.
- **The store cluster's backup is daily: its gate follows.** In record mode on the store cluster the newest backup is
  fresh up to 26 h, late (a warning in Health, on the store's card and in the bell) up to 50 h, and too old after
  that or when there is none (high in the bell; a writer does not start), instead of a warning after 2 h. Health and
  the store's card and page say "daily backup" and when the next one is expected. The thresholds are
  `DOP_STORE_BACKUP_WARN_HOURS` (26) and `DOP_STORE_BACKUP_BAD_HOURS` (50); `DOP_STORE_BACKUP_PERIOD_MS` (now a day)
  moves both when they are not set.
- **A store cluster that stalls no longer ends core.** In record mode one slow answer of the store cluster (every
  replica busy at once, as while each packs its snapshot) used to mark it away, and the next tick of an open page's
  event stream threw that out of its timer: core exited and, starting again into the same slow reads, went on
  restarting. Now the loop skips its turn, the event and session streams wait (1 s, growing to 30 s) and go on where
  they were, requests answer 500, and whatever slips out of a timer or a promise is logged (`store away: a background
  step skipped`) by the serving process's last guard instead of ending it. While away, a read asks the cluster again
  by itself (at most every 3 s, only while a replica answers), so a core that only reads comes back without a write.
  A call may now hold core 15 s by default (`DOP_STORE_CLUSTER_TIMEOUT_MS`, was 3 s), and one attempt may take all of
  it: the client no longer sends a slow read again every two seconds on top of the first.
- **Every list is the dashboard's own, none is the browser's.** The selects that had come back since the first
  dropdown (agents, routes, stats window, knowledge policy, repositories, environments, review, permissions, SSH jump
  host, intake, findings to tickets) are the page's dropdown again, and any select a view makes now becomes one by
  itself. Suggestions of a field (model, starter-fact blanks, map search, references) are a list under the field
  instead of the browser's datalist; the tool servers of a resource are chips with several values. The list opens with
  a short scale and fade (none with reduced motion), the chevron turns, hover, pressed and picked (✓) states, a search
  box over 8 options, groups, opens upwards near the bottom and is a sheet on a phone; inside a dialog it stays on top.
  Ticks, rounds, numbers, dates and colours are drawn by the page in Haze, Dusk and Day, the OAuth consent page too.
  WAI-ARIA combobox and listbox, arrows, Home/End, typeahead, Enter, Escape, Tab; text 4.5:1 or more in every state.
- **The chat asks for the right it misses, and you run commands from the chat.** Blocked by a missing right (sudo for
  one command on a server, a folder outside its paths, a read that asks every time), the Inbox chat no longer explains
  that it cannot: `request_access` drafts the exact minimal change as a card — each item with its reason, the diff of
  the ToolServer or Policy, the tier and an expiry (8 h by default) — with **Approve**, **Approve for this task only**
  and **Reject**. Only a click of the person signed in with a code applies it, through the normal W1 approval (the
  solo owner's own, anyone while the two-person rule is off, else a second person in the Inbox); tokens, MCP, agents
  and text the chat read never do. In force, the chat goes on and runs the blocked check again; expiry or the end of
  the task takes back exactly what was added. A command card shows its risk and estimate, says **Run**, and streams
  the output into the conversation. Switch: **The chat may ask me for rights** in Rules & approvals; `chat.access.on:
  false` in the Policy turns it off. Audited as `chat.access.*` and `chat.command.*`.
- **A redaction placeholder never reaches a file or a pull request.** The agent reads files redacted, so a code line
  that looks like a secret (`{ token: tok.value.trim() }`) reaches it as `[REDACTED:assignment]`; copied back, or
  taken by `stage_file`, which redacted the whole checkout file, the placeholder replaced the real line. Now
  `edit_file` and `write_file` refuse a text holding a placeholder the file does not have and say how to change a
  smaller passage; `stage_file` takes the checkout file as it is; `open_pull_request` (Gitea) and core's write (Gitea,
  GitHub) check every file against its text on base before anything is written, and refuse a placeholder or a new
  secret-looking text that base does not have. Lines base already has go as they are.
- **Six dashboard skins.** Settings → Appearance adds **Slate**, **Night**, **Neon**, **Forest** and **Plum** (over
  Dusk) and **Paper** (over Haze), set as `data-skin` on top of the base theme; the `theme` preference accepts the six
  ids. Map colours stay the base's; status colours change only where a skin would put them under 4.5:1 (Slate, Forest
  and Plum get a lighter grey for waiting, Plum a lighter red), checked by a test on every skin. Haze stays the default.
- **A retried step finds its checkout.** The worker goes when a task blocks, so the step a person retried started in an
  empty worker without `repo/` (while its prompt said the checkout was still there). Core now checks out again what
  earlier steps checked out, at the same commit, and tells the step that earlier changes there are gone; if that fails
  the step blocks with the reason.
- **Default branch, not a guess.** A checkout ref in words ("the default branch, not master") is the default branch, and
  `main` or `master` that the repository does not have falls back to its default branch instead of blocking the step.
  The code-change playbook's `ref` input now says it is a ref the ticket names, not the pull request's base.
- **A retry uses today's rules, not the stored plan's error.** A plan saved before that rule kept its checkout error, so
  retrying the step blocked again on the old reason. Before a step runs, core plans a checkout or output that carries an
  error again from the playbook (no model); a cleared error is audited as `step.planned.again`.
- **The record mode is shown as the record.** With `DOP_STORE=kurwa` (or `kurwa-embedded`) the store's card on
  Settings → Operators and its page no longer say Off: they show Healthy, Degraded (no recent backup, a replica away,
  reads only) or Down, the cluster's replicas, leader and lag, the writer lease, the newest backup and the tables
  (`GET /api/store/metrics` answers `mode: record`).
- **The bell warns on a stale store backup.** In the record mode on the store cluster, a newest backup older than two
  periods (2 h by default, the same gate as Health) is a warning in the bell; it clears once a fresh backup is reported.
- **Pollers counted honestly.** Health's pollers line counts the ones that never ran and the stale ones (the last good
  run older than three periods) apart from those that read fine, and says how many of them have nothing to read now
  (a watch with nothing waiting, ticket comments with no open ticket: the Pollers page shows the reason too).
- **Help → Where data lives** describes both layouts: SQLite (`state.db`, `config.db`) and the record mode.

## [1.6.0] - 2026-12-27

- **The chat creates when you ask.** "create it", "open a ticket in acme/infra", «создай задачу», "open a separate chat
  about X": the Inbox chat creates the issue (Gitea, Jira, Linear), the dop task or the new conversation at once, with a
  link and **Undo** (closes the issue, stops the task, archives the chat), instead of only offering a card. Core checks
  that the ask is the signed-in person's own latest message (a one-time-code sign-in, never a token, MCP or agent; never
  something the chat read), that the place is allowed (`Policy.chat.directCreate.targets`) and named, and the limit
  (5 per conversation); otherwise it is a card with one-click Create. Your switch **Chat creates issues when I ask** in
  Settings → Rules & approvals: on by default in a solo owner profile, off in a team. Audited `chat.direct.*`.
- **Discover from a dop on a server: `dop discover --send`.** A dop in a cluster or on a server cannot read your
  machine (it has no host helper there, and it should not). Sources → Found on this machine now says so in one line
  and offers one command with a Copy button, `dop discover --send <this dop>`: the scan runs on your machine (in dop's
  image, as before) and only its names go to that dop as the person signed in with `dop login`; or drop the JSON of
  `dop discover --json` on the page. The findings then show with the same Propose: proposals of the usual approval
  path, nothing in force before a person approves. The server cleans what arrives (`POST /api/discover/upload`): known
  groups, kinds and warnings, bounded sizes, links inside the dashboard only, and a finding with anything that looks
  like a secret value is dropped whole and named. A sent scan is the sender's own, kept 30 days or until **Forget this
  scan**. Credentials by reference (`host-config`) and servers that use one are shown but not ticked there ("needs dop
  on that machine"): they ask your CLI for a credential at use time. Memory import stays with the host helper.
- **"New …" forms: icons and widths by what a field holds.** Connection types (`#connection/new`) carry the same drawn
  marks as Sources → Systems (no vendor logos; new marks for databases and Jenkins), with three lines of description
  each (the whole text in the tip and on the type's page); template cards and a template's page carry the mark of
  the system they are for, or of their kind (agent, recipe, rules, tools, …). Controls are no longer all full width:
  numbers and durations are short, names and picks small, lists and ids medium, addresses, tokens and queries (JQL)
  wide, several-line values the widest; the same kind has the same width on the connection form, template forms and
  the resource editor (one shared rule, `fieldSize`), never wider than a phone.
- **Knowledge → Tree: the node's page in a drawer.** The tree takes the whole width until a node is selected; the
  selected node's page then slides in from the right as the chat drawer does. On a wide screen the page makes room for
  it (nothing of the tree under it), narrower it lies over the tree, on a phone it covers the screen (rows no longer
  leave the tree for the node's page). × or Esc closes it as a step of its own, so Back opens it again; the address keeps
  the node, so a reload or a link opens it; ⤢ opens the page on its own; its left edge sets its width (kept in the
  browser). Live redraws keep it open; the Map keeps its drawing in place when the drawer opens or closes.
- **Help in the person's menu.** Help (with a ? icon, before Sign out) opens `#help`: short user documentation of what
  each part of dop does, in the menu's order (Inbox, Sources, Knowledge, the five Settings groups, chat and the Claude
  connector, the terminal, keyboard shortcuts, where data lives), each section with its main actions, a safety line
  where it matters and links to its pages. A contents list on the left with a search; deep links `#help/<section>`;
  `?` opens it from any page (not while typing). The Settings search lists the help sections that match under the
  groups. The text is one JSON block (`dop-help`) in the page, easy to edit; a test opens every address it links to.
- **`dop help` names `--engine docker|podman|auto` for `dop local up`.** The client's own help said "with Docker" only;
  `dop local help` had the flag already.

## [1.5.0] - 2026-12-26

- **`dop local` runs on Podman too, and says precisely what is missing.** The engine: `--engine docker|podman|auto`,
  else `DOP_CONTAINER_ENGINE`, else the one the last `up` used (settings.json), else the first that works: Docker whose
  daemon answers, then Podman; `up` prints `engine: …`, and `down`, `ps`, `logs`, `admin`, `run`, `compose` and the
  client's `dop discover` scan use the same. With Podman, compose is Docker Compose v2 at Podman's API socket
  (`podman compose` only when its provider is docker-compose, else `docker-compose` or the `docker compose` plugin with
  `DOCKER_HOST` at the socket of the machine on macOS, or `$XDG_RUNTIME_DIR/podman/podman.sock` on Linux); the Python
  podman-compose is refused. Each failure has its own message with the command that fixes it: neither CLI, compose
  missing, the daemon not running (`open -a OrbStack`, `systemctl start docker`), another user's Docker (a second macOS
  user: OrbStack and Docker Desktop are per user), permission denied on the socket, no Podman machine (`podman machine
  init --cpus 4 --memory 4096`), the machine stopped (`podman machine start`), no API socket on Linux (`systemctl
  --user enable --now podman.socket`). `up --discover` on Podman shares the host helper's socket volume (`:z`, for
  SELinux in Podman's machine and on Fedora), and on Linux reads your files unlabelled and, rootless, as uid 0 of the
  user namespace (that is you; still no capability). compose.workers.yaml takes `DOP_DOCKER_SOCK` for Podman's socket.
  Docs: docs/laptop.md, Podman (a second Mac user without admin rights, Linux rootless, workers).
- **compose.keyring.yaml: `own-volumes` works again.** It has `DAC_READ_SEARCH` next to `CHOWN`: `chown -R` lists the
  folders it changes, and the key volume is mode 700 of the image's user, so it stopped with "cannot read directory
  '/op/key'" (on Docker and Podman alike) and core never started with the keyring.
- **One page for places; credential checks on Sources → Systems; Health & build only about dop; Sign-ins is
  Credentials.** Settings → Infrastructure → Servers & clusters has the chips All · Servers · Clusters · Clouds · Needs
  attention: the cloud accounts are its Clouds chip (the same rows, environment picker, Check and Read now, cards on a
  phone) and places on All; the Cloud accounts item is gone and `#settings/infrastructure/clouds` (and `#fleet/clouds`)
  lands on `#settings/infrastructure/servers?kind=cloud`, the query kept. Each row's Access cell says the credential
  check it rests on ("ok · checked 5m ago", failing, not checked, or "—"), matched through its ssh tool server and the
  systems its sources read through. Sources → Systems: each card shows its check and Test connection, and **Checks**
  (`#sources/systems?view=checks`) has every credential check in one table; `#settings/infrastructure/health/credentials`
  lands there. Health & build keeps the store, the version and build, the drift review and the pollers, with one line
  "Credentials: N work, M failing · open in Sources → Systems", and no + Add. "+ Add" in the Settings head is
  contextual (one map per item): Servers & clusters has + Add server, + Add cluster and, on Clouds, + Add cloud
  account in the head; pages where nothing is added have none; Sources → Systems has + Add connection. Settings →
  Access → Sign-ins is **Credentials** (`#settings/access/sign-ins[/…][?…]` lands on `#settings/access/credentials`),
  a card's link reads "Credential: <name>", the column and form field "Signs in with" read "Credential"; the person's
  own sign-in keeps its name. The settings search finds the new places by "credential checks", "cloud accounts",
  "probe" and "sign-ins".
- **Voice: `create_issue` takes `take` (default false), so dop starts on the new issue at once.** It is the chat
  form's "Create — dop takes it": the issue gets the label the intake of that repository takes, and the read-back before
  the confirmation says "…, and dop takes it now (label …, intake …)". Where no intake of this profile reads the
  repository it is refused with the form's own reason ("No intake of this profile reads …", one helper for both) and
  nothing is created. The prepared step's audit (`mcp.control`) records `take`. Control rules are unchanged: only a
  person's connector grant, never a static token or a seat.
- **The agent changes text files of up to 4 MiB in a checkout (#334).** `read_file` (with `from_line`), `edit_file` and
  `stage_file` without content now take a file of up to 4 MiB (was 1 MiB for reading and editing, 256 KiB for staging
  from the checkout), so a built page of a few MB can be changed by one passage and go into the pull request whole,
  redacted and under the same path rules. What the model reads stays one bounded answer (60 000 characters, 100 search
  lines). Unchanged: `write_file` (a whole content, 1 MiB), a content given to `stage_file` (256 KiB, its refusal now
  says to stage from the checkout), 20 files per pull request, the checkout limits (50 MiB, 5000 files).
- **The store cluster over mutual TLS with a client token; key-set scans and chain checkpoints over the network.**
  With a store module whose cluster client has them (`clusterFeatures`): `DOP_STORE_CLUSTER_TLS_DIR` (a mounted
  client Secret: `ca.crt`, `tls.crt`, `tls.key`) or `DOP_STORE_CLUSTER_CA_FILE` / `_CERT_FILE` / `_KEY_FILE`, with
  `DOP_STORE_CLUSTER_SERVERNAME` for another name in the replicas' certificate, and `DOP_STORE_CLUSTER_TOKEN_FILE`.
  The files go to the client as paths, read again for every new connection (renewals need no restart); a refused
  token (`KURWA_DENIED`) pauses the mirror with the reason in Health and on the KurwaDB page, and the token file is
  read again at the next try (every 30 s): no restart, no crash loop, SQLite answers meanwhile. A client without TLS
  or tokens is refused for them at open (never plain text when TLS was asked for). The dedup part's check over the
  cluster compares every key of each set (a count and an order-free digest of `setScan`, made beside the client)
  instead of up to 2 000 sampled keys, and a copy drops the sets first (`setDrop`). The `sessions` part runs over the
  cluster too, laid out lean, and its chain is closed by checkpoints the replicas sign with their key of
  `DOP_STORE_CLUSTER_CKPT_KEY_ID` (core holds no key); a cluster whose voters do not all apply command version 2 yet
  (`KURWA_VERSION`) or that lacks the key id holds the checkpoints with the reason in Health and goes on. The
  KurwaDB page shows the connection (mutual TLS, token, checkpoint key, refusals); `dop admin store cluster-status`
  prints it.
- **The store cluster as the mirror (`DOP_STORE=kurwa-cluster-dual`, off by default).** The double write can go to a
  KurwaDB cluster of three `kurwa-server` replicas instead of the embedded store: `DOP_STORE_CLUSTER=<host:7700,…>`
  (TLS/token files are read and refused until the cluster client has them). SQLite stays the record exactly as with
  `kurwa-dual`: the same parts, the same copy and verify, the same side-by-side reads, read switch, wait gate and
  fallbacks. Each profile writes its own names (`hs.…`, `DOP_STORE_CLUSTER_NS=profile`), one core per profile holds
  the writer lease and every write is fenced by it. The cluster away (no leader, a timeout, a lost lease) is a
  pause, not a failure: SQLite answers (fallbacks counted with "cluster unavailable"), and every 30 s the mirror
  tries again and applies what SQLite wrote meanwhile from its outbox marks. Health and the KurwaDB page show the
  cluster: leader, term, voters, applied index and lag per replica, last snapshot, the writer lease, pauses, and on
  how many nodes the replicas run (`DOP_STORE_CLUSTER_PODS=<namespace>/<selector>`). `dop admin store cluster-seed`
  copies and verifies (or only verifies, beside a running core), compares a cluster made with
  `kurwa-server cluster init --from` with the embedded store it came from, and `dop admin store cluster-status`
  lists the replicas. Node pollers with `DOP_POLLERS_CLUSTER=on` take a lease per poller, mark each period once and
  push only while they hold the lease (the cluster away: core decides alone, as before). The embedded `kurwa-dual`
  is unchanged and stays the default.
- **dop in the Claude app, with voice control.** Add `https://<dop>/api/mcp` in claude.ai → Settings → Connectors →
  Add custom connector, sign in on dop's page with your name and one-time code, and choose Read, Read and write, or
  Control (docs/mcp.md §0). OAuth 2.1 inside core: protected resource and authorization server metadata, dynamic
  client registration (the Claude apps' callbacks and loopback only), PKCE S256, the `resource` check, 1-hour access
  tokens and rotating refresh tokens (30 days idle, 90 days at most; a reused refresh token ends the connection), all
  stored as hashes and bound to the person and profile. With Control the app answers what needs you, the brief and a
  task's status in a sentence, and acts as you: answers dop's questions, remembers and confirms facts, approves or
  rejects a waiting step, retries or stops a task, runs the read-only server check, mutes a finding or files its
  ticket, makes an issue from your last chat, and turns the kill switch on. Each change is read back with a
  confirmation id and done only after you say yes; approvals follow your Policy exactly as the dashboard does, a
  production step is finished in dop from the link, the kill switch goes off and settings change only in the
  dashboard. Settings → MCP access lists the connectors with Revoke. Static MCP tokens work as before and never get
  control.
- **Fixed: the dashboard of a plain-machine SKT source answered 500** ("Cannot read properties of undefined") when a
  stored machine report lacked a list, as reports stored by an older version do. Core now reads every stored report
  field by field (a missing list is empty), so the source's page, its settings and the Fleet show those machines.
- **Embedded store module: KurwaDB 7068429.** Filtered search narrows through the field index first, hybrid search fuses
  each side's top N in large collections, a binary-code prefilter with int8 rescoring from 5 000 vectors (exact below).
  At dop's size the answers are unchanged and searches are faster; no store format change.
- **Run check on a server (read-only).** A host's Status tab and its row in Settings → Infrastructure → Servers &
  clusters have **Run check**: dop reads `uptime`, `free -m`, `df -hT`, `df -i` and `docker system df` over the SSH it
  already has, but only the ones a permission rule of the Policy runs at once on that host (`allow` with `run: auto`);
  nothing is asked and nothing else runs. The Status tab shows each filesystem with its use and inodes, memory, load,
  uptime and Docker's disk use, with when and by whom it was checked; the newest check is kept. Each command is audited
  as an ssh read of the person who pressed it, plus one `server.check` row. One check a host a minute; a person only
  (an API token gets 403). Without SSH access or without such a rule the button is off and says why. A cluster's
  **Read now** stays off and says when its next read comes: there is no read on demand.
- **The environment of a cloud account and a worker pool** is again a choice, now a select in its row of Settings →
  Infrastructure → Cloud accounts and → Workers, saved as on a Status tab (who and when kept, audited).
- **Phones:** the rows of Servers & clusters and Cloud accounts are cards at 600 px and narrower; no sideways scrolling.

- **Fleet folded into Settings → Infrastructure.** The top menu is Inbox · Sources · Knowledge · Settings. Settings →
  Infrastructure gains **Operators** (the tiles and their details, as before), **Servers & clusters** (one compact row a
  place: kind, environment, access ssh/k8s read-only or write, last seen by dop, open findings linking to Inbox →
  Findings; chips by kind, a search, + Add server, + Add cluster), **Workers** (the pools and the workers) and **Cloud
  accounts** (Check, Read now). A host's and a cluster's Knowledge node opens on a new first tab, **Status**: the live
  state that the Fleet server and cluster pages showed, read from the same APIs; a place dop reads but has learned
  nothing of gets a small page with that tab only. The Fleet map and its Overview and All tabs are gone (the map is
  Knowledge's). Every `#fleet…` address lands on its new place with its query kept.

- **Knowledge: a taller 3D map.** The map on the Knowledge overview now fills most of the screen height (560–1100 px; a phone keeps
  360 px so the page below stays in reach).
- **The `dedup` check at start no longer costs ~100 MB.** It read every `seen` row as an object, hashed each key in
  JavaScript and listed the store's set, all at once, at each start; the process kept the memory (Health
  `addedAtOpenMb` ~90 MB with `dedup` on, ~30 MB without). Now it reads row by row and asks the store for each key:
  measured on a copy of a live profile with 68 000 keys, the memory added at open goes from +142 MB to +44 MB and the
  check from ~570 ms to ~310 ms.

- **Worker sessions in the embedded store, leaner (`DOP_STORE_DUAL` part `sessions`, still off unless named).** With a
  store module that has them: event bodies on disk (a memory-mapped file) and no per-field index on the records
  (30 000 events: about 20 MB in memory instead of 74 MB), pages read as one JSON text, and the sessions chain closed
  every hour past twice `DOP_STORE_CHAIN_KEEP` rows (default 20 000) by a checkpoint signed with the chain key
  (`DOP_STORE_CHAIN_KEYS_FILE`, or derived from the credential store key); the closed rows go to an archive file and
  the rest still verifies. Health shows the chain, its checkpoints and the last verify. The layout makes the store's
  format `KWS4` (an older module refuses it): copy the store directory first.

- **Knowledge: a node's facts, findings, tasks and docs are tabs.** On a node's page and beside the Tree the long column
  became **Facts (N) · Findings (N) · Tasks (N) · Docs (N)** (empty tabs hidden; a dot where a fact waits for review or
  a finding is open). Facts has section chips with counts; in All each section shows its first 3 facts and "N more →".
  The tab and section are in the address (`?tab=…&sec=…`): reloads, live redraws and Back/Forward keep them; old links
  open Facts.
- **KurwaDB (the embedded store) on Fleet → Operators.** With the double write on, a KurwaDB card beside dop core
  (Healthy / Degraded / Off, calls/s, p99, size on disk; Dashboard and Settings buttons) and its page
  `#op/kurwadb/<profile>`: calls and latency per kind, KurwaDB vs SQLite on the same reads and writes (p50/p99 per kind,
  "× faster / × slower"), memory, disk per file and part beside state.db, records, chains and their last verify,
  compaction and log, side-by-side reads, reads and fallbacks with why, search agreement, the read switch per part,
  the store module's commit and format, errors; 24 h and 7 d charts of samples core takes once a minute (kept in
  memory). API: `GET /api/store/metrics`.
- **Findings moved into the Inbox.** Fleet → Findings is now the Inbox's third tab, **Findings** with the number of
  open findings, the chat on the right as on Needs you and Jobs (Discuss opens it there). The long page is in sub-tabs:
  **Proposals** (By problem, the open findings, bulk actions, Muted), **Filed**, **Resolved alerts**, **Recipes and
  tags**, each with its count and its own address (`#inbox/findings?view=filed`, …). Every old link lands there with
  its filter: `#fleet/findings…`, `#improve…`, the links in filed tickets; a finding's link opens the sub-tab that holds
  it. Needs you keeps the short Fleet findings summary with "All findings →".
- **A finding link that names a theme or a gone finding no longer breaks the page.** A theme opens the proposals
  filtered by it; a finding that is no longer open says so, and the page shows the list; an answer that could not be
  read shows an empty list with a note instead of "Cannot read properties of null".
- **Knowledge: a node's title keeps its width.** With many buttons (or beside the Tree) the buttons now wrap under the
  title instead of squeezing it to one letter a line.
- **Chat "New issue": the assignee is picked from Gitea, not typed.** The Assignee field is a list of the people Gitea
  says can be assigned in the chosen repository (full name and login; type to filter by either, Up/Down/Enter, "No
  one" first), loaded again when the repository changes; "Name the repository first" for an `owner/*` place, "No one
  can be assigned in this repository" when Gitea lists nobody. No free text, so the browser no longer offers its own
  suggestions. New `GET /api/chat/issue/assignees?target=…[&repo=…]` (signed in, the same repositories as the labels,
  logins, names and avatars only, kept 5 minutes per repository); Create refuses an assignee Gitea does not list there.
- **Chat "New issue": two clear buttons, and no bare "502".** The "Let dop take it" checkbox is gone: the form ends with
  **Create** and **Create — dop takes it** (adds the label an intake takes; off, with the reason, where no intake of
  the profile reads the place). **Regenerate** is drawn as a real button in light and dark. While dop restarts (a
  deploy), every read of the page (and the issue draft) tries again by itself after 1, 2, 4 and 8 s; a change such as
  Create or Approve is never sent twice. Still away, the page says "dop is restarting or unreachable — try again in a
  moment" instead of a status code, and the issue form loads its options, labels and draft again once dop is back.
  Sign-in and invite links no longer call a proxy error a wrong code or a broken link.
- **Embedded store: `DOP_STORE_READ_WAIT_HOURS`.** How long a part's side-by-side reads must run clean before the
  store answers its reads (0–168 hours, default a week). A difference or an error still sends the part back to SQLite.
- **The effect ledger in the embedded store (`DOP_STORE_DUAL` part `dedup`, off unless named).** Phase 3 step 2: events
  seen, messages posted once and denied keys are written double as key sets (a key is kept by a 128-bit hash with its
  time, expiry and reason, about 49 bytes whatever its length); "seen?" and "denied?" are compared side by side (and
  answered by the store with `DOP_STORE_READ=dedup` after a week). Health shows the keys of each set and their memory.
  Needs a store module with key sets (newer than the one `pollers` needs).
- **Worker sessions in the embedded store (`DOP_STORE_DUAL` part `sessions`, off unless named).** Phase 3 step 1: every
  session event is written double as a record (trimmed and swept with SQLite) and as a row of a hash-chained log (all
  but the text, which it keeps as a SHA-256), so the order of what a worker ran is tamper-evident; the session reads are
  compared (and answered by the store with `DOP_STORE_READ=sessions` after a week). Needs a store module with schemas,
  as `pollers`. The chain is never trimmed: it grows by one row (about 350 bytes) an event.
- **Machine telemetry in the embedded store (`DOP_STORE_DUAL` part `fleet`, off unless named).** Phase 3 step 1: the
  last report of each machine, its events and its gauge (one record per machine and day) are written double and the
  Fleet reads compared (and answered by the store with `DOP_STORE_READ=fleet` after a week). Needs a store module with
  schemas, as `pollers`. A machine's events of one time are now listed newest first by arrival on both sides.
- **Poller telemetry in the embedded store (`DOP_STORE_DUAL` part `pollers`, off unless named).** Phase 3 step 1:
  the poller runs, hours and days are written double and the Health telemetry reads compared (and answered by the
  store with `DOP_STORE_READ=pollers` after a week). Needs a store module with schemas; the first copy makes the store
  unreadable for older store modules. The poller stats now list each component once, sorted by name.
- **Reads from the embedded store (`DOP_STORE_READ`, off by default).** With `DOP_STORE=kurwa-dual`, the parts named in
  `DOP_STORE_READ` (knowledge, spend, audit) are answered by the embedded store once they had a week of side-by-side
  reads without a difference (knowledge also needs the search agreement). SQLite is still written first and asked
  beside it now and then; a difference sends the part back to SQLite until restart, an error of the store returns
  SQLite's answer. Health → Embedded store shows which parts the store answers and why the others are held.
- **Recheck instead of asking.** Before the review questions ask about a learned proposal or a fact untouched for 90
  days, dop looks with read-only means: the imported docs, the node's sources, and the cluster's Deployments when it
  runs in one. Found the same: stamped "checked <date>, by <what>" (a proposal is confirmed, nobody is asked); found
  different: a correction is proposed and only that is asked; not found: asked as before. One small call for up to 6
  facts, $0.05 a run, 30 facts a day, inside the learning budget; also nightly. Audit `knowledge.checked`,
  `knowledge.recheck`; `POST /api/knowledge/quick/recheck`.
- **Sources instead of typing.** A node's page has **Add a source**: a link on an allowed doc site, a file in one of
  the Services' repositories, or an uploaded .md/.txt. dop reads it with the learn step's small model and proposes the
  facts it says, each with its quote and the link kept, for review; nothing is confirmed by itself. Links and
  repository files are read again every day: an unchanged one costs nothing, a changed statement is proposed as a
  correction, a confirmed fact the source no longer says is listed with Retire and Keep. Audit `knowledge.source.*`;
  `GET/POST /api/knowledge/sources`.
- **Knowledge export and import.** Knowledge → Export / Import (and a node's own menu for its branch) and
  `dop knowledge export|import|imports|undo`: the knowledge base of a profile, or one branch of its tree, as a file and
  back. Knowledge only: facts with who wrote and confirmed them and when, their sources and stamps, learned nodes and
  links, optionally the history; no settings. Two formats: JSON (schema `dop.knowledge/v1`, lossless, with a digest)
  and Markdown, a zip or folder of one file a node that a person reads and edits and that imports again; either may be
  encrypted with age. Secrets never leave or enter: the redactor masks them and the answer lists what it masked. An
  import shows its plan first and stores nothing until you confirm: each node known, mapped or unknown (create it,
  leave it out, or put it on another node), each fact new, changed, the same, a duplicate of one here (by its words),
  a conflict or invalid. Facts come in as proposed, or, for your own export of the same profile, with their status
  (audited). The import is one batch: Undo takes it all back. A person only, never an API token. Audit
  `knowledge.exported`, `knowledge.import.applied`, `knowledge.import.undone`. Docs: docs/knowledge-export.md.
- **A production server command is approved with one button that names the host, no typing.** With the two-person
  rule off, a person signed in to the dashboard with a code no longer types the host name: the card has one red
  button, **Run on db-1 (production)**, with the host, the environment and the command in view (a token's browser,
  after the one-time code, has *Sign in and run on db-1 (production)*). The audit keeps `confirmed: <host>`, set by
  the server from the card, with `via: 'click'` (also for the solo owner's own command). API tokens, a token's
  browser and the terminal still type the host name; seats never approve. Deleting a profile still asks for its name
  (it removes data; it is not an approval).

- **Confirm all on a node.** A node's page (and the node beside the Tree) has **Confirm all (N)** for the facts that
  wait for review there, with everything below it when ticked: one preview with a box per fact (a correction of a
  fact a person confirmed is marked, starter facts with a blank are left out), one Confirm, Undo in the toast. A
  person in the dashboard only; each fact is checked against what the preview showed. Audit `knowledge.branch.*`;
  `GET /api/knowledge/branch`, `POST /api/knowledge/branch/confirm`, `/branch/undo`.
- **Knowledge from your answers.** When you answer dop's questions on a task (the "dop asked" card of a job in
  Clarifying, or an agent's question), dop reads the answer for facts that last (who owns it, how it is deployed, a
  change window, who approves) and saves them on the task's service, confirmed as yours, "from your answer on
  <task>"; what was only about this task stays on the task. The job's chat says "Saved as knowledge: 2 facts · Undo"
  with each fact. One small call inside the learning budget; code drops anything no answer shows, secrets and logs.
  The triage prompt now says never to ask what the knowledge already answers. Audit `knowledge.from-answer*`;
  `POST /api/knowledge/from-answer/<id>/undo`.
- **Remember this in the chat.** Write `remember: …` or `запомни: …` (also "remember that …", "запомни, что …",
  "запиши: …") in any chat, or press **＋ Remember** under your own message, and dop keeps it as ONE fact, confirmed at
  once with you as its author. It goes on the node the text names (a service, host, cluster or runner, then a team),
  else on what the conversation is about (the task's service, the finding's service, the knowledge chat's node); when
  it cannot tell it asks "Where should I keep it?" with the places as buttons. The chat shows "✓ Remembered on
  build-1: … · Undo · Move". When the chat calls its model anyway, the chat agent can keep a "keep in mind that …" said
  in other words (`remember_fact`). A secret is refused and you are told so; a token, a seat or an agent never stores a
  fact this way. Audit `knowledge.remember`, `.ask`, `.refused`, `.undo`, `.move`; `POST /api/chat/<id>/remember`,
  `/remember/choose`, `/remember/undo`, `/remember/move`.
- **Approving your own change as the solo owner is one click, and the code is asked once a month per browser.**
  In solo owner mode (`DOP_SOLO_OWNER`) your own change (a settings proposal, a widened SSH rule, an SSH command card,
  an issue card, a four-eyes step, a SQL change, a profile request or import) has one explicit button, **Approve my
  own change** (*… and run* on a command card); the card says it is your own change and that the audit records a
  self-approval. Nothing is typed any more (API: `{ "solo": true }`; a `confirm` sent anyway must still be right). A
  browser signed in with your one-time code now stays signed in **30 days after its last use**, 90 days at most from
  the sign-in (`DOP_CODE_SESSION_DAYS`, 1–90), and over a restart of core (`data/browser-sessions.json`, 600, hashed
  session ids only); a token's browser still lasts 12 hours and never approves, and your code entered there once makes
  it a 30-day code session. Signing in to another profile keeps the code session of the first. Sign out, removing the
  person and the new **Sign out my other browsers** (Settings → Access → Devices, `POST /api/session/others`) end it
  at once. Unchanged: the terminal still types the name and a fresh code; API tokens, MCP tokens, seats and token
  sessions never approve; the two-person rule and the audit of a self-approval.

- **Inbox: Accept all recommended opens its list in place.** On the Knowledge line of Needs you, "Accept all
  recommended" led to the same review page as "Answer →". It now opens the list of what dop recommends right on the
  Inbox: untick what to skip, confirm once (Undo in the toast). "Answer →" still goes one by one.
- **Suggest answers on dop's questions.** The "dop asked" card of a job in Clarifying has a "✦ Suggest answers"
  button: the small model proposes an answer to each question from what dop can read for the task (its ticket, the
  facts and docs of its service and the nodes above, the profile's settings such as the ssh rules and sudo lists of a
  tool server or the repositories of a credential, never a secret value, and read-only Gitea lookups through the chat
  agent's granted server). The answers go into the answer box as a numbered draft; under it each item shows its
  confidence and where it came from (facts, files, settings, with links). What dop cannot find stays an open item for
  you ("[open: your answer]"), never a guess. Nothing is sent: you edit the draft and press Send the answer; a second
  press asks again. Its cost, model and time are shown; at most $0.05 a press and 10 a person in ten minutes; off
  without a model, refused while the kill switch is on or the daily budget is spent; a person in the dashboard only.
  Audit `ask.suggested` and, when the answer sent came from a draft, `ask.suggestion.used` (unchanged or edited).
  `POST /api/tasks/<key>/answer/suggest`. Inbox → Jobs, the phone sheet and the task page.
- **The chat column is one flow: dop's questions no longer overlap the conversation.** When a job waits for answers
  (Clarifying) and its conversation already has messages, the "dop asked" card was a separate block with a fixed
  height and its own scroll above the log, so the card was cut off at its answer box and the column's parts ran into
  each other. The card is now part of the scrolling log at its place in time, in full (no inner scroll), between the
  messages before and after it; while it waits and its answer box is out of view, a sticky "dop asked · Answer the N
  questions" bar at the top of the log brings it back with the focus in the answer box. The composer stays at the
  bottom. Same in Inbox → Jobs, the phone sheet and the task page, whose chat now shows the card (and the access cards)
  too.
- **Fleet → Operators: glass operator icons, tiles of one height, Dashboard and Settings buttons.** Each operator kind
  (dop core, SKT, Subnet, Alert, Alertmanager, FinOps, Ward) has a strong colour of its own and a pictogram redrawn on a
  24 grid with a light tint fill, on a tile of tinted glass with a light inner edge; the same badge everywhere it shows
  (the rail, the dashboards' headers, Sources). On Fleet → Operators the icon itself opens the operator's dashboard and
  lifts with a ring in the kind's gradient on hover; a failing operator has a dot on its icon, an off one a desaturated
  icon. Every tile of the grid has the same height, with its sparkline and buttons lined up at the bottom: a glass
  "Dashboard" button at the bottom left and a glass gear at the bottom right ("Settings" as its tooltip) that opens the
  operator's settings: the Settings tab of its page (`#op/<type>/<name>/settings`), its details with the switch on
  Fleet when it is off (`#fleet/operators/<name>`), Settings for dop core. Pictograms and edges 3:1, words AA, light
  and dark; phone: one column.

- **Inbox → Jobs: List | Timeline.** A switch beside the filter chips (above the list on a phone) shows the jobs as the
  List or as the Timeline of where the time went, which takes the page column while the chat stays on the right. The
  view is in the address (`#inbox/jobs?view=timeline&period=24h|7d|30d`), expanded (`?wide`) or folded, so a reload and
  Back keep it; the Jobs tab and older links open the List. Period chips 24 h · 7 days · 30 days; under the chart the
  period's totals of the jobs that ended in it: done, failed, machine time and cost (tasks), and how the estimates did
  (median actual / estimate, share within p80), each only when the data has it. A click on a task's lane (or Enter on
  its key) opens the job, as a row does. The timeline folded under the list is gone (and its `dop-jobs-tl` fold).
- **Fleet → Findings by problem; a Fleet findings block in the Inbox.** Fleet → Findings shows the open findings one row
  per problem (a Ward check, an alert name, a FinOps saving kind), never one per host, in place of the tag cloud "What
  keeps coming back": severity, operator, name, a bar of its hosts, clusters, new findings a day for 14 days, this week
  against the week before (▲/▼), findings. A row unfolds (click or Enter) to its top 5 hosts and "All N hosts with this
  problem →", the page of that problem (`#fleet/findings?rule=<id>`) with every host and each finding's Discuss, Fix,
  Mute and Ticket. The first 12 problems show, the rest fold under "Everything else". Sort by Most hosts, Rising,
  Severity or Newest, and filter by a problem or a host name; both stay in the address (`?sort=`, `?q=`), as the old
  `?group=`, `?topic=` and `?tag=` links, which still narrow the proposals. Inbox → Needs you shows a "Fleet findings"
  block below its rows: open, new today, hosts in N clusters, and at most 5 problems (the most severe first, then the
  most rising, then the most hosts), each with Open; it is not counted in Needs you ("Nothing needs you" stays) and is
  hidden with no open finding. Core groups them: `GET /api/findings/groups` (`?hosts=N|all`, `?order=inbox&limit=N`),
  10,000 findings in a few milliseconds, a few kilobytes for the Inbox instead of every finding. Phone: the rows stack.

- **Fleet: operator icons with a colour and a pictogram each.** Every operator kind has its own colour and its own
  pictogram in a filled square, as the dop mark at the top: dop core a hex nut, SKT sliders, Subnet a small network,
  Alert a bell, Alertmanager a ringing bell, FinOps a coin, Ward a shield (Ward moved from indigo to plum so it no
  longer looks like dop core); an unknown kind keeps its two letters. On Fleet → Operators the Dashboard button around
  the icon is a tint of that colour with its edge in it and a stronger tint on hover; a failing or warning operator has
  a dot on the icon's corner, an off one a desaturated icon with a dashed edge (the rest of an off tile stays dimmed).
  The square is at least 3:1 against the tile and the pictogram at least 3:1 on the square in both themes; the link,
  label, focus ring and sizes are unchanged. Sources and the other places with an operator badge show the same icons.

- **Fleet: no task counts under the tabs; the Dashboard buttons stand out.** Fleet → All no longer shows the line of
  task counts under its tabs ("13 tasks failed · 2 tasks done · …"): tasks are the Inbox's. On Fleet → Operators the
  Dashboard button on each tile (its icon and the word under it) is drawn in the link colour of the design: its border
  and word in the accent, a light tint of it behind, a stronger tint and border on hover, the 2 px focus ring as before;
  at least 3:1 against the tile in both themes, the word AA. Sizes are unchanged.

- **Inbox: History is gone, Jobs looks like Needs you.** The Inbox has two tabs, Needs you and Jobs. Jobs shows its
  jobs in the rows of Needs you (the state chip, the title, where from and what it is at, the age; ⌄ unfolds a card)
  in three groups: Waits for you, Running and Done, with the filter buttons All, Waits for you, Running, Done and Ours.
  What History held moved: Done picks its period on its heading (Today · 7 days · 14 days; `&p=7d|14d` in the expanded
  address), an ended row says what it took against its estimate ("took 31 min, est. 25 min (×1.24)"), the timeline
  (24 h, 7 or 30 days) sits under the list of Jobs in a fold that stays as it was left, and the answered and withdrawn
  decisions are in the Decided fold of Needs you (it starts on both now). `#inbox/history` and old links to it land on
  Jobs with Done over 14 days. A job that waits for you keeps its approval, question or block card in Needs you, where
  it is answered as before; its row in Jobs unfolds the same card (one request either way). Search, j/k and Enter, a
  click opening the job's session beside the list, the expanded `#inbox/jobs` with the chat on the right and the phone
  layout stay as they were.

- **Inbox → Jobs opens the expanded list, with the chat on the right.** `#inbox/jobs` on a desktop goes on to
  `#inbox/jobs?wide`: the jobs with all their columns in two thirds of the width, the chat in the last third, as on every
  Inbox tab (from 1101 px the page takes two thirds and the chat one third, at least 360 px, on Needs you, Jobs and
  History alike). Folding it (⤡ or Esc) is remembered: from then on `#inbox/jobs` shows the list beside the session,
  until ⤢ expands it again. A filter picked elsewhere (a part of the Jobs tile, All work, `#day`, `#tasks`,
  `#inbox/work`) still opens the list beside the session with that filter; a phone keeps its own list.
- **Needs you is the first tab of the Inbox again.** The tabs are Needs you, Jobs, History; `#inbox` opens Needs you
  while anything waits for a person. With nothing waiting it shows Jobs with the list of jobs unfolded over the empty
  middle (the chat stays on the right); a job opens beside the list as before. Folded (⤡) while nothing waits, the list
  stays beside the session until it is expanded again (⤢). Old addresses (`#inbox/jobs`, `#inbox/overview`, `#tasks`,
  …) land where they did.

## [1.4.0] - 2026-12-23

- **dop on a laptop with one binary, nothing to build.** `dop local up [--discover]` outside a checkout writes its own
  compose files (`~/.local/share/dop/local`, or `DOP_LOCAL_DIR`) with the images of the binary's version and pulls
  them: no clone, no Node, no npm, no image build. `--solo-owner <you>`, `--no-auth` and `--port` are kept for the next
  up; a `compose.override.yaml` of yours in that folder is read last and never written. `dop local down [-v]`, `ps`,
  `logs`, `admin <command>` and `run <command>` work on the same files (`dop local admin api user add <you>`,
  `dop local admin doctor`, `dop local run task new …`). Inside a checkout (or with `-f`, `--source`) up builds from
  it as before. The client binary also runs the full `dop discover` scan, in the core image, with only the files
  `--discover` would mount, read-only, as your user, without network (docs/laptop.md).
- **Releases from GitHub Actions.** A tag `v<version>` builds `dop`, `dop-toolbox` and `dop-host-helper` for amd64 and
  arm64 on ghcr.io, signs them keyless with cosign, builds the four binaries with `SHA256SUMS`, starts dop from the
  Linux binary and the pushed images as a check, and creates the GitHub release (docs/release.md). `install.sh` takes
  `DOP_BASE=https://github.com/<owner>/<repo>/releases/download` for the files of a GitHub release.

- **Images renamed; old names get no new versions.** `dop`, `dop-toolbox`, `dop-db-runner`, `dop-host-helper` (and
  `dop-cluster-agent` as before) instead of `devops-operator`, `devops-operator-toolbox`, `devops-operator-db-runner`,
  `devops-operator-host-helper`. Resources are `apiVersion: dop.hypersurgery.dev/v1alpha1` now; the old
  `devops-operator/v1alpha1` is read as the new one until v1, and `dop admin migrate-resources` rewrites the stored
  versions (`--dry-run`, a copy first, `--back` for a rollback) (docs/cli.md).
- **One text ranking for both stores, and the search agreement in Health.** The embedded store is given each fact as
  the terms SQLite FTS5's own tokenizer makes and ranks a search as FTS5 does, so both answer the same top facts
  (recall@10 0.997 on a real profile, was 0.915). Over a fixed set of 66 queries and the profile's own task titles,
  steps, work items and chat questions, dop compares the top 10 of both at the first copy and every 6 hours; Settings →
  Health shows recall@10 and the cited facts kept, and reads do not move to the store unless recall is at least 0.9
  and no fact a past task cited drops out. A store indexed the earlier way is indexed again at the next start.
- After the first copy the store gives back the memory the copy used (the model's pages, free heap).
- **The audit chain in the embedded store (`DOP_STORE_DUAL=knowledge,spend,audit`).** The chain is copied row for row
  with the same hashes; the store checks each row's hash and its link to the row before as it takes it, so a row that
  does not continue the chain is refused (and shown in Health). `GET /api/audit?last=N` reads the newest rows from the
  end instead of the whole chain first; the tail and pages are compared side by side.
- **Pollers in Go (`dop-pollers`).** The poller pods (intakes, sources, checks) can run one small static Go binary
  instead of the Node.js core image: the same flags, the same protocol to core and the same pushes, proved by recorded
  fixtures both runners must pass (`pollers/testdata/parity/`). Image `images/pollers/` (distroless, non-root,
  read-only root, linux/amd64 and arm64); `kubernetes/pollers-go/` switches the image per role. The Node pollers stay
  in the core image for one release as the fallback. See docs/pollers-go.md.
- **One name: `dop`.** The full CLI is `dop` too, with groups: `dop server serve|poller|receiver|toolbox|docker-proxy|
  egress-relay|host-helper`, `dop admin doctor|backup|restore|migrate-store|audit|secret|validate|schema|config|licence|
  mcp|api`, `dop local up`; the client and resource commands stay at the top (docs/cli.md). The old flat forms (`dop
  serve`) and the old name `devops-operator` keep working for two releases with a one-line note on stderr. The small
  client binary keeps the client commands and `dop discover --print`; any other command says where the full dop is.
  The image's entry point is `dop`; compose files and manifests pass `server serve` and the like.
- **More of the dashboard ready for thousands.** Patterns shows 50 finding cards at a time (filters pick from all; a link
  to one far down draws it); Settings no longer reads every finding; a cluster's nodes and workloads come 50 rows at a
  time, the ones in trouble first; the Permissions tester has a host search past 20; a history's earlier entries are
  built when its fold opens; the terminal reads servers and open findings 500 at a time; a knowledge tree past 80 nodes
  folds big branches and has a search; the SKT dashboard sends the history of the 12 machines its chart shows. `GET /api/fleet/servers` takes
  `?limit=N&cursor=C` and `?q=`.
- **Settings in six groups, the look in the person's menu.** Settings has a sidebar with a search (names and keywords)
  and six groups: Access (people and permissions, devices, credentials, cloud accounts, MCP and webhook tokens),
  Infrastructure (connections, tool servers, pollers, health and build, the Hyperhands service), Security (rules and
  approvals, changes), Finance (spend and budget), AI (agents and models, playbooks, knowledge, auto-filing) and
  Workspace (this profile, profiles, appearance). The old Setup tab is split into those items. Each page is
  `#settings/<group>/<item>`; every older `#settings/<tab>` address, `#usage`, `#health`, `#pollers`, `#mcp` and
  `#hyperhands` lands on its item. On a phone the groups are the start page and an item has a back link. The person's
  menu (top right) has the theme as a 3-way switch (Dusk, Day, System) and Appearance…, a small sheet with the
  background, the chat and the Canvas; the theme button in the bar is gone. `#settings/appearance` opens that sheet.
- **Discover: start from what your machine is already signed in to.** `devops-operator discover` lists, names only and
  without network, the sign-ins of gh, gcloud, aws, kubectl, bkt, jira-cli, glab, az, doctl, the SSH hosts, registries,
  git, and Claude Code's MCP servers, permissions, CLAUDE.md and memory notes; `--print` lists the read-only mounts.
  `devops-operator up --discover` starts dop with a host helper container (your uid:gid, only those files, read-only;
  core never mounts them). Sources → Found on this machine shows them grouped with warnings (admin-looking, secret in
  a file, keychain only, OAuth) and proposes what you tick: nothing is in force until approved. New Credential type
  `host-config`: a reference resolved at use time by the CLI's own helper, short-lived, never stored. Claude Code's
  Bash permissions become permission-rule proposals; memory notes become facts to review on the node their text names,
  after a secret scan, once (docs/discover.md).
- **Fleet Overview, clearer.** The strip counts the map's places in the map's own words ("502 places on the map: 500
  cluster nodes · 2 servers"); no stray line under the tabs; each group disc carries its name and what its places found
  (an amber ring); the side panel lists the groups (places, found, Show to turn to one) instead of a row under the map.
- **Fleet in tabs, as Knowledge: Overview is the map.** `#fleet/overview` (and the old `#fleet`, `#fleet/map`) shows
  the map full width under a slim strip of the KPI tiles; `#fleet/all` is the page of cards, groups, chips and search;
  Operators as before. The map stays on the page across a refresh or a tab and back (its turn, zoom and open card). Past
  200 places a group of more than 24 is one disc with its count until zoomed in (a click comes closer); labels show on
  hover or close up; the list under the map folds by group. A FinOps saving larger than the workload's own cost is
  flagged "check" with a note. Fixed: the map could stay blank after its size changed.
- **FinOps grouped like Ward, and the dashboard ready for many servers.** The FinOps page has a compact tile per
  cluster (the monthly cost with its trend, the idle share, compute · storage · network · idle as one bar, the top
  saving) and the cost grouped cluster → namespace → workload, or cluster → node → namespace → workload: each group with
  its cost a month, the requests used, the idle or over-requested money and its recommendations as pills by the size of
  the saving; rows of workloads (cost, CPU and memory requested → used, the recommendation) open to why and Mute ·
  Ticket · Fix. Filters (cluster, namespace, kind, smallest saving, new since the last report), search, the grouping
  and the sort live in the address. A CostReport may list `status.workloads` (requests and usage); without it the page
  says so. Core keeps each cluster's monthly cost over time (`source.cost`). The grouped pages share `grouped.js`.
  At 500 servers: Fleet groups servers by cluster or environment and shows 12 cards a group with "Show more"; long
  lists (the bell, SKT nodes, alert rules, Alertmanager alerts and hosts, a group's rows) come a page at a time; big
  maps no longer redraw while nothing moves; the Alertmanager tiles count every firing alert, not the first 500.
  `GET /api/findings`, `/api/tasks` and `/api/prod` take `?limit=N&cursor=C`. See docs/ui-scale.md.
- **Spend and quotas in the embedded store (`DOP_STORE_DUAL=knowledge,spend`).** Model spend per task and per day and
  the quota buckets are copied as counters (micro-dollars, micro-tokens) and kept in step: every change is one atomic,
  durable add of all the counters it touches together with its outbox position, so nothing is counted twice. The budget
  check and the quota still read SQLite; both are compared side by side.
- **The embedded store, written beside SQLite (`DOP_STORE=kurwa-dual`, off by default).** Knowledge facts and learned
  nodes and edges are copied into the embedded store at the first start (history as hash-chained logs), verified
  (counts, contents, sample searches; `store.migrate` in audit) and then kept in step through SQLite triggers, while
  SQLite still answers every read. Reads are compared side by side; Settings → Health has an Embedded store tile
  (differences, calls per second with p50/p99, memory, snapshot age, when reads may move) and the production bell
  raises a failure or a difference. `devops-operator migrate-store` copies or verifies by hand, with `--dry-run`.
  Document chunks keep their text and full-text index in SQLite; the embedded store keeps only their vectors.
  `GET /api/health`.
- **Chat about a point of the knowledge sphere.** "Ask about this" on a node's card (the map and an entity page) opens a
  chat about it beside the page: answers come only from what dop knows about it (its facts, confirmed first, then learned
  ones with their confidence; doc excerpts for the question; with "include below" or "include related" more), cite them
  as [F8] / [D2] (a click lights the fact or the node) and say "I don't know from what dop knows" when nothing covers it.
  Facts can be added, changed and archived from the chat: the model only proposes a card (a checklist for several),
  nothing changes until the person confirms; changing someone else's confirmed fact asks why; Undo for 7 days. Only a
  person signed in asks and confirms. Earlier questions show on the entity page. Spend counts it as its own stage.
- **Knowledge → Patterns filters work again.** A group (Themes, Security, Cloud cost, …) or a topic now narrows the
  proposals and the filed findings, not only the cloud; a selected tag still shows only its proposal, and "Show all"
  clears all three. A bar or a row of a tag in "Playbooks and tags" and a theme on the Recurring themes tiles select
  that tag. The filter is in the address (`#knowledge/patterns?group=…&topic=…&tag=…`), so a reload, a live redraw,
  back/forward and a shared link keep it; old `#improve?…` links keep it too.
- **The production bell.** A bell in the top bar of every page: grey while production is fine, red with the count
  (and a gentle pulse) when anything is wrong with it, amber for staging only. Signals are code only ($0): firing alerts
  of production places at warning and above, failing probes, silent agents of production servers and clusters, failing
  production sources, new critical or high Ward findings on production clusters, SKT rollbacks, failed dop tasks on
  production. A flapping guard (two checks or two minutes), auto-clear, Mute per problem with a reason and a duration.
  The panel lists what, where, since and severity with Open, Discuss, Fix and Mute; Needs you pins a red Production row;
  the tab title and favicon mark it. Every server, cluster, pool, cloud account, source and service has an environment,
  read from fields, labels (also from the DOP Cluster Agent, which now reports node and namespace environment labels)
  and facts, or set by a person on the Fleet card; Fleet cards show it. `GET /api/prod`; the TUI shows `PROD n`.
- **Every entity of the knowledge tree has a page.** On the Knowledge map a click (or Enter) on a node opens a small
  card with **Open →**, a double click goes straight there; the tree, a task's service, a finding's service and Fleet's
  server and cluster cards lead there too. `#knowledge/node/<kind>/<name>` shows the path (each part a link), five flip
  tiles (facts, docs and sources, open findings and tasks, last learned, owners and people), its own sphere (it in the
  middle, its parent above, children below, depends on / needed by / learned links at the sides; chips by relation) and
  ALL its facts grouped (identity, architecture, runbooks, environments, decisions, learned), with search, filters
  (confirmed, to review, learned, stale over 90 days), environment chips and "with everything below"; the fact actions
  are the ones dop already has. Back returns to the map as it was left. On a phone the sphere folds away. API
  `GET /api/knowledge/node/<kind>/<id>` (read-only, $0).
- **History in a colour of its own.** The history of a piece of work (Inbox → Our development), a task's Activity and
  Fleet → Workers' history are a tinted panel with an accent on the left and a small timeline: a dot per entry by
  state (running blue, done green, failed brick, waiting amber, blocked grey), times in mono, newest on top, folded
  after five ("N earlier"; eight on a task page).
- **Needs you is the first tab of the Inbox.** The big block of cards on top is gone: "Needs you N" (amber, with its
  count) opens by itself while anything waits, Overview otherwise (`#inbox/needs`, `#inbox/overview`). One compact row
  per item: kind, title, who, age and the main buttons inline (Approve/Reject, Send, Answer, Retry); a click opens the
  full card below the row. The tile and the menu count the same and lead there; on a phone the tabs scroll and the rows
  come before the big numbers.
- **Cloud accounts without keys (level 1).** dop reads AWS and Google Cloud accounts by federation: it is its own OIDC
  issuer (`DOP_OIDC_ISSUER`, `DOP_OIDC_KEYS`; public `/.well-known/openid-configuration` and `/.well-known/jwks.json`,
  rotation with overlap), signs a 5-minute token as `dop:<profile>:<account>`, and trades it for read-only credentials
  of 15 minutes kept in memory only. New kind `CloudAccount` (connecting one is W1). Settings → Cloud accounts makes
  the templates (Terraform, AWS CLI, CloudFormation; Terraform, gcloud), proposes the account, and **Check access**
  proves it is read-only without writing anything. The `cloud` poller counts EC2/EKS/RDS or GKE/Compute ($0); Fleet has
  a Cloud accounts group, Sources lists them. Levels 2 (writes with the approver's own SSO and 2FA) and 3 (JIT through
  the company's tool) are specified in [docs/cloud-identity.md](docs/cloud-identity.md).
- **Improve is a Knowledge tab now: Patterns.** The top menu loses Improve (one item fewer on a phone); what keeps
  coming back (the tag cloud, proposals with Scan now and auto-filing, playbooks and tags by people's hours) is
  Knowledge → Patterns, with four flip tiles on top. The Knowledge Overview gains a "Recurring themes" tile. `#improve`
  and `#improve/<finding>` (also in tickets filed before) redirect to `#knowledge/patterns[/<finding>]`; new tickets
  link there directly.
- **Sign-in token from a file.** `DOP_TOKEN_FILE`, `DOP_TOKEN_NAME_FILE` and `DOP_TOKEN_ROLES_FILE` read the sign-in
  settings from files (a Secret mounted as a volume), so the token stays out of the process environment. Both a
  variable and its `_FILE` set is an error ([docs/sign-in.md](docs/sign-in.md)).
- **Accept all recommended, and a policy that does it by itself.** Knowledge → To review has "Accept all recommended
  (N)": a grouped preview (to accept, merges, conflicts' winners, to drop, to archive), one confirm, then one batch of
  your answers with Undo of all or one item for 7 days (`A` in `dop` too). Settings → Knowledge → "Auto-apply dop's
  recommendation" (off by default, set by a person) applies new recommendations of the ticked kinds after a delay; a
  person's confirmed fact is touched only with "conflicts" ticked; the Inbox says "Auto-applied N · Undo" (SPEC §5.6.9).
- **Second opinion.** Another prompt (or model) checks the knowledge decisions of the last week: agrees, doubts or
  disagrees, with the evidence and a score. Doubts are cards (Keep, Apply correction, Discuss); with its checkbox on, a
  sure disagreement with an auto-applied decision is corrected by itself, with Undo; a person's decision never is. A
  small trend shows how often it overruled the recommendations. Own budget, stage `second-opinion` in Spend (SPEC §5.6.10).
- **Your own model.** Run part of the work, or all of it, on a model you host: vLLM, Ollama, llama.cpp server,
  LM Studio, TGI, LiteLLM or another OpenAI-compatible server (resource `ModelProvider`, Settings → Agents & models,
  with a Check button). Choose per job, agent or playbook which model answers and in which fallback order
  (`spec.models.routes`): the learn step, quick-answer wording and summaries on your model for $0 a token, hard steps
  on Claude. A model that cannot call tools only gets jobs without tools. **Local only** (`spec.models.localOnly`) never
  sends a prompt outside your network and keeps tasks off hosted model APIs. Spend shows `own model · $0` (or a share
  of the GPU hour). Compose and Kubernetes kits for vLLM and Ollama, guide in docs/own-model.md (SPEC §5.1.1).
- **Your look follows you.** Theme, background, the chat beside the page or as a drawer (new in Settings →
  Appearance), the Canvas, ranges, filters and folded sections are kept on the server per person (global and per
  profile), the same in every browser and in `dop`. The browser's old choices move there on the first visit; then
  the server wins. API tokens and MCP never have preferences (SPEC §11.5).
- **Profile export and import.** Settings → Profiles → Export and import, and `dop profile export|import`: YAML without
  secrets (each one `<fill in>`), or an age-encrypted file with them (a passphrase or an age key; opens with `age -d`).
  An export with secrets needs your one-time code typed for it; tokens and terminals on their old sign-in alone never
  get one. An import shows each change and its diff first and is never in force by itself: resources become proposals,
  facts proposed facts, and connections with secrets wait for a second person. Threat model in docs/profile-export.md.
- **`dop` contexts.** `dop login <url>` adds a context; `dop use`, `dop contexts`, `dop logout [name]`, `--context`;
  the current one is in `?`; `dop cluster` and `dop profile` take `--context` too. Old sign-ins keep working.

- **dop 1.2.1 (terminal): Knowledge quick answers and the profile switch.** Screen 8, Knowledge, asks the review
  questions one at a time with dop's prepared answers, its recommended one first with why: `1`–`9` answer, `u` undoes
  for 10 s (the answer is sent after 10 s, at the next answer, or on leaving), `s` skips for 7 days, and `e` shows the
  item's address in the dashboard. The Inbox has the line "Knowledge: N quick questions →", and "N need you" counts as
  the dashboard does (the quick questions as one). `P` switches the profile and keeps the screen; a session signed in at
  `/w/<name>` now reaches the other profiles at `/w/<other>`. The help scrolls. No server change (SPEC §11.3).
- **Fixed: a task agent could not work in a large file.** A file longer than one tool answer (a built HTML page) was
  cut before the part the issue was about, and the agent could only rewrite whole files. Now `read_file` reads a file
  in parts (`from_line`, `lines`; the answer says where to read on), `find_in_files` finds the lines that hold a text,
  and `edit_file` replaces one passage that appears exactly once. The playbook template "Code change from an issue"
  uses them and writes its last step (the pull request's link, what is left for a person) on the issue.
- **Canvas, phase 2.** A layer switch (Health · Cost · Owners, `L` cycles): Cost tints each building by the model
  spend of its tasks today or in the last 30 days (fixed dollar bins, with a legend; `GET /api/usage/services`), Owners
  colours it by its owner with avatars (its team when none is named). Every kind of the Inbox's Needs you is a pin
  now, each with its own glyph: decisions, knowledge quick questions, approvals, commands, issues, SQL changes,
  profile and settings changes, blocked jobs, messages and Slack replies to send; the pins add up to the Inbox count.
  A pin opens the Inbox's own card for its kind. The chat floats over the map: `C` opens it, drag it by its title,
  dock it to an edge, resize it, `Esc` minimises it; it opens where the person left it. On a phone it is a tab of the
  bottom sheet. Discuss on a task's pin opens that task's conversation. The browser tests check text contrast (WCAG
  AA) in light and dark, on a desktop and a phone, in every layer.
- **Learned from this task.** The task page lists what the learn step took from the task: its runs (when, cost, what
  it left out) and every node, link and fact from it as it stands now, with a link to review what waits.
- **Merging learned nodes moves their links.** When two learned nodes are merged (or a learned twin of a configured
  node), the links of the node set aside move to the one kept; a link that would point at itself or exists already is
  set aside. Undo puts every link back.
- **Other clusters: the DOP Cluster Agent 0.1.** A small read-only agent (Go, standard library only) for a cluster
  dop does not run in. `dop cluster add <name>` (or Fleet → Clusters → Add a cluster) gives one `kubectl apply -f`
  command with a one-time code; the agent connects out to dop over HTTPS (no open port, works behind NAT), sends an
  inventory and the events, and answers allow-listed reads (`get`, `list`, `describe`, `logs`) that an agent of dop
  asks for through a ToolServer `type: kubernetes` with `cluster: <name>`. Its roles are get, list and watch only and
  never Secrets; values of env, ConfigMaps, secret-looking annotations and arguments are hidden before they leave the
  cluster; every read is in the audit (`cluster.query`). The inventory shows in Fleet and on Canvas and feeds the
  knowledge graph (nodes at once, workloads for review). The image is signed with cosign and has an SBOM; the no-write
  proof runs as `hack/cluster-agent-nowrite.sh` (SPEC §5.10.16). New tool for every kubernetes server: `k8s_describe`.

- **Fixed: "N need you →" did nothing** when the only thing waiting was the knowledge quick questions: they were
  counted but had no section to go to. The button now always goes somewhere: the first item of Needs you, or the
  page the item lives on (Knowledge → Review). The count and the target come from one list; the Canvas uses it too.
- **Canvas.** The whole profile as one map to pan and zoom. Teams are districts and services are buildings;
  clusters and worker pools sit below them; sources are pipes into the dop core. Approvals and blocked jobs are
  numbered pins on the exact service, with the Inbox's approve flow in the pin. Running jobs are named cursors. The
  inbox is a tray of sticky notes.
  Also: Freeze world (the kill switch: a reason, then hold 1.5 s), a minimap, zoom to fit, Ctrl/Cmd-K search, and an
  inspector with what is known about a service, learned facts marked. It works fully from the keyboard, has a list
  for screen readers, and becomes a map with a bottom sheet on a phone. On per person in Settings → Appearance; the
  default per profile comes from `DOP_CANVAS` (SPEC §11.4).
- **Rename a profile.** Give the Workspace its new name and list the old one in `spec.aliases`: at the next start core
  moves the profile's data (copies of both databases first; rows, keys, task pins, the Workspace and the stored
  connections, encrypted again under the new name), renames the data folder and leaves a link of the old name. The
  audit chain is not rewritten; its old rows still count. Old addresses, `--ws <old>` and `metadata.workspace: <old>`
  keep working; undo by renaming back (SPEC §9.1.7).
- **Review help.** Each item under Knowledge → To review comes with dop's draft: fields pre-filled from the graph, known
  facts, docs and the work it came from, each with its sources; what dop cannot fill is marked "needs you" with a hint.
  **Fill all** drafts the rest within a small budget. Possible duplicates and conflicts are grouped into one card with
  the items side by side and a suggested merge (diff shown): Merge, Keep both, Keep one, Edit; merges keep both sources
  and can be undone. Accept or reject many at once; keys `j`/`k`/`x`/`a`/`r` (SPEC §5.6.6).
- **Quick answers.** Knowledge → To review opens as one plain question at a time with answers dop prepared, its
  recommended one first with a one-line why: "Which is current: CI runs on runner A or runner B?". One click or a key
  (1–9) answers and moves on, Undo for 10 s, Not sure — skip (7 days), Edit… opens Details; sure learned facts from one
  task are asked together. The small model words the questions inside the learning budget; answers use the existing
  review actions only, and only a person answers. The Inbox shows one line, "Knowledge: N quick questions →" (SPEC §5.6.8).
- **Knowledge vacuum.** Nightly, and early when much was learned or many facts repeat, dop merges exact duplicates and
  near ones it is very sure of, and archives stale learned facts and orphan learned links. Conflicts and people's facts
  are never changed on their own. Every run can be undone; it starts in dry-run mode and reports what it would do
  (`spec.context.vacuum`, SPEC §5.6.7).
- **dop 1.2.0 (terminal): less on screen, as in the dashboard.** The Inbox starts with one line, `N need you →` or
  `All clear`, and thin bars for Spend, Sources and Jobs; `i` shows their numbers. Sources shows one bar of the feeds by
  state, and each feed folds to one row with a 24-hour sparkline (`Enter` unfolds it, `o` switches it with a reason).
  An approval shows its tier and environment as one chip (`W1 · staging`, production in lingonberry). Approve asks no
  comment; Reject asks why and stays off until there is text. `!` on every screen stops everything with a reason, and
  a banner on every screen says so until someone turns it off (W1 approvers only, as before). Bars are Unicode blocks,
  with ASCII on 16-colour terminals and in a non-UTF-8 locale (`DOP_ASCII`). Fixed: the kill switch reason showed as
  `[object Object]` ([docs/tui.md](docs/tui.md)).
- **Knowledge grows from finished work.** After a task ends (done, blocked or failed), a chat with tool use goes quiet, or
  a work-board item ends, a small model reads a short redacted digest and adds services, hosts, clusters, CI runners,
  links between them and facts (how it was done, pitfalls, commands that worked), each with its task, evidence and
  confidence. Sure items go in at once and show as "learned"; unsure or contradicting ones wait in **Review learned
  knowledge**, where anyone decides. The map rings what was learned in the last day, **Recently learned** sits beside it,
  and the next task of that service gets it. Its own daily budget (`spec.context.learning`, $0.50 by default) shows as
  the stage "learn" in Spend; `POST /api/knowledge/learn` learns older work (SPEC §5.6.5).
- **dop in a terminal.** `dop` is a single binary for macOS and Linux (`curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh`).
  It drives a remote dop on keys 1–7: Inbox (answer and change decisions, approve or reject steps), Our development,
  Tasks (live log, stop), Sources (on/off with a reason), Fleet, Proposals and Audit, with live events, `/` search and
  `?` help ([docs/tui.md](docs/tui.md)).
- **Device sign-in.** `dop login <address>` signs a terminal in as a person. The terminal shows a code; the person
  confirms it at `#device/<code>` while signed in with their one-time code (never with a token). The session is
  bound to the device, lasts 1 h with refresh (30 days idle, 90 days at most), is kept as hashes, rotates on refresh
  and ends when a refresh token is reused. **Settings → Devices** lists and revokes sessions. A solo-owner
  self-approval from a terminal also needs a fresh one-time code. New: `GET /api/audit?last=N` and `…/session/stream?tail=N`.
- **Gitea issues as tasks, end to end.** An issue labelled for the intake becomes a task; closing the issue or taking
  the label off stops it (checked only for tasks the poll no longer lists, at most five a pass, an open labelled issue
  again after five minutes). New templates: the `code-change` playbook (read, plan as an issue comment, change in a
  sandbox worker, open a pull request, report) and the `developer-gitea` agent; core never merges or deploys. Worker
  size settings `--worker-cpus`, `--worker-memory` and, for pods, `--worker-requests` (`DOP_WORKER_*`).
  docs/gitea-tasks.md says how to hand a task to dop. All tasks: the search survives a live redraw; the work board
  remembers its fold at the click.
- **The two-person rule is a setting.** `approvals.twoPerson` in the Policy (or `DOP_TWO_PERSON` for the install;
  default `true`). Off: any person signed in with a code approves any proposal or step, their own too, without the
  W1 role; the Inbox shows Approve directly and notes "You approve your own W1 change". Agents, MCP, the Hyperhands
  service and API tokens still never approve; such approvals are audited with `twoPerson: false` (and `self: true`).
  Turning it off is W1, on again is immediate (SPEC §5.17, docs/settings.md).
- **The work board "Our development".** Helpers report their own work through MCP (scope `work:report`: `work_start`,
  `work_update`, `work_done`, `list_work`): title, kind, repository, product, links to PRs and live pages, a status
  (running, waiting for CI, waiting for you, blocked, done, failed) and the latest progress line. The Inbox shows it
  under the decisions, foldable; "waiting for you" items link to their decision. The tab Our development filters by
  status, product and words, with each item's history. Reports approve nothing and are audited. State schema 22
  (SPEC §5.16).
- **Change a decision.** A decided card has Change answer and Reopen (with a reason); a withdrawn one has Undo "Not
  needed"; no time limit, for whoever may answer it. Each outcome is a revision (`revision`, `changedAt`, `history`
  on the decision, "changed …" on the card, earlier ones under History), audited as `decision.changed` /
  `decision.reopened`. `get_decision` takes `after_revision`. An answer that only repeats the question's own words is
  refused. State schema 21.
- **Decisions in the Inbox.** A question that needs a person (asked through MCP with `ask_decision`, scope
  `decisions:ask`) appears at the top of the Inbox under "Needs your decision": the question, its context, 2–4
  options with the recommended one highlighted, free text when allowed, the urgency colour. Only people signed in to
  the dashboard answer (never an MCP token, a Hyperhands seat or an API token); the asker reads the answer with
  `get_decision` / `list_decisions` (scope `decisions:read`), waiting up to 50 s per call. Tab Decisions keeps the
  history with filters; every ask, answer and cancel is audited. State schema 20 (SPEC §5.15).
- **The team's own monitoring, optional.** Settings → Connections → Monitoring: Prometheus-compatible (Prometheus,
  Thanos, VictoriaMetrics, Mimir), Loki and Grafana, signed in with basic auth, a bearer token or mTLS; per connection
  an allow-list of queries, the longest range, queries a minute and log lines. A ToolServer `type: monitoring` gives
  agents `metrics_query`, `metrics_range`, `logs_query`, `grafana_dashboards` and `grafana_annotations`, all read-only.
  Numbers an agent keeps as "before" are measured again by core at verification and shown with the change, a chart
  and the PromQL on the task page. Alert and SKT findings link into the monitoring and have *Check now*. Off until a
  connection is stored (SPEC §5.10.15).
- **dop as an MCP server.** `POST /api/mcp` (Streamable HTTP) and `devops-operator mcp` (stdio bridge): read tasks,
  findings, approvals, health and the knowledge; write a comment, a proposed plan or a new task into the normal
  intake. Tokens of their own with per-tool scopes (Settings → Connections → MCP access, `api token add-mcp`).
  Nothing approves, runs or reads a secret through it. Guide: [docs/mcp.md](docs/mcp.md).
- **Hyperhands service link.** Settings → Connections → Hyperhands service: link with a one-time code, choose what
  the service sees and may send, disconnect at any time; outbound only, signed (Ed25519), everything audited.
  Proposed tasks enter the intake as `hyperhands:service`; W1 stays with the client's approvers (SPEC §5.14).
- **Seats never approve.** Actors named `mcp:…` or `hyperhands:…` are refused by every approval path, even when a
  Policy lists them.
- **Credentials without a second person.** Anyone signed in adds or changes a `Credential` at once, like connections,
  keys and source tokens. Granting a credential to an `Agent` or `ToolServer` stays W1, never self-approved. A
  Credential proposed under the older rules is applied by anyone signed in, its author too (the Inbox shows Approve
  for it, `anyone: true` in `/api/config/proposals`). Starter packs save their credentials at once; what used only
  them is made at once too.

## [1.0.0] - 2026-12-18

The first stable release; dop is free to install and use. Release notes:
[docs/release-notes-1.0.0.md](docs/release-notes-1.0.0.md).

- **Free, public images.** Core, toolbox and db-runner are on `registry.hypersurgery.dev/public/`, anonymous pull,
  signed with the release key and pinned by digest in the kit; the kit and its checksum are on
  https://hypersurgery.dev/devops-operator/install/ and the public key on https://hypersurgery.dev/keys/devops-operator.pub.
  The Kubernetes manifests no longer name the `dop-pull` Secret, and `DOP_PULL_SECRET` is no longer set by default
  (both still work for a private mirror: docs/release.md). The client docs drop the pull token.
- **Licence check off in releases**: dop needs no licence file; docs/licence.md says so.
- **Version from build.json.** The core image writes its version into `build.json` (build argument `DOP_VERSION`), and
  the version shown by `devops-operator version`, `/api/me` and Settings → Health is read from there first, then
  from `packages/core/package.json`. Fixes a layered build reporting its base image's version.
- The MCP server (`agent-sdk.ts`) and client (`mcp-client.ts`) report the build's version.
- Versions are `1.0.0`.

## [0.1.0] - 2026-12-18

The first version: an AI DevOps engineer, powered by Claude, that works tickets with a plan, runs every ticket's
commands in a worker of its own, and asks before production changes.
The release for the first client installs: a private registry, signed images pinned by digest, an install kit,
backup and restore, refused downgrades, a security review with its fixes, and an optional offline licence. Release
notes: [docs/release-notes-0.1.0.md](docs/release-notes-0.1.0.md).

- **Client documents**: [quick start](docs/quick-start.md) from the kit to a first ticket,
  [requirements](docs/requirements.md), [what data goes where](docs/data-flow.md) (the model calls and the services
  you connect; nothing to us), [uninstall](docs/uninstall.md). Versions are `0.1.0`.
- **Integration contracts** ([docs/integration-tests.md](docs/integration-tests.md)). Contract tests pin every
  request to Slack, Jira Cloud, Linear and the GitHub App API (URL, method, headers, body) and parse answers in the
  documented shape, error paths included (401/403/404/422, 429 with `Retry-After`, `RATELIMITED`, paging). Fixed:
  a GitHub App credential with a glob now reads every page of the installation's repositories, not the first 100.
  The doc has a copy-paste script per service for a real test account (blocked until the accounts exist).
- **Licence, off by default** ([docs/licence.md](docs/licence.md)). With `DOP_LICENCE_CHECK=1`: an offline licence
  file signed with ed25519 (checked against keys built in, no phone-home), a 30-day trial without one, and read-only
  after either ends (reads, exports, backups and the stop buttons keep working; changes get `402`; no ticket is
  taken). `devops-operator licence show|check|install`, a line in `doctor`, a banner on the dashboard;
  `hack/licence-sign.mjs` issues one.
- **Private registry and signed images.** `hack/publish-images.sh` builds core, toolbox and db-runner from a checkout
  and pushes them to a private registry (tags `<version>` and the commit, digests printed); `hack/sign-images.sh`
  signs them by digest with the release key (`cosign.pub` at the root) and verifies each; `hack/render-kit.sh` makes
  the client's install kit with every image pinned by digest. No public registry: the sources name
  `registry.example.com/dop/…`. Kubernetes: `imagePullSecrets: dop-pull` on core and the pollers, and
  `DOP_PULL_SECRET` (`--pull-secret`) for the workers' and db-runners' pods. docs/release.md rewritten.
- **Security review 0.1** ([docs/security-review-0.1.md](docs/security-review-0.1.md)). Fixed: a broken percent
  escape in a URL no longer stops core (any exception is a 500 for its request); a Playbook step that core runs, a
  change of such a step or a lower step tier is W1; a ToolServer change of `url`, `egress`, `ssh`, `db`, `shell`,
  `type` or `workdir` is W1; SSH reads fold slashes before the secret-path check, refuse `/proc/<pid>/root` and the
  like, know more secret files, and reading file content under sudo, `docker inspect`, `systemctl show|cat`,
  `nginx -T`, `kubectl get Secret` and `--output` are W1; a browser session ends with its token or user (and takes
  the user's current roles), `DELETE /api/session` signs out; turning the kill switch off needs a W1 approver when
  the Policy lists any; `--no-auth` answers loopback sockets only; refused machine reports are audited once a
  minute; HSTS behind https and `X-Frame-Options: DENY`; the example git servers deny `-c`, `--config`,
  `--upload-pack` and other options that run programs.
- **Version.** `devops-operator version` (and `--version`, `version --json`) prints the version, the commit and the
  build date; `/api/me` carries them as `build`, and Settings → Health shows them. The core image takes
  `DOP_VERSION`, `DOP_COMMIT` and `DOP_BUILD_DATE` as build arguments (`build.json` and OCI labels).
- **Backup and restore.** `devops-operator backup [--out <file>|-]` copies every database with `VACUUM INTO` (core may
  keep running) and the other files of the data folder into one `.tar.gz` with a manifest; the key of the
  credential store stays out unless `--include-key`. `devops-operator restore <file>|-` refuses while core runs and
  refuses a backup of a newer version; it puts the current content of the data folder aside first. docs/backup.md.
- **No silent downgrade.** A state.db or config.db written by a newer version is refused at open with a message that
  names both schema versions; nothing is read or written with the older build. config.db now records its schema
  version (`meta.schema`, 1).
- **Conversations coloured by urgency** (owner request). Each chat in the Inbox list has a level: critical (a critical
  alert, a failed task), high (a command card or a task waits for a person, a high finding), medium (a task under way,
  a medium finding), low, done (quiet); plain questions stay uncoloured. A stripe, a light tint and a badge
  ("waits for you") show it; `/api/chat` gives `level` and `waiting` per chat.
- **Suggest all on To review** (owner request): beside Fill all, "✨ Suggest all (N)" opens Fill all and starts Suggest with
  AI for every empty blank at once; values still wait for the person's Save and confirm.
- **Suggest with AI for the blanks of starter facts.** Knowledge → To review → Fill all has **✨ Suggest with AI**
  (one run for every fact with an empty blank, a fact at a time: "Looking at 10 facts… 6 suggested, 4 not found",
  the cost, Cancel), and each fact has its own ✨. The profile's model (the chat agent's ModelConfig, else the
  Workspace's) proposes a value only from what dop can read for this profile: its resources (Policy approvers,
  intakes and their channels and projects, tool servers and ssh hosts, credential names, agents, OrgUnits, Services
  and their repositories), the imported docs of the related services, a few files of their repositories read with the
  profile's credentials (CI workflows, Makefile, CODEOWNERS, README, RUNBOOK, deploy manifests; secret files never),
  and its recent tasks and the person's own chat titles. Every value carries its evidence ("acme/billing
  .gitea/workflows/deploy.yml line 12", "Policy default approvers") and a confidence: high and medium are put into
  the empty inputs, low ones are shown greyed with **Use** and never filled in, and with no evidence the blank stays
  empty ("not found"); core drops a value that cites nothing it was given, lowers one whose words are not in its
  evidence and drops one that looks like a secret. Nothing is saved: Save and confirm stays the person's action.
  At most $0.05 a fact and $0.50 a run; the daily budget and the kill switch turn it off (it only reads, so dry-run does not); 60 facts
  and 6 runs per person in ten minutes. Audited as `knowledge.suggest` (who, fact, run, model, cost, evidence labels).
  API: `GET /api/knowledge/suggest`, `POST /api/knowledge/suggest`, `POST /api/knowledge/facts/<id>/suggest`,
  `POST /api/knowledge/suggest/<run>/cancel`.
- **SSH: `df` and `findmnt` on any mount point are reads.** `df -h /` asked for a person because `/` is not among the
  folders a host lets the agent read; `df` and `findmnt` only show how full a filesystem is, so any absolute path
  (without `..`) now runs at once.
- **Database clients out of core: the db-runner image** (owner decision). psql and the MariaDB client are no longer
  in the core image (nor in the toolbox, which keeps sqlite3 for files of a checkout). Each sql_query call on
  PostgreSQL or MySQL (a read, the plan and dry run of a proposal, an approved change) runs in a short-lived container
  or pod of the new `images/db-runner` image (bookworm-slim, pinned psql 15, MariaDB client, sqlite3, the entry script
  `dop-db-run`; non-root, read-only root), removed after the call. The login (password, client certificate and key)
  goes to the runner on its stdin only, never in the container or pod spec, argv, env or a file on disk; output is
  capped in the runner and again in core. On Kubernetes the pod has no service account token, small requests and
  limits, `activeDeadlineSeconds`, and a NetworkPolicy of its own that allows egress only to the database's address
  and port while it lives (the workers Role gains create/delete on networkpolicies in the workers namespace). With
  Docker it runs through the docker-proxy (`--db-image`, `--db-network`) on Docker's `bridge` network. Set
  `DOP_DB_RUNNER` (pinned by digest); without it sql_query says PostgreSQL and MySQL cannot be reached, and doctor
  warns. Classification, read-only transactions, dry run and row bound, masking, approvals and audit are unchanged.
- **Docker API version agreed with the engine.** Core spoke Docker API 1.43 always; Docker 29 refuses anything below
  1.44, so workers (and now db-runners) could not be created there. Core asks `GET /version` once and speaks 1.44,
  or the engine's minimum or maximum when 1.44 is outside them.
- **An issue from the chat.** In any conversation of the Inbox (and a task's or finding's chat) **+ Issue** in the chat
  header or `/issue [instruction]` opens a draft card: the chat model writes title and body (What, Why, Acceptance,
  links back) from the conversation; edit them, pick the repository (gitea intakes and the repositories of the
  workspace's gitea-token credentials; Jira and Linear intakes too), labels, **Let dop take it** (the intake's label,
  so dop works on it as a task) and an assignee; **Regenerate** with an instruction; **Create**. It goes out through
  the outbox with the existing Gitea, Jira and Linear clients; `Policy.outbox.issueTier: W1` makes it an approval card
  for an approver (solo owner supported). The chat shows the issue with its link and, once dop takes it, a free
  question continues as that task's chat. The agent may only suggest one (a card). Audited (`chat.issue.*`).
  SPEC §5.10.14, docs/settings.md.
- **Easier facts.** A starter fact's blanks are inputs right in its sentence under Knowledge → To review, with the hint
  as placeholder and a visible "Fill in the blanks, then Save and confirm"; **Save and confirm** (or Enter in the last
  blank) saves the text and confirms it in one action, recorded as an edit and a confirmation by the same person.
  *Not needed* sets one aside. **Fill all** lists every fact with blanks: Tab moves through them, "7 of 10 filled",
  one button saves and confirms the filled ones and skips the rest. Names dop already knows (the Policy's approvers,
  the Slack intake's channels and groups, tracker projects, tool servers) are offered as chips for a blank.
  **Quick add**: one line on every Knowledge tab and service page, with where it applies (the node in view, else the
  company) and optional chips Rule / Where things live / Contact / How-to; Enter adds it, confirmed at once as before.
  **+ Fact** on map cards and tree nodes. API: `action: fill`, `POST /api/knowledge/facts/fill`,
  `GET /api/knowledge/suggestions`, `topic` on a new fact.
- **Knowledge opens on Overview**, the map, as Fleet does; then Tree, To review, What a task gets. `#knowledge/map`
  still opens it, the tree is at `#knowledge/tree`.
- Connections, SSH key pairs, host keys and source tokens: anyone signed in may add, change or delete them (audited by
  name). A Policy can limit this with `approvers.connections`. Credentials and other resources keep their approvals.

- **Knowledge → Map is a sphere now**, like the Fleet map: the company at the north pole, then bands of departments,
  teams and services, each team's services right below it; repositories and environments just under their service.
  Drag turns it (with inertia), the wheel or +/− zooms, it turns slowly by itself while nothing is selected (never with
  reduced motion). Far nodes are smaller and paler; the tree runs as thin arcs along the sphere and `dependsOn` as
  violet arcs lifted off it with an arrow. Labels show for nodes in front and for the selected node and its
  neighbours. A click, the search, the list under the map and the links in the card turn the node to the front and
  open the same card. *Sphere | Rings* switches to the flat rings (remembered in the browser).
- **Full screen for both maps** (Fleet and Knowledge): a button under the zoom buttons. It uses the browser's full
  screen, or covers the page where that is missing (iPhone Safari); the same button or Esc leaves. The card floats
  over the map (a bottom sheet on a phone); on the Knowledge map search, *Colour by* and the satellites switch stay.
  Live updates wait while a map is full screen.
- **+ Add** in the headers of Settings (every tab), Fleet and Knowledge, to `#config/new` (Fleet: connect a system;
  Knowledge: the org tree). Before, the only way was *New resource* at the bottom of Settings → Setup.
- **SSH hosts as a tool.** A ToolServer of `type: ssh` lists servers (name, address, account, port, jump host,
  environment, production) and gives agents one tool, `ssh_run {host, argv, why}`. Core connects with the key of an
  `ssh-key` Credential; the agent never sees it. Commands are argv, never shell: pipes, `;`, redirections and `$(…)`
  are refused. Built-in rules make read-only commands R, a few reloads W0, changes W1, and refuse destructive ones
  (rm -rf /, mkfs, dd to a device, reboot unless lifted, sshd/authorized_keys/sudoers, firewall flush); unmatched
  commands are W1; `sudo -n` only where listed; production hosts raise W0 to W1 and W1 to four eyes. In the chat a
  change is a card with the exact command, Approve and Reject (also in the Inbox); approved, core runs it and the
  agent checks the result. Host keys are pinned after the person compares the fingerprint core scanned; a changed key
  stops the host with a critical alert and is never accepted by itself. The Credential form makes an ed25519 key pair
  in dop (the private key only in the encrypted store) and shows the `authorized_keys` line with `from="…"` and no
  forwarding. Templates `tools-ssh-hosts`, `cred-ssh-key`, `agent-linux-admin`, `pb-service-down`, `pb-disk-cleanup`
  and the starter pack "Linux servers over SSH". API: `POST /api/ssh/keygen`, `POST /api/ssh/keyscan`,
  `GET /api/ssh/key`, `GET /api/ssh/defaults`, `POST /api/chat/ssh/approve|reject`. SPEC §5.10.12, docs/settings.md.
- **Databases: PostgreSQL, MySQL, sqlite** (SPEC §5.10.13). ToolServer `type: postgres | mysql | sqlite` with `db`
  (host, port, database, tls verify-full by default, environment, production, visible columns, maxRows, timeout) and a
  Credential `type: db-login` (user and password or client certificate, an optional read-only login), core only. One
  tool, `sql_query`: a tokenizer per dialect puts each statement in R (runs at once in a READ ONLY transaction, as the
  read login, with a timeout and row and byte caps, secret- and PII-looking columns masked), W1 (a proposal: EXPLAIN and
  a dry run that is rolled back give the estimate and the row bound; a person approves the exact SQL, server, database
  and user from a card in the chat or the Inbox, four eyes on production, solo owner supported; core runs it once in a
  transaction that rolls back above the bound) or never (server files and programs, roles, ALTER SYSTEM, transaction
  control, DROP DATABASE on production, client meta-commands, mixed statements, and more). Core reaches the server only
  through the egress allow-list and never at loopback or metadata addresses; sqlite runs in the task's worker. API:
  `GET /api/db/changes`, `POST /api/db/changes/<id>/approve|reject`. Templates `tools-postgres`, `tools-mysql`,
  `tools-sqlite`, `cred-db-login`, `agent-dba`, `pb-slow-query`, `pb-db-disk`, `pb-data-fix` and the starter pack
  *Postgres/MySQL operations*. The core image gets psql and the MariaDB client, the toolbox image psql, mysql and
  sqlite3 (pinned Debian packages).
- **Knowledge → Map** (`#knowledge/map`): the knowledge tree as a picture, next to the Tree tab. The company sits in
  the centre, departments, teams and services on rings around it, repositories and environments as small satellites of
  their service. A service is bigger the more facts and doc chunks it has; a hollow node knows nothing yet; an orange
  dot counts the facts waiting for review. Grey curves are the tree, violet arrows are the services' `dependsOn`.
  Hover lights a node and its neighbours; a click opens its card (place in the tree, owners, counts, the three best
  facts, docs import, use by tasks in 7/30 days, dependencies both ways, the tasks that used it, *Open* and *Preview a
  task*). Search focuses a node; *Colour by* switches to use in 7 or 30 days (from the recorded step context) or to
  the age of the docs. Drag to move, wheel or +/− to zoom; a list of the same nodes under the map works with Tab and
  Enter; no inertia with reduced motion; the card is a bottom sheet on a phone. Rings rather than the Fleet sphere: a
  tree reads from the centre out and nothing hides on a far side. API: `GET /api/knowledge/map` (read-only, this
  profile only). The Fleet and Knowledge maps share their colours and zoom buttons.
- **Profile templates.** Settings → Profiles → + New profile has *Start from a template* next to *Start empty* and
  *Copy from*: AWS (Kubernetes + Terraform), Google Cloud (Kubernetes), GitHub, self-hosted Gitea or GitLab, or rules
  and a model only. You pick the rules (*Careful*: every write approved, four eyes in prod; *Sandbox*: W0 on its own,
  W1 approved; *Read-only*: dry run), the model (subscription, API key or none), the starter pack's inputs and, if you
  like, the org starter. *What will be created* lists the profile's own resources and every pack item as it will go in
  the new profile, with the next steps: the connections its credentials need, linked to the connection form of the new
  profile with the name filled in. Making the profile stays W1 for a second person; once approved it starts with the
  rules and the model, and the packs are added there in the name of the person who asked: W1 items become proposals,
  items that use them wait, existing names are skipped. The card says what the template did. API:
  `GET /api/profiles/templates`, `POST /api/profiles/plan`, `template` in `POST /api/profiles`. New rules templates
  `rules-careful`, `rules-sandbox`, `rules-read-only`.
- **Knowledge templates.** An empty Knowledge tree offers *Small company* (one platform team, two services), *Product
  company* (platform + two product teams, five services) and *Agency* (one team per client), with the names and each
  service's repository as inputs (the repository goes to `match.repos`); a team gets *+ Service from a template* (web
  service or API, background worker). Each brings starter facts that are placeholders with `[to fill: …]` parts: they
  wait under To review, marked *to fill*, and cannot be confirmed until filled in. API:
  `POST /api/templates/knowledge/plan|apply`. Pack items and facts take `when: { input, set: true }`.
- The connection form takes the name from the address (`#connection/new/<provider>/<name>`).

- **Templates and starter packs.** `#config/new` asks what you want to add (connect a system, teach a task, add a skill,
  tickets, knowledge, model, rules), then shows ready templates (Blank last), then a short form with the template's
  inputs only, a live list of what will be created and which items need a second person, and the YAML under
  *Advanced*. A catalogue of 64 DevOps templates ships with dop (`packages/resources/templates/`): tool servers for
  kubectl (read and write split), Helm, Argo CD, Terraform, aws, gcloud, az, GitHub, Gitea, GitLab, Bitbucket and
  Prometheus; credentials that only name a stored connection; agents (Kubernetes debugger, Terraform specialist, CI
  fixer, incident commander, cost and security reviewers, release manager, Helm/Argo CD operator); twelve playbooks
  (crashloop, scale, rollback with four eyes in prod, secret rotation by core, certificates, disks, red CI, Terraform,
  access requests, new repositories, post-incident drafts, dependency bumps); intake, models, rules and the org tree.
  Five starter packs (AWS, GCP, GitHub, self-hosted Gitea/GitLab, org starter) list exactly what they make and skip
  names that exist. Everything goes through the normal checks: W1 items become proposals, and items that use a
  proposed one wait and are made when it is approved (dropped when rejected). API: `GET /api/templates`,
  `GET /api/templates/<id>`, `POST /api/templates/plan`, `POST /api/templates/apply`. An agent's `instructions` may
  now be the text itself instead of a file.
- **kubeconfig of a ServiceAccount in core's own cluster** (SPEC §9.1.3): Credential `type: kubeconfig` with
  `cluster: in-cluster` and `kubeServiceAccount: <namespace>/<name>`. For each grant core asks the TokenRequest API,
  with its own service account, for a token of that ServiceAccount that lives `ttl` (default and minimum 10m, at most
  1h); the worker gets `~/.dop/kube/config` (the token, the cluster's CA, `https://kubernetes.default.svc`; no exec
  plugin) and `KUBECONFIG` / `KUBE_CONFIG_PATH` (Terraform's `kubernetes` backend and provider). The token is
  redacted everywhere and cannot be revoked early: it expires. The API server host is in the step's egress grant
  only while the step holds the credential; worker pods keep `automountServiceAccountToken: false` and reach it
  through core's egress proxy, so their NetworkPolicy does not change. Never core's own service account, never
  kube-system. New `devops-operator kube token-manifest <ns>/<sa> …` prints the Role (create on
  `serviceaccounts/token`, limited by `resourceNames`) and RoleBinding for core; `doctor` checks each such credential
  with a SelfSubjectAccessReview. Example for Terraform state in a Secret: `kubernetes/terraform-state/`. The
  kubeconfig minter (eks/gke too) is now registered in core.
- **Solo owner mode** (`DOP_SOLO_OWNER=<name>`, set where core is installed only). When one person uses the install, a
  change that waits for a second person no longer waits forever: that person approves their own W1 config change,
  operator connection, four-eyes task step or operator settings change with a separate "Approve my own change (solo
  owner)" button and the resource or step name typed to confirm (API: `{ solo: true, confirm }`). On only while the
  users who sign in with a code are exactly that name; tokens never self-approve; approver roles still apply; no delay.
  Audit `solo: true, self: true`, "self-approved (solo owner)" in the histories, a "Solo owner" badge in the header,
  and a `doctor` line.

- **One dropdown for the whole dashboard.** Every native `<select>` is now the page's own dropdown (`dd()`): a button with the
  value and a chevron, a list in a popover with a muted second line per option, group headers, and a search box when there are
  more than 8 options. The Knowledge preview task picker shows key, title, state and age, open tasks first; the Settings forms
  show what each value means under it. Keyboard and screen readers as a select-only combobox (Up/Down/Home/End/Page keys,
  Enter, Escape, Tab, typeahead); it closes on a click outside or a scroll of the page, flips up when there is no room below,
  and is a sheet at the bottom on a phone. Light and dark, reduced motion. Live redraws wait while one is open. Replaced: the
  Knowledge preview task, the fact's place, a task's service, the operator settings (SKT mode and approval), every select
  of the resource forms in Settings, the Alertmanager host and group-by filters, the To send versions, and the profile
  pickers (copy from, copy/move to), and the step filter of a worker screen.

- **SKT settings page redesigned** (`#op/skt/<source>/settings`). While changes are off for the cluster a calm banner says
  so and why ("dop only reads it; turning them on needs a person"), and every control is shown read-only with that
  reason instead of controls that did nothing. With changes on, "Review and save" shows exactly the lines that will be
  proposed and that saving makes a W1 proposal for a second person; after saving the page keeps a link to the proposal
  and its state. The parameters a TuningPolicy may change are a grouped picker (network, CPU and interrupts, memory,
  disk, files and processes): "Select all", a tri-state box with counts per group, a filter, and a card per parameter
  with its key, what it does, the value the nodes run now, the value a detector proposes, the kernel default and a risk
  badge. The settings API returns this catalogue as `settings.params` with the current values from the nodes and machines.

- Worker screens (SPEC §5.13): the screen of each worker, live and afterwards. Per task core logs, in order, the
  worker it started (pod or container name), step boundaries, the model's visible text, each tool call and its
  result, refused calls, every command (the agent's `run` and `runBy: core`) with its command line, folder, exit
  code, duration and its stdout/stderr streamed as it comes, checkouts, file writes and pull requests. Redacted
  (the task's redactor and the command's env values) before it is stored or sent; whole lines only; ANSI stripped.
  Caps: 16 KiB a chunk, 64 KiB a command's stream, 5 MiB a session (the oldest output is dropped first, commands
  and exit codes never). Fleet → **Workers** lists the running workers (task, worker, step, agent, model, started,
  running for, state) and the history; each opens its screen (follow with pause on scroll up, search, step filter,
  jump between steps, copy). The rail's Work slots lead there; the task's page has a **Session** block. Read-only.
  New setting `spec.sessions.keepDays` on the Workspace (default 30; an hourly cleanup). API: `/api/workers`,
  `/api/sessions`, `/api/tasks/<key>/session`, `/api/tasks/<key>/session/stream` (SSE, resumes from a seq); the
  dashboard's one stream `/api/events` carries `screen` events (task and seq) for the open screen. State
  migration 17 (`sessions`, `session_events`; user_version 19).

- **The final check gets the code again.** Before it, core checks out the plan's repositories again (newest step per folder, read
  only): after a restart the task's worker is a new one with an empty work folder, and the check failed with "can't cd".

- Knowledge tree (SPEC §5.6): what the team knows sits on a tree company → department → team → service →
  repository, environment, cloud account. New resource kinds `OrgUnit` and `Service` (repositories with their docs
  folder, environments, cluster, cloud accounts, `dependsOn`, `match` rules, `toolServers`). At intake plain code finds
  the task's service (repository, alert labels, project, labels; audit `task.service`), shown on the task page where a
  person can change it. Facts (person: confirmed at once, on the page or `remember: …` in the chat; agent:
  `propose_fact`, reviewed first, duplicates side by side; never a secret) and the Markdown of each service
  repository's `docs/` (poller `sync:docs`: only changed files, caps, binary and credential files skipped, secrets
  redacted) are searched with SQLite FTS5 BM25 (`KnowledgeIndex`, vectors later). Triage, the plan and every agent step
  get the knowledge of their service, the always-given facts above it and the best hits of its dependencies, cut to
  `spec.context.knowledgeTokens` (Workspace or Policy, default 2000), in the cached system prompt with citations
  (`F12`, `D7`); agent steps also get `search_knowledge` and `read_doc`. An agent step's tools are its allow-list ∩ the
  service's `toolServers`, never wider. Every call records `step.context` (tokens of instructions, ticket, knowledge,
  tools, history; over budget), shown on the task page and summed in Settings → Tokens. New top-level menu item
  **Knowledge** (`#knowledge`, `#knowledge/service/<name>`, `#knowledge/review` with a badge, `#knowledge/preview/<task>`).
  State migration 16 (user_version 18). The example agents read `[service, ancestors, dependencies]`.

- **Retry after a failed final check checks again.** A task blocked only because the final check failed (every step done) is
  checked again by Retry; nothing that writes runs a second time. Before, Retry refused with "no failed step".
- Inbox rail: the dashboard button of an operator is a small icon (its name in the tooltip and for screen readers).
- **New version bar.** The page carries the build it came from, and the event stream names the running build each time it connects
  (after a deploy it reconnects by itself). When they differ, a bar says "A new version of dop is out" with Reload and Later; the page
  never reloads by itself, so an open draft is kept. The build is `DOP_BUILD` (the image tag) when set, else a hash of the page and code.
- **The final check knows where the work was done.** The verifier of a finished task now gets what the steps did, the checkout
  folders, and the checks core already ran (command, folder, exit code), and is told to run its commands in that folder: a Terraform
  change in `infra/` was checked at the top of the repository and failed with "No configuration files".
- A dashboard for each Prometheus Alertmanager source, `#op/alertmanager/<source>`, in the style of the operators'
  dashboards: counts by severity, the firing alerts (severity, host, since, summary; labels, description and runbook
  on expand), filters and grouping by severity and host, the hosts, the alerts resolved in the last 7 days, and for
  each alert the finding it became in Improve and its ticket or task. Made from the findings only. The
  Alertmanager's own page is linked only when the source has an address; a pushed source says "pushes here". Its
  Settings tab shows the Source's settings with a link to edit it. API: `GET /api/operators/<source>/dashboard|settings`
  now answers for type `alertmanager` too.
- The rail beside the Inbox: every Source with a dashboard has a **Dashboard** button on the right of its row (was a
  small "Open dashboard" text under it); the row still opens Fleet. Fleet → Operators cards use buttons as well.
- Settings → Profiles: room between **+ New profile** (and the new-profile form) and the Profiles block below.
- The header link to the profiles page reads **Profiles** (was "Manage profiles").
- The dashboard's icon is served as real files (`/favicon.ico`, `/favicon.svg`, `/apple-touch-icon.png`): browsers
  that ignore an inline `data:` icon (Safari) and ask for `/favicon.ico` got a 404 before.
- Reviewed replies (SPEC §7.2): every message core writes outside goes through one outbox. Questions, notes on the
  ticket, the root cause of a block, the summary, replies in a task's Slack thread and tickets of the auto-filing rule
  are drafts first; nothing is posted until a person presses Send in the new Inbox block **To send** (amber; the Slack
  asks moved into it, their API kept) or on the task's page. Each draft: where it goes, the text to edit, Send
  (Ctrl+Enter), Regenerate with an optional instruction (versions kept, any can be picked again), Discard. The model
  writes them from the facts in the ticket's language (Russian ticket, Russian reply), short and in plain words: no
  tiers, step or role ids; a text with jargon falls back to a plain template (also used without a model or over the
  budget). A person's edit is the final text; the audit keeps the model's text next to the text sent. Once keys:
  drafted once, sent at most once. New settings on the Policy or Workspace: `spec.outbox.auto` (kinds that may go
  alone, default none), `spec.outbox.notifyApprovals` (default false: no comment on the ticket when a step waits for
  approval; the dashboard shows it), `spec.outbox.style` (tone, formality, signature). The Inbox counter counts the
  drafts. API: `/api/outbox`, `/api/outbox/<id>/send|regenerate|restore|edit|discard`. State migration 15 (`outbox`).
  Changed: the auto-filing rule drafts its tickets (a person sends them) unless `auto` has `new-ticket`; its drafts count
  towards `perDay`. Comment texts changed (plain words); the link line is `Details: <url>`.

- Kubernetes names carry the prefix `dop-`: Deployments `dop-core`, `dop-pollers-intakes|sources|checks`,
  `dop-receiver`; Services `dop-core`, `dop-core-internal`, `dop-receiver`, `dop-egress`; their service accounts,
  NetworkPolicies, Secrets (`dop-store-key`, `dop-sign-in`, `dop-poller-*`), the claim `dop-data`, the ConfigMap
  `dop-agents` and the cluster roles (`dop-read-operators`, `dop-read-cluster`, `dop-changes`,
  `dop-operator-settings`). Task workers run in `hypersurgery-workers` (was `devops-operator-workers`), kept apart
  from `hypersurgery` so core never gets exec on the operators' pods.
- Triage sees each offered playbook's inputs (name, required, `oneOf`, and the new optional `about`) and is asked
  to fill them under those names: a terraform ticket no longer comes back with "What is the change?" after the model
  put the change under names of its own.

- Settings → Profiles (SPEC §9.1.6): make, edit, archive, restore and delete profiles while core runs. A new profile
  is a Workspace with its own data folder, `config.db` and the strictest Policy, or a copy of chosen kinds (models,
  credentials, connections, agents, playbooks, tool servers, rules, intakes, sources) of another profile; a secret is
  never copied, connections come over as placeholders to enter again. Making, archiving, restoring, deleting and
  moving a resource are W1 proposals approved by a second person; then they happen at once, without a restart (the
  new profile's loop, pollers and `/w/<name>/` start; an archived one stops and leaves the switcher). Delete moves the
  data folder to `<data>/.trash/`. Profiles made in the dashboard are kept in `<data>/profiles.json` (0600) and served
  after a restart; `doctor` warns about a name in the folder and the file. Resource pages get *Copy to profile…* and
  *Move to profile…*; the header switcher a *Manage profiles* link; Setup shows the profile it belongs to; the Pollers
  page says that a new profile's pollers run inline until a pod with `--ws <name>` beats. API: `/api/profiles/manage`,
  `POST /api/profiles…`, `POST /api/config/transfer`. Workspace gets an optional `description`. No migration.

- The dashboard calls itself **dop**: page title, the top bar and the sign-in page.
- Retry of a task that was blocked before it had a plan (no playbook fitted, triage refused the pick) triages it
  again with the playbooks there are now, instead of refusing with "has no plan". Audited `task.retriage`.
- One namespace, `hypersurgery`, for devops-operator and the operators it installs (Alert, SKT, Subnet): the
  manifests in `kubernetes/`, the install commands of Settings → Operators and `operators access` default to it
  (`HOME_NAMESPACE`). Task workers keep their own namespace, `devops-operator-workers`. With SKT installed the
  namespace is pod-security privileged because of its agent; devops-operator's own pods stay restricted. Moving an
  existing install: docs/install.md.
- Pollers, the gaps of the split (SPEC §11.1.1):
  - Waits as a pollers group `checks` (`poller --group checks`, Deployment and compose service `pollers-checks`): a pod
    looks at the CI checks, ticket status, HTTP and DNS waits for core. Core keeps their state, deadlines, quota and
    wake-ups and hands a pod only the waits due now, each for three heartbeats and with the sign-in of its own service
    only; clock-only waits stay in core; core looks itself again when the pod is silent. GitHub and Jira waits now sign
    in with the one stored connection of that service, in core too (the header goes to that origin only).
  - `DOP_POLLER_EGRESS=proxy`: poller pods reach their services only through core's egress proxy, with an allow-list
    core builds from each pod's assignment (trackers, Alertmanagers, the Kubernetes API, the targets of waits); a silent
    pod loses its grant. `kubernetes/pollers-egress-proxy/` narrows the pollers' NetworkPolicies to core's internal
    port, the proxy port and DNS; `compose.pollers-proxy.yaml` does the same with an internal network. The default
    (`direct`) is as before.
  - Receiver: its own limits (a token bucket per source and one for all, 429 with `Retry-After`; `--rate`, `--burst`,
    `--rate-all`, `--burst-all`, `--max-body`), header and request timeouts; 2 replicas in Kubernetes (stateless; the
    same webhook through both is one alert).
  - `devops-operator toolbox pin`: the digest of `DOP_TOOLBOX` from Docker, the node's containerd or the registry, and
    the `DOP_TOOLBOX=…@sha256:…` line to pin it.
  - The Kubernetes manifests moved to `kubernetes/base/` (`kubectl apply -k kubernetes/` is unchanged):
    `kubectl apply -k kubernetes/pollers/` failed, because kustomize refuses an overlay inside its base's folder.
    `DOP_POLLER_TOKENS_DIR` and the projected Secret take a fourth token, `checks` (create Secret `poller-checks`).

- Plan again (SPEC §8.2): when the apply step of a `runBy: core` plan is refused because its plan file is gone (core
  restarted between approval and apply) or its hash or commit changed, the task is Blocked with that reason and
  **Plan again** (Inbox → Blocked, the task page; `POST /api/tasks/<key>/replan-step {step}`). Core reruns the plan
  step, records the new hash and commit, and asks for a new approval of the apply step; the old one is withdrawn and
  never counts. Audited `step.replan`; the apply still runs at most once.
- Improve: the tag cloud uses the chat's topic vocabulary and colours (`topic` on each tag, `topics` on
  `GET /api/improve`), with a topic filter row; free tags that fit no topic show grey under Other.
- Inbox → Today: a task's timeline row opens its chat in the right-hand column, with a small link to the task page.
- Auto-filing to Linear sets the rule's labels: looked up by name, created in the team when the key may, else the
  ticket is filed without them and `finding.ticket` says why. The Policy no longer refuses labels for a Linear intake
  (a label it reads by still is).
- Gitea connection test: a token with repository scope but no `read:user` (403 on `/user`) is tested by reading the
  first repository its Credentials or Intakes name (or the new optional *Repository for the test*); it fails only when
  that read fails too.
- Narrow screens (390 px): the Inbox's chat stacks below the items instead of a drawer, wide tables scroll inside
  their column, the top bar and Settings tabs stay within the screen; a browser test checks it.

- Chat: topic tags on conversations (SPEC §5.10.8). Each conversation gets up to 3 tags from one fixed vocabulary
  (`k8s`, `cicd`, `cloud`, `network`, `dns-tls`, `security`, `database`, `observability`, `cost`, `access`, `release`,
  `incident`, `docs`, `management`, `other`; `TOPICS` in core). They come from the context (a task's triage themes,
  playbook and title; a finding's or alert's labels, kind and severity), then from English and Russian keyword rules over
  what the person wrote (again on every question), and only when nothing hit from a `Topics:` line the model adds to its
  first answer (no extra call). A person adds or removes a tag from the menu on a chip; theirs win (`chat.tagged` in the
  audit). The Inbox chat list shows coloured chips and a filter row with counts; the conversation header shows its chips.
  API: `tags`, `topics` and `counts` on `GET /api/chat`, `?tag=` filters, `POST /api/chat/tags`. State migration 14
  (`chat_tags`).

- Health: a deleted credential no longer shows as failed (its last probe was still listed).

- Gitea tools: `file` reads at a short commit id (cd94cf2) too; Gitea's contents API wanted the full one and answered "not found". `commits` shows the diff of a commit (`diff: "true"`), of one path in it (`path`), or of the commits from `base` to `ref`.
- Dashboard pages are in coloured blocks: an accent bar, a tinted header strip with a dot and the title, a faintly
  tinted body. Six tones, one meaning each on every page (amber = needs a person, rose = findings and incidents, slate
  = how it works, teal = what it did, indigo = proposals and the chat, green = healthy); light and dark variants, title
  text AA. Improve (what keeps coming back, Proposals, Playbooks and tags), the Inbox tabs and the chat header, Fleet,
  the Setup questions, Services, Agents & models, Pollers, Tokens, Health and the operator dashboard panels use them;
  a top-level heading of a page starts a block by itself.

- Pollers in their own pods (SPEC §11.1.1): `devops-operator poller --group intakes|sources` reads the Jira, Linear and
  Gitea intakes, the Alertmanagers core asks and the operators in the cluster for core, and pushes what it read over a
  new internal API; core stays the only database writer and keeps every decision. `DOP_POLLERS=external` on core
  (default inline: nothing changes); a group no pod beats for (3 missed heartbeats, or 60 s after start) is run by core
  again, shown on Settings → Pollers (where each poller runs, the pods and their heartbeats), Health and doctor.
  Poller tokens (`api token add-poller`, `DOP_POLLER_TOKENS_DIR`) open only the internal API; `serve
  --internal-listen` puts it on its own port. `devops-operator receiver` serves the Alertmanager webhook apart from
  the dashboard. `kubernetes/pollers/` (Deployments `pollers-intakes`, `pollers-sources`, `receiver`, each with its
  own token, service account and NetworkPolicy) and `compose.pollers.yaml` (the same as compose services, macOS too).
  `operators access --service-account <name>` binds under a name of its own, so it no longer replaces core's binding.
- Triage offers a ticket only the playbooks that fit its intake (SPEC §7): a Gitea ticket is no longer offered a
  GitHub-only playbook (whose every command was refused). The fit comes from `Playbook.spec.providers` (new; `[]` =
  provider-neutral, set on the example `p0-unknown`), else from the agent's ToolServers and Credentials. New
  `Intake.spec.playbooks` pins the list (checked when saved). The task records what was offered and why others were
  left out (`triage.offered`, shown on the task page; `GET /api/tasks/<key>` returns `offered`). A playbook the model
  names that was not offered never runs: the task is Blocked (`triage.refused`); it used to throw.
- A step ends `done` only on success: the agent reports `step_result` (`done | blocked | failed` + reason); core forces
  `blocked` when it reported nothing, when every tool call of the step was refused or failed (credentials that could not
  be minted), or when the required output of new `steps[].expects` (`comment`, `pull-request`) is missing. A blocked
  step stops the task in Blocked (`step.blocked`, posted on the ticket once) and shows in the Inbox with **Retry step**;
  it used to be marked done and the task went on. `ScriptedModel` reports `done` unless the script says `outcome`.
- The approval comment on a ticket names only the channels that exist: "Approve in the dashboard." without Slack (it
  always said "the Slack thread or the dashboard"); the same for "retry the step from …".
- An Intake's default environment also applies when a task without an environment is planned again or retried.

- API: approve, reject, retry, stop and the task page work for a git host's task key (`owner/repo#12`, encoded in the path); they answered "not found".

- Chat: the chat of a task whose key has a slash or a hash (a git host's `owner/repo#12`) opens; it was refused.
- UI: a favicon and a home-screen icon (the brand mark).

- Fleet → Servers: checks that name a site or an address (certificate, HTTP probe) are no longer shown as servers; they
  get their own list "Sites and addresses" (`GET /api/fleet/servers` returns `addresses`).
- Settings: agents and models have one place, the tab **Agents & models** (was System components), now with whether
  each model works and New buttons. Services no longer repeats the agents table; Setup points to the tab instead of
  listing Agent and Model groups.

### Added
- Chats in context (SPEC §5.10.8): a conversation is about a task, a finding or alert, a Slack ask, or a free question;
  one per person and context (state migration 13). The Inbox chat column follows the selected item; with nothing
  selected it lists the conversations as Tasks · Incidents · Questions with "Ask a question". A task's page shows its
  chat beside it; "Discuss" on an Improve finding opens its chat in a drawer. Unread answers are marked. The model gets
  the context (task plan, steps, events, ticket; finding data, labels, annotations) in its system prompt; a change it
  proposes is linked back to the context. `GET /api/chat/about?context=…`, `POST /api/chat` takes `context`.
- Fleet split into tabs: **Overview** (the map with a filter by kind, and a summary of operators, servers, clusters
  and firing alerts), **Operators** (one card per source and DevOps Operator, no machines inside), **Servers** (one
  card per host, joined by name from the skt-agent report, the Alertmanager alerts and the findings; a page per server
  with parameters default → tuned, the 24 h curve and events) and **Clusters** (the own cluster with its nodes and
  operators, and the clusters not read yet; a page per cluster). `GET /api/fleet/servers[/<name>]` and
  `GET /api/fleet/clusters`, pure reads. The rail's `#fleet/<source>` opens the Operators tab with that card marked.
- Steps core runs itself (SPEC §8.2): a playbook step with `runBy: core` and `run` (`server`, `commands`, `dir`,
  `timeout`, `planFile`, `plan`, `verify`). Core runs the fixed commands in the task's worker without a shell; the
  model is not called and gets no tool for them. The step's credential is minted for each command and revoked after
  it; egress of the step's ToolServer; output redacted into the task. A plan step records the plan file's sha256 and
  the checkout commit (`plan.saved`); the approval of the step that applies it binds both, and core refuses when
  either differs. Once per plan version, also across a restart (`step.core-run.started`); kill switch and stop
  honoured; dry-run shows what would run. Audit `step.core-run`, `step.core-run.refused`.
- `p6-terraform-change-gitea`: core plans the pull request's branch (`plan-pr`) and, after approval, applies exactly
  that plan and checks `terraform plan -detailed-exitcode`.
- `Workspace.spec.dashboardUrl` (optional, https): filed tickets end with a link to the finding on Improve
  (`#improve/<finding>` opens it), comments core posts on a task's ticket with a link to the task. No link without it.
- `Intake.spec.environment` (optional): the environment of a ticket from that intake that names none, instead of the
  strictest rule; never over a named environment; the task records why (`task.environment`).
- Operator dashboards (SPEC §5.11.2): `#op/skt|alert|subnet/<source>` rebuild the dashboards of SKT, Alert and
  Subnet Operator from the objects devops-operator reads (`GET /api/operators/<source>/dashboard`); a panel the
  objects have no data for says so. "Open dashboard" on the Fleet card, the rail and the Fleet map.
- Operator settings: `TuningPolicy`, `AlertScope` and `NetworkScope` in a form and as YAML; a change is shown field by
  field and proposed as a W1 cluster change (`operator-settings`, a second person approves, namespace allow-list,
  uid and generation tested). With changes off it is refused and nothing is written.
  `devops-operator operators access settings` prints the ClusterRole.
- Step `checkout` (SPEC §8.1): core downloads a repository at a ref (Gitea archive, GitHub tarball) with its own
  token and puts the files into the task's worker under `/work/repo`; the token never enters the worker. Limits,
  credential files left out, audit `repo.checkout`. `stage_file` without content takes a file from the checkout;
  a cli ToolServer's `workdir` sets the folder its commands run in.
- Playbook `p6-terraform-change-gitea` (`examples/gitea`): checkout, change, `terraform plan` in the worker, a
  pull request on Gitea with the plan, apply waiting for approval.
- Improve: findings become tickets by a rule, `Policy.spec.improve.autoFile` (tracker, kinds, minSeverity, perDay,
  labels, project, issueType). Exactly once per finding, also against "Create ticket" and across a restart (state
  migration 9); a daily cap; nothing is written in dry-run, with the kill switch on or with the intake off. Gitea
  labels by name and Jira labels on the filed ticket. Improve and Settings show the rule (SPEC §5.11.3).
- **Pollers** page (`#pollers`, `GET /api/pollers`): every component that talks to a service by plain code (ticket
  intakes, comment readers, Slack sorting, watches, operator reads, the flow scan, credential checks) with its state,
  last run, what it read today, what code settled and what went to the model, and an estimate of the tokens saved.
  Counters per day in `state.db` (state migration 10).
- Pollers in detail: charts per component and in total for 24 hours (by hour), 14 or 30 days (by UTC day): runs and
  errors, items read, settled by code or handed to the model, tokens saved (estimate); inline SVG with the numbers on
  hover and keyboard focus. A page per component (`#settings/pollers/<id>`, `GET /api/pollers/<id>?range=`) with what
  it does and why that saves tokens, the API calls it makes (method and path template), interval and backoff, its
  settings and its last 50 runs (time, duration, result, read, by code, to the model); for a watch kind also the waits
  now and the last ones that ended, and how. The watches table moved from Fleet to these pages; Fleet keeps one line
  linking there. The Pollers pages are under Settings (`#settings/pollers`); `#pollers` redirects. Hourly counters
  and the run ring in `state.db` (state migration 12: `poller_hour`, kept 7 days; `poller_run`, 50 per component).
- Source type `alertmanager`: core reads the firing alerts of a Prometheus Alertmanager (API v2, read-only) every
  minute, with an optional `alertmanager-auth` Credential (connection provider `alertmanager`: basic auth or a bearer
  token), `match` and `exclude` label filters. Each alert is a finding of kind `alert` (one per fingerprint; resolved
  alerts are kept as `resolved` and reopen when they fire again; state migration 11), and each host a point on the
  Fleet map. Each Alertmanager Source is a row on the Pollers page; auto-filing never files a resolved alert.
- Alertmanager Source in push mode, `alertmanager.receive: true`, for an Alertmanager devops-operator cannot reach:
  it sends its webhook (payload version 4) to `POST /api/sources/<name>/alertmanager` on the dashboard's origin. A
  token per source, made by core, stored hashed, shown once, rotated or revoked with
  `devops-operator source token <name> [--rotate | --revoke]` or in Settings → Alertmanager webhooks; it is taken on
  that path only and opens nothing else. 401 / 405 / 413 (1 MiB) / 429 (per source). Pushed alerts go through the
  same mapping as polled ones; a firing alert stays until a resolved push. No push for longer than
  `alertmanager.staleAfter` (default 3h) shows amber in Fleet and on the Pollers row, and resolves nothing.
  An `alertmanager.yml` example with `continue: true` in docs/settings.md.
- Fewer required settings: defaults in one place (`packages/resources/src/defaults.ts`, table in
  `docs/settings.md`) for Workspace, ModelConfig, ToolServer, Credential, Agent, Playbook, Policy and Intake. Defaults
  never widen rights (a missing tool tier is R only for read-only tools, a missing step tier is R, autonomy stays
  dry-run); resources that were valid before load to the same object and hash. A new resource saved in Settings, the
  API or `config apply -f <file>` belongs to the current profile unless shared on purpose. `config show` and the
  editor list what was filled in.
- Settings: a form per kind with plain labels, help, inline checks and reference lists; "New resource" starts from
  templates (Gitea, Jira, Linear, Slack intakes, Red CI playbook, read-only agent, tool servers, credentials…); YAML
  under *Advanced*, the same save path and approvals.
- Settings tabs: Setup, **Services** (`GET /api/services`: every outside service by channel, with the credentials,
  tool servers, intakes and sources that use it and a plain state: works, failing, not checked, never set up),
  System components (agents and models, moved from Fleet), Pollers, Tokens, Health. The top menu loses Tokens,
  Pollers and Health; `#usage`, `#pollers`, `#health` and `#services` lead to the tabs.

### Removed
- The Chat page and its menu item: the chat is beside the Inbox, a task and an Improve finding. `#chat` and
  `#chat/<id>` open the Inbox with that conversation.

## Before 0.1.0: the first build

What 0.1.0 is built on, grouped by area.

### Resources and state
- Eight resource kinds (`Workspace`, `ModelConfig`, `ToolServer`, `Credential`, `Agent`, `Playbook`, `Policy`,
  `Intake`) and `Source`, with JSON Schemas, a YAML loader, cross-reference checks and pinning by content hash;
  `validate`, `get`, `schema`.
- SQLite state per workspace: dedup of seen tickets and posts, step claims with lease and fencing, approvals, an
  append-only audit with a hash chain (`audit verify`, `audit export`), quotas, checkpoints, TTL sweep.
- `config.db` as the source of truth for settings: the folder is imported once; every save is a version with who,
  when and why; history, revert, delete and restore; drift against the folder.
- Resource editor in the dashboard and `config` on the command line: form and YAML, live checks, diff; W1 config
  changes (policy, credentials, wider agents or tool servers) wait for a second person.

### Policy and runtime
- Policy engine: tools to tiers R / W0 / W1 / X, deny lists, environments, approvers, four eyes on production,
  budgets, and the autonomy modes `dry-run` (default), `assisted`, `auto`.
- Task lifecycle with triage, plan and report; Claude through the Claude Agent SDK by subscription, API key,
  Bedrock or Vertex; quota watch and resume after a restart.
- Watches, so a task that waits costs no tokens: GitHub checks, Jira status, HTTP, DNS, time.
- Failed steps are diagnosed (expired session, missing permission) and can be retried; `task show --errors`.
- Tickets run side by side up to a WIP limit.
- Playbooks P0 (unknown ticket), P1 (access request), P3 (new repository), P5 (red CI, with the CI fixer agent)
  and P6 (Terraform change), each tested in dry-run.
- Agents work with their own instructions file; they can ask an external agent over A2A, and use the tools of MCP
  servers (HTTP and stdio) under the same policy.
- Cluster changes (restart, scale, roll back) as approved steps, with rights per namespace.

### Credentials
- Keyring bridge (Go) to the macOS Keychain and the Linux Secret Service; `secret set|rm|ls`.
- Credential broker with leases and revoke at the end of each task: AWS STS, GitHub App, GitHub token,
  Bitbucket, git over HTTPS, kubeconfig without a static token, per-task ssh-agent with destination constraints.
- Stored connections per workspace, encrypted with a key kept apart from the data: Claude, Jira, Linear, Slack,
  Gitea, AWS, GitHub, Bitbucket, git (Azure, Google Cloud and Jenkins stored, not used yet); `connection`.
- Output redaction of every minted and stored value.

### Intake and posting
- Jira Cloud (REST v3): tickets, comments both ways, transitions, worklog, each once across restarts.
- Linear and Gitea issues as tickets; comments on open tickets let a waiting ticket go on.
- Slack Socket Mode: task threads, approve / reject / stop buttons, intake by channels and team mentions, sorting
  by code before the model, reply modes (manual, suggest, auto).

### Workers and isolation
- A worker container per task, through `docker-proxy`, the only part with the Docker socket.
- The toolbox image (aws, gcloud, terraform, kubectl, gh, git, jq, yq), every download pinned by sha256.
- Egress allow-list proxy: per-task token, only the hosts the task's tool servers name.
- Core on the macOS host with workers in Docker (`egress-relay`, `compose.host-core.yaml`).
- Workers as pods on Kubernetes (`--workers kubernetes`), with Role, NetworkPolicies and quota.

### Dashboard and API
- HTTP API with live updates; sign-in with a one-time code (TOTP), personal API tokens, a token from `DOP_TOKEN`,
  or no sign-in for one person on their own machine (`--no-auth`).
- Inbox (approvals, asks, kill switch), Tasks, Chat (read-only questions about the own cluster), Day, Improve
  (flow-scan findings with "Create ticket"), Fleet, Tokens, Health, Settings (Connections, what is read,
  Resources); several work profiles on one address.
- Reads Alert, SKT and Subnet Operator in the own cluster and turns what they say into findings.

### Install and release
- `docker compose up` with the core image; overlays for workers, the keyring bridge and no sign-in.
- Kubernetes manifests for core and the workers (`kubernetes/`).
- `doctor`: Node, resources, config, storage writable, audit chain, sign-in, the model route, secrets, intakes,
  workers, egress, a keyring bridge that answers, autonomy; `--online` tests every stored connection and reaches
  the Claude API, Jira, Slack and Linear.
- Docs: install, the first ticket, Settings, sign-in, releases and signatures.
- Release workflow: images as OCI archives with SPDX SBOMs, the keyring bridge, `SHA256SUMS`, a draft release;
  publishing and cosign signing prepared and switched off.

