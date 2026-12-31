# Requirements

## Where it runs

| | Tested with | Minimum |
|---|---|---|
| Docker (one machine) | Docker 26, Compose v2.26, Debian 13 | Docker 24 with Compose v2 |
| Kubernetes | k3s 1.37, single node | any conformant cluster with NetworkPolicy support (Calico, Cilium, k3s' built-in) |
| From source | Node 22 | Node 22.5 (`node:sqlite`) |

CPU: amd64. The images are built for one architecture; arm64 is built on request.

## Sizes

| | Requests | Limits |
|---|---|---|
| core | 0.1 CPU, 512 MiB | 1 CPU, 2 GiB (core about 300-450 MiB, plus 150-250 MiB for each model call running: at most `DOP_MODEL_PROCESSES`, default 4) |
| each worker pod or container (one per running ticket step) | 0.1 CPU, 128 MiB | from the worker pool; the workers' namespace has a quota of 10 pods, 2 CPU / 4 GiB requested, 10 CPU / 12 GiB limits |
| data volume | 5 GiB | a real filesystem (not NFS), one writer |

Images: core about 325 MB, toolbox (git, kubectl, terraform, cloud CLIs) and db-runner are pulled on first use.

## Network

- Inbound: the dashboard and API on port 8770, behind your TLS proxy or ingress (it answers plain HTTP itself).
  Set `X-Forwarded-Proto: https` at the proxy; dop then sends HSTS. Webhooks (Alertmanager, for example) come
  to the same port, `/api/sources/…`.
- Outbound from core: the model (Anthropic API or the Claude subscription, or Bedrock or Vertex in your cloud) and
  the services you connect. See [data-flow.md](data-flow.md).
- Outbound from workers: only through core's egress proxy, to the hosts the tool servers allow.
- Our public registry `registry.hypersurgery.dev` (anonymous HTTPS pulls), at install and upgrade time only.

## Accounts you bring

- A Claude route: a Claude subscription token (`claude setup-token`) or an Anthropic API key, or Bedrock/Vertex.
- For each service you connect: a bot or app account with the rights the [settings](settings.md) list for it
  (Jira, Slack, GitHub or GitHub App, Bitbucket, Linear, Gitea, cloud accounts, SSH machines, databases).
- Nothing from us: dop is free, the images are public and no licence key is needed.
