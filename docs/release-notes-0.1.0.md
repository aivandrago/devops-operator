# DOP Operator 0.1.0

The first release for installs at clients. DOP Operator is an AI DevOps engineer, powered by Claude, that you run
yourself: it takes tickets from your tracker and chat, plans the work, runs each ticket's commands in a worker of its
own, and asks a person before any change that needs one. Every install starts in dry-run.

## What you get

- An install kit, `dop-kit-0.1.0.tar.gz`, with a `.sha256`: compose files and Kubernetes manifests with every image
  pinned by digest, the example resources, the docs, and the public key that checks the images.
- Three images in our private registry, pulled with a token we give you: core, the toolbox the workers run, and the
  database runner. Each is signed; `cosign verify --key cosign.pub` checks it ([release.md](release.md)).

## New in this release

- **Install from the kit**, tested from zero on a fresh Kubernetes (k3s) and a fresh Docker host:
  [quick-start.md](quick-start.md), [install.md](install.md), [requirements.md](requirements.md).
- **Backup and restore**: `devops-operator backup` and `restore`, while core runs; the key of the stored credentials
  stays out of the backup unless asked ([backup.md](backup.md)).
- **Upgrades** migrate the data at the first start; an older version refuses newer data with a clear message
  ([upgrade.md](upgrade.md)).
- **`devops-operator version`**, and the version, commit and build date in Settings → Health.
- **Security review** before outside installs, with the fixes: [security-review-0.1.md](security-review-0.1.md).
- **Licence**: an offline signed file and a 30-day trial, off by default ([licence.md](licence.md)).
- **What data goes where**: [data-flow.md](data-flow.md). In short: the model calls and the services you connect;
  nothing to us.
- [Uninstall](uninstall.md).

The full list is in [CHANGELOG.md](../CHANGELOG.md).

## Known limits

- One core replica with SQLite on a volume: no high availability; back up instead.
- The namespaces are fixed: `hypersurgery` for core and `hypersurgery-workers` for the workers.
- amd64 images only.
- The Slack, Jira, Linear and GitHub App integrations are covered by contract tests; runs against real accounts of
  each service are still to come ([integration-tests.md](integration-tests.md)).
- Downgrades are refused from 0.1.0 on; earlier builds do not check.
