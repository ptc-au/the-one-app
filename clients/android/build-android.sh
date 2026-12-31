#!/bin/sh
# Builds the Android app. `--install [SERIAL]` also puts it on the phone or emulator that adb has, or on that one of them.
# Needs the Android SDK with NDK 28.2.13676358, and the Rust target `aarch64-linux-android`.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
install= serial=
while [ $# -gt 0 ]; do
    case $1 in
        --install) install=1; shift; if [ $# -gt 0 ]; then serial=$1; shift; fi ;;
        *) echo "usage: build-android.sh [--install [SERIAL]]" >&2; exit 2 ;;
    esac
done

PATH=$PATH:$HOME/.blood/bin:$HOME/.cargo/bin
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"
cd "$here/../.."
# The phone's own keys come from it. A package only links what is in its own folder.
core/crypto/pq/build.sh --android
mkdir -p shell-android/lib clients/android/app/src/main/jniLibs/arm64-v8a
cp core/crypto/lib/android/libone_pq.a shell-android/lib/
blood build shell-android --release --emit cdylib --target android-arm64 -o clients/android/app/src/main/jniLibs/arm64-v8a/libone.so
cd "$here"
./gradlew --console=plain -q assembleDebug

apk=$here/app/build/outputs/apk/debug/app-debug.apk
echo "$apk"
if [ -n "$install" ]; then "$ANDROID_HOME/platform-tools/adb" ${serial:+-s "$serial"} install -r "$apk"; fi
