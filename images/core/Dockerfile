# dop core: the loop, the API and the dashboard (`dop server serve`).
# Build from the repository root: docker build -f images/core/Dockerfile -t dop .
# Runs as user 1000. The working folder is /op: resources in /op/agents, state in /op/data, which are the CLI's
# defaults, so `docker compose run core <any command>` needs no folder flags.
# Needs BuildKit (the default builder of Docker 23+, and buildx): the npm cache is a cache mount. The stages are cut so
# that a change of the sources rebuilds only the TypeScript: the installs (manifests and lockfile only) and the store
# module (its checksum file only) stay cached.
FROM node:26-bookworm-slim AS manifests
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/resources/package.json ./packages/resources/
COPY packages/state/package.json ./packages/state/
COPY packages/policy/package.json ./packages/policy/
COPY packages/core/package.json ./packages/core/
COPY packages/cli/package.json ./packages/cli/

# everything the build needs, from the lockfile alone
FROM manifests AS deps
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --no-audit --no-fund

# what the image runs with: the same lockfile without the dev packages (what `npm prune --omit=dev` left before)
FROM manifests AS prod-deps
# (the lockfile's bin link of the cli: npm makes it only once dist/ exists, which it does not here)
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl \
 && ln -sfn ../@devops-operator/cli/dist/main.js node_modules/.bin/devops-operator

# the store module of this architecture, checked against hack/store-module.json; cached until that file (the release
# and its checksums) or DOP_STORE_MODULE_URL changes
FROM node:26-bookworm-slim AS store
ARG DOP_STORE_MODULE_URL=
WORKDIR /src
COPY hack/fetch-store-module.mjs hack/store-module.json ./hack/
RUN DOP_STORE_MODULE_URL="$DOP_STORE_MODULE_URL" node hack/fetch-store-module.mjs "linux-$(node -p process.arch)" /store/node_modules

FROM deps AS build
# the commit and date of the build, shown by `dop version`, /api/me and Settings → Health
ARG DOP_VERSION=
ARG DOP_COMMIT=unknown
ARG DOP_BUILD_DATE=unknown
COPY tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN npm run build \
 && find packages -name '*.tsbuildinfo' -delete \
 && rm -rf packages/*/src packages/*/test \
 && printf '{"version":"%s","commit":"%s","date":"%s"}\n' "$DOP_VERSION" "$DOP_COMMIT" "$DOP_BUILD_DATE" > build.json

FROM node:26-bookworm-slim
# git and the ssh client for the tools core runs itself; tini reaps child processes (Claude Code, ssh-agent). No
# database clients: sql_query runs them in the db-runner image, a container or pod per call (images/db-runner).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=prod-deps /src/package.json ./
COPY --from=prod-deps /src/node_modules ./node_modules
COPY --from=store /store/node_modules/@kurwa ./node_modules/@kurwa
COPY --from=build /src/packages ./packages
COPY --from=build /src/build.json ./
# the base install's resource folder: one profile (main) and its strictest rules, no agent or tool server
# (images/core/agents). The examples are a catalogue in /app/examples, never loaded unless --agents points there.
COPY images/core/agents /app/starter/agents
COPY examples/agents /app/examples/agents
# `dop` is the command; `devops-operator` is its old name, kept for two releases with a note on stderr (docs/cli.md)
RUN ln -s /app/packages/cli/dist/main.js /usr/local/bin/dop \
 && ln -s /app/packages/cli/dist/devops-operator.js /usr/local/bin/devops-operator \
 && chmod +x /app/packages/cli/dist/main.js /app/packages/cli/dist/devops-operator.js \
 && mkdir -p /op/data /op/agents && mkdir -p -m 700 /op/backups && mkdir -p -m 700 /op/key /op/pollers \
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
