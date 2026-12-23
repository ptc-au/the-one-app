#!/bin/bash
# Builds the four macOS helpers into build/<name>.app, each signed with its own bundle id.
#
#   ./build.sh                                    ad-hoc signature, for this Mac
#   CODESIGN_IDENTITY="Developer ID Application: ..." ./build.sh
#
# macOS remembers a permission by signature. An ad-hoc signature changes with every build, so macOS asks again after
# each one. A Developer ID keeps the answer.
set -euo pipefail
cd "$(dirname "$0")"

identity="${CODESIGN_IDENTITY:--}"
target="$(uname -m)-apple-macos14.0"

build() {
  local name="$1" app="build/$1.app"
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS"
  cp "$name/Info.plist" "$app/Contents/Info.plist"
  swiftc -O -swift-version 5 -target "$target" -o "$app/Contents/MacOS/$name" Common.swift "$name/main.swift"
  codesign --force --options runtime --sign "$identity" \
    --identifier "$(plutil -extract CFBundleIdentifier raw "$name/Info.plist")" \
    --entitlements "$name/entitlements.plist" "$app"
  codesign --verify --strict "$app"
  echo "$app"
}

pids=()
for name in one-apple-reminders one-apple-calendar one-apple-contacts one-imessage; do
  build "$name" &
  pids+=($!)
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
exit "$failed"
