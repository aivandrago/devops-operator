# dop-toolbox: the CLIs a task's commands run with, in the task's worker container (SPEC §4).
# Every download is pinned by version and sha256, for amd64 and arm64. Runs as user 10001 with a read-only root;
# HOME (/work) and /tmp are tmpfs mounts made by core. Build: docker build -t dop-toolbox images/toolbox
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

ARG TARGETARCH
ARG KUBECTL_VERSION=1.37.3
ARG KUBECTL_SHA256_amd64=9a1b55af2795b25dd288dbef62387db9b5530087ab918d28c6ad067f2e3cb07c
ARG KUBECTL_SHA256_arm64=da160b41491cc5c5e575d78bb665810fb900f70fad666d834094b24ec56d304f
ARG TERRAFORM_VERSION=1.17.3
ARG TERRAFORM_SHA256_amd64=c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510
ARG TERRAFORM_SHA256_arm64=f776c79bfd8ab9c2ddef36a2a2c27b8b44f9cd0ab56f7e6ce1e39e5884a985db
ARG GH_VERSION=2.106.1
ARG GH_SHA256_amd64=1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d
ARG GH_SHA256_arm64=b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024
ARG YQ_VERSION=4.54.3
ARG YQ_SHA256_amd64=129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973
ARG YQ_SHA256_arm64=89f69310b61b68d1245065a1241d1fc843f7a36cd6103ffd77ad987613bd1b67
ARG AWSCLI_VERSION=2.43.3
ARG AWSCLI_SHA256_amd64=9308a3d27aa5f34985ed59ff79bfd29b5378d407eee9d507f86e8f8da5a17919
ARG AWSCLI_SHA256_arm64=e73c277e4e1f3e374092915ab9eaff6622578fae64ea4bb27dbdf073acf20ca7
ARG GCLOUD_VERSION=594.0.1
ARG GCLOUD_SHA256_amd64=8fc798fd0638428551f80277a568112d08afcf9cafd967d1cf39ae0918df2a1d
ARG GCLOUD_SHA256_arm64=ab9d36381e5e1de6efb4969ffa71d5c9b4765b7d4a534542dcb0360c062fbbe6

# sqlite3 (SPEC §5.10.13): sql_query reads a sqlite file of the task's checkout here, in its worker. psql and the
# MariaDB client are not here: they run in the db-runner image (images/db-runner). Pinned to the exact Debian version:
# a security update of bookworm replaces it, and then the build fails until it is moved on. Check with
#   docker run --rm debian:bookworm-slim bash -c 'apt-get update -qq; apt-cache policy sqlite3'
ARG SQLITE3_VERSION=3.40.1-2+deb12u2

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# distribution packages: git, jq, ssh client, coreutils `timeout` (core wraps every command in it); sqlite3
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq openssh-client unzip less \
      "sqlite3=${SQLITE3_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

# fetch URL FILE SHA256: download and verify, or fail the build
RUN printf '%s\n' '#!/bin/bash' 'set -euo pipefail' 'curl -fsSL --retry 3 -o "$2" "$1"' 'echo "$3  $2" | sha256sum -c --quiet -' > /usr/local/bin/fetch \
 && chmod 755 /usr/local/bin/fetch

RUN case "$TARGETARCH" in amd64|arm64) ;; *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; esac; \
    sha() { local v="$1_SHA256_${TARGETARCH}"; echo "${!v}"; }; \
    cd /tmp; \
    fetch "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" kubectl "$(sha KUBECTL)"; \
    install -m 755 kubectl /usr/local/bin/kubectl; \
    fetch "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_${TARGETARCH}.zip" tf.zip "$(sha TERRAFORM)"; \
    unzip -q tf.zip terraform -d /usr/local/bin; \
    fetch "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" gh.tgz "$(sha GH)"; \
    tar -xzf gh.tgz --strip-components=2 -C /usr/local/bin "gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh"; \
    fetch "https://github.com/mikefarah/yq/releases/download/v${YQ_VERSION}/yq_linux_${TARGETARCH}" yq "$(sha YQ)"; \
    install -m 755 yq /usr/local/bin/yq; \
    rm -f /tmp/*

RUN aa=$([ "$TARGETARCH" = amd64 ] && echo x86_64 || echo aarch64); \
    v="AWSCLI_SHA256_${TARGETARCH}"; \
    cd /tmp; \
    fetch "https://awscli.amazonaws.com/awscli-exe-linux-${aa}-${AWSCLI_VERSION}.zip" aws.zip "${!v}"; \
    unzip -q aws.zip; \
    ./aws/install -i /usr/local/aws-cli -b /usr/local/bin; \
    rm -rf /tmp/aws /tmp/aws.zip

# gcloud with the GKE auth plugin; the component snapshot is pinned to the same SDK version
RUN ga=$([ "$TARGETARCH" = amd64 ] && echo x86_64 || echo arm); \
    v="GCLOUD_SHA256_${TARGETARCH}"; \
    cd /tmp; \
    fetch "https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-${GCLOUD_VERSION}-linux-${ga}.tar.gz" gcloud.tgz "${!v}"; \
    tar -xzf gcloud.tgz -C /opt; \
    rm gcloud.tgz; \
    CLOUDSDK_COMPONENT_MANAGER_SNAPSHOT_URL="https://dl.google.com/dl/cloudsdk/channels/rapid/components-v${GCLOUD_VERSION}.json" \
      /opt/google-cloud-sdk/bin/gcloud components install gke-gcloud-auth-plugin --quiet; \
    rm -rf /opt/google-cloud-sdk/.install/.backup /root/.config; \
    find /opt/google-cloud-sdk -name '__pycache__' -prune -exec rm -rf {} +; \
    ln -s /opt/google-cloud-sdk/bin/gcloud /opt/google-cloud-sdk/bin/gke-gcloud-auth-plugin /usr/local/bin/

# no COPY --chmod: the classic builder (hosts without BuildKit; give --build-arg TARGETARCH=amd64 there) builds it too
COPY bb /usr/local/bin/bb
RUN chmod 0755 /usr/local/bin/bb

RUN useradd --uid 10001 --user-group --no-create-home --home-dir /work --shell /usr/sbin/nologin dop

ENV HOME=/work \
    LANG=C.UTF-8 \
    CLOUDSDK_CONFIG=/work/.config/gcloud \
    CLOUDSDK_CORE_DISABLE_PROMPTS=1 \
    CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK=1 \
    AWS_PAGER="" \
    GH_NO_UPDATE_NOTIFIER=1 \
    CHECKPOINT_DISABLE=1 \
    TF_IN_AUTOMATION=1

LABEL org.opencontainers.image.title="dop-toolbox" \
      org.opencontainers.image.description="CLIs for devops-operator worker containers: aws, gcloud, kubectl, terraform, gh, git, bb (Bitbucket), jq, yq, sqlite3" \
      org.opencontainers.image.source="https://github.com/aivandrago/devops-operator"

USER 10001:10001
WORKDIR /work
CMD ["tail", "-f", "/dev/null"]
