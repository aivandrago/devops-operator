# Quick start

From the install kit to a first ticket in dry-run, on one machine with Docker. For a cluster, see
[install.md, Kubernetes](install.md#3-kubernetes); for what is needed first, [requirements.md](requirements.md).

## 1. Check the kit

Download `dop-kit-<version>.tar.gz` and its `.sha256` from https://hypersurgery.dev/dop/install/. The images are public on
`registry.hypersurgery.dev`: no account, no login, no token.

```sh
curl -fsSLO https://hypersurgery.dev/dop/install/dop-kit-1.0.0.tar.gz
curl -fsSLO https://hypersurgery.dev/dop/install/dop-kit-1.0.0.tar.gz.sha256
sha256sum -c dop-kit-1.0.0.tar.gz.sha256
tar xzf dop-kit-1.0.0.tar.gz && cd dop-kit-1.0.0
```

Every image in the kit is pinned by digest and signed; check them with `cosign verify` as in [release.md](release.md).

## 2. Start it without Claude

```sh
export DOP_MODEL=scripted:demo/scripted-model.json        # a scripted model: no Claude, no cost
docker compose up -d
docker compose run -T --rm core admin doctor --model "$DOP_MODEL"
docker compose logs core | grep -A1 'sign-in'              # the one-time token of this run
```

Open http://127.0.0.1:8770 and sign in with that token. The Inbox is empty; the example resources are loaded,
in dry-run: plans and reads only, nothing is written outside.

## 3. A first ticket

```sh
docker compose exec core dop task new PLAT-1 "Resize staging node group"
```

Within a minute it is in the Inbox, waiting for approval of its W1 step. Open it: the plan, the tier, what it would
run. Approve it; it finishes as Done, in dry-run. [first-ticket.md](first-ticket.md) walks through the same ticket.

## 4. People, not a token

```sh
docker compose run -T --rm core admin api user add anna --roles platform-lead     # prints a code for an authenticator app
```

Approvals go by role: `approvers` in the Policy (`examples/agents/policy.yaml`, `W1: ["platform-lead"]`) names who
may approve a W1 step, a connection change, and turning the kill switch off. Set it before anyone else signs in.
More: [sign-in.md](sign-in.md).

## 5. Claude

```sh
claude setup-token                    # on a machine with Claude Code; or an Anthropic API key, Bedrock, Vertex
export CLAUDE_CODE_OAUTH_TOKEN=<the token>
unset DOP_MODEL && docker compose up -d
```

## 6. Behind TLS

Put the dashboard behind your proxy with TLS, and have it set `X-Forwarded-Proto: https` (dop then sends HSTS).
Do not expose port 8770 directly.

## Then

- Connect your tracker and chat: Sources → Systems → List ([settings.md](settings.md)).
- Leave dry-run when the plans look right: `autonomy` in the Policy; that change is W1.
- Backups: [backup.md](backup.md). Upgrades: [upgrade.md](upgrade.md). What leaves the machine:
  [data-flow.md](data-flow.md). Removing it: [uninstall.md](uninstall.md).
