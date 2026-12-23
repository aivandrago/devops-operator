# dop-db-runner: the database clients of sql_query (SPEC §5.10.13), and nothing else. Core never runs them
# itself: each call runs in a short-lived container (Docker) or pod (Kubernetes) of this image, which core removes
# after it. Runs as user 10002 with a read-only root; /tmp is a tmpfs made by core. No network tools, no package
# manager use at run time, no secrets in the image or the container spec: the entry script dop-db-run gets the login
# on its stdin.
# Build from the repository root: docker build -f images/db-runner/Dockerfile -t dop-db-runner .
# Size (amd64): 113 MB unpacked, 40 MB to pull; the bookworm-slim base is 82 MB and 28 MB of that.
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

# Debian packages pinned to their exact version (as the toolbox image had them): a security update of bookworm
# replaces the version, and then the build fails until these are moved on. Check with
#   docker run --rm debian:bookworm-slim bash -c 'apt-get update -qq; apt-cache policy postgresql-client-15 mariadb-client-core sqlite3'
ARG PSQL_VERSION=15.20-0+deb12u1
ARG MARIADB_CLIENT_VERSION=1:10.11.19-0+deb12u1
ARG SQLITE3_VERSION=3.40.1-2+deb12u2

# psql, the MariaDB client (for MySQL too: `mariadb`, core-only package, without the extra tools) and sqlite3; the CA
# bundle for verify-full. Perl (about 47 MB) comes only for postgresql-client-common's wrapper scripts: dop-db-run
# calls the psql binary itself, so perl is removed again (the image never runs apt). Docs, man pages, apt lists too.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
      "postgresql-client-15=${PSQL_VERSION}" "mariadb-client-core=${MARIADB_CLIENT_VERSION}" "sqlite3=${SQLITE3_VERSION}" \
 && dpkg --purge --force-depends perl perl-modules-5.36 libperl5.36 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/cache/debconf/*-old /usr/share/doc/* /usr/share/man/* /usr/share/locale/* \
 && /usr/lib/postgresql/15/bin/psql --version && mariadb --version && sqlite3 --version \
 && useradd --uid 10002 --user-group --no-create-home --home-dir /tmp --shell /usr/sbin/nologin dop

# no COPY --chmod: the classic builder builds it too
COPY images/db-runner/dop-db-run /usr/local/bin/dop-db-run
RUN chmod 0755 /usr/local/bin/dop-db-run

ENV LANG=C.UTF-8 HOME=/tmp
LABEL org.opencontainers.image.title="dop-db-runner" \
      org.opencontainers.image.description="Database clients for devops-operator sql_query: psql 15, the MariaDB client (MySQL too), sqlite3; one short-lived container per call" \
      org.opencontainers.image.source="https://github.com/aivandrago/devops-operator" \
      org.opencontainers.image.licenses="Apache-2.0"
USER 10002:10002
WORKDIR /tmp
# core execs dop-db-run per call; the container itself only waits, and ends by itself
CMD ["sleep", "600"]
