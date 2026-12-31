# Architecture

dop is one core that you run yourself, on a laptop with Docker or in a Kubernetes cluster. Claude plans and works each
ticket. Plain code decides what may run, and a person approves the steps that matter. This page shows how the parts fit
together, first as one picture and then in four smaller diagrams. The full text is in the [specification](SPEC.md#5-architecture).

## Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="img/architecture.svg">
  <img alt="DOP Operator: tickets, chat and alerts come in; Claude agents in dop core work each ticket; the policy engine sorts every step into R, W0, W1 or X and a person signs W1; allowed steps run in isolated workers and change your clouds, git hosts, servers and databases" src="img/architecture.svg">
</picture>

| Part | What it is | More |
|---|---|---|
| **dop core** | One process: the dashboard, the API and the MCP server; the coordinator (lead agent) and one Claude task agent per ticket (Claude Agent SDK); the policy engine; approvals and the outbox; the credential broker and the encrypted connection store; the knowledge tree; watches and scans; the egress proxy. It is the only writer of its state. | [SPEC §5](SPEC.md#5-architecture) |
| **State** | One store per profile: tasks, plans, approvals, the hash-chained audit, the knowledge and every version of every resource. Embedded in core, on its data volume (a volume claim in Kubernetes), or a cluster of three replicas. | [backups](backup.md) |
| **Workers** | One short-lived container or pod per ticket, from the toolbox image. No root, a read-only root filesystem, no capabilities. Credentials for one step only. It reaches the network only through core's egress proxy. | [install](install.md) |
| **docker-proxy** | The only service that holds the Docker socket. It creates hardened workers and refuses everything else. In Kubernetes, core uses the exec API in a namespace of its own instead. | [install](install.md#3-kubernetes) |
| **Pollers and receiver** | Plain code that reads trackers, alert sources and the services a waiting task watches, and pushes what it read to core. It needs no model and no database. It runs inline in core, or in pods of its own, in Node or as a small Go binary. | [pollers in Go](pollers-go.md) |
| **On the host** | The keyring bridge reads root secrets from the OS keychain, one item at a time and only allowed ones. The host helper, a container that runs as your user with your CLI config mounted read-only, finds what your machine is already signed in to, by name only. | [keyring](../keyring/README.md), [discover](discover.md) |
| **Read-only sources** | The objects of the Ward, FinOps, SKT, Subnet and Alert operators, Alertmanager alerts, your own cluster's API, and the DOP Cluster Agent in your other clusters. dop lists them and never writes them. | [SPEC §5.11.2](SPEC.md#5112-recommendation-sources-our-other-operators-owner-request-2026-12-04) |
| **People** | The dashboard, the terminal app and MCP clients such as Claude Code. Everyone signs in with a one-time code, a token or a confirmed device, and the audit names who did what. | [sign-in](sign-in.md), [terminal](tui.md), [MCP](mcp.md) |
| **Outside** | The Claude API (or your subscription, Bedrock or Vertex AI), trackers, Slack, git hosts, clouds, your servers, the optional Hyperhands link and the public image registry. dop talks only to the services you connect. | [what data goes where](data-flow.md) |

The tiers are the heart of the model. **R** (read) runs at once. **W0** (a reversible change outside production) runs
as the Policy says. **W1** (production, or a change that grants access) waits for a person, step by step. **X** never
runs: the policy engine blocks it in code, and no text in a ticket can change that.

## A ticket's life

From a new ticket to a pull request and a report. The model is asked only where judgement is needed. Polling,
deduplication, waiting and the tier of each command are decided by code, and they cost no tokens.

```mermaid
sequenceDiagram
    autonumber
    participant T as Tracker (Jira, Linear, Gitea)
    participant P as Pollers
    participant C as DOP core
    participant M as Claude
    actor H as A person
    participant W as Worker
    participant G as Git host

    P->>T: look for new tickets and comments
    P->>C: push what was read (core dedupes)
    C->>C: candidate playbooks, chosen by code
    C->>M: triage: playbook, environment, risk
    C->>M: plan: steps, each with its tier
    C->>H: plan and questions in the Inbox
    alt a W1 step, or a W0 step the Policy holds
        H->>C: Approve
    end
    C->>W: start the worker, mint credentials for this step
    loop each command of the step
        M->>C: run (a tool call)
        C->>C: policy engine: R, W0, W1 or X
        C->>W: exec the command
        W->>G: push a branch, open a pull request (through the egress proxy)
        W-->>C: output, redacted
        C-->>M: the result
    end
    C->>C: verify, wait for CI (a watch, no tokens)
    C->>H: report drafted in the outbox
    H->>C: Send
    C->>T: comment and transition
    C->>W: remove the worker, revoke the credentials
```

- **Intake.** Tickets come from Jira, Linear and Gitea intakes, a Slack ask a person turns into a ticket, the dashboard,
  the CLI, an MCP client or the Hyperhands link. Each ticket belongs to one profile, and so does everything it touches.
- **Triage and plan.** Code narrows the playbooks first (by intake and provider), and the model picks only from those.
  The plan lists every step with its tier, the blast radius and how to roll it back.
- **Approval.** A W1 step waits in the Inbox. With the two-person rule on, the requester cannot approve it alone.
- **Work.** Each step runs in the ticket's own worker. A W0 or W1 step runs exactly once, even after a crash or a retry.
- **Report.** Nothing goes outside before a person presses **Send** in the outbox. The worker is removed when the ticket
  ends, is blocked or is stopped.

The agent pages are described in [agents](agents.md), and a first ticket step by step in [the first ticket](first-ticket.md).

## Trust and data boundaries

What holds a secret, and what leaves your machine.

```mermaid
flowchart LR
    subgraph OUT["Outside"]
        CL["Claude API<br/>or Bedrock / Vertex AI"]
        TR["Trackers and Slack"]
        GH["Git hosts, clouds,<br/>your servers"]
        HH["Hyperhands<br/>(optional link)"]
    end

    subgraph YOURS["Your machine or cluster"]
        subgraph SECRET["Holds secrets"]
            KC["OS keychain<br/>via the keyring bridge"]
            CS["Connection store<br/>AES-256-GCM"]
            KEY["Store key<br/>own volume, not in backups"]
            BR["Credential broker<br/>in memory, per step"]
        end
        CORE["DOP core<br/>policy, approvals, outbox,<br/>redactor"]
        ST["The profile's store<br/>tasks, audit, knowledge"]
        EG["Egress proxy<br/>per-task allow-list"]
        WK["Worker<br/>credentials for one step,<br/>removed at the end"]
    end

    KC -->|"get one item"| BR
    KEY --> CS
    CS --> BR
    BR -->|"short-lived, one step"| WK
    CORE --- ST
    CORE -->|"ticket text, plan, redacted output,<br/>never a credential"| CL
    CORE -->|"after a person presses Send"| TR
    WK -->|"all traffic"| EG
    EG -->|"allowed hosts only, port 443"| GH
    CORE -. "by consent: health, tasks, findings,<br/>never secrets, logs or knowledge" .-> HH
```

- **Secrets live in two places only:** the OS keychain (read through the keyring bridge) or the profile's encrypted
  connection store, whose key sits in its own volume. Core holds a root secret only in memory, only while it mints a
  short-lived credential for one step.
- **The model never sees a credential.** It sees the command, not the secret. Every output passes a redactor before it
  reaches the model, the dashboard or a ticket.
- **Workers reach only what their tool servers name**, through core's egress proxy. Cloud metadata and loopback
  addresses are refused even behind an allowed name.
- **Cloud reads need no keys at all:** dop is its own OIDC issuer, and a cloud trusts it for one read-only role
  ([cloud identity](cloud-identity.md)).
- **What leaves** is the model's requests, what you approve for your own services, and an anonymous image pull.
  No telemetry and no call home. The details are in [what data goes where](data-flow.md).

## Deployment shapes

The same image runs both ways. Only how workers start, and where secrets come from, differ.

### On a laptop: Docker Compose

```mermaid
flowchart LR
    BROWSER["Browser<br/>127.0.0.1:8770"]
    KR["Keyring bridge<br/>OS keychain (optional)"]
    subgraph COMPOSE["docker compose"]
        HELPER["host helper<br/>your config, read-only<br/>(optional)"]
        POL["pollers + receiver<br/>(optional)"]
        CORE["core<br/>data volume, key volume"]
        DP["docker-proxy<br/>the only Docker socket"]
        subgraph NET["internal network, no route out"]
            WK["one worker per ticket"]
        end
    end
    BROWSER --> CORE
    KR -->|"unix socket"| CORE
    HELPER -->|"unix socket"| CORE
    POL -->|"push"| CORE
    CORE -->|"create, exec"| DP
    DP -->|"start"| WK
    WK -->|"egress proxy"| CORE
```

- `compose.yaml` starts core alone: a dry-run, where commands run on the core host with no credentials.
- `compose.workers.yaml` adds the docker-proxy and the workers. `compose.keyring.yaml` adds the keyring bridge, and
  `compose.pollers.yaml` the poller processes. `dop local up --discover` adds the host helper.
- On macOS, core can run from source to reach the Keychain, while the workers stay in Docker
  ([run on macOS](run-on-macos.md)).

### In Kubernetes

```mermaid
flowchart TB
    subgraph CLUSTER["Your cluster"]
        subgraph NSCORE["core namespace"]
            CORE["core Deployment<br/>1 replica, volume claim,<br/>store key from a Secret"]
            PI["pollers: intakes,<br/>sources, checks"]
            RCV["receiver<br/>2 replicas"]
            OPS["Ward, FinOps, SKT,<br/>Subnet, Alert operators"]
        end
        subgraph NSW["hypersurgery-workers"]
            WP["worker pods<br/>NetworkPolicy: only the<br/>egress Service and DNS"]
        end
        AM["Alertmanager"]
    end
    subgraph OTHER["Your other clusters"]
        CA["DOP Cluster Agent<br/>read-only, dials out"]
    end
    PI -->|"internal port, push"| CORE
    AM -->|"webhook"| RCV
    RCV --> CORE
    CORE -->|"Role in this namespace only:<br/>pods, pods/exec"| WP
    WP -->|"egress Service"| CORE
    OPS -.->|"objects, read only"| PI
    CA -->|"HTTPS out"| CORE
```

- `kubectl apply -k kubernetes/` applies core and the workers' namespace with its Role and NetworkPolicies. The
  `kubernetes/pollers/` overlay adds the poller Deployments and the receiver, and `kubernetes/pollers-go/` runs them as
  the Go binary.
- Core needs no cluster-wide rights for workers. Reading the cluster and the operators is granted separately, and
  changes such as a restart or a scale are approved plan steps.
- Clusters where dop does not run join through the DOP Cluster Agent. It connects out over HTTPS, so the cluster needs
  no open port, VPN or kubeconfig in dop.

Step by step: [install](install.md), [Kubernetes](install.md#3-kubernetes).

## Read more

- [Specification](SPEC.md): the full design and the decisions behind it.
- [Settings](settings.md): the resources (Agent, Playbook, ToolServer, Credential, Policy, Intake, Service).
- [Knowledge](SPEC.md#56-shared-memory-the-knowledge-tree-owner-decision-2026-12-18-built): the tree of facts and docs,
  the review queue, the second opinion and the arbiter.
- [Gitea tasks](gitea-tasks.md), [MCP server](mcp.md), [cloud identity](cloud-identity.md), [discover](discover.md).
