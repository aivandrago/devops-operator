#!/usr/bin/env bash
# Agent-store bench (SPEC §5.9): Redis 8, NATS JetStream KV, Restate, SQLite (in-process).
# 300k keys of the operator's real shape; one Node driver for every networked store. Needs Docker and cgroup v2.
set -u
NET=ab; D=/tmp/abench
log(){ echo; echo "== $*"; }
cg(){ id=$(docker inspect -f '{{.Id}}' "$1"); awk '/usage_usec/{print $2}' /sys/fs/cgroup/system.slice/docker-$id.scope/cpu.stat; }
ALL="ab-redis ab-nats ab-restate ab-svc ab-sqlite ab-bare"
VOLS="ab-redis ab-nats ab-restate ab-sqlite"
cleanup(){ docker rm -f $ALL >/dev/null 2>&1; docker network rm $NET >/dev/null 2>&1; docker volume rm $VOLS >/dev/null 2>&1; }
cleanup; docker network create $NET >/dev/null
N="docker run --rm --network $NET -v $D:/app -w /app node:22-alpine"

log "deps + images"
docker pull -q nats:2-alpine | tail -1; docker pull -q docker.io/restatedev/restate:latest | tail -1; docker pull -q node:22-alpine | tail -1
docker run --rm -v $D:/app -w /app node:22-alpine npm install --silent --no-audit --no-fund && echo "npm ok"

docker run -d --name ab-redis --network $NET -v ab-redis:/data redis:8-alpine redis-server --save 60 1000 >/dev/null
docker run -d --name ab-nats  --network $NET -v ab-nats:/data nats:2-alpine -js -sd /data >/dev/null
docker run -d --name ab-restate --network $NET -v ab-restate:/restate-data docker.io/restatedev/restate:latest >/dev/null
docker run -d --name ab-svc --network $NET -v $D:/app -w /app node:22-alpine node svc.mjs >/dev/null
docker run -d --name ab-bare --network $NET -v $D:/app -w /app node:22-alpine node sqlite.mjs --bare >/dev/null
sleep 15
$N node -e "fetch('http://ab-restate:9070/deployments',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uri:'http://ab-svc:9080'})}).then(async r=>console.log('restate register',r.status,(await r.text()).slice(0,120)))"
docker exec ab-nats nats-server --version 2>/dev/null || docker logs ab-nats 2>&1 | grep -m1 -i "version"
docker logs ab-restate 2>&1 | grep -m1 -i "version" | cut -c1-160

log "idle, empty: RSS + CPU ms per minute (cgroup), after 45 s settle"
sleep 30
for c in ab-redis ab-nats ab-restate ab-svc ab-bare; do echo "$c $(cg $c)"; done > /tmp/ab.a
sleep 60
for c in ab-redis ab-nats ab-restate ab-svc ab-bare; do
  b=$(cg $c); a=$(awk -v c=$c '$1==c{print $2}' /tmp/ab.a)
  echo "$c cpu_ms_per_min=$(( (b-a)/1000 )) rss=$(docker stats --no-stream --format '{{.MemUsage}}' $c | cut -d/ -f1)"
done

log "load 300k keys (64 in flight)"
for t in redis:ab-redis nats:ab-nats restate:ab-restate; do $N node drv.mjs $t load 300000; done
docker run -d --name ab-sqlite --network $NET -v $D:/app -v ab-sqlite:/data -w /app node:22-alpine node sqlite.mjs /data/seen.db >/dev/null
for i in $(seq 1 120); do docker logs ab-sqlite 2>&1 | grep -q "ready, idle" && break; sleep 2; done
docker logs ab-sqlite 2>&1 | grep -v ExperimentalWarning | grep -v "node --trace"

log "throughput, 8 clients, 10 s each (same Node driver)"
for t in redis:ab-redis nats:ab-nats restate:ab-restate; do
  $N node drv.mjs $t exists 8 10; $N node drv.mjs $t claim 8 10
done

log "after load + bench, idle again: RSS + CPU ms per minute"
sleep 20
for c in ab-redis ab-nats ab-restate ab-svc ab-sqlite ab-bare; do echo "$c $(cg $c)"; done > /tmp/ab.a
sleep 60
for c in ab-redis ab-nats ab-restate ab-svc ab-sqlite ab-bare; do
  b=$(cg $c); a=$(awk -v c=$c '$1==c{print $2}' /tmp/ab.a)
  echo "$c cpu_ms_per_min=$(( (b-a)/1000 )) rss=$(docker stats --no-stream --format '{{.MemUsage}}' $c | cut -d/ -f1)"
done

log "disk"
for v in $VOLS; do echo "$v $(docker run --rm -v $v:/d alpine du -sk /d | cut -f1) KB"; done

log "image sizes"
docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | grep -E '^(redis:8-alpine|nats:2-alpine|restatedev/restate:latest|node:22-alpine) '

cleanup
log "done"
