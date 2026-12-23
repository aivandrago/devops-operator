# Release 0.1: the first install at a client

Status: **in progress** (plan written 2026-12-18). Tracked in the milestone "v0.1 — first install at a client"; each
task below is one issue there.

## Goal

A company outside us installs DOP Operator **in its own Kubernetes cluster or on one server with Docker**, from our
documents and our signed images alone, and **gets value on the same day**: a working Inbox, its first tickets triaged
and planned in dry-run, its cluster and repositories readable by the chat, nothing written outside without a person's
approval.

"Value in a day" means, measured at the client:

- install to a signed-in Inbox in **under one hour** with the quick start;
- the first real ticket triaged and planned within the same day;
- the client can say what data leaves its network (only the model calls) and can remove everything again.

## Scope

| # | Task | Issue | Must-have for v0.1.0 |
|---|---|---|---|
| 1 | Version: a `version` command, build info in the API and UI, CHANGELOG section, release notes, tag `v0.1.0` | #107 | yes |
| 2 | Private image registry: core, toolbox and db-runner images in the private container registry of our Git server; pull secret docs; no public registry | #108 | yes |
| 3 | Image signing with cosign (key pair kept offline, public key in the repository), verification doc, toolbox and db-runner pinned by digest, `doctor` warnings | #109 | yes |
| 4 | Install from zero, verified on clean machines: the Kubernetes kit (`kubectl apply -k kubernetes/`) on a fresh k3s, and Docker compose on a fresh host; the first-run wizard reaches a working Inbox | #110 | yes |
| 5 | Upgrade path: previous image → new image keeps the data, migrations run; an older image on newer data is refused with a clear message | #111 | yes |
| 6 | Backup and restore command (state, config, resources, sign-in; the store key apart), tested | #112 | yes |
| 7 | Security review before outside installs, written report, high findings fixed | #113 | yes |
| 8 | Integrations: contract tests and exact test scripts for Slack, Jira, Linear, GitHub App | #114 | yes |
| 9 | Integrations: real runs against the services | #115 | no (needs the owner's accounts) |
| 10 | Licence file and 30-day trial, offline, behind a flag that is off | #116 | yes (flag off) |
| 11 | Client documents: quick start, requirements, what data leaves, uninstall | #117 | yes |
| — | Decisions only the owner can take | #118 | — |

## Non-goals for v0.1

- A Helm chart. The Kubernetes kit is plain manifests with kustomize; a chart follows when a client asks for one.
- A public registry, public source or public release page. Images are pulled with a token we give the client.
- Multi-tenant hosting by us (SaaS). The client runs DOP Operator itself.
- High availability of core (one replica, SQLite on a volume). Backups and a tested restore instead.
- Payments, licence server, phone-home of any kind. The licence check is offline and off by default.
- New playbooks or integrations beyond those already in `main`.
- Real-service runs for Slack, Jira, Linear and GitHub App are not a release blocker: they wait for accounts.

## Acceptance checks

v0.1.0 is tagged when all of these pass; each is proven in its issue with the command and its output.

1. The `version` command prints `0.1.0`, the commit and the build date; the dashboard shows the same.
2. The three images are in the private registry under `0.1.0`, signed; `cosign verify --key cosign.pub` passes for
   each digest; the install kit refers to them by digest.
3. On a fresh k3s with no prior state: create the namespace, the pull secret and the two Secrets, `kubectl apply -k
   kubernetes/`, core becomes Ready, `doctor` says `ready` (scripted test fixture), sign-in works, the Inbox opens and a
   ticket created from the dashboard reaches Done in dry-run.
4. The same on a fresh Docker host with `docker compose up -d`.
5. Upgrade from the previous image (0.1.0-rc.1) with data in it: after the upgrade the same users, tokens, tasks, facts and
   connections are there and usable. Starting the previous image again on the upgraded data stops with a message
   that names both schema versions and writes nothing.
6. The `backup` command → data volume wiped → the `restore` command → the same check as 5 passes; the backup
   file does not contain the store key unless asked.
7. `docs/security-review-0.1.md` exists; no open finding rated high.
8. Contract tests for the four integrations pass; `docs/integration-tests.md` has a script per service.
9. With `DOP_LICENCE_CHECK` unset nothing changes; with it set, a valid licence, a trial, an expired licence
   (read-only) and a tampered file behave as `docs/licence.md` says.
10. The client documents exist and contain no internal names of ours.

## Risks

| Risk | Effect | What we do |
|---|---|---|
| The toolbox image carries third-party CLIs; terraform is under the Business Source License 1.1 | Giving the image to a client may need the owner's reading of the terms | Owner decision (#118); meanwhile a toolbox without terraform can be built, and the client may build its own toolbox |
| The signing key is lost or leaks | Clients cannot verify new images, or forged images verify | Key generated on one machine, file mode 600, password apart; owner keeps an offline copy (#118); rotation documented |
| A client cluster differs from ours (no NetworkPolicy support, Pod Security restricted, no default StorageClass) | Install fails on day one | Requirements page lists them; the kit runs under Pod Security `restricted` except where documented; doctor checks |
| SQLite on network storage | Corruption under some NFS setups | Requirements: a local or block volume (ReadWriteOnce); backups documented |
| Model costs at the client | Surprise bills | Dry-run by default, daily budget in the Policy, the Tokens page |
| Security issue found after the install | Client trust | Security review before; signed images make an update quick; CHANGELOG lists security fixes |
| Real Slack/Jira/Linear/GitHub behaviour differs from contract tests | A ticket source fails at the client | Test scripts ready; the first client may start with Gitea/GitHub issues and the chat |

## Owner decisions needed

Listed and kept current in #118. The work does not wait for them.

1. Whether the toolbox image with terraform (BSL 1.1) may be given to clients, or a toolbox without terraform ships.
2. Where the cosign private key and its password live long-term (an offline copy).
3. Licence: price, trial length (30 days proposed), what stays usable after expiry (read-only proposed), and when the
   check is switched on.
4. Which client is first, and whether it runs Kubernetes or one Docker server.
5. Accounts for the real integration runs: Slack workspace, Jira site, Linear workspace, GitHub App.
6. The licence text of the product (the repository still says Apache-2.0; a paid product may need another).
