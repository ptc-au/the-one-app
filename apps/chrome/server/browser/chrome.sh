#!/bin/sh
# Chrome in a network of its own (`unshare -Urn`, as `control.js` runs this), with nothing in it but its loopback: its
# proxy there reaches the gate, and its DevTools port is reached from outside, each by a unix socket (`socat`). Chrome
# itself runs as a user of its own, not this namespace's root, which it refuses to be with its own sandbox on.
set -e
ip link set lo up
socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/browser/gate.sock &
socat UNIX-LISTEN:/run/browser/cdp.sock,fork,unlink-early TCP:127.0.0.1:9222 &
exec unshare --user --map-user=1000 --map-group=1000 -- "$@"
