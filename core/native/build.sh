#!/usr/bin/env bash
# Builds libone_native.a into core/native/lib/<platform>/, where package.blood links it from.
#
#   build.sh                            this machine
#   build.sh --target <rust target>     cross build, for example:
#     x86_64-unknown-linux-gnu          lib/linux
#     aarch64-apple-darwin              lib/macos     (on a Mac)
#     aarch64-apple-ios                 lib/ios       (on a Mac)
#     aarch64-apple-ios-sim             lib/ios-sim   (on a Mac)
#     aarch64-linux-android             lib/android   (needs ANDROID_NDK_HOME)
#     x86_64-pc-windows-msvc            lib/windows   (on Windows; makes one_native.lib)
#
# Cross builds need `rustup target add <rust target>` first.
# One library per platform: building another CPU for the same platform replaces it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

target="$(rustc -vV | sed -n 's/^host: //p')"
case "${1:-}" in
    "") ;;
    --target) target="${2:?--target needs a Rust target}" ;;
    *) echo "usage: build.sh [--target <rust target>]" >&2; exit 2 ;;
esac

case "$target" in
    *-linux-android*) platform=android ;;
    *-linux-*) platform=linux ;;
    *-apple-darwin) platform=macos ;;
    *-apple-ios-sim) platform=ios-sim ;;
    *-apple-ios) platform=ios ;;
    *-windows-msvc) platform=windows ;;
    *) echo "unsupported target: $target" >&2; exit 2 ;;
esac

if [[ $platform == android ]]; then
    ndk_bin=("${ANDROID_NDK_HOME:?}"/toolchains/llvm/prebuilt/*/bin)
    clang="${ndk_bin[0]}/${target}26-clang"
    env_target="${target//-/_}"
    cargo_target="$(printf '%s' "$env_target" | tr '[:lower:]' '[:upper:]')"
    export "CC_$env_target=$clang" "AR_$env_target=${ndk_bin[0]}/llvm-ar" "CARGO_TARGET_${cargo_target}_LINKER=$clang"
fi
# The oldest systems that Blood builds for.
case "$platform" in
    macos) export MACOSX_DEPLOYMENT_TARGET=15.0 ;;
    ios | ios-sim) export IPHONEOS_DEPLOYMENT_TARGET=17.4 ;;
esac
cargo build --release --locked --target "$target"

lib=libone_native.a
[[ $platform == windows ]] && lib=one_native.lib
mkdir -p "lib/$platform"
# A newer copy makes Blood relink, so leave an unchanged library alone.
cmp -s "target/$target/release/$lib" "lib/$platform/$lib" || cp "target/$target/release/$lib" "lib/$platform/$lib"
echo "core/native/lib/$platform/$lib"
