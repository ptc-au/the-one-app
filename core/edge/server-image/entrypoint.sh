#!/bin/bash
# The network server's one process, in a Container the fallback server starts (`../fallback/worker.ts`): the network's
# server, as `one serve run` runs it, kept running as a server machine's systemd unit keeps it (`Restart=always`),
# until its Durable Object stops it. Its disk is the image's again at each start, and the image holds the core's server
# runtime, its `one` and cloudflared (`Dockerfile`), so `serve run` downloads only the build's code. It's handed what
# makes it the same server as before, once it has joined (`ONE_IDENTITY`, its keys and record, a gzipped tar in
# base64), which nothing it runs is given; `serve run` then takes the network's build, and the network's update takes
# it on from there. The first time, with none, it joins the network as any server whose
# owner adds it does (`one serve on`): it says the link and code to approve it at, in its log and in `/data/joining`,
# which its Durable Object reads. All it and the server say is in `/data/start.log` too, which its Durable Object logs
# while the server isn't ready, as nothing else reads a container's own output.
set -euo pipefail
exec > >(tee -a /data/start.log) 2>&1
# Cgroups beneath this one, for untrusted apps' programs each to have their own memory limit
# (`core/runtime/src/untrusted.rs`): a cgroup gives its children controllers only while it holds no process itself, so
# every process moves to one of its own first, as docker-in-docker's entrypoint does; a kernel thread that can't move
# stays. What its Durable Object runs in it (`container.exec`) starts in this cgroup whenever it's asked, so one may
# arrive between the move and the write (4 Dec: the write said "Device or resource busy"), and both go again.
mkdir -p /sys/fs/cgroup/init 2>/dev/null || :
for try in 1 2 3 4 5 0; do
  [ "$try" = 0 ] && echo "Untrusted apps can't run here: this machine's cgroups give none beneath its own" && break
  xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
  sed -e "s/ / +/g" -e "s/^/+/" </sys/fs/cgroup/cgroup.controllers 2>/dev/null >/sys/fs/cgroup/cgroup.subtree_control && break
done
: "${ONE_ADDRESS:?the network address, https://<host>}"
if [ -n "${ONE_IDENTITY:-}" ]; then
  (umask 077 && base64 -d <<<"$ONE_IDENTITY" | tar xz -C "$ONE_HOME")
fi
unset ONE_IDENTITY
if [ ! -e "$ONE_HOME/server/state.json" ]; then
  printf '{"address":"%s"}' "$ONE_ADDRESS" >"$ONE_HOME/network"
  "$ONE_PROGRAM" serve on 2>&1 | tee /data/joining
fi
# `serve run` ends to start again on the `one` an update put in place, and where it fails, and the system starts it
# again (`clients/cli/src/serving.rs`): here, that's this. Where it ended, the container did, and was started again only
# once a call found no server, 23 s later and 75 s without one (PTC, 4 Dec). It starts again at once where it ended to
# start again (0), and after 10 s where it failed, as the unit's `RestartSec` has it, so one that can't start doesn't
# spin. The Durable Object's SIGTERM is passed on, and ends this once the server has stopped.
stopping= run=
trap 'stopping=1; [ -z "$run" ] || kill -TERM "$run" 2>/dev/null || :' TERM
while :; do
  "$ONE_PROGRAM" serve run &
  run=$!
  # A trapped signal ends `wait` early, so it waits again while the program runs.
  while kill -0 "$run" 2>/dev/null; do
    if wait "$run"; then ended=0; else ended=$?; fi
  done
  [ -n "$stopping" ] && exit "$ended"
  [ "$ended" = 0 ] || sleep 10
done
