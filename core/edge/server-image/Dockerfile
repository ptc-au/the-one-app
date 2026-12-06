# The network server's image: what a network's server on Cloudflare runs in, a Container its Cloudflare server starts
# (`../server/worker.ts`): the server runtime of a core's
# release and the programs a server runs beside it, and the build put together from that runtime and the same release's
# server code, as a home server puts one together (`clients/cli/src/serving/here.rs`'s `take`), so the server starts on
# it at once, where taking the build's code at each start took seconds, and the network's update takes it on to a newer
# server code in place (`core/runtime/src/serve/code.rs`). So the image changes when the runtime does:
# `tooling/server-image` builds it then, tagged by the runtime's SHA-256, and pushes it to GitHub's registry, public,
# as everything in it is the core's public release; each network's deploy copies it into its own account's registry
# (`../deployer/deploy.ts`). Nothing in it is a network's: its identity and keys are handed to it as it
# starts (`entrypoint.sh`). Ubuntu 24.04 has the glibc (2.35 or newer) and OpenSSL 3 the server's builds need. What a
# server runs beside One Core is only what's on it: Git for apps from git, and bubblewrap and prlimit for untrusted apps
# (`apps/sandbox`).
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl jq git bubblewrap util-linux tzdata \
 && rm -rf /var/lib/apt/lists/*
# What it's called where its owner approves it and among the network's servers, where `one` reads a Linux machine's name.
RUN echo 'PRETTY_HOSTNAME="Cloudflare server"' >/etc/machine-info
ENV ONE_HOME=/data/home ONE_PROGRAM=/data/bin/one ONE_SUBJECT=network
# The runtime where a server keeps the one it put a build together from (`runtimes/<its build>`), that build
# (`builds/<its server code's build>`: the runtime's files hard-linked, and the server code), its `one`, and the
# cloudflared its build pins, each checked by its SHA-256.
ARG RUNTIME_BUILD
ARG RUNTIME_URL
ARG RUNTIME_SHA256
ARG CODE_BUILD
ARG CODE_URL
ARG CODE_SHA256
ARG ONE_URL
ARG ONE_SHA256
ARG CLOUDFLARED_VERSION
ARG CLOUDFLARED_URL
ARG CLOUDFLARED_SHA256
RUN set -eu; \
  runtime=/data/home/server/runtimes/$RUNTIME_BUILD; mkdir -p "$runtime" /data/bin /data/home/server/home/cloudflared; \
  curl -fsSL "$RUNTIME_URL" -o /tmp/runtime.tar.gz; \
  echo "$RUNTIME_SHA256  /tmp/runtime.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/runtime.tar.gz -C "$runtime"; rm /tmp/runtime.tar.gz; \
  build=/data/home/server/builds/$CODE_BUILD; mkdir -p "$build"; cp -al "$runtime/." "$build"; \
  curl -fsSL "$CODE_URL" -o /tmp/code.tar.gz; \
  echo "$CODE_SHA256  /tmp/code.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/code.tar.gz -C "$build"; rm /tmp/code.tar.gz; \
  curl -fsSL "$ONE_URL" -o /tmp/one.gz; \
  echo "$ONE_SHA256  /tmp/one.gz" | sha256sum -c -; \
  gunzip -c /tmp/one.gz >/data/bin/one; rm /tmp/one.gz; \
  cloudflared=/data/home/server/home/cloudflared/$CLOUDFLARED_VERSION; \
  curl -fsSL "$CLOUDFLARED_URL" -o "$cloudflared"; \
  echo "$CLOUDFLARED_SHA256  $cloudflared" | sha256sum -c -; \
  chmod 755 /data/bin/one "$cloudflared"
COPY --chmod=755 entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
