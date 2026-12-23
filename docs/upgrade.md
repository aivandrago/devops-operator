# Upgrades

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
