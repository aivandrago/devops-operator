# What data goes where

dop runs on your machine or in your cluster. Its state (tickets, plans, approvals, the audit chain, settings and the
stored credentials, encrypted) stays in the data volume. Nothing is sent to us.

## What leaves

| To | What | When |
|---|---|---|
| The model: Anthropic (API or Claude subscription), or Bedrock / Vertex in your account | the ticket's text, the agent's instructions, what the agent read to plan (command output, file excerpts, logs, diffs), within each request | while a ticket is worked on, a chat is answered, a message is triaged |
| Your own services you connected: Jira, Slack, GitHub, Bitbucket, Linear, Gitea, Alertmanager, cloud APIs, Kubernetes, SSH machines, databases | what the step does there: a comment, a status, a pull request, a read, an approved change | only the ones you set up, only what the Policy and the tier allow |
| Our public registry (`registry.hypersurgery.dev`) | an anonymous image pull | install and upgrade |

The model calls are the only data that leaves your network for a service you did not set up yourself (and with
Bedrock or Vertex, not even that). dop never puts a stored credential into the model's context: a step that needs one gets it injected
into its own container or pod for the time of the step; the model sees the command, not the secret.

## What does not leave

- No telemetry, no usage reports, no crash reports, no update check.
- The licence (when switched on) is checked offline against a key built into the image: no call home, ever.
- Backups are files you write where you choose; the key of the stored credentials is kept out of them unless you
  ask (`backup --include-key`).

## Inside the install

- Core talks to the model and to your services; each ticket step's commands run in a worker container or pod of the
  toolbox image, which reaches the network only through core's egress proxy (a NetworkPolicy or Docker network
  enforces it), and only the hosts its tool server allows.
- Every step, approval and credential use is in the audit chain (`dop admin audit verify`).
