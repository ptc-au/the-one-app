#!/bin/sh
# Builds libone_pq.a, which core/crypto/package.blood links.
#
#   ./build.sh                 for this computer
#   ./build.sh linux|macos     for that system, from either one
#   ./build.sh --ios           also for iPhones and the iOS Simulator (lib/ios and lib/ios-sim)
#   ./build.sh --android       also for Android phones (lib/android)
#
# Another system than this one needs its Rust target: `rustup target add <target>`.
set -eu
cd "$(dirname "$0")"
usage() { echo "usage: build.sh [linux|macos] [--ios] [--android]" >&2; exit 2; }

case "$(uname -s)" in
    Linux) here=linux ;;
    Darwin) here=macos ;;
    *) echo "build.sh: only Linux and macOS" >&2; exit 1 ;;
esac
os=$here ios= android=
for arg in "$@"; do
    case "$arg" in
        linux|macos) os=$arg ;;
        --ios) ios=1 ;;
        --android) android=1 ;;
        *) usage ;;
    esac
done

# Keeps this computer's paths out of the library.
export RUSTFLAGS="--remap-path-prefix=$HOME=/home"

# build TARGET FOLDER
build() {
    cargo build --release --locked --target-dir target --target "$1"
    mkdir -p "../lib/$2"
    cp "target/$1/release/libone_pq.a" "../lib/$2/libone_pq.a"
}

case "$(uname -m)" in arm64|aarch64) cpu=aarch64 ;; *) cpu=x86_64 ;; esac
# A Linux computer builds for Apple's own chips, and a Mac for x86-64 servers.
if [ "$os" != "$here" ]; then if [ "$os" = macos ]; then cpu=aarch64; else cpu=x86_64; fi; fi
case "$os" in
    linux) build "$cpu-unknown-linux-gnu" linux ;;
    macos) build "$cpu-apple-darwin" macos ;;
esac
# Rust's own library comes with 20 MB of debug info. Linux's `strip` can't read Apple's object files.
if [ "$os" = "$here" ]; then strip -S "../lib/$os/libone_pq.a"; fi

if [ -n "$ios" ]; then
    build aarch64-apple-ios ios
    build aarch64-apple-ios-sim ios-sim
fi
if [ -n "$android" ]; then build aarch64-linux-android android; fi
