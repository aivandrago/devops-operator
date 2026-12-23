# DOP Operator 1.0.0

The first stable release, and dop is now **free**: anyone may install it, with no account, no pull token and no
licence key. DOP Operator is an AI DevOps engineer, powered by Claude, that you run yourself: it takes tickets from
your tracker and chat, plans the work, runs each ticket's commands in a worker of its own, and asks a person before
any change that needs one. Every install starts in dry-run.

## What you get

- The install kit `dop-kit-1.0.0.tar.gz` with its `.sha256`, from https://hypersurgery.dev/dop/install/:
  compose files and Kubernetes manifests with every image pinned by digest, the example resources, the docs, and
  the public key that checks the images (also at https://hypersurgery.dev/keys/dop.pub).
- Three images on our public registry, anonymous pull: `registry.hypersurgery.dev/public/devops-operator` (core),
  `…/devops-operator-toolbox` (the CLIs the workers run) and `…/devops-operator-db-runner` (the database clients).
  Each is signed; `cosign verify --key cosign.pub` checks it ([release.md](release.md)).

## Changes since 0.1.0

- **Free, public images.** The images moved from a private registry to `registry.hypersurgery.dev/public/` with
  anonymous pulls. The kit's manifests no longer name a pull secret, and `docker login` is not needed. To mirror the
  images privately, see [release.md](release.md#a-private-mirror).
- **The licence check stays off.** Releases run without `DOP_LICENCE_CHECK`; nothing is limited by time or by a key.
- **The version an image reports is the version it was built as.** `build.json` in the image now carries the
  version too, and `devops-operator version`, `/api/me` and Settings → Health read it first. An image built as a
  layer over an older one used to report the base's version.
- The MCP server and client name the build's version instead of a fixed string.

Upgrading from 0.1.0: no data step, see [upgrade.md](upgrade.md#from-010-to-100).

## Known limits

- One core replica with SQLite on a volume: no high availability; back up instead.
- The namespaces are fixed: `hypersurgery` for core and `hypersurgery-workers` for the workers.
- amd64 images only.
- The Slack, Jira, Linear and GitHub App integrations are covered by contract tests; runs against real accounts of
  each service are still to come ([integration-tests.md](integration-tests.md)).
- The toolbox image bundles third-party CLIs under their own licences, terraform under the Business Source License
  1.1 (see NOTICE).
