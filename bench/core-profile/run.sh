#!/bin/bash
# One profile run of core on the build host, in containers without a network (only loopback):
# For images up to 1.8.0, which kept their state in SQLite.
#   run.sh <name> <x1|x10> <idle-min> <load-min> <image> <src: dir with state.db config.db profiles.json agents/>
# Out: /root/dop-perf/<name>/prof (CPU profile, heap profile, heap snapshot, samples.jsonl, requests.jsonl, startup.json)
set -euo pipefail
NAME=$1; SET=$2; IDLE=$3; LOAD=$4; IMG=$5; SRC=$6
B=$(cd "$(dirname "$0")" && pwd)
R=/root/dop-perf/$NAME; rm -rf "$R"; mkdir -p "$R"/{data/hs,prof,tokens,key}
cp "$SRC/state.db" "$R/data/hs/state.db"; cp "$SRC/config.db" "$R/data/hs/config.db"; cp "$SRC/profiles.json" "$R/data/profiles.json"
cp -r "$SRC/agents" "$R/agents"
head -c 48 /dev/urandom | base64 | tr -d '/+=' | head -c 48 > "$R/token"
chown -R 1000:1000 "$R"; chmod 700 "$R/tokens" "$R/key"
DK="docker run --rm --cpu-shares 64"
if [ "$SET" = x10 ]; then
  $DK --network none -u 1000 -v "$R/data:/op/data" -v "$B:/bench:ro" --entrypoint node "$IMG" /bench/times10.mjs /op/data/hs/state.db 10 > "$R/times10.log" 2>&1 || { tail -5 "$R/times10.log"; exit 1; }; tail -3 "$R/times10.log"
fi
docker rm -f perfcore >/dev/null 2>&1 || true
START=$(date +%s%3N)
docker run -d --name perfcore --network none --cpus 1 --cpu-shares 64 --memory 768m --memory-swap 768m -u 1000 \
  -v "$R/data:/op/data" -v "$R/agents:/op/agents:ro" -v "$R/prof:/prof" -v "$R/tokens:/op/pollers" -v "$R/key:/op/key" -v "$B:/bench:ro" -v "$R/token:/op/token:ro" \
  -e DOP_TOKEN_FILE=/op/token -e DOP_TOKEN_NAME=perf -e DOP_STORE_KEY_FILE=/op/key/connections.key -e DOP_IN_CONTAINER=1 -e DOP_BUILD=perf \
  -e DOP_TWO_PERSON=false -e DOP_CLUSTER_NAME=dop -e DOP_CLOUD_POLLER=off -e DOP_POLLERS=external \
  -e DOP_INTERNAL_LISTEN=127.0.0.1:8771 -e DOP_POLLER_TOKENS_DIR=/op/pollers -e PROBE_OUT=/prof/samples.jsonl -e NODE_NO_WARNINGS=1 \
  --entrypoint /usr/bin/tini "$IMG" -- node --cpu-prof --cpu-prof-dir=/prof --cpu-prof-interval 1000 --heap-prof --heap-prof-dir=/prof --heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/prof \
  --import /bench/probe.mjs /app/packages/cli/dist/main.js serve --listen 127.0.0.1:8770 --ws all --model scripted:/bench/script.json --wip 2 >/dev/null
docker run -d --name perfpods --network container:perfcore --rm -u 1000 -v "$R/tokens:/t:ro" -v "$B:/bench:ro" --entrypoint sh "$IMG" -c 'sleep 3; while [ ! -s /t/checks ]; do sleep 0.2; done; exec node /bench/pods.mjs http://127.0.0.1:8771/w/hs /t' >/dev/null
docker run --rm --network container:perfcore -u 1000 -e START_MS=$START -v "$R/prof:/prof" -v "$R/token:/op/token:ro" -v "$B:/bench:ro" --entrypoint node "$IMG" \
  /bench/load.mjs http://127.0.0.1:8770 /op/token /prof --idle-min "$IDLE" --load-min "$LOAD" --rps 5
docker kill -s USR2 perfcore >/dev/null; sleep 20; docker logs perfcore > "$R/prof/core.log" 2>&1 || true
docker stop -t 60 perfcore >/dev/null; docker rm perfcore >/dev/null 2>&1 || true
docker stop -t 2 perfpods >/dev/null 2>&1 || true
ls -la "$R/prof"
