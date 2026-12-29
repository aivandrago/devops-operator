# dop core: the loop, the API and the dashboard (`dop server serve`).
# Build from the repository root: docker build -f images/core/Dockerfile -t dop .
# Runs as user 1000. The working folder is /op: resources in /op/agents, state in /op/data, which are the CLI's
# defaults, so `docker compose run core <any command>` needs no folder flags.
FROM node:22-bookworm-slim AS build
# the commit and date of the build, shown by `dop version`, /api/me and Settings → Health
ARG DOP_VERSION=
ARG DOP_COMMIT=unknown
ARG DOP_BUILD_DATE=unknown
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund \
 && npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl \
 && find packages -name '*.tsbuildinfo' -delete \
 && rm -rf packages/*/src packages/*/test \
 && printf '{"version":"%s","commit":"%s","date":"%s"}\n' "$DOP_VERSION" "$DOP_COMMIT" "$DOP_BUILD_DATE" > build.json

FROM node:22-bookworm-slim
# git and the ssh client for the tools core runs itself; tini reaps child processes (Claude Code, ssh-agent). No
# database clients: sql_query runs them in the db-runner image, a container or pod per call (images/db-runner).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/package.json /src/build.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages ./packages
# the base install's resource folder: one profile (main) and its strictest rules, no agent or tool server
# (images/core/agents). The examples are a catalogue in /app/examples, never loaded unless --agents points there.
COPY images/core/agents /app/starter/agents
COPY examples/agents /app/examples/agents
# `dop` is the command; `devops-operator` is its old name, kept for two releases with a note on stderr (docs/cli.md)
RUN ln -s /app/packages/cli/dist/main.js /usr/local/bin/dop \
 && ln -s /app/packages/cli/dist/devops-operator.js /usr/local/bin/devops-operator \
 && chmod +x /app/packages/cli/dist/main.js /app/packages/cli/dist/devops-operator.js \
 && mkdir -p /op/data /op/agents && mkdir -p -m 700 /op/key /op/pollers \
 && cp -r /app/starter/agents/. /op/agents/ \
 && mkdir -p /run/dop-docker /run/dop-keyring \
 && chown -R node:node /op /run/dop-docker
USER node
WORKDIR /op
ENV HOME=/home/node NODE_ENV=production DO_NOT_TRACK=1 DISABLE_TELEMETRY=1 DOP_IN_CONTAINER=1
VOLUME ["/op/data"]
EXPOSE 8770
ARG DOP_VERSION=0.0.0
ARG DOP_COMMIT=unknown
LABEL org.opencontainers.image.title="DOP Operator" \
      org.opencontainers.image.description="An AI DevOps engineer, powered by Claude: core loop, API and dashboard" \
      org.opencontainers.image.version="$DOP_VERSION" \
      org.opencontainers.image.revision="$DOP_COMMIT"
ENTRYPOINT ["/usr/bin/tini", "--", "dop"]
# inside the container the API listens on all interfaces; compose publishes it on the host's 127.0.0.1 only
CMD ["server", "serve", "--listen", "0.0.0.0:8770"]
