#!/bin/sh
# build.sh BLOOD ROOT CACHE HASH NEXT_CALL
# Builds CACHE/HASH/app.blood, the code of a Thing's screen, into CACHE/HASH/pane. ROOT is this repo. NEXT_CALL is the file
# in core/blood_runtime/screen that goes with a screen that calls its Thing, or with one that doesn't. It is `ui` for a screen
# that only says what is on it, which the Shell draws.
# Every build is in the same folder, so what doesn't change isn't compiled again.
set -eu
blood=$1 root=$2 cache=$3 home=$3/$4 next=$5
from=$root/shell/blood_pane
if [ "$next" = ui ]; then
    build=$cache/build-ui
    mkdir -p "$build/src" "$build/screen/src"
    cp "$from/ui/workspace.blood" "$from/ui/package.blood" "$build/"
    cp "$from/ui/main.blood" "$build/src/"
    cp "$from/ui/screen.blood" "$build/screen/package.blood"
    cp "$root/core/blood_runtime/ui_host/protocol.blood" "$build/screen/src/"
grep -q '\.File' "$home/app.blood" || grep -v '^    File,$' "$root/core/blood_runtime/ui_host/protocol.blood" > "$build/screen/src/protocol.blood"
else
    build=$cache/build
    calls=$root/core/blood_runtime/screen
    mkdir -p "$build/src" "$build/screen/src"
    rm -rf "$build/pkg"
    mkdir "$build/pkg"
    for name in abi color gpu motion ui verify; do cp -R "$root/pkg/$name" "$build/pkg/"; done
    cp "$from/workspace.blood" "$from/package.blood" "$build/"
    cp "$from/main.blood" "$build/src/"
    cp "$from/screen/package.blood" "$build/screen/"
    cp "$calls/calls.blood" "$build/screen/src/"
    cp "$calls/$next" "$build/screen/src/next_call.blood"
fi
cp "$home/app.blood" "$build/screen/src/"
cd "$build"
"$blood" --no-color build one.pane.main --release -o "$home/pane.new"
# Another Shell may have started a build here in the meantime. This one could then have its code.
cmp "$home/app.blood" "$build/screen/src/app.blood"
mv "$home/pane.new" "$home/pane"
# What nobody built again for a month.
find "$cache" -mindepth 1 -maxdepth 1 -type d -name '????????????????*' -mtime +30 -exec rm -rf {} +
