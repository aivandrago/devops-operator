# Backup and restore

What makes up an install:

| Part | Where | In `dop admin backup` |
|---|---|---|
| Tasks, audit, knowledge, chats (one `state.db` per profile) | data folder: `data/<profile>/state.db` | yes (`VACUUM INTO`, consistent while core runs) |
| Resources and their history, stored connections (encrypted) | `data/<profile>/config.db` | yes |
| People and tokens who sign in, the profile registry, poller files | other files of the data folder | yes |
| The key of the credential store | outside the data folder (`DOP_STORE_KEY_FILE`; compose volume `key`, Kubernetes Secret `dop-store-key`) | **no**, unless `--include-key` |

Keep the key apart from the backups: a backup without the key opens no credential, and the key without the data is
32 random bytes. Lose the key and the stored connections must be entered again; everything else is still there.

## Docker compose

```sh
# a backup (core keeps running)
docker compose exec -T core dop admin backup --out - > dop-$(date +%F).tar.gz

# the key, once, to a different place (a password manager, an encrypted disk)
docker compose exec -T core cat /op/key/connections.key

# restore: stop core, restore into the data volume, start again
docker compose stop core
docker compose run -T --rm --no-deps core admin restore - < dop-2026-12-18.tar.gz
docker compose up -d core
docker compose run -T --rm core admin doctor
```

## Kubernetes

```sh
NS=hypersurgery     # the namespace of the kit
kubectl -n $NS exec -i deploy/dop-core -- dop admin backup --out - > dop-$(date +%F).tar.gz
kubectl -n $NS get secret dop-store-key -o jsonpath='{.data.connections\.key}' | base64 -d   # the key, kept apart
```

Restore: core must be stopped, so the restore runs in a helper pod on the same volume claim; the backup goes in
with `kubectl exec -i` (streaming into `kubectl run -i` can lose the start of the stream).

```sh
IMG=$(kubectl -n $NS get deploy dop-core -o jsonpath='{.spec.template.spec.containers[0].image}')
kubectl -n $NS scale deploy/dop-core --replicas=0
kubectl -n $NS wait --for=delete pod -l app=dop-core --timeout=120s
kubectl -n $NS run dop-restore --restart=Never --image=$IMG --overrides='{"spec":{
    "imagePullSecrets":[{"name":"dop-pull"}],
    "securityContext":{"runAsNonRoot":true,"runAsUser":1000,"runAsGroup":1000,"fsGroup":1000,"seccompProfile":{"type":"RuntimeDefault"}},
    "containers":[{"name":"dop-restore","image":"'$IMG'","command":["sleep","3600"],
      "securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
      "volumeMounts":[{"name":"data","mountPath":"/op/data"}]}],
    "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"dop-data"}}]}}'
kubectl -n $NS wait --for=condition=Ready pod/dop-restore --timeout=120s
kubectl -n $NS exec -i dop-restore -- dop admin restore - < dop-2026-12-18.tar.gz
kubectl -n $NS delete pod dop-restore
kubectl -n $NS scale deploy/dop-core --replicas=1
kubectl -n $NS exec deploy/dop-core -- dop admin doctor
```

Tested on a fresh k3s: backup while core ran, restore through the helper pod, the audit chain and the tasks back.

A daily backup from a machine with `kubectl` access is one cron line:

```sh
0 2 * * * kubectl -n hypersurgery exec -i deploy/dop-core -- dop admin backup --out - > /backup/dop-$(date +\%F).tar.gz
```

## What restore checks

- It refuses while core seems to run on the folder (a `-wal` file is in use); `--force` only when you are sure.
- It refuses a backup made by a newer version: restore it with that version or a newer one.
- It never deletes: the current content of the data folder moves to `data/.before-restore-<time>/`. Delete that
  folder once the restored install works.
- A backup made with `--include-key` writes the key file only where none exists; a different key already in place is
  left as it is, with a warning.

`dop admin audit verify data/<profile>/state.db` checks the audit's hash chain of a restored profile.
