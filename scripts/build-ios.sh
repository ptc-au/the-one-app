#!/usr/bin/env bash
# Builds the iOS static library and C header for the thin SwiftUI/Metal shell in shells/ios/.
# Pass --simulator to target the Apple Silicon iOS Simulator instead of a physical device.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
RUST_TARGET="aarch64-apple-ios"
BLOOD_TARGET="ios-arm64"
LIB_NAME="libone_ios.a"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --simulator)
            RUST_TARGET="aarch64-apple-ios-sim"
            BLOOD_TARGET="ios-sim-arm64"
            LIB_NAME="libone_ios_sim.a"
            shift
            ;;
        *)
            echo "usage: build-ios.sh [--simulator]" >&2
            exit 2
            ;;
    esac
done

./core/native/build.sh --target "$RUST_TARGET"
mkdir -p shells/ios/Generated shells/ios/Resources/fonts
"$BLOOD" build app/ios --release --emit staticlib \
    --emit-header shells/ios/Generated/BloodApp.h \
    --target "$BLOOD_TARGET" \
    -o "shells/ios/Generated/$LIB_NAME"
cp app/fonts/*.ttf shells/ios/Resources/fonts/

echo "shells/ios/Generated/$LIB_NAME"
