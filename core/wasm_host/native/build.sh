#!/bin/sh
# Builds libone_wasm.a, which core/wasm_host/package.blood links.
#
#   ./build.sh                 for this computer
#   ./build.sh linux|macos     for that system, from either one
#   ./build.sh --ios           also for iPhones and the iOS Simulator (lib/ios and lib/ios-sim)
#
# Another system than this one needs its Rust target: `rustup target add <target>`.
set -eu
cd "$(dirname "$0")"
usage() { echo "usage: build.sh [linux|macos] [--ios]" >&2; exit 2; }

case "$(uname -s)" in
    Linux) here=linux ;;
    Darwin) here=macos ;;
    *) echo "build.sh: only Linux and macOS" >&2; exit 1 ;;
esac
os=$here ios=
for arg in "$@"; do
    case "$arg" in
        linux|macos) os=$arg ;;
        --ios) ios=1 ;;
        *) usage ;;
    esac
done

# Keeps this computer's paths out of the library.
export RUSTFLAGS="--remap-path-prefix=$HOME=/home"

# Rust brings one that reads every system's object files.
objcopy=$(rustc --print sysroot)/lib/rustlib/$(rustc --print host-tuple)/bin/rust-objcopy

# build TARGET FOLDER
#
# libone_pq.a has a copy of Rust's own library too, and a program can link both only when one of them is weak. Dropping
# the debug info saves 20 MB.
build() {
    cargo build --release --locked --target-dir target --target "$1"
    mkdir -p "../lib/$2"
    "$objcopy" --weaken --strip-debug "target/$1/release/libone_wasm.a" "../lib/$2/libone_wasm.a"
}

case "$(uname -m)" in arm64|aarch64) cpu=aarch64 ;; *) cpu=x86_64 ;; esac
# A Linux computer builds for Apple's own chips, and a Mac for x86-64 servers.
if [ "$os" != "$here" ]; then if [ "$os" = macos ]; then cpu=aarch64; else cpu=x86_64; fi; fi
case "$os" in
    linux) build "$cpu-unknown-linux-gnu" linux ;;
    macos) build "$cpu-apple-darwin" macos ;;
esac

if [ -n "$ios" ]; then
    build aarch64-apple-ios ios
    build aarch64-apple-ios-sim ios-sim
fi
