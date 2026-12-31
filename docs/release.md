# Releases, images and signatures

## What a client gets

dop is free: anyone may install it, with no account, no pull token and no licence key.

1. **Three images** on our public registry `registry.hypersurgery.dev/public/`, anonymous pull, each signed with our
   cosign key:
   - `devops-operator`: core (the loop, the API, the dashboard);
   - `dop-toolbox`: the CLIs a task's commands run with, in the task's worker;
   - `dop-db-runner`: the database clients of `sql_query`, a short-lived container or pod per call.
2. **The install kit** `dop-kit-<version>.tar.gz` with its `.sha256`, from https://hypersurgery.dev/dop/install/:
   the compose files, the Kubernetes manifests, the example resources and these docs, every image already pinned to
   the digests of the release, and `cosign.pub`.
3. **The public key** on its own, to check the kit's copy against: https://hypersurgery.dev/keys/dop.pub.

In the sources the images are written as `registry.example.com/dop/<image>`; the kit replaces that with the
registry and the digests of the release.

## Check what you got

```sh
curl -fsSLO https://hypersurgery.dev/dop/install/dop-kit-1.0.0.tar.gz
curl -fsSLO https://hypersurgery.dev/dop/install/dop-kit-1.0.0.tar.gz.sha256
sha256sum -c dop-kit-1.0.0.tar.gz.sha256
tar xzf dop-kit-1.0.0.tar.gz && cd dop-kit-1.0.0
curl -fsSL https://hypersurgery.dev/keys/dop.pub | cmp - cosign.pub && echo "same key"

# the images the kit names, each verified against the public key (no login needed)
for ref in $(grep -rhoE '[a-z0-9][a-z0-9.:-]*/[a-z0-9._/-]+@sha256:[0-9a-f]{64}' compose*.yaml kubernetes | sort -u); do
  cosign verify --key cosign.pub --insecure-ignore-tlog=true "$ref" > /dev/null && echo "ok $ref"
done
```

`--insecure-ignore-tlog`: the signatures are not written to the public transparency log; the key alone vouches for
the images.

## A private mirror

To run from your own registry, copy the images by digest (`crane copy` or `skopeo copy`, signatures included with
`cosign copy`), point the kit at the mirror, and if it needs a login, add a docker-registry Secret in both
namespaces:

```sh
kubectl -n hypersurgery create secret docker-registry <secret> --docker-server=<registry> --docker-username=<user> --docker-password=<token>
kubectl -n hypersurgery-workers create secret docker-registry <secret> --docker-server=<registry> --docker-username=<user> --docker-password=<token>
```

Then add `imagePullSecrets: [{ name: <secret> }]` to core and the pollers, and `DOP_PULL_SECRET=<secret>` to core
(the workers' and db-runners' pods take the same name). Compose: `docker login <registry>` once on the host.

## The binary and the GitHub release

The `dop` binary (macOS arm64 and x64, Linux x64 and arm64) is all a laptop needs: `dop local up` names the images
of its own version, `ghcr.io/aivandrago/dop:<version>` and `ghcr.io/aivandrago/dop-host-helper:<version>` (amd64 and
arm64, anonymous pull), and pulls them. `DOP_REGISTRY=<registry/prefix>` points it at a mirror (the same image
names), `DOP_IMAGE` / `DOP_HOST_HELPER_IMAGE` at single images, `DOP_IMAGE_TAG` at another tag.

`.github/workflows/release.yml` runs on a tag `v<version>`, after it checks that the tag, the client's `VERSION`
(`packages/cli/src/tui/remote.ts`) and the package versions agree:

1. `dop` (core) and `dop-toolbox`, then `dop-host-helper` from those two, each for linux/amd64 and linux/arm64,
   pushed to ghcr.io with SBOM and provenance, signed keyless with cosign. Check one:
   ```sh
   cosign verify ghcr.io/aivandrago/dop:<version> \
     --certificate-identity-regexp '^https://github.com/aivandrago/devops-operator/.github/workflows/release.yml@refs/tags/v' \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```
2. The four binaries (`hack/build-dop-binary.sh`), `install.sh`, `SHA256SUMS`, `VERSION`; and the four full dop
   packages (`hack/build-dop-full.sh`: `dop-full-<version>-<os>-<arch>.tar.gz`, for `install.sh --full` and
   `dop local up --native`), with a check that `install.sh --full` installs one and refuses one that does not match.
3. A smoke run: the Linux binary alone, in an empty folder, `local up --discover` from the pushed images, the API
   answers, a user is added, `discover` scans in the image, `local down -v`.
4. The GitHub release with the binaries, the full packages, `SHA256SUMS`, `install.sh`, `images.digests` and
   `CHANGELOG.md`; the notes are this version's part of `CHANGELOG.md`. `SHA256SUMS` lists the full packages,
   `images.digests` and `CHANGELOG.md` too, and is
   signed keyless (`SHA256SUMS.sigstore.json`):
   ```sh
   cosign verify-blob --bundle SHA256SUMS.sigstore.json SHA256SUMS \
     --certificate-identity-regexp '^https://github.com/aivandrago/devops-operator/.github/workflows/release.yml@refs/tags/v' \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```

The same files are also served from https://registry.hypersurgery.dev/dop/releases/download/v<version>/ (and
`latest/VERSION`, and `edge/VERSION` for the newest build before a release), where `install.sh`, `dop update` and
`dop local update` look by default ([upgrade.md](upgrade.md)).

## How we make a release

1. Fold the changelog fragments and cut the version: `node hack/changelog-fold.mjs --release <version>
   [--summary <file>]` adds every `changelog.d/*.md` to the `Unreleased` part of `CHANGELOG.md`, deletes them and
   moves `Unreleased` under `## [<version>] - <date>` (`--dry-run` first shows the result). Pull requests never edit
   `CHANGELOG.md` themselves: each adds one fragment ([changelog.d/README.md](../changelog.d/README.md)). Set the
   version in the `package.json` files, merge to `main` with the tests green. An item a person must act on when
   updating starts with **Needs a step from you:** (the dashboard and `dop local update` show those first).
2. Build and push the three images from `main` (on a machine with Docker; the token on stdin is used for this run
   only):
   ```sh
   printf %s "$TOKEN" | REGISTRY=registry.hypersurgery.dev/public REGISTRY_USER=<user> VERSION=<version> hack/publish-images.sh .
   ```
   It prints the digests and writes them to `images.digests`.
3. Sign them by digest on the machine that holds the key (the key never leaves it):
   ```sh
   printf %s "$TOKEN" | COSIGN_KEY=<path>/cosign.key COSIGN_PASSWORD_FILE=<path>/cosign.password REGISTRY_USER=<user> \
     hack/sign-images.sh $(cat images.digests)
   ```
   Each image is signed and then verified with `cosign.pub` of the repository.
   Both the core image and the full packages take the store module from the release `hack/store-module.json` names, and
   refuse an archive with another SHA-256 (`hack/fetch-store-module.mjs`). `DOP_STORE_MODULE_DIR=<folder>` for
   `build-dop-full.sh`, `--build-arg DOP_STORE_MODULE_URL=<address>` for the image: another place for the same archives.
4. Render the kit: `REGISTRY=registry.hypersurgery.dev/public VERSION=… DIGESTS=images.digests hack/render-kit.sh . dist/`.
5. Tag `v<version>` on `main`; publish the kit, its `.sha256` and the release notes (the version's part of
   `CHANGELOG.md`) on the site, next to the previous kits.

### The signing key

- `cosign.pub` at the root of the repository is the public half; it is in every kit.
- The private key and its password are files readable only by their owner on the signing machine, never in the
  repository, never printed, and an offline copy is kept apart. A new key pair means a new `cosign.pub` in the
  next kit; images signed before stay verifiable with the old public key, which the release notes then name.

## Pinning

The kit pins every image by digest. When you build or mirror images yourself, pin them the same way:
`image: …/devops-operator@sha256:<digest>` in the manifests, `DOP_TOOLBOX=…/dop-toolbox@sha256:<digest>`
and `DOP_DB_RUNNER=…/dop-db-runner@sha256:<digest>` for core. `doctor` warns while the toolbox or the
db-runner is named by a tag only. `dop server toolbox pin` prints the pinned line of an image you pulled.

## The Gitea workflow

`.gitea/workflows/release.yml` builds multi-architecture OCI archives and SBOMs on a runner with buildx; its publish
and sign steps stay switched off (`if: ${{ false }}`). `hack/publish-images.sh` and `hack/sign-images.sh` are the
way releases are made today (one architecture, amd64, unless `ARCH=arm64`).
