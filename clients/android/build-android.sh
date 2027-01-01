#!/usr/bin/env bash
# Builds the native Android library (Blood 0.0.29 + NDK + Vulkan) and debug APK for the One App.
# Usage: build-android.sh [--install [SERIAL]]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"

install=
serial=
while [ $# -gt 0 ]; do
    case "$1" in
        --install)
            install=1
            shift
            if [ $# -gt 0 ]; then
                case "$1" in
                    -*) ;;
                    *) serial="$1"; shift ;;
                esac
            fi
            ;;
        *)
            echo "usage: build-android.sh [--install [SERIAL]]" >&2
            exit 2
            ;;
    esac
done

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"
BLOOD="${BLOOD:-$HOME/.blood/toolchains/v0.0.29/blood}"
if [ ! -x "$BLOOD" ]; then
    BLOOD="$(command -v blood)"
fi

cd "$root"

jni_dir="$here/app/src/main/jniLibs/arm64-v8a"
mkdir -p "$jni_dir"
so_path="$jni_dir/libone_android.so"

"$BLOOD" build app.android --release --emit cdylib --target android-arm64 -o "$so_path"

cd "$here"
./gradlew --console=plain -q assembleDebug

apk="$here/app/build/outputs/apk/debug/app-debug.apk"
echo "$apk"
if [ -n "$install" ]; then
    if [ -n "$serial" ]; then
        "$ANDROID_HOME/platform-tools/adb" -s "$serial" install -r "$apk"
    else
        "$ANDROID_HOME/platform-tools/adb" install -r "$apk"
    fi
fi
