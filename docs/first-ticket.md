# The first ticket

After [install](install.md) and `doctor`, give the operator one ticket and follow it. Everything here happens in
dry-run: nothing outside changes.

In Docker, prefix the commands with `docker compose run -T --rm core`; from source, add the folder flags
(`--agents <dir> --data <dir> --ws <name>`).

## 1. By hand

```sh
dop task new PLAT-7 "Resize staging node group" --body "the staging nodes run out of memory every night"
```

- The coordinator (Claude, a small model) triages it: which playbook, which environment, what is missing.
- A ticket with missing inputs goes to **Clarifying** with questions; a ticket no playbook fits is **Blocked** for
  a person (P0).
- Otherwise the plan is written, and the steps run as the policy allows. A step that writes waits in the
  **Inbox** for an approver.
- With workers set up, `task new` only queues the ticket, and `serve` runs it.

Follow it in the dashboard (Tasks → PLAT-7) or in the terminal:

```sh
dop task show PLAT-7                 # plan, steps, approvals, watches, recent audit
dop task show PLAT-7 --errors        # why a step failed, the evidence and the fix
dop task approve PLAT-7 --by anna --roles platform-lead   # the same as Approve in the Inbox
dop task list
```

## 2. From Jira

1. Give the operator a Jira account of its own (an "agent" user), with an API token.
2. Store it: Connections → All sign-ins → Jira, or

   ```sh
   dop connection set jira --provider jira --by anna
   dop connection test jira --by anna
   ```

3. An `Intake` says which tickets are its own:

   ```yaml
   apiVersion: dop.hypersurgery.dev/v1alpha1
   kind: Intake
   metadata: { name: platform-jira }
   spec:
     type: jira
     site: https://<your-site>.atlassian.net
     jql: 'project = PLAT AND assignee = "devops-operator" AND statusCategory != Done'
     pollEvery: 60s
     coordinator: coordinator
   ```

   `dop admin config apply -f intake.yaml --by anna`, and list it in the Workspace's `spec.intake`.
4. `dop admin doctor --online` shows the intake and reaches Jira with the stored token.
5. Assign a ticket to the operator's account. Within a poll it is picked up, once, also across restarts. Out of
   dry-run, the plan and the outcome are posted as comments on the ticket.

Linear and Gitea issues work the same way (`type: linear` with `teams`, `type: gitea` with `repository`); Slack
threads become asks in the Inbox (`type: slack`).

## 3. A red CI (playbook P5)

A ticket like "CI is red on main in team/service" matches P5: read the failing run's log, write the root cause in
the ticket, make the smallest fix on a branch, open a PR, wait for its checks. In dry-run you see the plan and the
reading steps; the writing steps show what they would do. With `autonomy: assisted` each writing step waits for you.

The walk-through with a sandbox repository, a GitHub App and workers is in [run-on-macos.md](run-on-macos.md).

## 4. Then

- When the plans look right, move the workspace from dry-run to `assisted` ([settings.md](settings.md#from-dry-run-to-assisted)).
- The kill switch in the Inbox stops every running task and revokes its credentials.
- `dop admin audit verify data/<workspace>/state.db` checks the audit's hash chain; every command of every
  ticket is in it, under the ticket key.
