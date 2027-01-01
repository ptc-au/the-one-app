#!/usr/bin/env bash
# Builds libone_wasm.a into core/plugin_host/lib/<platform>/, where package.blood links it from.
#
#   build.sh                            this machine
#   build.sh --target <rust target>     cross build, for example:
#     x86_64-unknown-linux-gnu          lib/linux
#     aarch64-apple-darwin              lib/macos     (on a Mac)
#     aarch64-apple-ios                 lib/ios       (on a Mac)
#     aarch64-apple-ios-sim             lib/ios-sim   (on a Mac)
#     aarch64-linux-android             lib/android   (needs ANDROID_NDK_HOME)
#     x86_64-pc-windows-msvc            lib/windows   (on Windows; makes one_wasm.lib)
#     x86_64-pc-windows-gnu             lib/windows   (needs mingw-w64)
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
    *-windows-*) platform=windows ;;
    *) echo "unsupported target: $target" >&2; exit 2 ;;
esac

if [[ $platform == android ]]; then
    ndk_bin=("${ANDROID_NDK_HOME:?}"/toolchains/llvm/prebuilt/*/bin)
    clang="${ndk_bin[0]}/${target}26-clang"
    env_target="${target//-/_}"
    cargo_target="$(printf '%s' "$env_target" | tr '[:lower:]' '[:upper:]')"
    export "CC_$env_target=$clang" "AR_$env_target=${ndk_bin[0]}/llvm-ar" "CARGO_TARGET_${cargo_target}_LINKER=$clang"
fi
cargo build --release --locked --target "$target"

lib=libone_wasm.a
[[ $target == *-windows-msvc ]] && lib=one_wasm.lib
built="target/$target/release/$lib"
# An app also links core.mesh's Rust library, and both define the same few symbols of Rust's own.
# Weak ones give way. objcopy can't do this for Windows, so such an app doesn't link there yet.
if [[ $platform != windows ]]; then
    host="$(rustc -vV | sed -n 's/^host: //p')"
    "$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-objcopy" --weaken "$built" "$built.weak"
    built="$built.weak"
fi
mkdir -p "../lib/$platform"
# A newer copy makes Blood relink, so leave an unchanged library alone.
cmp -s "$built" "../lib/$platform/$lib" || cp "$built" "../lib/$platform/$lib"
echo "core/plugin_host/lib/$platform/$lib"
