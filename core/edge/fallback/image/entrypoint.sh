#!/bin/bash
# The fallback server's one process: the network's server, as `one serve run` runs it, which its Durable Object starts
# again where it ends (`../worker.ts`). Its disk is the image's again at each start, and the image holds the core's
# server build, its `one` and cloudflared, which its deploy put in it (`deploy.js`), so it starts with nothing to
# download. It's handed what makes it the same server as before, once it has joined (`ONE_IDENTITY`, its keys and
# record, a gzipped tar in base64), which nothing it runs is given; `serve run` then starts the build that's here, and
# the network's update takes it on from there. The first time, with none, it joins the network as any server whose
# owner adds it does (`one serve on`): it says the link and code to approve it at, in its log and in `/data/joining`,
# which its Durable Object reads. All it and the server say is in `/data/start.log` too, which its Durable Object logs
# while the server isn't ready, as nothing else reads a container's own output.
set -euo pipefail
exec > >(tee -a /data/start.log) 2>&1
# Cgroups beneath this one, for untrusted apps' programs each to have their own memory limit
# (`OneCore.Container.Bubblewrap`): a cgroup gives its children controllers only while it holds no process itself, so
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
exec "$ONE_PROGRAM" serve run
