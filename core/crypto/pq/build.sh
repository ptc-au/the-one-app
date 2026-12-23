#!/bin/sh
# Builds libone_pq.a for this computer, where core/crypto/package.blood links it from.
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) echo "build.sh: only Linux and macOS" >&2; exit 1 ;;
esac
# Keeps this computer's paths out of the library.
RUSTFLAGS="--remap-path-prefix=$HOME=/home" cargo build --release --locked --target-dir target
mkdir -p "../lib/$os"
cp target/release/libone_pq.a "../lib/$os/libone_pq.a"
# Rust's own library comes with 20 MB of debug info.
strip -S "../lib/$os/libone_pq.a"
