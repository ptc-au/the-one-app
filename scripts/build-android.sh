#!/usr/bin/env bash
# Builds the Android arm64 shared library and copies bundled fonts into shells/android/.
# Requires ANDROID_NDK_HOME (or $HOME/Android/Sdk/ndk/28.2.13676358) and Rust target aarch64-linux-android.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"

./core/native/build.sh --target aarch64-linux-android
mkdir -p shells/android/src/main/jniLibs/arm64-v8a shells/android/src/main/assets/fonts
"$BLOOD" build app/android --release --emit cdylib \
    --target android-arm64 \
    -o shells/android/src/main/jniLibs/arm64-v8a/libone_android.so
cp app/fonts/*.ttf shells/android/src/main/assets/fonts/

echo "shells/android/src/main/jniLibs/arm64-v8a/libone_android.so"
