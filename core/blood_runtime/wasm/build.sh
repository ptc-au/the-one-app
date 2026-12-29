#!/bin/sh
# Compiles a Plugin's Blood to WebAssembly.
#
#   build.sh server app.blood server.wasm      code with `tools` and `handle`, as in ../example/app.blood
#   build.sh ui screen.blood screen.wasm       a screen for ../ui_host, as in ../example/counter.blood
#
# Needs `blood` (or BLOOD_BIN) and a wasm-ld of LLVM 21 or newer (or BLOOD_WASM_LD), such as the one that Rust brings.
set -eu
[ $# = 3 ] || { echo "usage: build.sh server|ui IN.blood OUT.wasm" >&2; exit 2; }
kind=$1 in=$2 out=$3
here=$(cd "$(dirname "$0")" && pwd)
blood=${BLOOD_BIN:-$(command -v blood || echo "$HOME/.blood/bin/blood")}
if [ -z "${BLOOD_WASM_LD:-}" ]; then
    found=$(ls "$HOME"/.rustup/toolchains/stable-*/lib/rustlib/*/bin/gcc-ld/wasm-ld 2>/dev/null | head -n 1)
    [ -z "$found" ] || export BLOOD_WASM_LD="$found"
fi

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/src"
cp "$here/guest.blood" "$dir/src/"
case "$kind" in
    server)
        cp "$here/package.blood" "$dir/"
        pages=no_pages
        if grep -q '^pub fn http(' "$in"; then pages=pages; fi
        cp "$here/server.blood" "$here/../worker/host.blood" "$here/../worker/$pages.blood" "$dir/src/"
        for optional in init health; do
            if grep -q "^pub fn $optional(" "$in"; then cp "$here/$optional.blood" "$dir/src/"; fi
        done
        ;;
    ui)
        cp "$here/../ui_host/package.blood" "$dir/"
        cp "$here/../ui_host/protocol.blood" "$here/../ui_host/host.blood" "$dir/src/"
        if ! grep -q '^pub fn poll_ms(' "$in"; then cp "$here/../ui_host/no_poll.blood" "$dir/src/"; fi
        # A `match` needs an arm for every kind of event, and a screen without files has none for this one.
        grep -q '\.File' "$in" || grep -v '^    File,$' "$here/../ui_host/protocol.blood" > "$dir/src/protocol.blood"
        ;;
    *) echo "build.sh: 'server' or 'ui', not '$kind'" >&2; exit 2 ;;
esac
{ echo "namespace one.thing"; cat "$in"; } > "$dir/src/app.blood"
case "$out" in /*) ;; *) out=$PWD/$out ;; esac
cd "$dir"
"$blood" --no-color build one.thing --target wasm32-unknown-unknown --emit cdylib --opt s -o "$out" >&2
