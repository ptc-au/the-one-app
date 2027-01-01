#!/usr/bin/env bash
# Builds the One App for iPhone and iPad, on a Mac with Xcode.
#
#   build-ios.sh --sim      the app for the iOS Simulator (the default)
#   build-ios.sh --device   the app for a phone, unsigned unless TEAM is a developer team's ID
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
cd "$root"

case "${1:---sim}" in
    --sim) rust=aarch64-apple-ios-sim blood=ios-sim-arm64 sdk=iphonesimulator destination='generic/platform=iOS Simulator' ;;
    --device) rust=aarch64-apple-ios blood=ios-arm64 sdk=iphoneos destination='generic/platform=iOS' ;;
    *) echo "usage: build-ios.sh [--sim | --device]" >&2; exit 2 ;;
esac

BLOOD="${BLOOD:-blood}"
made="$here/build/$sdk"
mkdir -p "$made/blood"

./core/native/build.sh --target "$rust"
"$BLOOD" build app/ios --release --emit staticlib --emit-header "$made/OneApp.h" --target "$blood" -o "$made/libone_ios.a"

# Blood keeps the sources of its UIKit host with the `ui` package that the lockfile names.
ui="$("$BLOOD" pkg info ui | sed -n 's/^ *cached: *//p')"
ui="${ui/#\~/$HOME}"
if [ ! -f "$ui/ios/BloodViewController.m" ]; then echo "Blood's ui package isn't in its cache: $ui" >&2; exit 1; fi
rsync -a --delete --include '*/' --include '*.h' --include '*.m' --include '*.inc' --exclude '*' "$ui/" "$made/blood/"

settings=(-project "$here/OneApp.xcodeproj" -scheme OneApp -configuration "${CONFIGURATION:-Debug}" -derivedDataPath "$here/build/xcode" -quiet)
if [ "$sdk" = iphoneos ] && [ -z "${TEAM:-}" ]; then settings+=(CODE_SIGNING_ALLOWED=NO); fi
if [ -n "${TEAM:-}" ]; then settings+=(DEVELOPMENT_TEAM="$TEAM" -allowProvisioningUpdates); fi
xcodebuild "${settings[@]}" -destination "$destination" build
echo "$here/build/xcode/Build/Products/${CONFIGURATION:-Debug}-$sdk/OneApp.app"
