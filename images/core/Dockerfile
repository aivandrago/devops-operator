# devops-operator core: the loop, the API and the dashboard (`devops-operator serve`).
# Build from the repository root: docker build -f images/core/Dockerfile -t devops-operator .
# Runs as user 1000. The working folder is /op: resources in /op/agents, state in /op/data, which are the CLI's
# defaults, so `docker compose run core <any command>` needs no folder flags.
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund \
 && npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl \
 && find packages -name '*.tsbuildinfo' -delete \
 && rm -rf packages/*/src packages/*/test

FROM node:22-bookworm-slim
# git and the ssh client for the tools core runs itself; tini reaps child processes (Claude Code, ssh-agent)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages ./packages
COPY examples/agents /app/examples/agents
RUN ln -s /app/packages/cli/dist/main.js /usr/local/bin/devops-operator \
 && chmod +x /app/packages/cli/dist/main.js \
 && mkdir -p /op/data /op/agents \
 && cp -r /app/examples/agents/. /op/agents/ \
 && mkdir -p /run/dop-docker /run/dop-keyring \
 && chown -R node:node /op /run/dop-docker
USER node
WORKDIR /op
ENV HOME=/home/node NODE_ENV=production DO_NOT_TRACK=1 DISABLE_TELEMETRY=1 DOP_IN_CONTAINER=1
VOLUME ["/op/data"]
EXPOSE 8770
LABEL org.opencontainers.image.title="devops-operator" \
      org.opencontainers.image.description="An AI DevOps engineer, powered by Claude: core loop, API and dashboard" \
      org.opencontainers.image.source="https://github.com/aivandrago/devops-operator" \
      org.opencontainers.image.licenses="Apache-2.0"
ENTRYPOINT ["/usr/bin/tini", "--", "devops-operator"]
# inside the container the API listens on all interfaces; compose publishes it on the host's 127.0.0.1 only
CMD ["serve", "--listen", "0.0.0.0:8770"]
