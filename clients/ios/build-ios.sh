#!/bin/sh
# Builds the iPhone app on a Mac. `--install <UDID>` also puts it on that phone, and `--simulator` builds for the
# iOS Simulator instead.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
target=arm64-apple-ios lib=libone_ios.a sdk=iphoneos destination='generic/platform=iOS' udid=

while [ $# -gt 0 ]; do
    case $1 in
        --install) udid=${2:?--install needs the UDID of a phone}; shift 2 ;;
        --simulator) target=ios-sim-arm64 lib=libone_ios_sim.a sdk=iphonesimulator destination='generic/platform=iOS Simulator'; shift ;;
        *) echo "usage: build-ios.sh [--install UDID | --simulator]" >&2; exit 2 ;;
    esac
done
if [ -n "$udid" ] && [ $sdk != iphoneos ]; then echo "--install is for a phone, not a simulator" >&2; exit 2; fi

PATH=$PATH:$HOME/.blood/bin:$HOME/.cargo/bin
mkdir -p "$here/Generated"
cd "$here/../.."
# The phone's own keys come from the first; `OnePQ.h` declares it.
core/crypto/pq/build.sh --ios
core/wasm_host/native/build.sh --ios
blood build shell-ios --emit staticlib --emit-header clients/ios/Generated/BloodApp.h --target $target -o clients/ios/Generated/$lib
xcodebuild -project clients/ios/OneV2.xcodeproj -scheme OneV2 -configuration Debug -destination "$destination" \
    -derivedDataPath clients/ios/build -allowProvisioningUpdates build

app=$here/build/Build/Products/Debug-$sdk/OneV2.app
echo "$app"
if [ -n "$udid" ]; then xcrun devicectl device install app --device "$udid" "$app"; fi
