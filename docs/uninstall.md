# Uninstall

Take a backup first if you may want the history back ([backup.md](backup.md)).

## Docker

From the folder of the kit:

```sh
docker compose run --rm core admin backup --out - > dop-final.tar.gz        # optional
docker compose down -v                                                # core and its volumes: data and key
docker ps -aq --filter label=devops-operator.task | xargs -r docker rm -f   # worker containers left by a crash
docker images --format '{{.Repository}}@{{.Digest}}' | grep '/dop/devops-operator' | xargs -r docker rmi
```

Without `-v` the volumes stay and a later `docker compose up` starts with the same data.

## Kubernetes

```sh
kubectl -n hypersurgery exec deploy/dop-core -- dop admin backup --out - > dop-final.tar.gz   # optional
kubectl delete -k kubernetes/                     # or kubernetes/pollers/ if you installed that
kubectl delete clusterrolebinding dop-read-cluster dop-read-operators --ignore-not-found
kubectl delete clusterrole dop-read-cluster dop-read-operators --ignore-not-found
kubectl delete role,rolebinding dop-changes -n <each namespace you allowed changes in> --ignore-not-found
kubectl delete namespace hypersurgery hypersurgery-workers
```

Deleting the namespace deletes the data volume claim; whether the volume itself goes depends on your storage class's
reclaim policy. Service accounts you made for kubeconfig credentials (`kube token-manifest`) live in their own
namespaces: delete them there.

## Outside

- Revoke the tokens you gave dop: the bot accounts and apps in Jira, Slack, GitHub, Bitbucket, Linear, Gitea, the
  cloud roles, SSH keys and database users, and the Claude token or API key.
- Remove the webhooks that pointed at dop (Alertmanager receiver, Slack events, GitHub App).
