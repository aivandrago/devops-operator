# dop-host-helper (docs/discover.md): the one container that sees your own config files, read-only.
# The toolbox's CLIs (aws, gcloud, gh, kubectl) and Node with the dop CLI, for `host-helper`: scan the
# files (names only), and at use time ask the CLI's own helper for a short-lived credential. No secret is kept here:
# the root file system is read-only, /tmp is memory, and the files are mounted read-only by `up --discover`.
# Build from the repository root (up --discover does it):
#   docker build -f images/host-helper/Dockerfile -t dop-host-helper .
ARG CORE=dop:latest
ARG TOOLBOX=dop-toolbox:latest
FROM ${CORE} AS core
FROM ${TOOLBOX}
USER root
COPY --from=core /usr/local/bin/node /usr/local/bin/node
COPY --from=core /app /app
RUN ln -sf /app/packages/cli/dist/main.js /usr/local/bin/dop
# compose sets the user to yours (uid:gid), so files of mode 600 stay readable
USER 10001:10001
ENV NODE_ENV=production DO_NOT_TRACK=1 CLOUDSDK_CORE_DISABLE_PROMPTS=1 GH_NO_UPDATE_NOTIFIER=1 AWS_PAGER=""
ENTRYPOINT ["/usr/local/bin/node", "/app/packages/cli/dist/main.js", "server", "host-helper"]
