# The `cloudflare` machine's image: somewhere to build apps. Bun, Node, Git and a C toolchain, and the helper the Sandbox
# SDK reads and writes files with (https://developers.cloudflare.com/sandbox/reference/), whose tag is the SDK's version
# (`../package.json`). It sleeps until a command is run in it.
FROM docker.io/oven/bun:1.3-debian
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git build-essential python3 nodejs npm unzip \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN mkdir /workspace
WORKDIR /workspace
ENTRYPOINT []
CMD ["sleep", "infinity"]
