# Upgrades

## dop local: one command

dop on your machine (`dop local up`, the release way) updates with one command:

```sh
dop local update --check     # what would change: the versions and the release notes, nothing else
dop local update             # do it (asks first; --yes for scripts)
```

What it does, in this order:

1. Reads the newest stable version from the release server (the same place `install.sh` reads; `--channel edge`
   for the newest build before a release, `--version <x.y.z>` for one of your choice) and prints what changes from
   the version you run: the release notes of every version in between, what **needs a step from you** first,
   marked `!`. Then it asks.
2. Downloads the release's `SHA256SUMS` and checks the new binary and `images.digests` against it, as `install.sh`
   does. With [cosign](https://docs.sigstore.dev/) on your machine it also verifies the signature of `SHA256SUMS`
   and of each image (signed by the release workflow); without it, the images are pulled by the digests the release
   names. A file or a signature that does not match stops here: nothing has changed.
3. Pulls the new images by digest and runs the new binary once.
4. Stops dop and takes a backup of its data (`dop admin backup` in a core container: core is stopped, so the copy is
   consistent whatever the store) into `$(dop local dir)/backups/`, and keeps the compose files and settings of
   before in `$(dop local dir)/rollback/<time>/`. The key of the stored connections stays in its own volume.
5. Puts the new binary in place (the old one stays as `dop.previous` next to it), writes the compose files of the
   new version with the images pinned by digest, starts dop and checks it: it answers, its core runs the new
   build, and `dop admin doctor` passes if it passed before.
6. If the check fails, it goes back by itself: the old binary, compose files and images, and the backup restored
   with the old version.

Why the backup is restored on the way back: the new version migrates the data at its first start, and an older dop
refuses data written by a newer one (see Downgrades below). Restoring the backup of step 4 is what makes the old
version run again; what the new version wrote is kept aside in the data volume (`.before-restore-<time>/`), never
deleted. Keep the backup of an update until you are sure of the new version.

`dop update` replaces only the binary (the same checks, the old one kept as `dop.previous`); it then says when dop on
your machine still runs an older version.

**The full dop** (`install.sh --full`, for `dop local up --native`) updates the same way: `dop local update` takes the
release's full package for your machine first (`dop-full-<version>-<os>-<arch>.tar.gz`, checked against
`SHA256SUMS` and its signature like the binary), unpacks it beside the one you run (`~/.local/share/dop/<version>`),
checks it runs and turns `~/.local/share/dop/current` to it; then it updates dop on this machine with the new
version (the native core, or the images), as above. If that fails, `current` turns back to the old package too. The
package before stays for the way back (`ln -sfn <old version> ~/.local/share/dop/current`); older ones are removed.
`dop update` there takes only the new full package. Inside a checkout of the repository the images are built there: `git pull`,
then `dop local up --build`. `DOP_BASE=<url>` reads the release files from a mirror, as for `install.sh`;
`DOP_REGISTRY` points the images at a mirror with the same digests; `DOP_COSIGN_KEY=<cosign.pub>` checks a mirror
signed with a key of your own.

The dashboard says when a newer dop is out: one quiet line above the page, with **What's new** and, for dop on your
machine, the command. The server asks the release server at most once a day and only while someone has the line on;
**Dismiss** hides it until the next version, your menu → **Appearance…** → **New versions** turns it off for you.
`DOP_UPDATE_CHECK=off` turns the check off for the whole server, and `DOP_AIR_GAPPED=1` (an install without the
internet) makes dop never call the release server.

## Kubernetes and your own compose

1. Take a backup ([backup.md](backup.md)).
2. Read the release's part of `CHANGELOG.md`: anything that needs a step from you is marked there.
3. Change the image to the new version (by digest, checked with cosign: [release.md](release.md)) and apply:
   - compose: set the image in `compose.yaml` (or `DOP_IMAGE`), then `docker compose up -d`;
   - Kubernetes: `kustomize edit set image` in your overlay (or edit `kubernetes/base/core.yaml`), then
     `kubectl apply -k`.
4. Core migrates the databases at its first start; a migration runs in a transaction, so a failure leaves the file as
   it was. `dop admin doctor` and `dop version` confirm the result.

If core does not start after an upgrade and says `the resources with the saved settings have errors: … file "…"
not found`: your saved settings point at a prompt or file that the image's example folder no longer has. Mount your
own resources folder at `/op/agents` (as a production install should), or put the file back, then restart.

Releases mark what needs a step from you in `CHANGELOG.md` with the words **Needs a step from you** (the line in
the dashboard and `dop local update` show those first).

## The image starts empty

Since this release the image's resource folder (`/op/agents`) is the base install: one profile, `main`, with the
strictest rules, and no agent, tool server, playbook, intake, source or credential. It used to be a copy of
`examples/agents` (profiles `acme` and `globex`, with sample agents and tool servers).

- **Your own folder is mounted at `/op/agents`** (a ConfigMap, a compose volume, `--agents`): nothing changes.
- **You ran on the image's example folder** (`dop local up`, the repository's `compose.yaml` with
  `./examples/agents` mounted, or Kubernetes without a `dop-agents` ConfigMap): the data of `acme` and `globex` stays
  in the data volume, but the folder no longer names those profiles, so core serves only the new empty `main` and
  says at the start which profiles have data but are not in the folder. To keep them, before you upgrade, either
  mount your own folder at `/op/agents` (start from a copy of the release kit's `examples/agents` and drop what you
  do not use), or let core read the examples the image still carries, read-only. For `dop local`, in
  `compose.override.yaml` next to its compose file (`dop local dir`):

  ```yaml
  services:
    core:
      command: ["server", "serve", "--listen", "0.0.0.0:8770", "--model", "${DOP_MODEL:-claude}", "--agents", "/app/examples/agents"]
  ```

  Their saved settings stay in `config.db`. An agent that used the example tool server `kagent-prod-k8s` keeps it
  there until you delete it in Settings; the examples no longer have it.

## Downgrades

Not supported. A database written by a newer version is refused by an older one, with both schema versions in the
message:

```
data/acme/state.db was written by a newer version of devops-operator (state schema 20; this build knows up to 19).
Downgrades are not supported: run the newer image again, or restore a backup taken with this version.
```

To go back: stop core, restore the backup taken before the upgrade with the older image, start it. Versions before
0.1.0 do not have this check.

## From 0.1.0 to 1.0.0

No data step: the schemas are the same. The images moved to the public registry (`registry.hypersurgery.dev/public/…`,
anonymous pull), so the `dop-pull` Secrets and `docker login` are no longer needed; the 1.0.0 kit's manifests do not
name them. Take the new digests from the 1.0.0 kit.
