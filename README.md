# devops-operator

An AI DevOps engineer, **powered by Claude**, that runs on your own machine (`docker compose up`) and does
routine DevOps work end to end, so a human is no longer the "meat proxy" between Jira, Slack and the cloud consoles.

- **Picks up work by itself**: polls Jira for new tickets (an epic becomes a group of tasks in the UI),
  reads and answers comments, asks clarifying questions.
- **Follows the conversation**: watches Slack channels and threads where the current task is
  discussed and feeds them to the agent working on it.
- **One task, one agent**: every ticket gets its own Claude sub-agent in its own sandbox container. The sandbox
  has the CLI tools the task needs (aws, gcloud, gh, Bitbucket, kubectl, terraform, …) and short-lived
  credentials scoped to that task.
- **Behaves like a teammate**: it has its own Jira and Slack identity, posts plans before acting,
  opens PRs instead of pushing to main, logs work, writes a daily stand-up and hands over cleanly.
- **Safe by default**: read actions run automatically. Changes to non-production run under a policy.
  Production changes wait for a human approval in the UI or in Slack. A list of actions is never allowed.
  Every command is written to an audit log under the ticket key.

AI: Claude first (Claude Agent SDK). It has two access modes: **subscription** (your own Claude login, for personal use) and
**API** (an Anthropic API key, Amazon Bedrock or Google Vertex AI). Integrations are MCP servers, and the operator is
an MCP server itself, so you can drive it from Claude Code. Other model providers may come later behind an adapter.

Status: **design, implementation of v0.1 started**. Specification: [docs/SPEC.md](docs/SPEC.md). Implementation plan: [docs/IMPL-v0.1.md](docs/IMPL-v0.1.md).
Live dashboard concept (made-up data): https://hypersurgery.dev/devops-operator/dashboard/
