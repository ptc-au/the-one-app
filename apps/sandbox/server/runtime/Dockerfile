# What an untrusted app's program runs on in its container (`Sandbox.start/3`): the system libraries a server's
# Erlang VM and Bun link against (glibc, OpenSSL 3, ncurses, zlib, libstdc++), where the distro keeps them, and
# nothing else: no shell, no programs, no /etc. The program and what it reads are the server's, mounted read-only as
# it starts.
FROM ubuntu:24.04 AS libraries
RUN apt-get update \
 && apt-get install -y --no-install-recommends libssl3t64 libtinfo6 zlib1g libstdc++6 \
 && mkdir -p /out/usr && cp -a /usr/lib /out/usr/ && ln -s usr/lib /out/lib \
 && if [ -d /usr/lib64 ]; then cp -a /usr/lib64 /out/usr/ && ln -s usr/lib64 /out/lib64; fi \
 && mkdir /out/tmp

FROM scratch
COPY --from=libraries /out /
